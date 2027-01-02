//! The user's own browser, through Touchdown's extension. What both sides say to each other is written down
//! in extension/chrome/protocol.md.
//!
//! The extension decides about sites, fields, payments and Stop, because only it sees the page. This side
//! decides about files, about what the model may ask for, and about what is kept.

pub mod door;
pub mod log;
pub mod setup;
pub mod there;
pub mod wire;

pub(crate) use door::folder;

use crate::router::Agreed;
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use touchdown_models::Cancel;
use wire::{Refusal, Wire};

/// How often the extension hears that somebody is still there. It stops everything after five seconds.
const ALIVE: Duration = Duration::from_secs(2);
/// A step that takes longer than this, without a question to the user, will not end any more.
const SLOW: Duration = Duration::from_secs(90);
/// The same for the wait until a page is quiet. The extension takes about two seconds at most.
const SLOW_QUIET: Duration = Duration::from_secs(10);

/// One conversation's way to a browser.
pub struct Browser {
    wire: Arc<Wire>,
    pub session: String,
    /// The conversation is in a terminal and not in the panel.
    terminal: bool,
    /// The providers that may get pages of this profile.
    pub agreed: Agreed,
    /// Ends the connection of a terminal.
    hang_up: Option<Box<dyn Fn() + Send + Sync>>,
    /// What the extension asks while a step waits: requests to answer, and notes about questions.
    came: Mutex<VecDeque<Value>>,
    /// Questions that the user sees in the browser now.
    open: Mutex<HashMap<u64, Value>>,
    tasks: AtomicU64,
    task: Mutex<Option<Task>>,
    /// The site of the tab where the last step ended.
    here: Mutex<Option<String>>,
}

/// What belongs to one request of the user.
struct Task {
    number: u64,
    /// Ends the thread that says "still here".
    over: Arc<AtomicBool>,
    /// The words that the extension knows.
    told: Vec<String>,
    mode: &'static str,
}

/// What a session tells the extension before its first step.
pub(crate) struct About {
    pub words: Vec<String>,
    pub mode: &'static str,
    pub project: Option<String>,
    pub model: Value,
    /// The sites whose pages are still in the conversation.
    pub read: Vec<String>,
}

/// How a step ended, and what came while it ran.
pub(crate) enum Came {
    /// The extension asks what we think of a step.
    Review(Value, Value),
    /// The user sees a question in the browser.
    Asking(Value),
    /// The same question, now answered.
    Asked(Value),
}

impl Browser {
    pub fn new(wire: Arc<Wire>, session: &str, terminal: bool, agreed: Agreed) -> Browser {
        Browser {
            wire,
            session: session.into(),
            terminal,
            agreed,
            hang_up: None,
            came: Default::default(),
            open: Default::default(),
            tasks: AtomicU64::new(1),
            task: Default::default(),
            here: Default::default(),
        }
    }

    pub fn is_open(&self) -> bool {
        self.wire.is_open()
    }

    /// A message of the extension about this conversation: `browser/review`, `asking` or `asked`.
    pub fn got(&self, v: Value) {
        self.came.lock().unwrap().push_back(v);
    }

    /// Says what the user wants, before the first step of a request and whenever it changed.
    pub(crate) fn begin(&self, about: About, cancel: &Cancel) -> Result<(), Refusal> {
        let number = {
            let task = self.task.lock().unwrap();
            match &*task {
                Some(t) if t.told == about.words && t.mode == about.mode => return Ok(()),
                Some(t) => t.number,
                None => self.tasks.fetch_add(1, Ordering::Relaxed),
            }
        };
        let mut p = json!({"session": self.session, "task": number, "terminal": self.terminal,
            "mode": about.mode, "model": about.model, "request": about.words,
            "read": about.read});
        if let Some(name) = about.project {
            p["project"] = name.into();
        }
        self.wire.request("browser/begin", p, cancel, Some(Duration::from_secs(20)))?;
        let mut task = self.task.lock().unwrap();
        match &mut *task {
            Some(t) => (t.told, t.mode) = (about.words, about.mode),
            None => {
                let over = Arc::new(AtomicBool::new(false));
                let (wire, stop) = (self.wire.clone(), over.clone());
                std::thread::spawn(move || {
                    while !stop.load(Ordering::SeqCst) && wire.is_open() {
                        wire.notice("browser/alive", json!({}));
                        std::thread::sleep(ALIVE);
                    }
                });
                *task = Some(Task { number, over, told: about.words, mode: about.mode });
            }
        }
        Ok(())
    }

    /// The request is done, or the whole conversation.
    pub fn end(&self, closed: bool) {
        let task = self.task.lock().unwrap().take();
        self.came.lock().unwrap().clear();
        self.open.lock().unwrap().clear();
        if let Some(t) = &task {
            t.over.store(true, Ordering::SeqCst);
        }
        if task.is_some() || closed {
            let number = task.map_or(0, |t| t.number);
            self.wire
                .notice("browser/end", json!({"session": self.session, "task": number, "closed": closed}));
        }
    }

