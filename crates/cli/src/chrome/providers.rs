//! Setting up a model in the side panel: providers, keys and sign-ins. A key comes in here and never goes out
//! again. The words of an error are ours, because a provider's own could repeat the key.

use super::{Host, Reply, models, no, short, text};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use touchdown_core::browser::{log, setup, wire::Refusal};
use touchdown_core::config::user_home;
use touchdown_core::connect::{self, Failed, PROVIDERS, Why};
use touchdown_core::router::builtin;
use touchdown_core::{Router, redact};
use touchdown_models::{Cancel, Secret};

const ON_A_PAGE: &[&str] = &["chatgpt", "tensorfactory"];
const HERE: &[&str] = &["ollama", "lmstudio"];
/// A sign-in can also happen in a terminal.
const LOOK: Duration = Duration::from_secs(2);
/// How many looks lie between two for an update: an hour.
const FOLLOW: u32 = 1800;
/// How many looks lie between two at an Ollama that did not say where its model runs.
const AGAIN: u32 = 3;

fn why(f: Failed, id: &str) -> Refusal {
    let name = connect::name(id);
    match f.why {
        Why::KeyRefused => no("key_refused", format!("{name} did not accept the key. Nothing was saved.")),
        Why::KeyNeeded => no("key_needed", "This server asks for a key."),
        Why::NewAddress => {
            no("key_needed", "The saved key is for another address. Type the key for this one.")
        }
        Why::Offline => no("offline", format!("{name} could not be reached. Nothing was saved.")),
        // Written by us, and they say how to start it.
        Why::NotRunning => no("not_running", f.words),
        Why::NoModels => no("no_models", f.words),
        Why::BadAddress => no("bad_address", f.words),
        Why::Cancelled => no("cancelled", "The sign-in was stopped."),
        Why::Other => no("failed", format!("{name} could not be checked now. Try again in a moment.")),
    }
}

impl Host {
    /// A provider as the panel shows it. Never asks the network.
    fn provider(&self, r: &Router, id: &str) -> Value {
        let own = r.config.read().unwrap().providers.get(id).cloned();
        let known = PROVIDERS.iter().any(|p| p.0 == id);
        let how: &[&str] = match id {
            "tensorfactory" => &["browser", "key"],
            "chatgpt" => &["browser"],
            _ if HERE.contains(&id) => &["address"],
            _ if !known || id == "other" => &["address", "key"],
            _ => &["key"],
        };
        let from = if connect::key_from_env(id).is_some() && !HERE.contains(&id) {
            Some("environment")
        } else if r.home().saved_keys().iter().any(|k| k == id) || own.is_some() {
            Some("saved")
        } else if id == "tensorfactory" && r.tensorfactory().key.is_some() {
            Some("shared")
        } else {
            // Signed in, without a key of the user.
            r.connected().iter().any(|c| c == id).then_some("saved")
        };
        let mut v = json!({"id": id, "name": connect::name(id), "how": how,
            "state": if from.is_some() { "ready" } else { "none" }, "removable": from == Some("saved")});
        if let Some(f) = from {
            v["from"] = f.into();
        }
        if let Some(p) = connect::page(id) {
            v["key_page"] = p.into();
        }
        if let Some(c) = own.or_else(|| builtin(id)).filter(|_| how.contains(&"address")) {
            v["address"] = c.base_url.into();
        }
        v
    }

    fn providers(&self) -> Reply {
        let r = self.router()?;
        let mut ids: Vec<String> = PROVIDERS.iter().map(|p| p.0.to_string()).collect();
        let own: Vec<String> = r.config.read().unwrap().providers.keys().cloned().collect();
        let own = own.into_iter().filter(|id| !ids.contains(id)).collect::<Vec<_>>();
        let last = ids.len() - 1;
        ids.splice(last..last, own);
        let here = connect::here();
        let mut all: Vec<Value> = ids.iter().map(|id| self.provider(&r, id)).collect();
        for v in &mut all {
            if HERE.contains(&text(v, "id")) {
                v["running"] = here.iter().any(|(id, _)| id == text(v, "id")).into();
            }
        }
        // Stable, so both parts keep their order.
        all.sort_by_key(|v| v["state"] != "ready");
        Ok(json!({"providers": all}))
    }

