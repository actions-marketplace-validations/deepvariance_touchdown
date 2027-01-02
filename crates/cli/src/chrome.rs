//! The program that the browser starts for Touchdown's extension. It runs the conversations of the side panel
//! and lets terminals use the browser. See extension/chrome/protocol.md.

use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;
use touchdown_brain::Brain;
use touchdown_core::agent::can_go_on;
use touchdown_core::browser::Browser;
use touchdown_core::browser::door::{Door, FOLDER, Receiver, Sender};
use touchdown_core::browser::setup;
use touchdown_core::browser::wire::{self, Refusal, Wire};
use touchdown_core::router::{Agreed, Level};
use touchdown_core::session::Session;
use touchdown_core::tools::Tools;
use touchdown_core::ui::Inbox;
use touchdown_core::{
    Agent, Answer, Config, Event, Home, Mode, Options, Outcome, Question, Router, Ui, config, connect,
    sandbox,
};
use touchdown_models::media::base64;
use touchdown_models::{Cancel, ErrorKind, Image, Kind, Message};

mod providers;

const PROTOCOL: u64 = 1;
/// How many projects the panel offers.
const FOLDERS: usize = 8;
const LISTED: usize = 50;
/// How many terminals can show at the same time that they know the key.
const KNOCKING: usize = 16;
/// How long a terminal may take to say which conversation it is.
const HELLO: Duration = Duration::from_secs(5);

type Reply = Result<Value, Refusal>;

fn no(code: &str, message: impl Into<String>) -> Refusal {
    Refusal::new(code, message)
}

fn no_yes(provider: &str) -> Refusal {
    let mut e = no("provider", format!("Agree first to send pages to {provider}, or choose another model."));
    e.data = json!({"provider": provider});
    e
}

/// A browser profile, as its extension described itself.
#[derive(Clone, Default)]
struct Profile {
    id: String,
    name: String,
    browser: String,
    terminal: bool,
    consent: bool,
    full: bool,
}

/// A terminal that uses this browser.
struct Remote {
    wire: Arc<Wire>,
    out: Arc<Mutex<Sender>>,
    /// Its one conversation.
    session: String,
    cancel: Cancel,
}

/// A conversation of the panel.
struct Open {
    agent: Mutex<Agent>,
    tools: Arc<Tools>,
    router: Arc<Router>,
    inbox: Inbox,
    cancel: Cancel,
    busy: AtomicBool,
    choice: Mutex<String>,
    folder: Option<PathBuf>,
    browser: Option<Arc<Browser>>,
}

struct Host {
    wire: Arc<Wire>,
    home: Home,
    profile: Mutex<Profile>,
    /// The providers that may get pages of this profile.
    agreed: Agreed,
    open: Mutex<HashMap<String, Arc<Open>>>,
    remotes: Mutex<HashMap<String, Arc<Remote>>>,
    /// Counts up whenever the door for terminals opens or closes. Odd while it is open.
    door: AtomicU64,
    /// Lets terminals in while the door is open.
    doorman: Mutex<Option<std::thread::JoinHandle<()>>>,
    /// Terminals that are in but have not said yet which conversation they are.
    early: Mutex<Vec<Weak<Mutex<Sender>>>>,
    /// Whether commands run in a sandbox here.
    boxed: bool,
    /// The sign-in on a page that waits for the user.
    signing: Mutex<Option<(String, Cancel)>>,
    /// What the panel was last told about models.
    told: Mutex<Option<Value>>,
}

/// Runs until the browser closes the connection.
pub fn run() {
    // The browser does not know the user's shell, so our place says which settings are meant.
    let home = setup::home_of_copy().unwrap_or_else(Home::default_path);
    // Everything that asks for the settings has to find the same ones. The sandbox closes its commands off from
    // them, and a program that we start would otherwise make new ones in the usual place.
    // SAFETY: no other thread runs yet.
    unsafe { std::env::set_var("TOUCHDOWN_HOME", &home.0) };
    if let Some(p) = setup::path_of_shell(&home) {
        // SAFETY: no other thread runs yet. Without it, commands would not find node or cargo.
        unsafe { std::env::set_var("PATH", p) };
    }
    // Nothing else may write to stdout: every byte there is a message.
    serve(std::io::stdin(), std::io::stdout(), home, sandbox::available());
}

fn serve(mut input: impl Read, out: impl Write + Send + 'static, home: Home, boxed: bool) {
    let (out, parts) = (Mutex::new(out), AtomicU64::new(1));
    let wire =
        Wire::new(move |v| wire::write(&mut *out.lock().unwrap(), v, parts.fetch_add(1, Ordering::Relaxed)));
    let h = Arc::new(Host {
        wire: Arc::new(wire),
        home,
        profile: Default::default(),
        agreed: Default::default(),
        open: Default::default(),
        remotes: Default::default(),
        door: AtomicU64::new(0),
        doorman: Mutex::new(None),
        early: Default::default(),
        boxed,
        signing: Default::default(),
        told: Default::default(),
    });
    while let Some(m) = wire::read(&mut input) {
        // One broken message is no reason to end everything.
        if let Ok(v) = m {
            h.clone().message(v);
        }
    }
    // The browser is gone, and nothing goes on without it.
    h.wire.close();
    h.close_door();
    h.stop_sign_in(None);
    let all: Vec<_> = h.open.lock().unwrap().drain().collect();
    all.iter().for_each(|(_, o)| o.cancel.stop());
    // So that a conversation is saved to its end.
    let end = std::time::Instant::now() + Duration::from_secs(2);
    while all.iter().any(|(_, o)| o.busy.load(Ordering::SeqCst)) && std::time::Instant::now() < end {
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn text<'a>(p: &'a Value, k: &str) -> &'a str {
    p[k].as_str().unwrap_or("")
}

