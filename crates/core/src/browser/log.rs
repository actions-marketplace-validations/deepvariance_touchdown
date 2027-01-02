//! What the agent did in the browser, for the user to look up. Written by code, without the text of pages.

use crate::config::Home;
use serde_json::Value;
use std::io::Write;

const FILE: &str = "log.jsonl";
const LOCK: &str = "chrome/log.lock";
const DAYS: u64 = 30;

/// Adds a line. A list that cannot be written does not stop the work.
pub(crate) fn add(home: &Home, line: &Value) {
    let dir = super::folder(home);
    if crate::config::private_folder(&dir).is_err() {
        return;
    }
    let mut o = std::fs::OpenOptions::new();
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
    // So that nothing is lost while somebody leaves out the old ones.
    let Ok(_one) = home.lock(LOCK) else { return };
    if let Ok(mut f) = o.append(true).create(true).open(dir.join(FILE)) {
        let _ = f.write_all(format!("{line}\n").as_bytes());
    }
}

/// The lines, oldest first.
pub fn read(home: &Home) -> Vec<Value> {
    let text = std::fs::read_to_string(super::folder(home).join(FILE)).unwrap_or_default();
    text.lines().filter_map(|l| serde_json::from_str(l).ok()).collect()
}

/// Date and time where the user is.
fn when(t: u64) -> String {
    // SAFETY: both point to values of ours, and all zeros is a valid `tm`.
    let tm = unsafe {
        let mut tm: libc::tm = std::mem::zeroed();
        libc::localtime_r(&(t as libc::time_t), &mut tm);
        tm
    };
    let (y, m) = (tm.tm_year + 1900, tm.tm_mon + 1);
    format!("{y}-{m:02}-{:02} {:02}:{:02}", tm.tm_mday, tm.tm_hour, tm.tm_min)
}

/// One line for people.
pub fn line(l: &Value) -> String {
    let of = |k: &str| l[k].as_str().unwrap_or("");
    let mut s = format!("{}  {:<9} {}", when(l["time"].as_u64().unwrap_or(0)), of("did"), of("site"));
    if !of("element").is_empty() {
        s += &format!("  “{}”", of("element"));
    }
    if let Some(n) = l["characters"].as_u64() {
        s += &format!("  {n} characters");
    }
    match of("ended") {
        "" => {}
        "stopped" => s += "  (stopped)",
        "denied" => s += "  (you said no)",
        _ => s += "  (did not work)",
    }
    s
}

/// Forgets what is older than a month.
pub fn tidy(home: &Home) {
    // Without the folder nothing was done yet, or the connection was removed.
    let Ok(_one) = home.lock(LOCK) else { return };
    let all = read(home);
    let old = crate::session::now().saturating_sub(DAYS * 86_400);
    let keep: Vec<String> =
        all.iter().filter(|l| l["time"].as_u64().is_some_and(|t| t >= old)).map(Value::to_string).collect();
    if keep.len() < all.len() {
        let _ = home.write_private(&format!("{}/{FILE}", super::door::FOLDER), &(keep.join("\n") + "\n"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn old_lines_go_and_what_was_typed_is_not_shown() {
        let home = Home(std::env::temp_dir().join(format!("td-browser-log-{}", std::process::id())));
        let _ = std::fs::remove_dir_all(&home.0);
        tidy(&home);
        assert!(!super::super::folder(&home).exists(), "nothing is made without a reason");
        let now = crate::session::now();
        for (t, did) in [(now - 31 * 86_400, "click"), (now, "type")] {
            add(&home, &json!({"time": t, "did": did, "site": "https://a.example", "characters": 7}));
        }
        tidy(&home);
        let left = read(&home);
        assert!(left.len() == 1 && left[0]["did"] == "type", "{left:?}");
        assert!(line(&left[0]).ends_with("https://a.example  7 characters"), "{}", line(&left[0]));
        std::fs::remove_dir_all(&home.0).unwrap();
    }
}