    /// After something changed: every open conversation knows it, and the panel too.
    fn connected(&self, id: &str) -> Reply {
        let r = self.router()?;
        for o in self.open.lock().unwrap().values() {
            let _ = o.router.learn();
        }
        self.tell_state(&r);
        let mine = |m: &Value| {
            let m = text(m, "id");
            if id == "tensorfactory" { !connect::is_other(m) } else { m.starts_with(&format!("{id}:")) }
        };
        let list: Vec<Value> = models(&r, true).into_iter().filter(mine).collect();
        let mut p = self.provider(&r, id);
        p["models"] = list.len().into();
        Ok(json!({"provider": p, "models": list}))
    }

    pub(super) fn state(&self, r: &Router) -> Value {
        use touchdown_core::router::Level;
        let (choice, judge) = {
            let c = r.config.read().unwrap();
            (c.model.clone(), c.presets.judge.clone())
        };
        let ready = r.connected().len() + usize::from(r.tensorfactory().key.is_some());
        // With several providers, the one that comes first by itself is not the user's choice.
        let picked = ready < 2 || choice != touchdown_core::Config::default().model;
        let there = |m: &str| r.target(m, Level::Balanced).is_ok().then(|| r.describe(m));
        json!({"signed_in": ready > 0, "model": there(&choice).filter(|_| picked), "reviewer": there(&judge)})
    }

    fn tell_state(&self, r: &Router) {
        let now = self.state(r);
        let old = self.told.lock().unwrap().replace(now.clone());
        if old.as_ref() != Some(&now) {
            self.wire.notice("host/changed", now);
        }
    }

    /// Looks whether somebody signed in or out in a terminal.
    pub(super) fn watch(self: &Arc<Self>) {
        let h = self.clone();
        std::thread::spawn(move || {
            let mut files: Vec<_> =
                ["keys.toml", "config.toml", "chatgpt.json"].iter().map(|f| h.home.path(f)).collect();
            files.push(user_home().join(".config/tensorfactory/api_key"));
            let look = || -> Vec<Option<SystemTime>> {
                files.iter().map(|f| f.metadata().and_then(|m| m.modified()).ok()).collect()
            };
            let mut last = look();
            let was_set_up = setup::is_set_up(&h.home);
            let (mut rounds, mut idle) = (0, 0);
            while h.wire.is_open() {
                // An update without a terminal, also in a browser that stays open for weeks.
                if rounds % FOLLOW == 0 {
                    setup::follow(&h.home);
                    log::tidy(&h.home);
                }
                rounds += 1;
                std::thread::sleep(LOOK);
                // The browser starts the new one as soon as nothing is lost by it.
                let used = !h.open.lock().unwrap().is_empty()
                    || !h.remotes.lock().unwrap().is_empty()
                    || h.signing.lock().unwrap().is_some();
                idle = if used { 0 } else { idle + 1 };
                if idle > 1 && setup::has_newer(&h.home) {
                    std::process::exit(0);
                }
                // `touchdown chrome remove` in a terminal. Going on would leave new files behind.
                if was_set_up && !setup::is_set_up(&h.home) {
                    std::process::exit(0);
                }
                let now = look();
                // Ollama was not running yet, for example.
                let open = |m: &Value| m["runs"] == "unknown" && m["provider"] == connect::name("ollama");
                let told = h.told.lock().unwrap().clone();
                let open = told.is_some_and(|v| open(&v["model"]) || open(&v["reviewer"]));
                if now != last || open && rounds % AGAIN == 0 {
                    last = now;
                    if let Ok(r) = h.router() {
                        for o in h.open.lock().unwrap().values() {
                            let _ = o.router.learn();
                        }
                        h.tell_state(&r);
                    }
                }
            }
        });
    }

    pub(super) fn set_up(self: &Arc<Self>, method: &str, p: &Value) -> Reply {
        let typed = text(p, "key").trim();
        if !typed.is_empty() {
            // Before anything else happens with it, so that nothing can write it down.
            redact::learn(typed);
        }
        let r = match method {
            "providers/list" => self.providers(),
            "provider/add" => self.add(p, typed),
            "provider/test" => {
                let id = known(p)?;
                connect::test(&*self.router()?, id).map_err(|f| why(f, id)).and_then(|_| self.connected(id))
            }
            "provider/remove" => self.sign_out(known(p)?),
            "provider/sign_in" => self.sign_in(known(p)?),
            _ => Err(no("method", format!("`{}` is not supported", short(method, 40)))),
        };
        // A server could name a model like the key that it got.
        let leaks = |t: &str| typed.len() >= 8 && t.contains(typed);
        match r {
            Ok(v) if leaks(&v.to_string()) => Err(no("failed", "The answer of this server was not used.")),
            Err(e) if leaks(&e.message) || leaks(&e.data.to_string()) => {
                Err(no(&e.code, "This did not work."))
            }
            r => r,
        }
    }