fn mode(name: &str) -> Result<Mode, Refusal> {
    match name {
        "auto" => Ok(Mode::Auto),
        "ask" => Ok(Mode::Ask),
        "plan" => Ok(Mode::Plan),
        m => Err(no("params", format!("there is no mode `{m}`"))),
    }
}

impl Host {
    fn message(self: Arc<Self>, v: Value) {
        if self.wire.answered(&v) {
            return;
        }
        let (method, id, p) = (text(&v, "method").to_string(), v["id"].clone(), v["params"].clone());
        let session = text(&p, "session").to_string();
        match method.as_str() {
            // In the order in which they come: an answer must not overtake its question.
            "browser/review" | "browser/asking" | "browser/asked" => self.to_session(&session, v),
            "profile/set" => self.profile_set(&p),
            "provider/cancel" => self.stop_sign_in(Some(text(&p, "provider"))),
            "session/cancel" => {
                if let Some(o) = self.open.lock().unwrap().get(&session) {
                    o.cancel.stop();
                } else if let Some(r) = self.remotes.lock().unwrap().get(&session) {
                    r.wire.notice("session/cancel", p);
                }
            }
            "session/prompt" => {
                // Done here and not on the new thread, so that a stop right behind it is not lost.
                let o = self.open.lock().unwrap().get(&session).cloned();
                let Some(o) = o else {
                    return self.wire.answer(&id, Err(no("session", "This conversation is not open.")));
                };
                if !self.profile.lock().unwrap().consent {
                    let why = no("no_consent", "Agree first to what Touchdown may read.");
                    return self.wire.answer(&id, Err(why));
                }
                let model = o.router.describe(&o.choice.lock().unwrap());
                if let Some(name) = self.lacks_yes(&model) {
                    return self.wire.answer(&id, Err(no_yes(&name)));
                }
                if o.busy.swap(true, Ordering::SeqCst) {
                    return self.wire.answer(&id, Err(no("busy", "Touchdown is still working on this.")));
                }
                o.cancel.reset();
                std::thread::spawn(move || {
                    let r = self.prompt(&o, &p);
                    o.busy.store(false, Ordering::SeqCst);
                    self.wire.answer(&id, r);
                });
            }
            _ if id.is_null() => {}
            // Reading must go on while they work.
            _ => drop(std::thread::spawn(move || {
                let over = Arc::new(AtomicBool::new(false));
                self.tell_what_it_waits_for(&method, &p, &over);
                let r = self.handle(&method, &p);
                over.store(true, Ordering::SeqCst);
                self.wire.answer(&id, r);
            })),
        }
    }

    /// The provider of this model, if it needs a yes that the user has not given.
    fn lacks_yes(&self, model: &Value) -> Option<String> {
        let name = text(model, "provider");
        let agreed = self.agreed.read().unwrap().iter().any(|n| n == name);
        (model["ask"] == true && !agreed).then(|| name.into())
    }

    /// The new list, from a click in the extension. Terminals that use this profile hear of it too.
    fn set_agreed(&self, list: &Value) {
        let all = list.as_array().into_iter().flatten().filter_map(|n| n.as_str().map(String::from));
        *self.agreed.write().unwrap() = all.collect();
        for r in self.remotes.lock().unwrap().values() {
            r.wire.notice("profile/set", json!({"providers": list}));
        }
    }

    fn to_session(&self, session: &str, v: Value) {
        let open = self.open.lock().unwrap().get(session).and_then(|o| o.browser.clone());
        if let Some(b) = open {
            return b.got(v);
        }
        let remote = self.remotes.lock().unwrap().get(session).cloned();
        let (id, method, p) = (v["id"].clone(), text(&v, "method").to_string(), v["params"].clone());
        match remote {
            Some(r) if id.is_null() => r.wire.notice(&method, p),
            Some(r) => {
                let wire = self.wire.clone();
                std::thread::spawn(move || {
                    wire.answer(&id, r.wire.request(&method, p, &r.cancel, None));
                });
            }
            None if id.is_null() => {}
            None => self.wire.answer(&id, Err(no("session", "This conversation is not open."))),
        }
    }

