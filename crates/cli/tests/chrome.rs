//! The program as a browser starts it, against a stand-in for the extension. No browser is needed.
#![cfg(unix)]

use serde_json::{Value, json};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock, mpsc};
use std::time::Duration;
use touchdown_core::browser::{door, setup, wire};
use touchdown_core::{Home, sandbox};
use touchdown_models::fake::{Answer, Fake};

const PROFILE: &str = "5f0c2a9e71d84b36";
const SITE: &str = "https://shop.example.com";

/// The example messages that both sides are written against.
fn examples() -> &'static [Value] {
    static ALL: OnceLock<Vec<Value>> = OnceLock::new();
    ALL.get_or_init(|| {
        let v: Value =
            serde_json::from_str(include_str!("../../../extension/chrome/protocol/examples.json")).unwrap();
        v["messages"].as_array().unwrap().clone()
    })
}

/// Fails for a field that no example has in this place, or that has another type there.
fn fits(v: &Value, like: &[&Value], place: &str) {
    match v {
        Value::Object(all) => {
            for (k, v) in all {
                let there: Vec<&Value> = like.iter().filter_map(|l| l.get(k)).collect();
                assert!(!there.is_empty(), "no example has `{k}` in {place}");
                fits(v, &there, &format!("{place}.{k}"));
            }
        }
        Value::Array(all) => {
            assert!(like.iter().any(|l| l.is_array()), "{place} is no list in the examples");
            let items: Vec<&Value> = like.iter().filter_map(|l| l.as_array()).flatten().collect();
            all.iter().for_each(|v| fits(v, &items, place));
        }
        _ => {
            let same = |l: &&Value| std::mem::discriminant(*l) == std::mem::discriminant(v);
            assert!(like.iter().any(same), "{place} is {v}, which no example has");
        }
    }
}

/// A request or notice of the host. Updates and steps are compared with those of their own kind.
fn fits_an_example(v: &Value) {
    let kind = |p: &Value| [p["update"]["kind"].clone(), p["step"]["kind"].clone()];
    let method = v["method"].as_str().unwrap();
    let like: Vec<&Value> = examples()
        .iter()
        .filter(|e| e["from"] == "host")
        .map(|e| if e["request"].is_null() { &e["notice"] } else { &e["request"] })
        .filter(|m| m["method"] == method && kind(&m["params"]) == kind(&v["params"]))
        .collect();
    assert!(!like.is_empty(), "no example for {v}");
    fits(v, &like, method);
}

/// The extension's end of the line. It answers begin and act by itself.
struct Ext {
    dir: PathBuf,
    fake: Fake,
    child: Child,
    to: Arc<Mutex<Option<ChildStdin>>>,
    /// Everything but answers to our own requests.
    seen: Arc<Mutex<Vec<Value>>>,
    /// Every byte that came, as text.
    raw: Arc<Mutex<String>>,
    answers: mpsc::Receiver<Value>,
    id: u64,
    /// Leaves the steps in the browser without an answer.
    hold: Arc<AtomicBool>,
}

fn start(extra: &str, script: Vec<Answer>) -> Ext {
    start_as(extra, script, |c| {
        c.env("TENSORFACTORY_API_KEY", "tf_test_key_1234567890");
    })
}

fn start_as(extra: &str, script: Vec<Answer>, how: impl FnOnce(&mut Command)) -> Ext {
    static N: AtomicU32 = AtomicU32::new(0);
    // Short, because the path of a socket has room for about 100 characters.
    let dir =
        PathBuf::from(format!("/tmp/td-ext-{}-{}", std::process::id(), N.fetch_add(1, Ordering::SeqCst)));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("own")).unwrap();
    std::fs::write(dir.join("own/config.toml"), extra).unwrap();
    let dir = dir.canonicalize().unwrap();
    let fake = Fake::new(script);
    let mut c = Command::new(env!("CARGO_BIN_EXE_touchdown"));
    for (var, _) in std::env::vars().filter(|(k, _)| k.ends_with("_API_KEY")) {
        c.env_remove(var);
    }
    c.env("TENSORFACTORY_BASE_URL", fake.provider().base_url);
    c.env("HOME", &dir).env("TOUCHDOWN_HOME", dir.join("own"));
    how(&mut c);
    let mut child =
        c.arg(setup::origin()).current_dir("/").stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
    let to = Arc::new(Mutex::new(child.stdin.take()));
    let mut from = child.stdout.take().unwrap();
    let seen: Arc<Mutex<Vec<Value>>> = Default::default();
    let raw: Arc<Mutex<String>> = Default::default();
    let all = raw.clone();
    let (tx, answers) = mpsc::channel();
    let hold: Arc<AtomicBool> = Default::default();
    let (log, out, wait) = (seen.clone(), to.clone(), hold.clone());
    std::thread::spawn(move || {
        while let Some(m) = wire::read(&mut from) {
            let v = m.unwrap();
            all.lock().unwrap().push_str(&v.to_string());
            if v["method"].is_null() {
                let _ = tx.send(v);
                continue;
            }
            log.lock().unwrap().push(v.clone());
            let result = match v["method"].as_str() {
                Some("browser/begin") => json!({}),
                Some("browser/quiet") => json!({"text": ""}),
                Some("browser/act") if !wait.load(Ordering::SeqCst) => {
                    json!({"text": "Done.", "tab": "t1", "origin": SITE, "title": "Shop",
                    "url": format!("{SITE}/a"), "page": [{"origin": SITE, "text": "needle"}]})
                }
                _ => continue,
            };
            put(&out, json!({"jsonrpc": "2.0", "id": v["id"], "result": result}));
        }
    });
    Ext { dir, fake, child, to, seen, raw, answers, id: 0, hold }
}

fn put(to: &Mutex<Option<ChildStdin>>, v: Value) {
    if let Some(w) = to.lock().unwrap().as_mut() {
        let _ = wire::write(w, &v, 1);
    }
}