    fn add(&self, p: &Value, typed: &str) -> Reply {
        let r = self.router()?;
        let mut id = text(p, "provider").to_string();
        let own = r.config.read().unwrap().providers.contains_key(&id);
        if !own && !PROVIDERS.iter().any(|p| p.0 == id) {
            return Err(no("params", "There is no such provider."));
        }
        let bad = |e: String| no("bad_address", e);
        let url = match text(p, "address").trim() {
            "" => None,
            a => Some(connect::whole_address(a).map_err(bad)?),
        };
        if id == "other" {
            let url = url.as_deref().ok_or_else(|| bad("Type the address of the server.".into()))?;
            id = match text(p, "name").trim().to_lowercase() {
                n if n.is_empty() => connect::name_of_address(url),
                n => n,
            };
            connect::check_name(&id).map_err(|e| no("params", e))?;
        }
        let key = match typed {
            "" => None,
            _ => Some(
                connect::read_key(typed)
                    .map_err(|_| no("key_refused", "That does not look like a key. Nothing was saved."))?,
            ),
        };
        let saved: Option<&Secret> = key.as_ref();
        let done = match id.as_str() {
            "chatgpt" => return Err(no("params", "ChatGPT has no key. Sign in on its page.")),
            "tensorfactory" => match saved {
                Some(k) => connect::tensorfactory(&r, k, true),
                None => return Err(no("key_needed", "Paste your key.")),
            },
            _ => {
                let conf = connect::settings(&r, &id, url.as_deref()).map_err(bad)?;
                let needs = builtin(&id).is_some() && !HERE.contains(&id.as_str());
                if needs && url.is_some() {
                    return Err(no("params", "The address of this provider is fixed."));
                }
                if needs && saved.is_none() {
                    return Err(no("key_needed", "Paste your key."));
                }
                connect::provider(&r, &id, conf, saved, saved.is_some(), false)
            }
        };
        done.map_err(|f| why(f, &id))?;
        self.connected(&id)
    }

    fn sign_out(&self, id: &str) -> Reply {
        let r = self.router()?;
        if self.provider(&r, id)["removable"] != true {
            return Err(no("params", "This was not set up here, so it cannot be removed here."));
        }
        // That ChatGPT did not hear of it changes nothing on this computer.
        let _ = connect::sign_out(&self.home, id).map_err(|_| no("failed", "It could not be removed."))?;
        self.connected(id)?;
        Ok(json!({}))
    }

    fn sign_in(&self, id: &str) -> Reply {
        if !ON_A_PAGE.contains(&id) {
            return Err(no("params", "This provider has no sign-in on a page. Use a key."));
        }
        let cancel = Cancel::default();
        if let Some((_, old)) = self.signing.lock().unwrap().replace((id.into(), cancel.clone())) {
            old.stop();
        }
        let done = connect::on_a_page(&*self.router()?, id, &cancel, |url, code| {
            let mut v = json!({"provider": id, "url": url});
            if let Some(c) = code {
                v["code"] = short(c, 40).into();
            }
            self.wire.notice("provider/open", v);
        });
        if cancel.is_stopped() {
            return Err(no("cancelled", "The sign-in was stopped."));
        }
        *self.signing.lock().unwrap() = None;
        done.map_err(|f| why(f, id))?;
        self.connected(id)
    }

    /// `id`: only this one, or whichever it is.
    pub(super) fn stop_sign_in(&self, id: Option<&str>) {
        let mut now = self.signing.lock().unwrap();
        if now.as_ref().is_some_and(|(is, _)| id.is_none_or(|i| i == is)) {
            now.take().expect("just seen").1.stop();
        }
    }
}

fn known(p: &Value) -> Result<&str, Refusal> {
    match text(p, "provider") {
        "" | "other" => Err(no("params", "Which provider?")),
        id => Ok(id),
    }
}