    fn handle(self: &Arc<Self>, method: &str, p: &Value) -> Reply {
        if method != "hello" && self.profile.lock().unwrap().id.is_empty() {
            return Err(no("hello", "`hello` comes first"));
        }
        match method {
            "hello" => self.hello(p),
            "session/new" => {
                let folder = match p["folder"].as_str() {
                    Some(id) => Some(self.folder(id)?),
                    None => None,
                };
                self.start(p, folder, None)
            }
            "session/list" => Ok(json!({"sessions": self.list()})),
            "session/load" => {
                let id = text(p, "session");
                if let Some(o) = self.open.lock().unwrap().get(id).cloned() {
                    self.replay(id, &o);
                    return Ok(self.about(id, &o));
                }
                let at = self.places().into_iter().find(|f| {
                    let brain = self.brain(f.as_deref());
                    brain.is_some_and(|b| Session::read(&b, id).is_ok())
                });
                let at = at.ok_or(no("session", "This conversation is not there any more."))?;
                let r = self.start(p, at, Some(id.into()))?;
                if let Some(o) = self.open.lock().unwrap().get(id).cloned() {
                    self.replay(id, &o);
                }
                Ok(r)
            }
            "session/close" => {
                if let Some(o) = self.open.lock().unwrap().remove(text(p, "session")) {
                    o.cancel.stop();
                    if let Some(b) = &o.browser {
                        b.end(true);
                    }
                }
                Ok(json!({}))
            }
            "session/steer" => {
                let o = self.opened(p)?;
                if !o.busy.load(Ordering::SeqCst) {
                    return Err(no("idle", "Nothing is running. Send it as a new message."));
                }
                o.inbox.lock().unwrap().push_back(text(p, "text").into());
                Ok(json!({}))
            }
            "session/set" => {
                let o = self.opened(p)?;
                if let Some(m) = p["mode"].as_str() {
                    let m = mode(m)?;
                    *o.tools.mode.write().unwrap() = m;
                    self.wire.notice("browser/mode", json!({"session": p["session"], "mode": m.name()}));
                }
                if let Some(m) = p["model"].as_str() {
                    self.set_model(&o, m)?;
                }
                let about = self.about(text(p, "session"), &o);
                Ok(json!({"mode": about["mode"], "model": about["model"]}))
            }
            "models/list" => {
                let r = self.router()?;
                Ok(json!({"models": models(&r, true), "reviewers": models(&r, false)}))
            }
            "reviewer/set" => self.set_reviewer(text(p, "model")),
            "folder/choose" => self.choose(p["path"].as_str()),
            "providers/list" | "provider/add" | "provider/test" | "provider/remove" | "provider/sign_in" => {
                self.set_up(method, p)
            }
            _ => Err(no("method", format!("`{method}` is not supported"))),
        }
    }

    /// macOS keeps some folders closed to a browser and what it starts, until the user answers a question of
    /// its own. Everything that touches such a folder stands still until then.
    fn tell_what_it_waits_for(self: &Arc<Self>, method: &str, p: &Value, over: &Arc<AtomicBool>) {
        let guarded = match method {
            "folder/choose" => p["path"].as_str().map(typed).into_iter().collect(),
            "session/new" => self.folder(text(p, "folder")).into_iter().collect(),
            "session/list" | "session/load" => self.folders(),
            _ => vec![],
        };
        if !cfg!(target_os = "macos") || !guarded.iter().any(|f| asks_first(f)) {
            return;
        }
        let (h, over) = (self.clone(), over.clone());
        std::thread::spawn(move || {
            let wait = |n: u64| {
                (0..n).all(|_| {
                    std::thread::sleep(Duration::from_millis(100));
                    !over.load(Ordering::SeqCst)
                })
            };
            if !wait(15) {
                return;
            }
            let say = |t: Value| h.wire.notice("host/waits", json!({"text": t}));
            say("macOS asks whether Chrome may open files in this folder. Look for its window and answer there.".into());
            while wait(1) && h.wire.is_open() {}
            say(Value::Null);
        });
    }

    fn opened(&self, p: &Value) -> Result<Arc<Open>, Refusal> {
        let found = self.open.lock().unwrap().get(text(p, "session")).cloned();
        found.ok_or_else(|| no("session", "This conversation is not open."))
    }

    /// The settings as they are now: a model can be added in a terminal while the browser is open. With
    /// settings that cannot be read, nothing works, because they may be stricter than the usual ones.
    fn router(&self) -> Result<Arc<Router>, Refusal> {
        let config = Config::load(&self.home).map_err(|e| no("settings", e))?;
        Ok(Arc::new(Router::new(self.home.clone(), config)))
    }

    // ---- the start --------------------------------------------------------------------------