    /// One step. While it runs, `on` answers what the extension asks.
    pub(crate) fn act(
        &self,
        step: Value,
        cancel: &Cancel,
        on: &mut dyn FnMut(Came),
    ) -> Result<Value, Refusal> {
        let number = self.task.lock().unwrap().as_ref().map_or(0, |t| t.number);
        let p = json!({"session": self.session, "task": number, "step": step});
        self.request("browser/act", p, SLOW, cancel, on)
    }

    /// Before the request ends: waits until the pages are quiet and no question about a form is open. What did
    /// not go out after the last step comes back in words, and usually that is nothing.
    pub(crate) fn quiet(&self, cancel: &Cancel, on: &mut dyn FnMut(Came)) -> Result<String, Refusal> {
        let Some(number) = self.task.lock().unwrap().as_ref().map(|t| t.number) else {
            return Ok(String::new());
        };
        let p = json!({"session": self.session, "task": number});
        let r = self.request("browser/quiet", p, SLOW_QUIET, cancel, on)?;
        Ok(r["text"].as_str().unwrap_or("").into())
    }

    fn request(
        &self,
        method: &str,
        p: Value,
        slow: Duration,
        cancel: &Cancel,
        on: &mut dyn FnMut(Came),
    ) -> Result<Value, Refusal> {
        let coming = self.wire.ask(method, p);
        let r = self.wait_for(&coming, slow, cancel, on);
        // A question that nobody can answer any more goes away.
        let left = std::mem::take(&mut *self.open.lock().unwrap());
        left.into_values().for_each(|q| on(Came::Asked(q)));
        r
    }

    fn wait_for(
        &self,
        coming: &wire::Coming,
        slow: Duration,
        cancel: &Cancel,
        on: &mut dyn FnMut(Came),
    ) -> Result<Value, Refusal> {
        let mut quiet = Instant::now();
        loop {
            if let Some(r) = coming.look(Duration::from_millis(20)) {
                return r;
            }
            loop {
                let Some(v) = self.came.lock().unwrap().pop_front() else { break };
                quiet = Instant::now();
                let (id, p) = (v["id"].clone(), v["params"].clone());
                match v["method"].as_str() {
                    Some("browser/review") => on(Came::Review(id, p)),
                    Some("browser/asking") => {
                        self.open.lock().unwrap().extend(p["ask"].as_u64().map(|n| (n, p.clone())));
                        on(Came::Asking(p));
                    }
                    Some("browser/asked") => {
                        let q = self.open.lock().unwrap().remove(&p["ask"].as_u64().unwrap_or(0));
                        q.into_iter().for_each(|q| on(Came::Asked(q)));
                    }
                    _ => {}
                }
            }
            if !self.open.lock().unwrap().is_empty() {
                // People may take their time.
                quiet = Instant::now();
            }
            let why = if cancel.is_stopped() {
                Refusal::new("stopped", "Stopped by the user.")
            } else if quiet.elapsed() > slow {
                Refusal::new("timeout", "The browser did not answer in time.")
            } else {
                continue;
            };
            self.wire.forget(coming);
            self.wire.notice("browser/stop", json!({"session": self.session}));
            return Err(why);
        }
    }

    /// Whether the user still sees this question in the browser.
    pub(crate) fn waits(&self, ask: u64) -> bool {
        self.open.lock().unwrap().contains_key(&ask)
    }

    pub(crate) fn answer(&self, id: &Value, answer: &str, reason: &str) {
        self.wire.answer(id, Ok(json!({"answer": answer, "reason": reason})));
    }

    /// What the user answered in the terminal. The extension takes it only where that is allowed.
    pub(crate) fn say(&self, ask: u64, yes: bool, words: Option<String>) {
        let mut p = json!({"session": self.session, "ask": ask, "answer": if yes { "yes" } else { "no" }});
        if let Some(w) = words {
            p["words"] = w.into();
        }
        self.wire.notice("browser/answer", p);
    }

    /// Lets the panel show what a terminal does here.
    pub(crate) fn tell(&self, update: Value) {
        if self.terminal {
            self.wire.notice("session/update", json!({"session": self.session, "update": update}));
        }
    }

    pub(crate) fn here(&self) -> Option<String> {
        self.here.lock().unwrap().clone()
    }

    pub(crate) fn set_here(&self, origin: &str) {
        *self.here.lock().unwrap() = Some(origin.into());
    }

    pub(crate) fn in_terminal(&self) -> bool {
        self.terminal
    }
}

/// 16 letters that nobody can guess.
pub(crate) fn random_mark() -> String {
    door::random()[..8].iter().map(|b| format!("{b:02x}")).collect()
}

impl Drop for Browser {
    fn drop(&mut self) {
        self.end(true);
        if let Some(f) = &self.hang_up {
            f();
        }
    }
}
