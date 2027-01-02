//! A terminal's way to a browser: through the program that the browser started, and only while the user has
//! switched that on in the extension.

use super::door::{self, Receiver, Sender};
use super::wire::Wire;
use super::{Browser, setup};
use crate::config::Home;
use crate::router::Agreed;
use crate::text::one_line;
use crate::{Result, sandbox};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use touchdown_models::Cancel;

/// A browser profile that is connected now.
#[derive(Clone, Debug, PartialEq)]
pub struct There {
    id: String,
    pub browser: String,
    pub profile: String,
}

impl There {
    /// Such as "Chrome (Work)".
    pub fn name(&self) -> String {
        // A profile without a name of its own is called like its browser.
        if self.profile == self.browser {
            return self.browser.clone();
        }
        format!("{} ({})", self.browser, self.profile)
    }
}

const SHORT: Duration = Duration::from_secs(5);

fn first(home: &Home, id: &str, ask: Value) -> Result<(Sender, Receiver, Value)> {
    let (mut to, mut from) = door::connect(home, id)?;
    let bad = |e: std::io::Error| format!("The browser did not answer: {e}");
    to.send(&ask).map_err(bad)?;
    from.at_most(Some(SHORT)).map_err(bad)?;
    let v = from.read().map_err(bad)?;
    // On a Mac this fails when the other end is gone already, as after `terminal/who`.
    let _ = from.at_most(None);
    match v["error"]["message"].as_str() {
        Some(e) => Err(one_line(e, 300)),
        None => Ok((to, from, v["result"].clone())),
    }
}

/// The profiles that a terminal may use now.
pub fn who(home: &Home) -> Vec<There> {
    let ask = json!({"jsonrpc": "2.0", "id": 1, "method": "terminal/who", "params": {}});
    let see = |id: String| {
        // A socket that a crash left behind answers nothing.
        let r = first(home, &id, ask.clone()).ok()?.2;
        let of = |k: &str| one_line(r[k].as_str().unwrap_or(""), 60);
        Some(There { browser: of("browser"), profile: of("profile"), id })
    };
    door::open_doors(home).into_iter().filter_map(see).collect()
}

/// What to do when no browser can be used.
pub fn advice(home: &Home) -> String {
    match setup::is_set_up(home) {
        false => "Touchdown is not connected with a browser yet.".into(),
        true => "No browser is connected. Open it, click Touchdown's icon, and turn on \"Terminal may use this browser\" in the settings there.".into(),
    }
}

/// Connects a conversation with this profile. `cancel` ends its work when the user presses Stop in the panel.
pub fn connect(
    home: &Home,
    at: &There,
    session: &str,
    folder: &std::path::Path,
    cancel: &Cancel,
) -> Result<Arc<Browser>> {
    // A command without a sandbox could use the browser past every question.
    if !sandbox::available() {
        return Err(format!(
            "The browser can be used only where commands run in a sandbox. {}",
            sandbox::advice()
        ));
    }
    let hello = json!({"jsonrpc": "2.0", "id": 1, "method": "terminal/hello",
        "params": {"session": session, "folder": folder}});
    let (to, mut from, about) = first(home, &at.id, hello)?;
    let to = Arc::new(Mutex::new(to));
    let (out, end) = (to.clone(), to);
    let wire = Arc::new(Wire::new(move |v| out.lock().unwrap().send(v)));
    let agreed = Agreed::default();
    let learn = |a: &Agreed, v: &Value| {
        let all = v["providers"].as_array().into_iter().flatten();
        *a.write().unwrap() = all.filter_map(|n| n.as_str().map(String::from)).collect();
    };
    learn(&agreed, &about);
    let mut b = Browser::new(wire.clone(), session, true, agreed.clone());
    b.hang_up = Some(Box::new(move || end.lock().unwrap().close()));
    let b = Arc::new(b);
    let (to, cancel) = (Arc::downgrade(&b), cancel.clone());
    std::thread::spawn(move || {
        while let Ok(v) = from.read() {
            if wire.answered(&v) {
                continue;
            }
            match v["method"].as_str() {
                Some("profile/set") => learn(&agreed, &v["params"]),
                Some("session/cancel") => cancel.stop(),
                _ => match to.upgrade() {
                    Some(b) => b.got(v),
                    None => break,
                },
            }
        }
        wire.close();
    });
    Ok(b)
}