    fn hello(self: &Arc<Self>, p: &Value) -> Reply {
        let (min, max) = (p["protocol"]["min"].as_u64(), p["protocol"]["max"].as_u64());
        let (min, max) = min.zip(max).ok_or(no("params", "`protocol` is missing"))?;
        if min > PROTOCOL || max < PROTOCOL {
            let mut e = no(
                "version",
                if min > PROTOCOL {
                    "This extension needs a newer Touchdown. Update Touchdown and start it once in a terminal."
                } else {
                    "This Touchdown needs a newer extension. Update it on the extensions page of your browser."
                },
            );
            e.data = json!({"min": PROTOCOL, "max": PROTOCOL});
            return Err(e);
        }
        let id = text(&p["profile"], "id");
        if !(8..=64).contains(&id.len()) || !id.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return Err(no("params", "`profile` needs an id of letters and digits"));
        }
        *self.profile.lock().unwrap() = Profile {
            id: id.into(),
            name: short(text(&p["profile"], "name"), 60),
            browser: short(text(p, "browser"), 30),
            terminal: p["terminal"] == true,
            consent: p["consent"] == true,
            full: p["full"] == true,
        };
        self.set_agreed(&p["providers"]);
        self.set_door();
        let r = self.router()?;
        let now = self.state(&r);
        if self.told.lock().unwrap().replace(now.clone()).is_none() {
            self.watch();
        }
        Ok(json!({"protocol": PROTOCOL, "touchdown": env!("CARGO_PKG_VERSION"),
            "signed_in": now["signed_in"], "model": now["model"], "reviewer": now["reviewer"], "mode": "auto",
            "folders": self.folders().iter().map(|f| about_folder(f)).collect::<Vec<_>>()}))
    }

    fn profile_set(self: &Arc<Self>, p: &Value) {
        {
            let mut me = self.profile.lock().unwrap();
            let set = |k: &str, v: &mut bool| *v = p[k].as_bool().unwrap_or(*v);
            set("terminal", &mut me.terminal);
            set("consent", &mut me.consent);
            set("full", &mut me.full);
            if let Some(n) = p["name"].as_str() {
                me.name = short(n, 60);
            }
        }
        if p["providers"].is_array() {
            self.set_agreed(&p["providers"]);
        }
        self.set_door();
    }

    // ---- terminals --------------------------------------------------------------------------

    fn close_door(&self) {
        self.door.fetch_add(1, Ordering::SeqCst);
        // Each one's own thread then says goodbye for it.
        for r in self.remotes.lock().unwrap().values() {
            r.cancel.stop();
            r.out.lock().unwrap().close();
        }
        for o in self.early.lock().unwrap().drain(..).filter_map(|o| o.upgrade()) {
            o.lock().unwrap().close();
        }
    }

    /// Opens or closes the way for terminals, as the user set it in the extension.
    fn set_door(self: &Arc<Self>) {
        let me = self.profile.lock().unwrap().clone();
        let mut doorman = self.doorman.lock().unwrap();
        let is_open = self.door.load(Ordering::SeqCst) % 2 == 1;
        // Without a sandbox, a command could read the key and use the browser past every question.
        let want = me.terminal && !me.id.is_empty() && self.boxed;
        if is_open && !want {
            self.close_door();
        }
        if is_open || !want {
            return;
        }
        // Until the last one is gone, within a tenth of a second, its socket is still in the way.
        if let Some(last) = doorman.take() {
            let _ = last.join();
        }
        let Ok(door) = Door::open(&self.home, &me.id) else { return };
        let turn = self.door.fetch_add(1, Ordering::SeqCst) + 1;
        let h = self.clone();
        *doorman = Some(std::thread::spawn(move || {
            let on = || h.door.load(Ordering::SeqCst) == turn && h.wire.is_open();
            let knocking = Arc::new(AtomicUsize::new(0));
            while let Some(r) = door.wait_while(on) {
                let Ok(k) = r else { continue };
                if knocking.fetch_add(1, Ordering::SeqCst) >= KNOCKING {
                    knocking.fetch_sub(1, Ordering::SeqCst);
                    continue;
                }
                let (h, knocking) = (h.clone(), knocking.clone());
                std::thread::spawn(move || {
                    let r = k.enter();
                    knocking.fetch_sub(1, Ordering::SeqCst);
                    if let Ok((out, from)) = r {
                        h.terminal(out, from, turn);
                    }
                });
            }
        }));
    }

    /// One terminal, until it leaves. It may use the browser for its own conversation and nothing else.
    fn terminal(self: &Arc<Self>, out: Sender, mut from: Receiver, turn: u64) {
        let out = Arc::new(Mutex::new(out));
        {
            let mut early = self.early.lock().unwrap();
            early.retain(|o| o.strong_count() > 0);
            early.push(Arc::downgrade(&out));
        }
        // Looked at after the note above, so that closing the door finds it here or there.
        let shut = || self.door.load(Ordering::SeqCst) != turn;
        if shut() || from.at_most(Some(HELLO)).is_err() {
            return;
        }
        let to = out.clone();
        let wire = Arc::new(Wire::new(move |v| to.lock().unwrap().send(v)));
        let Ok(first) = from.read() else { return };
        // On a Mac this fails when the other end is gone already.
        let _ = from.at_most(None);
        if first["method"] == "terminal/who" {
            let me = self.profile.lock().unwrap().clone();
            return wire.answer(&first["id"], Ok(json!({"browser": me.browser, "profile": me.name})));
        }
        let (session, folder) = (text(&first["params"], "session").to_string(), &first["params"]["folder"]);
        let taken = self.open.lock().unwrap().contains_key(&session)
            || self.remotes.lock().unwrap().contains_key(&session);
        if first["method"] != "terminal/hello" || session.is_empty() || taken {
            wire.answer(&first["id"], Err(no("session", "This conversation uses the browser already.")));
            return;
        }
        if let Some(f) = folder.as_str() {
            self.remember(Path::new(f));
        }
        let me = self.profile.lock().unwrap().clone();
        let r = Remote { wire: wire.clone(), out, session: session.clone(), cancel: Cancel::default() };
        let r = Arc::new(r);
        self.remotes.lock().unwrap().insert(session.clone(), r.clone());
        if shut() {
            self.remotes.lock().unwrap().remove(&session);
            return;
        }
        wire.answer(
            &first["id"],
            Ok(json!({"browser": me.browser, "profile": me.name, "full": me.full, "consent": me.consent,
                "providers": *self.agreed.read().unwrap(), "touchdown": env!("CARGO_PKG_VERSION")})),
        );
        while let Ok(v) = from.read() {
            if !wire.answered(&v) {
                self.terminal_says(&r, v);
            }
        }
        r.cancel.stop();
        wire.close();
        if self.remotes.lock().unwrap().remove(&session).is_some() {
            self.wire.notice("browser/stop", json!({"session": session}));
            self.wire.notice("browser/end", json!({"session": session, "task": 0, "closed": true}));
        }
    }

    fn terminal_says(&self, r: &Arc<Remote>, v: Value) {
        const NOTICES: &[&str] = &[
            "browser/mode",
            "browser/end",
            "browser/alive",
            "browser/stop",
            "browser/answer",
            "session/update",
        ];
        let (method, id, mut p) = (text(&v, "method").to_string(), v["id"].clone(), v["params"].clone());
        // It says nothing about a conversation, so it needs no check.
        let own = p["session"] == r.session.as_str() || method == "browser/alive";
        if !own || !p.is_object() {
            return r.wire.answer(&id, Err(no("session", "This is not your conversation.")));
        }
        if id.is_null() {
            if NOTICES.contains(&method.as_str()) {
                self.wire.notice(&method, p);
            }
            return;
        }
        if !matches!(method.as_str(), "browser/begin" | "browser/act" | "browser/quiet") {
            return r.wire.answer(&id, Err(no("method", format!("`{method}` is not supported"))));
        }
        if method == "browser/begin" {
            p["terminal"] = true.into();
        }
        let (r, wire) = (r.clone(), self.wire.clone());
        std::thread::spawn(move || {
            let a = wire.request(&method, p, &r.cancel, None);
            r.wire.answer(&id, a);
        });
    }

    // ---- folders ----------------------------------------------------------------------------

    fn folders(&self) -> Vec<PathBuf> {
        let file = std::fs::read_to_string(self.home.path(FOLDER).join("folders.json")).unwrap_or_default();
        let all: Vec<PathBuf> = serde_json::from_str(&file).unwrap_or_default();
        // Not looked at here: in a folder that macOS guards, that alone could wait for the user.
        all
    }

    fn folder(&self, id: &str) -> Result<PathBuf, Refusal> {
        let all = self.folders();
        let found = all.into_iter().find(|f| folder_id(f) == id);
        found.ok_or_else(|| no("folder", "This folder is not there any more. Choose it again."))
    }

    /// Puts it first in the list of recent projects.
    fn remember(&self, f: &Path) {
        let Ok(root) = config::project_root(f) else { return };
        let mut all = self.folders();
        all.retain(|x| *x != root);
        all.insert(0, root);
        all.truncate(FOLDERS);
        let _ = std::fs::create_dir_all(self.home.path(FOLDER));
        let _ = self.home.write_private(&format!("{FOLDER}/folders.json"), &json!(all).to_string());
    }

    fn choose(self: &Arc<Self>, path: Option<&str>) -> Reply {
        let over = Arc::new(AtomicBool::new(false));
        let chosen = match path {
            Some(p) => typed(p),
            None => match dialog()? {
                Some(p) => {
                    self.tell_what_it_waits_for("folder/choose", &json!({"path": p}), &over);
                    p
                }
                None => return Ok(json!({"folder": null})),
            },
        };
        if !chosen.is_absolute() {
            return Err(no("folder", "Type the whole address of the folder, such as ~/projects/shop."));
        }
        let root = config::project_root(&chosen);
        over.store(true, Ordering::SeqCst);
        let root = root.map_err(|e| {
            no(
                "folder",
                if chosen.is_dir() { "Choose a project folder, not your home folder.".into() } else { e },
            )
        })?;
        self.remember(&root);
        Ok(json!({"folder": about_folder(&root)}))
    }

    /// Where conversations without a project are kept. One profile does not see those of another, and the
    /// yes to a provider belongs to a profile as well.
    fn talks(&self) -> PathBuf {
        self.home.path(FOLDER).join("talks").join(&self.profile.lock().unwrap().id)
    }

    fn places(&self) -> Vec<Option<PathBuf>> {
        std::iter::once(None).chain(self.folders().into_iter().map(Some)).collect()
    }

    fn brain(&self, folder: Option<&Path>) -> Option<PathBuf> {
        let talks = self.talks();
        let root = folder.unwrap_or(&talks);
        // Opening one would make the folder.
        root.join(".brain").is_dir().then_some(())?;
        Some(Brain::open(root, &self.home.0).ok()?.dir().to_path_buf())
    }

    // ---- conversations ----------------------------------------------------------------------

    fn list(&self) -> Vec<Value> {
        let mut all = vec![];
        for f in self.places() {
            let Some(brain) = self.brain(f.as_deref()) else { continue };
            for s in Session::list(&brain).into_iter().take(LISTED) {
                all.push((
                    s.time,
                    json!({"session": s.id, "title": s.title, "time": s.time,
                    "folder": f.as_ref().map(|f| about_folder(f))}),
                ));
            }
        }
        all.sort_by_key(|a| std::cmp::Reverse(a.0));
        all.into_iter().take(LISTED).map(|a| a.1).collect()
    }

    fn start(self: &Arc<Self>, p: &Value, folder: Option<PathBuf>, resume: Option<String>) -> Reply {
        let router = self.router()?;
        let choice = p["model"].as_str().map(String::from);
        if let Some(m) = &choice {
            router.config.write().unwrap().model = m.clone();
        }
        let model = router.config.read().unwrap().model.clone();
        if let Err(e) = router.target(&model, Level::Balanced) {
            return Err(no("no_model", for_panel(&e)));
        }
        let cancel = Cancel::default();
        let ui = Arc::new(Panel {
            wire: self.wire.clone(),
            session: Default::default(),
            cancel: cancel.clone(),
            early: Default::default(),
            alone: Default::default(),
        });
        let mut o = Options::new(folder.clone().unwrap_or_else(|| self.talks()));
        o.mode = mode(p["mode"].as_str().unwrap_or("auto"))?;
        o.bare = folder.is_none();
        o.model = choice.is_some();
        o.resume = resume;
        o.sandbox = self.boxed;
        if let Some(f) = &folder {
            touchdown_tui::trust(&self.home, f, &*ui).map_err(|e| no("folder", e))?;
            self.remember(f);
        } else {
            std::fs::create_dir_all(self.talks()).map_err(|e| no("failed", e.to_string()))?;
        }
        let agent = Agent::new(router.clone(), ui.clone(), cancel.clone(), o).map_err(|e| no("failed", e))?;
        let id = agent.session_id().to_string();
        // Commands without a sandbox could reach the browser past every question.
        let browser = (folder.is_none() || self.boxed)
            .then(|| Arc::new(Browser::new(self.wire.clone(), &id, false, self.agreed.clone())));
        agent.tools.set_browser(browser.clone());
        let open = Arc::new(Open {
            tools: agent.tools.clone(),
            choice: Mutex::new(agent.choice.clone()),
            inbox: agent.inbox.clone(),
            agent: Mutex::new(agent),
            router,
            cancel,
            busy: AtomicBool::new(false),
            folder,
            browser,
        });
        self.open.lock().unwrap().insert(id.clone(), open.clone());
        ui.ready(&id);
        if open.browser.is_none() {
            ui.event(Event::Notice(format!(
                "Commands cannot run in a sandbox here, so this conversation has the project but not the browser. {}",
                sandbox::advice()
            )));
        }
        Ok(self.about(&id, &open))
    }

    fn about(&self, id: &str, o: &Open) -> Value {
        json!({"session": id, "mode": o.tools.mode.read().unwrap().name(),
            "model": o.router.describe(&o.choice.lock().unwrap()),
            "folder": o.folder.as_ref().map(|f| about_folder(f))})
    }

    fn set_model(&self, o: &Open, m: &str) -> Result<(), Refusal> {
        if o.busy.load(Ordering::SeqCst) {
            return Err(no("busy", "The model can be changed when this work is done."));
        }
        let mut a = o.agent.lock().unwrap();
        let old = std::mem::replace(&mut a.choice, m.into());
        if let Err(e) = a.target() {
            a.choice = old;
            return Err(no("params", for_panel(&e)));
        }
        *o.choice.lock().unwrap() = m.into();
        Ok(())
    }

    fn set_reviewer(&self, m: &str) -> Reply {
        let r = self.router()?;
        r.target(m, Level::Fast).map_err(|e| no("params", for_panel(&e)))?;
        // The file as it is now, so that nothing else in it is lost.
        let mut c = Config::load(&self.home).map_err(|e| no("failed", e))?;
        c.presets.judge = m.into();
        c.save(&self.home).map_err(|e| no("failed", e))?;
        for o in self.open.lock().unwrap().values() {
            o.router.config.write().unwrap().presets.judge = m.into();
        }
        Ok(json!({"reviewer": r.describe(m)}))
    }

    /// Sends a conversation again, as if it happened now.
    fn replay(&self, id: &str, o: &Open) {
        // While it works, the agent is not free, and the panel gets the rest as it comes.
        let Ok(a) = o.agent.try_lock() else { return };
        let up = |u: Value| self.wire.notice("session/update", json!({"session": id, "update": u}));
        let brain = self.brain(o.folder.as_deref()).unwrap_or_default();
        let mut words = Session::points(&brain, id).into_iter().map(|p| p.text).peekable();
        let mut n = 0;
        for m in a.history() {
            match m {
                // What Touchdown added to a message is not what the user wrote.
                Message::User { text: t, .. } => {
                    if let Some(w) = words.next_if(|w| t.starts_with(w.as_str())) {
                        up(json!({"kind": "user", "text": w}));
                    }
                }
                Message::Assistant { text: t, calls, .. } => {
                    if !t.is_empty() {
                        up(json!({"kind": "text", "text": t}));
                        up(json!({"kind": "text_end"}));
                    }
                    for c in calls {
                        n += 1;
                        let args: Value = serde_json::from_str(&c.arguments).unwrap_or_default();
                        let title = o.tools.title(&c.name, &args);
                        up(json!({"kind": "step", "step": n, "title": title, "name": c.name}));
                        up(json!({"kind": "step_end", "step": n, "title": title, "ok": true, "summary": ""}));
                    }
                }
                Message::Tool { .. } => {}
            }
        }
    }

    fn prompt(&self, o: &Open, p: &Value) -> Reply {
        let words = text(p, "text").trim();
        if words.is_empty() {
            return Err(no("params", "The message is empty."));
        }
        let mut extra = String::new();
        let tabs: Vec<String> = (p["tabs"].as_array().into_iter().flatten())
            // The title was written by the page, so it is not given on as if the user had said it.
            .filter_map(|t| {
                Some(format!("{} ({})", short(t["tab"].as_str()?, 20), short(text(t, "origin"), 200)))
            })
            .collect();
        if !tabs.is_empty() {
            extra =
                format!("\n\n(Note from Touchdown: the user gave you these open tabs: {}.)", tabs.join(", "));
        }
        let pictures = p["pictures"].as_array().into_iter().flatten().take(8).filter_map(|i| {
            let kind = text(i, "type");
            let ok = ["image/png", "image/jpeg", "image/webp", "image/gif"].contains(&kind);
            ok.then(|| Image { mime: kind.into(), base64: text(i, "data").into() })
        });
        let mut a = o.agent.lock().unwrap();
        (a.attached, a.shown) = ((extra, vec![]), pictures.collect());
        if !a.shown.is_empty() {
            // Mostly pictures of pages, so they count as such.
            o.router.holds_pages(Some(&self.agreed));
        }
        let mut r = a.turn(words);
        // Written in the last moment, when the agent did not read any more.
        loop {
            let late: Vec<String> = o.inbox.lock().unwrap().drain(..).collect();
            if late.is_empty() || !matches!(r, Ok(x) if x != Outcome::Stopped) {
                break;
            }
            r = a.turn(&late.join("\n"));
        }
        let outcome = match r {
            Ok(Outcome::Passed) => "passed",
            Ok(Outcome::Finished) => "finished",
            Ok(Outcome::Builds) => "builds",
            Ok(Outcome::Failing) => "failing",
            Ok(Outcome::Stopped) => "stopped",
            Err(_) if o.cancel.is_stopped() => "stopped",
            Err(e) => {
                let closed = a.target().ok().and_then(|t| o.router.closed_to(&t.provider));
                if let Some(name) = closed {
                    return Err(no_yes(name));
                }
                let here = a.target().is_ok_and(|t| connect::is_local(&t.provider.base_url));
                let code = a.failure.as_ref().map_or("model", |f| reason(f, here));
                let mut why = no(code, for_panel(&e));
                why.data = json!({"again": can_go_on(&e)});
                if let Some(wait) = a.failure.as_ref().and_then(|f| f.retry_after) {
                    why.data["wait"] = wait.into();
                }
                return Err(why);
            }
        };
        Ok(json!({"outcome": outcome}))
    }
}