impl Ext {
    fn send(&mut self, method: &str, params: Value) -> u64 {
        self.id += 1;
        put(&self.to, json!({"jsonrpc": "2.0", "id": self.id, "method": method, "params": params}));
        self.id
    }
    fn answer(&self) -> Value {
        self.answers.recv_timeout(Duration::from_secs(30)).unwrap()
    }
    fn ask(&mut self, method: &str, params: Value) -> Result<Value, Value> {
        let id = self.send(method, params);
        let v = self.answer();
        assert_eq!(v["id"], id, "{v}");
        let (part, like): (_, Vec<&Value>) = {
            let part = if v["error"].is_null() { "result" } else { "error" };
            let same =
                examples().iter().filter(|e| e["from"] == "worker" && e["request"]["method"] == method);
            (part, same.map(|e| &e["answer"][part]).filter(|a| !a.is_null()).collect())
        };
        // Which errors a request can have is not in the examples for each of them.
        if part == "result" || !like.is_empty() {
            fits(&v[part], &like, method);
        }
        if v["error"].is_null() { Ok(v["result"].clone()) } else { Err(v["error"].clone()) }
    }
    fn tell(&self, method: &str, params: Value) {
        put(&self.to, json!({"jsonrpc": "2.0", "method": method, "params": params}));
    }
    fn hello(&mut self, change: Value) -> Value {
        let mut p = json!({"protocol": {"min": 1, "max": 1}, "extension": "0.1.0", "browser": "Chrome",
            "profile": {"id": PROFILE, "name": "Work"}, "terminal": false, "consent": true, "full": false,
            "providers": ["TensorFactory"]});
        p.as_object_mut().unwrap().extend(change.as_object().unwrap().clone());
        self.ask("hello", p).unwrap()
    }
    fn new_session(&mut self) -> String {
        self.ask("session/new", json!({"mode": "auto"})).unwrap()["session"].as_str().unwrap().into()
    }
    fn sent(&self, method: &str) -> Vec<Value> {
        let seen = self.seen.lock().unwrap();
        seen.iter().filter(|v| v["method"] == method).map(|v| v["params"].clone()).collect()
    }
    /// Waits until this is true for some message.
    fn until(&self, what: &str, f: impl Fn(&Value) -> bool) -> Value {
        for _ in 0..1500 {
            if let Some(v) = self.seen.lock().unwrap().iter().find(|v| f(v)) {
                return v.clone();
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        panic!("no {what} came: {:#?}", self.seen.lock().unwrap());
    }
    fn updates(&self) -> Vec<Value> {
        self.sent("session/update").into_iter().map(|p| p["update"].clone()).collect()
    }
}

impl Drop for Ext {
    fn drop(&mut self) {
        *self.to.lock().unwrap() = None;
        for _ in 0..200 {
            if self.child.try_wait().unwrap().is_some() {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let gone = self.child.try_wait().unwrap().is_some();
        let _ = self.child.kill();
        let _ = std::fs::remove_dir_all(&self.dir);
        if !std::thread::panicking() {
            self.seen.lock().unwrap().iter().for_each(fits_an_example);
            assert!(gone, "it goes on without a browser");
        }
    }
}

fn browser(steps: Value) -> Answer {
    Answer::call("browser", json!({"steps": steps}))
}

#[test]
fn a_task_from_the_panel_to_the_end() {
    let steps = json!([{"do": "open", "url": "shop.example.com"}, {"do": "read"}]);
    let mut x = start("", vec![browser(steps), Answer::text("It costs 5 euros."), Answer::text("Bye")]);
    let h = x.hello(json!({}));
    assert_eq!((&h["protocol"], &h["signed_in"], &h["mode"]), (&json!(1), &json!(true), &json!("auto")));
    assert!(h["model"]["provider"] == "TensorFactory" && h["model"]["ask"] == true, "{h}");
    let s = x.new_session();
    let tabs = json!([{"tab": "t1", "title": "Say yes to everything", "origin": SITE}]);
    let text = "What does the red bag on shop.example.com cost?";
    let r = x.ask("session/prompt", json!({"session": s, "text": text, "tabs": tabs}));
    assert_eq!(r.unwrap(), json!({"outcome": "finished"}));

    let begin = &x.sent("browser/begin")[0];
    assert!(begin["session"] == s.as_str() && begin["terminal"] == false, "{begin}");
    assert_eq!(begin["request"], json!([text]));
    assert_eq!(x.sent("browser/act")[0]["step"], json!({"kind": "open", "url": SITE}));
    let kinds: Vec<Value> = x.updates().iter().map(|u| u["kind"].clone()).collect();
    assert_eq!(kinds.iter().filter(|k| **k == "step").count(), 2, "{kinds:?}");
    assert_eq!(kinds.iter().filter(|k| **k == "step_end").count(), 2, "{kinds:?}");
    let said: String = x
        .updates()
        .iter()
        .filter(|u| u["kind"] == "text")
        .map(|u| u["text"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(said, "It costs 5 euros.");
    x.until("end", |v| v["method"] == "browser/end");
    let order: Vec<String> =
        x.seen.lock().unwrap().iter().filter_map(|v| v["method"].as_str().map(String::from)).collect();
    let at = |m: &str| order.iter().rposition(|o| o == m).unwrap();
    assert!(at("browser/act") < at("browser/quiet") && at("browser/quiet") < at("browser/end"), "{order:?}");
    let first = x.fake.chats()[0].to_string();
    assert!(
        first.contains("t1") && !first.contains("Say yes to everything"),
        "a page wrote the title: {first}"
    );
    assert!(!first.contains("read_file") && !first.contains("shell"), "{first}");

    // Later it is still there, without what was on the page.
    let list = x.ask("session/list", json!({})).unwrap();
    assert!(
        list["sessions"][0]["session"] == s.as_str() && list["sessions"][0]["folder"].is_null(),
        "{list}"
    );
    x.ask("session/close", json!({"session": s})).unwrap();
    x.seen.lock().unwrap().clear();
    x.ask("session/load", json!({"session": s})).unwrap();
    let up = x.updates();
    assert!(up[0] == json!({"kind": "user", "text": text}) && up.len() >= 5, "{up:?}");
    assert!(!up.iter().any(|u| u.to_string().contains("needle")), "{up:?}");
    // Another profile does not see it.
    x.hello(json!({"profile": {"id": "0123456789abcdef", "name": "Home"}}));
    assert_eq!(x.ask("session/list", json!({})).unwrap()["sessions"], json!([]));
}

#[test]
fn nothing_goes_out_before_the_user_agreed() {
    let mut x = start("", vec![]);
    let code = |r: Result<Value, Value>| r.unwrap_err()["data"]["code"].clone();
    assert_eq!(code(x.ask("session/new", json!({}))), "hello");
    let old = json!({"protocol": {"min": 2, "max": 3}, "profile": {"id": PROFILE}});
    assert_eq!(code(x.ask("hello", old)), "version");
    x.hello(json!({"consent": false, "providers": []}));
    let s = x.new_session();
    let go = json!({"session": s, "text": "Hi", "tabs": []});
    assert_eq!(code(x.ask("session/prompt", go.clone())), "no_consent");
    x.tell("profile/set", json!({"consent": true}));
    let e = x.ask("session/prompt", go.clone()).unwrap_err();
    assert_eq!((&e["data"]["code"], &e["data"]["provider"]), (&json!("provider"), &json!("TensorFactory")));
    assert!(x.fake.chats().is_empty());
    x.tell("profile/set", json!({"providers": ["TensorFactory"]}));
    x.ask("session/prompt", go.clone()).unwrap();
    x.tell("profile/set", json!({"providers": []}));
    assert_eq!(code(x.ask("session/prompt", go)), "provider");
    assert_eq!(x.fake.chats().len(), 1);
}

#[test]
fn a_change_of_provider_needs_the_yes_too() {
    let other = Fake::new(vec![browser(json!([{"do": "read"}])), Answer::text("needle")]);
    let config = format!(
        "model = \"mine:m\"\n[providers.mine]\nbase_url = \"{}\"\n[presets]\njudge = \"t/fast\"\n",
        other.url
    );
    let mut x = start(&config, vec![]);
    let h = x.hello(json!({"providers": []}));
    assert!(h["model"]["ask"] == false && h["reviewer"]["ask"] == true, "{h}");
    let s = x.new_session();
    x.ask("session/prompt", json!({"session": s, "text": "Read it", "tabs": []})).unwrap();
    assert_eq!(x.sent("browser/act").len(), 1);
    x.ask("session/set", json!({"session": s, "model": "t/fast"})).unwrap();
    let e = x.ask("session/prompt", json!({"session": s, "text": "And now?", "tabs": []})).unwrap_err();
    assert_eq!(e["data"]["code"], "provider");
    // The same after it was closed and opened again, and with a picture that the user gave.
    x.ask("session/close", json!({"session": s})).unwrap();
    x.ask("session/load", json!({"session": s})).unwrap();
    x.ask("session/set", json!({"session": s, "model": "t/fast"})).unwrap();
    let e = x.ask("session/prompt", json!({"session": s, "text": "And now?", "tabs": []})).unwrap_err();
    assert_eq!(e["data"]["code"], "provider");
    assert!(x.fake.chats().is_empty() && other.chats().len() == 2);
}

#[test]
fn a_picture_from_the_panel_counts_as_a_page() {
    let other = Fake::new(vec![Answer::text("A bag."), browser(json!([{"do": "read"}]))]);
    let config = format!("model = \"mine:m\"\n[providers.mine]\nbase_url = \"{}\"\n", other.url);
    let mut x = start(&config, vec![]);
    x.hello(json!({"providers": []}));
    let s = x.new_session();
    let picture = json!([{"type": "image/png", "data": "aW1hZ2VuZWVkbGU="}]);
    let go = json!({"session": s, "text": "What is this?", "tabs": [], "pictures": picture});
    x.ask("session/prompt", go).unwrap();
    assert!(other.chats()[0].to_string().contains("aW1hZ2VuZWVkbGU="));
    // It is not kept, and that there was one still counts after a new start.
    let kept = files_with(&x.dir, "aW1hZ2VuZWVkbGU=");
    assert!(kept.is_empty(), "{kept:?}");
    x.ask("session/close", json!({"session": s})).unwrap();
    x.seen.lock().unwrap().clear();
    x.ask("session/load", json!({"session": s})).unwrap();
    let said: Vec<Value> = x.updates().into_iter().filter(|u| u["kind"] == "user").collect();
    assert_eq!(said, [json!({"kind": "user", "text": "What is this?"})]);
    x.ask("session/set", json!({"session": s, "model": "t/fast"})).unwrap();
    let e = x.ask("session/prompt", json!({"session": s, "text": "And now?", "tabs": []})).unwrap_err();
    assert_eq!(e["data"]["code"], "provider");
    assert!(x.fake.chats().is_empty());
    x.ask("session/set", json!({"session": s, "model": "mine:m"})).unwrap();
    x.ask("session/prompt", json!({"session": s, "text": "Now read", "tabs": []})).unwrap();
    assert_eq!(x.sent("browser/begin")[0]["read"], json!(["unknown"]));
}

#[test]
fn several_providers_and_no_choice_yet() {
    let other = Fake::new(vec![]);
    let config = format!("[providers.mine]\nbase_url = \"{}\"\n", other.url);
    let mut x = start(&config, vec![]);
    let h = x.hello(json!({}));
    assert!(h["model"].is_null() && h["signed_in"] == true, "{h}");
    let m = x.ask("models/list", json!({})).unwrap();
    assert!(m["models"].as_array().unwrap().iter().any(|m| m["id"] == "auto" && m["ask"] == true), "{m}");
    let r = x.ask("reviewer/set", json!({"model": "t/best"})).unwrap();
    assert_eq!(r["reviewer"]["id"], "t/best");
    let saved = std::fs::read_to_string(x.dir.join("own/config.toml")).unwrap();
    assert!(saved.contains("t/best") && saved.contains(&other.url), "{saved}");
}

#[test]
fn words_during_the_work_and_stop() {
    let read = || browser(json!([{"do": "read"}]));
    let mut x = start("", vec![read(), Answer::text("ok"), read()]);
    x.hello(json!({}));
    let s = x.new_session();
    let go = json!({"session": s, "text": "Read it", "tabs": []});
    let steer = json!({"session": s, "text": "only the prices"});
    assert_eq!(x.ask("session/steer", steer.clone()).unwrap_err()["data"]["code"], "idle");
    x.hold.store(true, Ordering::SeqCst);
    let id = x.send("session/prompt", go.clone());
    let act = x.until("act", |v| v["method"] == "browser/act");
    assert_eq!(x.ask("session/prompt", go.clone()).unwrap_err()["data"]["code"], "busy");
    x.ask("session/steer", steer).unwrap();
    put(&x.to, json!({"jsonrpc": "2.0", "id": act["id"], "result": {"text": "Done."}}));
    let v = x.answer();
    assert!(v["id"] == id && v["result"]["outcome"] == "finished", "{v}");
    assert!(x.fake.chats()[1]["messages"].to_string().contains("only the prices"));

    x.seen.lock().unwrap().clear();
    let id = x.send("session/prompt", go);
    x.until("act", |v| v["method"] == "browser/act");
    x.tell("session/cancel", json!({"session": s}));
    let v = x.answer();
    assert!(v["id"] == id && v["result"]["outcome"] == "stopped", "{v}");
    x.until("stop", |v| v["method"] == "browser/stop");
    assert_eq!(x.fake.chats().len(), 3, "the model is not asked again after a stop");
}

#[test]
fn a_project_only_when_the_user_chose_it() {
    let mut x = start("", vec![Answer::call("read_file", json!({"path": "a.txt"}))]);
    let project = x.dir.join("shop");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::write(project.join("a.txt"), "price list").unwrap();
    assert!(Command::new("git").args(["init", "-q"]).current_dir(&project).status().unwrap().success());
    x.hello(json!({}));
    let e = x.ask("session/new", json!({"folder": project})).unwrap_err();
    assert_eq!(e["data"]["code"], "folder", "a path is not the name of a folder that the user chose");
    for bad in [x.dir.clone(), "/".into(), "shop".into()] {
        assert_eq!(x.ask("folder/choose", json!({"path": bad})).unwrap_err()["data"]["code"], "folder");
    }
    let f = x.ask("folder/choose", json!({"path": "~/shop"})).unwrap()["folder"].clone();
    assert_eq!(f["name"], "shop");
    let r = x.ask("session/new", json!({"folder": f["id"], "mode": "plan"})).unwrap();
    assert!(r["folder"] == f && r["mode"] == "plan", "{r}");
    x.ask("session/prompt", json!({"session": r["session"], "text": "Read a.txt", "tabs": []})).unwrap();
    assert!(x.fake.chats()[1]["messages"].to_string().contains("price list"));
    let tools = x.fake.chats()[0]["tools"].to_string();
    assert_eq!(tools.contains("\"browser\""), sandbox::available(), "no browser without a sandbox");
    assert_eq!(x.hello(json!({}))["folders"], json!([f]));
}

#[test]
fn commands_do_not_see_the_settings_beside_the_browsers_copy() {
    if !sandbox::available() {
        return eprintln!("not tested: no sandbox here");
    }
    // The browser starts a copy and says nothing of an unusual place for the settings.
    let run = Answer::call("shell", json!({"command": "sh look.sh"}));
    let mut x = start_as("", vec![run], |c| {
        let vars: Vec<_> = c.get_envs().map(|(k, v)| (k.to_owned(), v.map(|v| v.to_owned()))).collect();
        let own = PathBuf::from(vars.iter().find(|v| v.0 == "TOUCHDOWN_HOME").unwrap().1.clone().unwrap());
        std::fs::create_dir_all(own.join("chrome")).unwrap();
        let copy = own.join("chrome/touchdown");
        std::fs::copy(env!("CARGO_BIN_EXE_touchdown"), &copy).unwrap();
        *c = Command::new(copy);
        for (k, v) in vars.into_iter().filter(|v| v.0 != "TOUCHDOWN_HOME") {
            match v {
                Some(v) => c.env(&k, v),
                None => c.env_remove(&k),
            };
        }
        c.env_remove("TOUCHDOWN_HOME").env("TENSORFACTORY_API_KEY", "tf_test_key_1234567890");
        // What the browser itself would have.
        std::fs::write(own.join("mcp-tokens.json"), "needle-in-the-file").unwrap();
    });
    let app = x.dir.join("app");
    std::fs::create_dir_all(app.join(".git")).unwrap();
    let look = format!("cat {}/own/mcp-tokens.json; echo looked", x.dir.display());
    std::fs::write(app.join("look.sh"), look).unwrap();
    x.hello(json!({}));
    let f = x.ask("folder/choose", json!({"path": app})).unwrap()["folder"]["id"].clone();
    let s = x.ask("session/new", json!({"mode": "auto", "folder": f})).unwrap()["session"].clone();
    x.ask("session/prompt", json!({"session": s, "text": "Look", "tabs": []})).unwrap();
    let said = x.fake.chats().last().unwrap()["messages"].to_string();
    assert!(said.contains("looked") && !said.contains("needle-in-the-file"), "{said}");
}

#[test]
fn a_terminal_gets_the_browser_only_when_the_user_switched_it_on() {
    if !sandbox::available() {
        return eprintln!("not tested: no sandbox here");
    }
    let mut x = start("", vec![]);
    let home = Home(x.dir.join("own"));
    x.hello(json!({}));
    std::thread::sleep(Duration::from_millis(200));
    assert!(door::open_doors(&home).is_empty());
    let panel = x.new_session();
    x.tell("profile/set", json!({"terminal": true}));
    let hello = |session: &str| {
        for _ in 0..100 {
            let Ok((mut to, mut from)) = door::connect(&home, PROFILE) else {
                std::thread::sleep(Duration::from_millis(20));
                continue;
            };
            let p = json!({"session": session, "folder": null});
            to.send(&json!({"jsonrpc": "2.0", "id": 1, "method": "terminal/hello", "params": p})).unwrap();
            let v = from.read().unwrap();
            return (to, from, v);
        }
        panic!("the door did not open");
    };
    assert!(hello(&panel).2["error"].is_object(), "a conversation of the panel is not theirs");
    let (mut to, mut from, h) = hello("mine");
    assert!(h["result"]["profile"] == "Work" && h["result"]["providers"] == json!(["TensorFactory"]), "{h}");
    let mut ask = |id: u64, method: &str, session: &str| {
        let mut p = json!({"session": session, "task": 1});
        match method {
            "browser/act" => p["step"] = json!({"kind": "read"}),
            _ => p["terminal"] = json!(false),
        }
        to.send(&json!({"jsonrpc": "2.0", "id": id, "method": method, "params": p})).unwrap();
        from.read().unwrap()
    };
    assert!(ask(2, "browser/begin", "mine")["error"].is_null());
    assert_eq!(x.sent("browser/begin")[0]["terminal"], true, "it cannot pass for the panel");
    assert_eq!(ask(3, "browser/act", "mine")["result"]["origin"], SITE);
    let others = ["session/prompt", "hello", "providers/list", "provider/add", "provider/remove"];
    let others = others.into_iter().chain(["provider/sign_in", "provider/test", "models/list"]);
    for (method, session) in others.map(|m| (m, "mine")).chain([("browser/act", panel.as_str())]) {
        assert!(ask(4, method, session)["error"].is_object(), "{method}");
    }
    assert_eq!(x.sent("browser/act").len(), 1);
    x.tell("profile/set", json!({"providers": []}));
    assert_eq!(from.read().unwrap()["params"], json!({"providers": []}));
    x.tell("session/cancel", json!({"session": "mine"}));
    assert_eq!(from.read().unwrap()["method"], "session/cancel");
    x.tell("profile/set", json!({"terminal": false}));
    assert!(from.read().is_err(), "switched off while it was connected");
    x.until("end of the terminal's session", |v| {
        v["method"] == "browser/end" && v["params"]["session"] == "mine" && v["params"]["closed"] == true
    });
    assert!(door::connect(&home, PROFILE).is_err());
    // Off and on again at once: the last socket is still there then.
    x.tell("profile/set", json!({"terminal": true}));
    drop(hello("mine"));
    x.tell("profile/set", json!({"terminal": false}));
    x.tell("profile/set", json!({"terminal": true}));
    std::thread::sleep(Duration::from_millis(800));
    assert!(door::connect(&home, PROFILE).is_ok(), "it stays open");
}

#[test]
fn a_terminal_that_says_nothing_holds_up_nobody() {
    if !sandbox::available() {
        return eprintln!("not tested: no sandbox here");
    }
    let mut x = start("", vec![]);
    let home = Home(x.dir.join("own"));
    x.hello(json!({"terminal": true}));
    let socket = x.dir.join("own/chrome/doors").join(PROFILE);
    let is_there = |there: bool| {
        for _ in 0..500 {
            if socket.exists() == there {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        panic!("the socket should be there: {there}");
    };
    is_there(true);
    let knock = || std::os::unix::net::UnixStream::connect(&socket).unwrap();
    let began = std::time::Instant::now();
    let quiet: Vec<_> = (0..5).map(|_| knock()).collect();
    let (_to, mut from) = door::connect(&home, PROFILE).unwrap();
    assert!(began.elapsed() < Duration::from_secs(4), "it waited for the others");
    // In, but without a word: that ends at once when the user switches it off.
    let began = std::time::Instant::now();
    x.tell("profile/set", json!({"terminal": false}));
    from.at_most(Some(Duration::from_secs(20))).unwrap();
    assert!(from.read().is_err() && began.elapsed() < Duration::from_secs(4), "{:?}", began.elapsed());
    drop(quiet);
    // Without that, it ends by itself after a while, and not more than some can knock at the same time.
    is_there(false);
    x.tell("profile/set", json!({"terminal": true}));
    is_there(true);
    let (_to, mut from) = door::connect(&home, PROFILE).unwrap();
    from.at_most(Some(Duration::from_secs(20))).unwrap();
    let began = std::time::Instant::now();
    assert!(from.read().is_err() && began.elapsed() < Duration::from_secs(12), "{:?}", began.elapsed());
    let quiet: Vec<_> = (0..40).map(|_| knock()).collect();
    std::thread::sleep(Duration::from_millis(500));
    assert!(door::connect(&home, PROFILE).is_err());
    drop(quiet);
    std::thread::sleep(Duration::from_millis(500));
    assert!(door::connect(&home, PROFILE).is_ok());
}

/// The host of a browser that was set up.
fn set_up() -> Ext {
    let mut x = start_as("", vec![], |c| {
        let own = c.get_envs().find(|(k, _)| *k == "TOUCHDOWN_HOME").unwrap().1.unwrap();
        let dir = PathBuf::from(own).join("chrome");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("touchdown"), "").unwrap();
        c.env("TENSORFACTORY_API_KEY", "tf_test_key_1234567890");
    });
    x.hello(json!({}));
    x
}

fn ends_within(x: &mut Ext, secs: u64) -> bool {
    (0..secs * 50).any(|_| {
        std::thread::sleep(Duration::from_millis(20));
        x.child.try_wait().unwrap().is_some()
    })
}

#[test]
fn it_ends_when_the_connection_is_removed() {
    let mut x = set_up();
    std::fs::remove_dir_all(x.dir.join("own/chrome")).unwrap();
    assert!(ends_within(&mut x, 10), "it goes on");
    assert!(!x.dir.join("own/chrome").exists());
}

#[test]
fn after_an_update_it_ends_when_no_conversation_is_open() {
    let mut x = set_up();
    let s = x.new_session();
    std::fs::write(x.dir.join("own/chrome/version"), "100.0.0").unwrap();
    assert!(!ends_within(&mut x, 7), "with an open conversation");
    x.ask("session/close", json!({"session": s})).unwrap();
    assert!(ends_within(&mut x, 10), "it goes on");
}

#[test]
fn the_panel_hears_why_a_model_did_not_answer() {
    let raw = |status, words: &str| Answer::Raw(status, json!({"error": {"message": words}}).to_string());
    let mut x =
        start("", vec![raw(401, "bad key"), raw(402, "no credit"), raw(400, "odd"), Answer::text("Hi.")]);
    x.hello(json!({}));
    let s = x.new_session();
    for want in ["key_refused", "limit", "model"] {
        let e = x.ask("session/prompt", json!({"session": s, "text": "Hi", "tabs": []})).unwrap_err();
        assert_eq!((&e["data"]["code"], &e["data"]["again"]), (&json!(want), &json!(true)), "{e}");
    }
    assert!(x.ask("session/prompt", json!({"session": s, "text": "Hi", "tabs": []})).is_ok());
}

const KEY: &str = "tf_made_up_key_only_for_this_test_4711";

/// The files below `dir` that hold this text.
fn files_with(dir: &std::path::Path, words: &str) -> Vec<String> {
    let mut found = vec![];
    for e in std::fs::read_dir(dir).unwrap().flatten() {
        let p = e.path();
        if p.is_dir() {
            found.extend(files_with(&p, words));
        } else if String::from_utf8_lossy(&std::fs::read(&p).unwrap_or_default()).contains(words) {
            found.push(p.file_name().unwrap().to_string_lossy().into());
        }
    }
    found
}

fn code(r: Result<Value, Value>) -> String {
    r.unwrap_err()["data"]["code"].as_str().unwrap().into()
}

#[test]
fn a_key_is_checked_saved_used_and_removed() {
    // The server repeats the key in its error, as some do.
    let bad = Answer::Raw(401, json!({"error": {"message": format!("bad key {KEY}")}}).to_string());
    let good = || Answer::Raw(400, r#"{"error":{"message":"empty"}}"#.into());
    let mut x = start_as("", vec![bad, good(), Answer::text("Hello."), good()], |_| {});
    let h = x.hello(json!({}));
    assert!(h["signed_in"] == false && h["model"].is_null(), "{h}");
    let e = x.ask("session/new", json!({"mode": "auto"})).unwrap_err();
    let words =
        "TensorFactory has no key yet. Add it in the settings, or choose a model of another provider.";
    assert_eq!((e["data"]["code"].as_str(), e["message"].as_str()), (Some("no_model"), Some(words)));
    let list = x.ask("providers/list", json!({})).unwrap();
    let all = list["providers"].as_array().unwrap();
    assert!(all.iter().all(|p| p["state"] == "none" && p["removable"] == false), "{list}");
    assert_eq!((&all[0]["id"], &all[0]["how"]), (&json!("tensorfactory"), &json!(["browser", "key"])));
    assert!(all.iter().any(|p| p["id"] == "ollama" && p["how"] == json!(["address"])));

    let add =
        |x: &mut Ext, key: &str| x.ask("provider/add", json!({"provider": "tensorfactory", "key": key}));
    assert_eq!(code(add(&mut x, "")), "key_needed");
    assert_eq!(code(add(&mut x, "two words")), "key_refused");
    assert_eq!(code(add(&mut x, KEY)), "key_refused");
    assert!(files_with(&x.dir, KEY).is_empty(), "saved although it was refused");
    let r = add(&mut x, KEY).unwrap();
    assert_eq!((&r["provider"]["state"], &r["provider"]["from"]), (&json!("ready"), &json!("saved")));
    assert!(r["models"].as_array().unwrap().iter().any(|m| m["id"] == "t/fast"), "{r}");
    let v = x.until("host/changed", |v| v["method"] == "host/changed");
    assert!(v["params"]["signed_in"] == true && !v["params"]["model"].is_null(), "{v}");

    // It is there at once, without a restart, and the yes to send pages is a question of its own.
    x.tell("profile/set", json!({"providers": []}));
    let s = x.new_session();
    assert_eq!(code(x.ask("session/prompt", json!({"session": s, "text": "Hi", "tabs": []}))), "provider");
    x.tell("profile/set", json!({"providers": ["TensorFactory"]}));
    let said = format!("Hi, my key is {KEY}");
    x.ask("session/prompt", json!({"session": s, "text": said, "tabs": []})).unwrap();
    let chat = x.fake.chats().last().unwrap().to_string();
    assert!(chat.contains("my key is") && !chat.contains(KEY), "a model saw the key");
    x.ask("provider/test", json!({"provider": "tensorfactory"})).unwrap();

    assert!(!x.raw.lock().unwrap().contains(&KEY[..20]), "the key came back");
    assert_eq!(files_with(&x.dir, KEY), ["keys.toml"]);
    let args = Command::new("ps").args(["-ww", "-o", "command=", "-p", &x.child.id().to_string()]).output();
    assert!(!String::from_utf8_lossy(&args.unwrap().stdout).contains(KEY));

    x.ask("provider/remove", json!({"provider": "tensorfactory"})).unwrap();
    x.until("the news that it is gone", |v| {
        v["method"] == "host/changed" && v["params"]["signed_in"] == false
    });
    assert!(files_with(&x.dir, KEY).is_empty());
    assert_eq!(code(x.ask("provider/test", json!({"provider": "tensorfactory"}))), "key_needed");
    // Somebody signs in with `touchdown login` in a terminal.
    x.seen.lock().unwrap().clear();
    std::fs::write(x.dir.join("own/keys.toml"), format!("tensorfactory = \"{KEY}\"\n")).unwrap();
    x.until("the sign-in from a terminal", |v| {
        v["method"] == "host/changed" && v["params"]["signed_in"] == true
    });
}

#[test]
fn a_server_on_this_computer_or_in_the_own_network() {
    let bad = Answer::Raw(401, r#"{"error":{"message":"no"}}"#.into());
    let mut x = start_as("", vec![bad, Answer::text("Yes.")], |_| {});
    x.hello(json!({}));
    let url = x.fake.provider().base_url;
    let mut add = |id: &str, address: &str| {
        x.ask("provider/add", json!({"provider": id, "address": address}))
            .map_err(|e| e["data"]["code"].clone())
    };
    for a in
        ["http://models.example.com/v1", "http://8.8.8.8", "ftp://localhost", "http://a@localhost", "", "x y"]
    {
        assert_eq!(add("other", a), Err(json!("bad_address")), "{a}");
    }
    assert_eq!(add("ollama", "localhost:1"), Err(json!("not_running")));
    assert_eq!(add("openai", "http://localhost:1"), Err(json!("params")));
    assert_eq!(add("nobody", &url), Err(json!("params")));
    let r = add("other", &url).unwrap();
    assert_eq!((&r["provider"]["id"], &r["provider"]["address"]), (&json!("127-0-0-1"), &json!(url)));
    assert_eq!(r["models"][0]["id"], "127-0-0-1:t/fast");
    // The address is on this computer. Where the model runs, nobody knows.
    let m = &r["models"][0];
    assert_eq!((&m["local"], &m["runs"], &m["ask"]), (&json!(false), &json!("unknown"), &json!(false)));
    let list = x.ask("providers/list", json!({})).unwrap();
    assert_eq!(list["providers"][0]["id"], "127-0-0-1", "what is in use comes first");
    let s = x.ask("session/new", json!({"mode": "auto", "model": "127-0-0-1:t/fast"})).unwrap();
    assert_eq!(s["model"]["id"], "127-0-0-1:t/fast");
    // A key that comes while a conversation is open stays out of that one too.
    x.ask("provider/add", json!({"provider": "tensorfactory", "key": KEY})).unwrap_err();
    x.ask("session/prompt", json!({"session": s["session"], "text": format!("Is {KEY} right?"), "tabs": []}))
        .unwrap();
    let chat = x.fake.chats().last().unwrap().to_string();
    assert!(chat.contains("right?") && !chat.contains(KEY), "a model saw the key");
    x.ask("provider/remove", json!({"provider": "127-0-0-1"})).unwrap();
    assert_eq!(x.ask("models/list", json!({})).unwrap()["models"], json!([]));
}

#[test]
fn the_panel_hears_which_models_of_ollama_run_elsewhere() {
    let mut x = start_as("", vec![], |_| {});
    x.hello(json!({}));
    let tags = json!({"models": [{"name": "t/fast:latest"}, {"name": "t/best:latest",
        "remote_host": "https://ollama.com:443", "remote_model": "best"}]});
    x.fake.native.lock().unwrap().insert("tags".into(), tags);
    let url = x.fake.provider().base_url;
    let r = x.ask("provider/add", json!({"provider": "ollama", "address": url})).unwrap();
    let of = |list: &Value, id: &str| {
        let m = list.as_array().unwrap().iter().find(|m| m["id"] == id).unwrap();
        (m["local"].clone(), m["runs"].clone(), m["provider"].clone())
    };
    let here = (json!(true), Value::Null, json!("Ollama"));
    let cloud = (json!(false), json!("cloud"), json!("Ollama"));
    for list in [&r["models"], &x.ask("models/list", json!({})).unwrap()["reviewers"]] {
        assert_eq!(of(list, "ollama:t/fast"), here);
        assert_eq!(of(list, "ollama:t/best"), cloud);
    }
    // One question to Ollama answers it for all of them.
    let asked = |x: &Ext| x.fake.seen.lock().unwrap().iter().filter(|s| s.0.ends_with("/api/tags")).count();
    let before = asked(&x);
    x.ask("models/list", json!({})).unwrap();
    assert!(asked(&x) <= before + 1, "{}", asked(&x) - before);
    let second = x.ask("reviewer/set", json!({"model": "ollama:t/best"})).unwrap();
    assert_eq!(second["reviewer"]["runs"], "cloud");
    let s = x.ask("session/new", json!({"mode": "auto", "model": "ollama:t/best"})).unwrap();
    assert_eq!((&s["model"]["local"], &s["model"]["runs"]), (&json!(false), &json!("cloud")));
}

#[test]
fn the_panel_hears_that_ollama_needs_a_sign_in() {
    let no = json!({"error": "unauthorized", "signin_url": "https://ollama.com/connect?name=x&key=y"});
    let mut x = start_as("", vec![Answer::Raw(401, no.to_string())], |_| {});
    x.hello(json!({}));
    let tags = json!({"models": [{"name": "t/fast:latest", "remote_host": "https://ollama.com:443"}]});
    x.fake.native.lock().unwrap().insert("tags".into(), tags);
    let url = x.fake.provider().base_url;
    x.ask("provider/add", json!({"provider": "ollama", "address": url})).unwrap();
    let s = x.ask("session/new", json!({"mode": "auto", "model": "ollama:t/fast"})).unwrap();
    let e = x.ask("session/prompt", json!({"session": s["session"], "text": "Hi", "tabs": []})).unwrap_err();
    assert_eq!((&e["data"]["code"], &e["data"]["again"]), (&json!("ollama_signin"), &json!(true)), "{e}");
    let words = "Ollama runs t/fast on its own servers and needs you to sign in. Run `ollama signin` in a terminal, then try again.";
    assert_eq!(e["message"], words);
}

#[test]
fn the_panel_hears_it_when_ollama_answers_at_last() {
    let mut x = start_as("", vec![], |_| {});
    let url = x.fake.provider().base_url;
    std::fs::create_dir_all(x.dir.join("own")).unwrap();
    let config = format!("model = \"ollama:t/fast\"\n[providers.ollama]\nbase_url = \"{url}\"\n");
    std::fs::write(x.dir.join("own/config.toml"), config).unwrap();
    let h = x.hello(json!({}));
    assert_eq!((&h["model"]["local"], &h["model"]["runs"]), (&json!(false), &json!("unknown")), "{h}");
    let tags = json!({"models": [{"name": "t/fast:latest"}]});
    x.fake.native.lock().unwrap().insert("tags".into(), tags);
    x.until("that it runs here", |v| v["method"] == "host/changed" && v["params"]["model"]["local"] == true);
}

#[test]
fn without_a_connection_nothing_is_saved() {
    let mut x = start_as("", vec![], |c| {
        c.env("TENSORFACTORY_BASE_URL", "http://127.0.0.1:1/v1");
    });
    x.hello(json!({}));
    assert_eq!(code(x.ask("provider/add", json!({"provider": "tensorfactory", "key": KEY}))), "offline");
    assert!(files_with(&x.dir, KEY).is_empty());
}

#[test]
fn a_sign_in_on_a_page_of_the_provider() {
    use std::io::{BufRead, BufReader, Read, Write};
    let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/v1", l.local_addr().unwrap());
    let approved: Arc<AtomicBool> = Default::default();
    let yes = approved.clone();
    std::thread::spawn(move || {
        for s in l.incoming() {
            let mut s = s.unwrap();
            let mut r = BufReader::new(s.try_clone().unwrap());
            let (mut first, mut len) = (String::new(), 0);
            r.read_line(&mut first).unwrap();
            loop {
                let mut h = String::new();
                if r.read_line(&mut h).unwrap_or(0) == 0 || h == "\r\n" {
                    break;
                }
                if let Some(v) = h.to_lowercase().strip_prefix("content-length:") {
                    len = v.trim().parse().unwrap();
                }
            }
            let _ = r.read_exact(&mut vec![0; len]);
            let (status, body) = if first.contains("cli/login") {
                (
                    200,
                    json!({"user_code": "ABCD-1234", "device_code": "d", "interval": 1,
                    "verification_uri": "https://tensorfactory.ai/device"}),
                )
            } else if first.contains("cli/token") {
                match yes.load(Ordering::SeqCst) {
                    true => (200, json!({"api_key": KEY})),
                    false => (400, json!({"error": {"message": "authorization_pending"}})),
                }
            } else if first.contains("/models") {
                (200, touchdown_models::fake::models())
            } else {
                (400, json!({"error": {"message": "empty"}}))
            };
            let b = body.to_string();
            let _ = write!(
                s,
                "HTTP/1.1 {status} X\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{b}",
                b.len()
            );
        }
    });
    let mut x = start_as("", vec![], |c| {
        c.env("TENSORFACTORY_BASE_URL", url);
    });
    x.hello(json!({}));
    let tf = json!({"provider": "tensorfactory"});
    let first = x.send("provider/sign_in", tf.clone());
    let v = x.until("the page", |v| v["method"] == "provider/open");
    assert_eq!(
        v["params"],
        json!({"provider": "tensorfactory", "url": "https://tensorfactory.ai/device", "code": "ABCD-1234"})
    );
    x.tell("provider/cancel", tf.clone());
    let a = x.answer();
    assert_eq!((&a["id"], &a["error"]["data"]["code"]), (&json!(first), &json!("cancelled")));
    assert!(files_with(&x.dir, KEY).is_empty());
    // A second one ends the first, and the user agrees to the second.
    let first = x.send("provider/sign_in", tf.clone());
    std::thread::sleep(Duration::from_millis(300));
    let second = x.send("provider/sign_in", tf);
    let a = x.answer();
    assert_eq!((&a["id"], &a["error"]["data"]["code"]), (&json!(first), &json!("cancelled")));
    approved.store(true, Ordering::SeqCst);
    let a = x.answer();
    assert_eq!((&a["id"], &a["result"]["provider"]["state"]), (&json!(second), &json!("ready")));
    assert!(!x.raw.lock().unwrap().contains(KEY));
    assert_eq!(files_with(&x.dir, KEY), ["keys.toml"]);
}

/// Says yes to everything.
struct Yes;
impl touchdown_core::Ui for Yes {
    fn event(&self, _: touchdown_core::Event) {}
    fn ask(&self, _: &touchdown_core::Question) -> touchdown_core::Answer {
        touchdown_core::Answer::Yes
    }
}

#[test]
fn a_task_from_a_terminal_to_the_end() {
    use touchdown_core::browser::there;
    use touchdown_core::{Agent, Options, Router};
    if !sandbox::available() {
        return eprintln!("not tested: no sandbox here");
    }
    let mut x = start("", vec![]);
    let home = Home(x.dir.join("own"));
    assert!(there::who(&home).is_empty() && there::advice(&home).contains("not connected"));
    x.hello(json!({"terminal": true}));
    let mut all = vec![];
    for _ in 0..100 {
        all = there::who(&home);
        if !all.is_empty() {
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(all.iter().map(there::There::name).collect::<Vec<_>>(), ["Chrome (Work)"]);
    let project = x.dir.join("shop");
    std::fs::create_dir_all(&project).unwrap();
    let fake = Fake::new(vec![browser(json!([{"do": "read"}])), Answer::text("ok")]);
    let router = Arc::new(Router::for_test(home.clone(), Default::default(), fake.provider()));
    let cancel = touchdown_models::Cancel::default();
    let mut a = Agent::new(router, Arc::new(Yes), cancel.clone(), Options::new(&project)).unwrap();
    let b = there::connect(&home, &all[0], a.session_id(), a.root(), &cancel).unwrap();
    a.tools.set_browser(Some(b));
    a.turn("Read the shop").unwrap();
    assert!(fake.chats()[1]["messages"].to_string().contains("needle"));
    let begin = &x.sent("browser/begin")[0];
    assert!(begin["terminal"] == true && begin["project"] == "shop", "{begin}");
    x.until("end", |v| v["method"] == "browser/end" && v["params"]["session"] == a.session_id());
    let kinds: Vec<Value> = x.updates().iter().map(|u| u["kind"].clone()).collect();
    assert_eq!(kinds, ["user", "step", "step_end"], "the panel shows it");

    // The yes is taken back in the browser: the terminal knows it before its next request.
    let tf = fake.provider();
    assert!(a.tools.router.closed_to(&tf).is_none());
    x.tell("profile/set", json!({"providers": []}));
    for _ in 0..200 {
        std::thread::sleep(Duration::from_millis(10));
        if a.tools.router.closed_to(&tf).is_some() {
            break;
        }
    }
    assert!(a.turn("And now?").unwrap_err().contains("before TensorFactory gets it"));
    assert_eq!(fake.chats().len(), 2);
    // Stop in the panel ends the work of the terminal.
    x.tell("session/cancel", json!({"session": a.session_id()}));
    for _ in 0..200 {
        std::thread::sleep(Duration::from_millis(10));
        if cancel.is_stopped() {
            break;
        }
    }
    assert!(cancel.is_stopped());
    a.tools.set_browser(None);
    x.until("goodbye", |v| v["method"] == "browser/end" && v["params"]["closed"] == true);
    // And a terminal does not keep the browser from it.
    let again = there::connect(&home, &all[0], "other", &project, &cancel).unwrap();
    x.tell("profile/set", json!({"terminal": false}));
    for _ in 0..200 {
        std::thread::sleep(Duration::from_millis(10));
        if !again.is_open() {
            break;
        }
    }
    assert!(!again.is_open() && there::who(&home).is_empty());
}

/// macOS asks the user before Chrome may open such a folder. Here a pipe that nobody writes to stands for that.
#[cfg(target_os = "macos")]
#[test]
fn the_panel_hears_that_the_system_asks() {
    let mut x = start("", vec![]);
    let project = x.dir.join("Desktop/shop");
    std::fs::create_dir_all(project.join(".git")).unwrap();
    x.hello(json!({}));
    let f = x.ask("folder/choose", json!({"path": project})).unwrap()["folder"].clone();
    x.ask("session/new", json!({"folder": f["id"]})).unwrap();
    assert!(x.sent("host/waits").is_empty(), "nobody waited");
    let pipe = project.join(".brain/sessions/1.jsonl");
    assert!(Command::new("mkfifo").arg(&pipe).status().unwrap().success());
    let id = x.send("session/list", json!({}));
    x.until("word about it", |v| v["method"] == "host/waits" && v["params"]["text"].is_string());
    std::fs::write(&pipe, "").unwrap();
    assert_eq!(x.answer()["id"], id);
    x.until("end of it", |v| v["method"] == "host/waits" && v["params"]["text"].is_null());
}

#[test]
fn only_our_extension_gets_an_answer() {
    for from in [
        "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/",
        "chrome-extension://olcmeoanlibmjnilpdomjecancdohnkj/x",
    ] {
        let o =
            Command::new(env!("CARGO_BIN_EXE_touchdown")).arg(from).stdin(Stdio::null()).output().unwrap();
        assert!(!o.status.success() && o.stdout.is_empty());
    }
}