/// The panel has its own words, and a fitting button, for each of these. `here`: a server on this computer.
fn reason(e: &touchdown_models::Error, here: bool) -> &'static str {
    match e.kind {
        ErrorKind::Network if here => "not_running",
        ErrorKind::Network => "offline",
        ErrorKind::Auth if e.code == "ollama_signin" => "ollama_signin",
        ErrorKind::Auth => "key_refused",
        ErrorKind::Credit => "limit",
        ErrorKind::Busy if e.status == 429 => "limit",
        ErrorKind::Busy => "busy",
        ErrorKind::TooLong => "too_long",
        _ => "model",
    }
}

/// Messages of the app name a command of the terminal. In the panel a model is added without one.
fn for_panel(e: &str) -> String {
    let Some((before, rest)) = e.split_once("Run `touchdown login") else { return e.into() };
    format!("{before}Add it in the settings{}", rest.split_once('`').map_or(".", |r| r.1))
}

fn typed(p: &str) -> PathBuf {
    p.strip_prefix("~/").map_or(p.into(), |rest| config::user_home().join(rest))
}

/// Whether macOS asks before a program opens this folder.
fn asks_first(f: &Path) -> bool {
    let home = config::user_home();
    ["Desktop", "Documents", "Downloads"].iter().any(|d| f.starts_with(home.join(d)))
}

fn short(t: &str, max: usize) -> String {
    let t = t.split_whitespace().collect::<Vec<_>>().join(" ");
    t.chars().filter(|c| !c.is_control()).take(max).collect()
}

fn folder_id(f: &Path) -> String {
    touchdown_core::trust::fingerprint_text(&f.to_string_lossy()).chars().take(16).collect()
}

fn about_folder(f: &Path) -> Value {
    json!({"id": folder_id(f), "name": f.file_name().unwrap_or_default().to_string_lossy(), "path": f})
}

/// The system's own dialog for a folder. `None` if the user closed it.
fn dialog() -> Result<Option<PathBuf>, Refusal> {
    const ASK: &str = "Which project should Touchdown work in?";
    let tries: &[(&str, Vec<String>)] = if cfg!(target_os = "macos") {
        &[(
            "/usr/bin/osascript",
            vec!["-e".into(), format!("POSIX path of (choose folder with prompt \"{ASK}\")")],
        )]
    } else {
        &[
            ("zenity", vec!["--file-selection".into(), "--directory".into(), format!("--title={ASK}")]),
            ("kdialog", vec!["--title".into(), ASK.into(), "--getexistingdirectory".into()]),
        ]
    };
    for (program, args) in tries {
        let Ok(o) = Command::new(program).args(args).output() else { continue };
        let path = String::from_utf8_lossy(&o.stdout).trim().to_string();
        return Ok(Some(path).filter(|p| o.status.success() && !p.is_empty()).map(PathBuf::from));
    }
    Err(no("no_dialog", "There is no folder dialog on this computer."))
}

/// The models that can be used now. `presets` are Touchdown's own choices, which change with the task.
fn models(r: &Router, presets: bool) -> Vec<Value> {
    let mut all: Vec<String> = vec![];
    if r.tensorfactory().key.is_some() {
        if presets {
            all.extend(["auto", "fast", "balanced", "best"].map(String::from));
        }
        if let Ok(c) = r.catalog() {
            all.extend(c.of(Kind::Language).filter(|m| m.available && m.tools).map(|m| m.id.clone()));
        }
    }
    for id in r.connected() {
        let more = r.other_catalog(&id).map(|c| c.models).unwrap_or_default();
        all.extend(more.into_iter().map(|m| format!("{id}:{}", m.id)));
    }
    let now = r.config.read().unwrap().model.clone();
    if presets && !all.contains(&now) && r.target(&now, Level::Balanced).is_ok() {
        all.insert(0, now);
    }
    all.iter().map(|m| r.describe(m)).collect()
}

/// The panel, seen from the agent.
struct Panel {
    wire: Arc<Wire>,
    session: Mutex<String>,
    cancel: Cancel,
    /// Said before the conversation had a name.
    early: Mutex<Vec<Value>>,
    /// Calls of the browser tool that showed no step of their own yet.
    alone: Mutex<HashMap<u64, bool>>,
}

impl Panel {
    fn up(&self, update: Value) {
        let session = self.session.lock().unwrap().clone();
        if session.is_empty() {
            return self.early.lock().unwrap().push(update);
        }
        self.wire.notice("session/update", json!({"session": session, "update": update}));
    }

    fn ready(&self, id: &str) {
        *self.session.lock().unwrap() = id.into();
        let early = std::mem::take(&mut *self.early.lock().unwrap());
        early.into_iter().for_each(|u| self.up(u));
    }

    fn step(&self, n: u64, title: &str, name: &str, end: Option<(bool, &str)>) {
        self.up(match end {
            None => json!({"kind": "step", "step": n, "title": title, "name": name}),
            Some((ok, summary)) => {
                json!({"kind": "step_end", "step": n, "title": title, "ok": ok, "summary": summary})
            }
        });
    }
}

impl Ui for Panel {
    fn event(&self, e: Event) {
        // Steps in the browser have numbers of their own, `id << 8` and up.
        match e {
            Event::Text(t) => self.up(json!({"kind": "text", "text": t})),
            Event::TextEnd => self.up(json!({"kind": "text_end"})),
            Event::Thinking => self.up(json!({"kind": "thinking"})),
            Event::ToolStart { id, title, name, .. } => {
                if name == "browser" {
                    self.alone.lock().unwrap().insert(id, true);
                } else {
                    self.step(id << 8, &title, &name, None);
                }
            }
            Event::Part { id, at, title, ok, why } => {
                if let Some(a) = self.alone.lock().unwrap().get_mut(&id) {
                    *a = false;
                }
                self.step(at, &title, "browser", ok.map(|ok| (ok, why.as_str())));
            }
            Event::ToolEnd { id, title, ok, summary, .. } => {
                match self.alone.lock().unwrap().remove(&id) {
                    None => self.step(id << 8, &title, "", Some((ok, &summary))),
                    // It failed before its first step.
                    Some(true) if !ok => {
                        self.step(id << 8, &title, "browser", None);
                        self.step(id << 8, &title, "browser", Some((ok, &summary)));
                    }
                    _ => {}
                }
            }
            Event::Picture { id, bytes } => {
                let kind = touchdown_models::media::sniff(&bytes).map_or("image/png", |s| s.1);
                if kind.starts_with("image/") {
                    self.up(
                        json!({"kind": "picture", "step": id << 8, "type": kind, "data": base64(&bytes)}),
                    );
                }
            }
            Event::Retry(why) => self.up(json!({"kind": "retry", "text": why})),
            Event::Notice(n) => self.up(json!({"kind": "notice", "text": n})),
            Event::Status(s) => {
                let mut u = json!({"kind": "status", "used": s.context_used, "size": s.context_size});
                if s.price_known && !s.plan {
                    u["cost"] = s.spent.into();
                }
                self.up(u);
            }
            _ => {}
        }
    }

    fn ask(&self, q: &Question) -> Answer {
        let session = self.session.lock().unwrap().clone();
        let p = json!({"session": session, "title": q.title, "detail": q.detail, "reason": q.reason,
            "can_always": q.can_always});
        let c = self.wire.ask("session/ask", p);
        let r = loop {
            if let Some(r) = c.look(Duration::from_millis(50)) {
                break r;
            }
            if self.cancel.is_stopped() {
                self.wire.forget(&c);
                self.wire.notice("session/unask", json!({"id": c.id}));
                return Answer::No(None);
            }
        };
        let r = r.unwrap_or_default();
        match r["answer"].as_str() {
            Some("yes") => Answer::Yes,
            Some("always") if q.can_always => Answer::Always,
            _ => Answer::No(r["words"].as_str().map(String::from)),
        }
    }
}
