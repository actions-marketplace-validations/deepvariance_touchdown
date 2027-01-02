//! Runs the agent on its own thread, so typing is never held up.

use crate::TermEvent;
use crate::picture::Picture;
use std::collections::VecDeque;
use std::path::Path;
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};
use touchdown_core::apps::{App, Places};
use touchdown_core::browser::setup;
use touchdown_core::browser::there::{self, There};
use touchdown_core::checkpoint::{Checkpoints, Cut, CutShort, Old};
use touchdown_core::connect::{self, Connected, Login};
use touchdown_core::fetch::Found;
use touchdown_core::ideas::{Facts, Idea};
use touchdown_core::results::Checked;
use touchdown_core::session::{Saved, Session};
use touchdown_core::trust::{TOO_MUCH, Trust, project_extras};
use touchdown_core::ui::Status;
use touchdown_core::{
    Agent, Answer, Event, Home, Mode, Options, Outcome, Question, Router, Ui, config, parallel,
};
use touchdown_models::{Cancel, Message};

pub enum Msg {
    Term(TermEvent),
    /// The same from the real terminal, and when it came. The app may be busy drawing then.
    Typed(TermEvent, Instant),
    Agent(Event),
    Ask(Question, mpsc::Sender<Answer>),
    Ready(Ready),
    /// The picture that a tool made, already small. A helper's comes with its place in the crew.
    Picture(Option<usize>, u64, Picture),
    /// The end of a turn, and the files that it changed.
    Done(Result<Outcome, String>, Vec<String>),
    /// What to offer on the start screen, and the last test result if it still holds.
    Ideas(Vec<Idea>, Option<Checked>),
    /// What the user asked for in earlier conversations here, the oldest first.
    Asked(Vec<String>),
    /// The tests ran because the user asked for it.
    Tested(bool, Vec<Idea>),
    /// What a command of the user's own said.
    Ran(Result<String, String>),
    /// Something short to show, or an error.
    Say(Result<String, String>),
    /// A sign-in ended: the provider's id, what came of it, and the agent with its new tools.
    Connected(String, Result<Connected, connect::Failed>, Option<Box<Ready>>),
    /// The model servers on this computer, and whether they have a model.
    Here(Vec<(String, bool)>),
    Cleared,
    /// The last changes were taken back, or why not.
    Undone(Result<String, String>),
    /// The last turn before this start was cut off, and this is what it left.
    Cut(CutShort),
    /// Went back to an earlier message: what is left, what to say about it, and whether files changed.
    Back(Vec<Message>, String, bool),
    /// The window is gone, or the computer is shutting down.
    Closed,
    /// The answer to a side question.
    Aside(Result<String, String>),
    /// A code for the terminal that draws the user's attention.
    Signal(String),
    /// The name of a picture from the clipboard, or why there is none.
    Pasted(Result<String, String>),
    /// Skills behind a link, to choose from.
    Found(Result<Found, String>),
    /// A ready-made connection was set up or removed, and the agent that was made anew for it.
    App(Result<String, String>, Option<Box<Ready>>),
    /// Whether the user turned on what the project brings.
    Trusted(Result<bool, String>),
    Failed(String),
}

pub struct Ready {
    pub inbox: Arc<Mutex<VecDeque<String>>>,
    pub tools: Arc<touchdown_core::tools::Tools>,
    pub status: Status,
    pub sessions: Vec<Saved>,
    pub files: Vec<String>,
    /// Messages of a conversation that goes on.
    pub history: Vec<Message>,
    /// What that conversation changed, each file with its content from before.
    pub earlier: Vec<(String, Old)>,
    /// Another window has the same conversation open.
    pub shared: bool,
}

/// A model that was chosen while the agent worked. It takes over with the next message.
pub type Next = Arc<Mutex<Option<String>>>;

pub enum Job {
    Turn(String),
    Model(String),
    /// Chosen while something else went on. Nothing is said about it again.
    Next(String),
    /// Runs the project's own tests.
    Check,
    /// A command that the user typed after `!`.
    Own(String),
    Undo,
    Clear,
    Shorten,
    /// Go on without a new message.
    GoOn,
    /// Before this message; true when files go back too.
    Rewind(String, bool),
    Resume(String),
    Login(Login),
    /// Asks, then sets up a ready-made connection, or with `true` removes it.
    App(&'static App, bool),
    /// The user's own browser: connect, `off` or `remove`.
    Chrome(String),
}

pub struct Link(pub mpsc::Sender<Msg>);

impl Ui for Link {
    fn event(&self, e: Event) {
        // Reading a large picture takes a moment, so it happens here and never holds up typing.
        let (from, inner) = match &e {
            Event::Member(i, e) => (Some(*i), &**e),
            e => (None, e),
        };
        let m = match inner {
            Event::Picture { id, bytes } => match Picture::read(bytes) {
                Some(p) => Msg::Picture(from, *id, p),
                None => return,
            },
            _ => Msg::Agent(e),
        };
        let _ = self.0.send(m);
    }
    fn ask(&self, q: &Question) -> Answer {
        let (tx, rx) = mpsc::channel();
        let _ = self.0.send(Msg::Ask(q.clone(), tx));
        rx.recv().unwrap_or(Answer::No(None))
    }
    fn time_to_go_on(&self) -> Option<Duration> {
        // Enough to notice that Esc was pressed by accident. Tests need not be that patient.
        Some(Duration::from_millis(if cfg!(test) { 3000 } else { 10_000 }))
    }
}

fn make(router: &Arc<Router>, cancel: &Cancel, link: &Arc<Link>, o: Options) -> Result<Agent, String> {
    let root = config::project_root(&o.dir)?;
    trust(router.home(), &root, &**link)?;
    Agent::new(router.clone(), link.clone(), cancel.clone(), o)
}

/// Asks once for exactly what the project brings now. True when it is on.
pub fn trust(home: &Home, root: &Path, ui: &dyn Ui) -> Result<bool, String> {
    if let Some(x) = project_extras(root) {
        let trust = Trust(home);
        if x.print.is_empty() {
            // A yes could not be tied to what is there.
            ui.event(Event::Notice(format!(
                "This project's own instructions, tools, hooks and skills are off. {TOO_MUCH}"
            )));
            return Ok(false);
        }
        if !trust.has(&x.name, &x.print) {
            let q = Question {
                title: "Do you trust this project?".into(),
                detail: x.summary.join("\n"),
                reason: "It wants to do these things. Say no if you did not write or check it; everything else still works.".into(),
                can_always: false,
                from: None,
            };
            if ui.ask(&q) != Answer::Yes {
                return Ok(false);
            }
            trust.set(&x.name, Some(&x.print))?;
        }
    }
    Ok(true)
}

fn ready(a: &mut Agent) -> Ready {
    let earlier = std::mem::take(&mut a.earlier);
    let brain = a.tools.brain.lock().unwrap();
    Ready {
        inbox: a.inbox.clone(),
        tools: a.tools.clone(),
        status: a.status(),
        sessions: Session::list(brain.dir()).into_iter().filter(|s| s.id != a.session_id()).collect(),
        files: brain.map().paths().map(String::from).collect(),
        history: a.history().to_vec(),
        earlier,
        shared: a.is_shared(),
    }
}

fn facts(a: &Agent) -> Facts {
    let brain = a.tools.brain.lock().unwrap();
    let mut old = Session::list(brain.dir());
    old.retain(|s| s.id != a.session_id());
    Facts::new(a.root(), &brain, a.tools.check.clone().filter(|_| !a.tools.builds), &old)
}

/// Works out what to suggest. Git may take a moment in a big project, so nobody waits for it.
fn offer(a: &Agent, tx: &mpsc::Sender<Msg>, cut: Vec<Cut>) {
    let (f, tx, undo) = (facts(a), tx.clone(), a.tools.undo.clone());
    std::thread::spawn(move || {
        let ideas = f.ideas();
        let _ = tx.send(Msg::Ideas(ideas, f.last.filter(|_| !f.stale)));
        if let Some(c) = undo.and_then(|u| newest(&u, cut)) {
            let _ = tx.send(Msg::Cut(c));
        }
    });
}

/// Of several turns that were cut off, only the last one is worth a word. `undo` reaches the others too.
fn newest(undo: &Checkpoints, cut: Vec<Cut>) -> Option<CutShort> {
    let last = cut.len().saturating_sub(1);
    let all = cut.into_iter().enumerate();
    let seen = all.map(|(i, c)| undo.look_at(c, i < last, &Cancel::default()).ok().flatten());
    seen.last().flatten()
}

/// The model that was chosen meanwhile takes over.
fn switch(agent: &mut Agent, next: &Next, tx: &mpsc::Sender<Msg>) {
    if let Some(m) = next.lock().unwrap().take() {
        agent.choice = m;
        let _ = tx.send(Msg::Agent(Event::Status(agent.status())));
    }
}

/// Shows what a connection does and asks. `None` if the answer was no.
fn arrange(
    router: &Router,
    agent: &Agent,
    app: &App,
    remove: bool,
    cancel: &Cancel,
    ui: &dyn Ui,
    places: &Places,
) -> Result<Option<String>, String> {
    let home = router.home();
    let q = match remove {
        true => app.farewell(home)?,
        false => app.offer(home, places, router.tensorfactory().key.is_some())?,
    };
    // Inside the app its own commands do the same.
    let q = Question { detail: q.detail.replace("`touchdown login", "`/login"), ..q };
    if ui.ask(&q) != Answer::Yes {
        return Ok(None);
    }
    match remove {
        true => app.remove(home).map(Some),
        false => app.add(home, places, agent.root(), cancel).map(Some),
    }
}

/// `/chrome`: sets the connection up at the first time, and then lets this conversation use the browser.
fn chrome(
    router: &Router,
    agent: &Agent,
    args: &str,
    cancel: &Cancel,
    ui: &dyn Ui,
) -> Result<String, String> {
    let home = router.home();
    let now = agent.tools.browser.read().unwrap().is_some();
    if matches!(args, "off" | "remove") {
        if args == "remove" {
            if !setup::is_set_up(home) {
                return Ok("Touchdown is not connected with a browser.".into());
            }
            if ui.ask(&setup::farewell(home)) != Answer::Yes {
                return Ok("Nothing was changed.".into());
            }
        }
        agent.tools.set_browser(None);
        return match args {
            "remove" => setup::remove_and_say(home),
            _ if now => Ok("This conversation does not use the browser any more.".into()),
            _ => Ok("This conversation does not use a browser.".into()),
        };
    }
    if !setup::is_set_up(home) {
        return match ui.ask(&setup::offer(home)?) {
            Answer::Yes => setup::install_and_say(home),
            _ => Ok("Nothing was changed.".into()),
        };
    }
    let all = there::who(home);
    let want = args.to_lowercase();
    let fits: Vec<_> = all.iter().filter(|t| t.name().to_lowercase().contains(&want)).collect();
    let names = |all: Vec<&There>| all.iter().map(|t| t.name()).collect::<Vec<_>>().join(", ");
    match (&fits[..], all.is_empty()) {
        (_, true) => Err(there::advice(home)),
        ([one], _) => {
            // The old connection ends first: one conversation uses one browser.
            agent.tools.set_browser(None);
            let b = there::connect(home, one, agent.session_id(), agent.root(), cancel)?;
            agent.tools.set_browser(Some(b));
            Ok(format!("This conversation can use {} now. /chrome off ends that.", one.name()))
        }
        ([], _) => Err(format!("There is no browser `{args}`. Connected: {}.", names(all.iter().collect()))),
        (many, _) => Ok(format!(
            "Several are connected: {}. Say which one, such as /chrome {}.",
            names(many.to_vec()),
            many[0].profile
        )),
    }
}

pub fn spawn(
    router: Arc<Router>,
    o: Options,
    places: Places,
    cancel: Cancel,
    next: Next,
    tx: mpsc::Sender<Msg>,
) -> mpsc::Sender<Job> {
    let (jobs, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let link = Arc::new(Link(tx.clone()));
        let (dir, check, save, brief) = (o.dir.clone(), o.check.clone(), o.save, o.brief);
        let mut agent = match make(&router, &cancel, &link, o) {
            Ok(a) => a,
            Err(e) => {
                let _ = tx.send(Msg::Failed(e));
                return;
            }
        };
        // The agent starts again around the same conversation. What the user did not trust stays off.
        let anew = |agent: &mut Agent| -> Option<Box<Ready>> {
            if !save {
                return None;
            }
            let o = Options {
                mode: *agent.tools.mode.read().unwrap(),
                check: check.clone(),
                resume: Some(agent.session_id().into()),
                save,
                brief,
                programs: agent.tools.programs.clone(),
                ..Options::new(&dir)
            };
            agent.let_go();
            match Agent::new(router.clone(), link.clone(), cancel.clone(), o) {
                Ok(mut new) => {
                    new.choice = agent.choice.clone();
                    new.inbox = agent.inbox.clone();
                    new.usage = agent.usage;
                    new.tools.set_browser(agent.tools.browser.read().unwrap().clone());
                    *agent = new;
                    // Without the history, because it is on the screen already.
                    Some(Box::new(Ready { history: vec![], earlier: vec![], ..ready(agent) }))
                }
                Err(e) => {
                    let _ = tx.send(Msg::Say(Err(e)));
                    None
                }
            }
        };
        // Taken before the first message, so that no other turn looks at them.
        let cut = agent.tools.undo.as_ref().map_or(vec![], |u| u.cut());
        let _ = tx.send(Msg::Ready(ready(&mut agent)));
        offer(&agent, &tx, cut);
        // On its own, because years of conversations take a moment to read.
        let (brain, asked) = (agent.tools.brain.lock().unwrap().dir().to_path_buf(), tx.clone());
        std::thread::spawn(move || drop(asked.send(Msg::Asked(Session::asked(&brain)))));
        for job in rx {
            let answer = match job {
                Job::Next(m) => {
                    agent.choice = m;
                    let _ = tx.send(Msg::Agent(Event::Status(agent.status())));
                    continue;
                }
                job @ (Job::Turn(_) | Job::GoOn) => {
                    let mut r = match &job {
                        Job::Turn(text) => agent.turn(text),
                        _ => agent.go_on(),
                    };
                    // Typed in the last moment of the turn, after the agent had stopped reading.
                    loop {
                        let late: Vec<String> = agent.inbox.lock().unwrap().drain(..).collect();
                        if late.is_empty() || !matches!(r, Ok(o) if o != Outcome::Stopped) {
                            late.into_iter().for_each(|l| agent.inbox.lock().unwrap().push_back(l));
                            break;
                        }
                        let _ = tx.send(Msg::Agent(Event::Steered(late.join("\n"))));
                        switch(&mut agent, &next, &tx);
                        r = agent.turn(&late.join("\n"));
                    }
                    switch(&mut agent, &next, &tx);
                    Msg::Done(r, agent.changed.clone())
                }
                Job::Model(m) => {
                    *next.lock().unwrap() = None;
                    let old = std::mem::replace(&mut agent.choice, m);
                    match agent.target() {
                        Ok(_) => {
                            let _ = tx.send(Msg::Agent(Event::Status(agent.status())));
                            Msg::Say(Ok(format!("Using {}.", agent.status().model)))
                        }
                        Err(e) => {
                            agent.choice = old;
                            Msg::Say(Err(e))
                        }
                    }
                }
                Job::Login(l) => {
                    let mut fresh = None;
                    let r = connect::login(&router, &l, &cancel, |url| {
                        let t = format!(
                            "Continue with ChatGPT in your browser. If it did not open, use this address:\n{url}"
                        );
                        let _ = tx.send(Msg::Agent(Event::Notice(t)));
                    });
                    if r.is_ok() {
                        if l.id == "tensorfactory" && connect::is_other(&agent.choice) {
                            agent.choice = "auto".into();
                        }
                        // The tools on offer and the secrets to hide depend on the keys.
                        fresh = anew(&mut agent);
                        let _ = tx.send(Msg::Agent(Event::Status(agent.status())));
                    }
                    Msg::Connected(l.id, r, fresh)
                }
                Job::App(app, remove) => {
                    let r = arrange(&router, &agent, app, remove, &cancel, &*link, &places);
                    let mut fresh = None;
                    if matches!(r, Ok(Some(_))) {
                        agent.tools.refresh_skills();
                        // Tool servers start with the agent.
                        if app.server().is_some() {
                            fresh = anew(&mut agent);
                        }
                    }
                    Msg::App(r.map(|t| t.unwrap_or("Nothing was changed.".into())), fresh)
                }
                Job::Chrome(args) => {
                    let r = chrome(&router, &agent, &args, &cancel, &*link);
                    let _ = tx.send(Msg::Agent(Event::Status(agent.status())));
                    Msg::Say(r)
                }
                Job::Check => {
                    let ok = agent.tools.run_check().is_some_and(|c| c.ok);
                    let _ = agent.tools.brain.lock().unwrap().refresh();
                    Msg::Tested(ok, facts(&agent).ideas())
                }
                Job::Own(line) => Msg::Ran(agent.run_for_user(&line)),
                Job::Undo => Msg::Undone(agent.undo()),
                Job::Clear => match agent.clear() {
                    Ok(()) => {
                        let _ = tx.send(Msg::Agent(Event::Status(agent.status())));
                        offer(&agent, &tx, vec![]);
                        Msg::Cleared
                    }
                    Err(e) => Msg::Say(Err(e)),
                },
                Job::Shorten => {
                    cancel.reset();
                    let r = agent.target().and_then(|t| agent.shorten(&t).map_err(|e| e.message));
                    Msg::Say(r.map(|_| {
                        "Older messages are now a short summary. /rewind still reaches all of them.".into()
                    }))
                }
                Job::Rewind(id, files) => match agent.rewind(&id, files) {
                    Ok(back) => {
                        let _ = tx.send(Msg::Agent(Event::Status(agent.status())));
                        let note = match (files, back.is_empty()) {
                            (false, _) => "Went back. The files stay as they are.".into(),
                            (_, true) => "Went back. No files had changed since then.".into(),
                            _ => format!(
                                "Went back. Restored: {}. /undo brings the changes back.",
                                touchdown_core::text::some(&back)
                            ),
                        };
                        Msg::Back(agent.history().to_vec(), note, !back.is_empty())
                    }
                    Err(e) => Msg::Say(Err(e)),
                },
                Job::Resume(id) => {
                    let o = Options {
                        mode: *agent.tools.mode.read().unwrap(),
                        check: check.clone(),
                        resume: Some(id),
                        save,
                        brief,
                        programs: agent.tools.programs.clone(),
                        ..Options::new(&dir)
                    };
                    match make(&router, &cancel, &link, o) {
                        Ok(a) => {
                            let browser = agent.tools.browser.read().unwrap().clone();
                            agent = a;
                            agent.is_the_only_one();
                            agent.tools.set_browser(browser);
                            Msg::Ready(ready(&mut agent))
                        }
                        Err(e) => Msg::Say(Err(e)),
                    }
                }
            };
            if tx.send(answer).is_err() {
                return;
            }
        }
    });
    jobs
}

/// One finished piece of parallel work, in a few words.
pub fn describe(p: &parallel::Piece) -> (bool, String) {
    p.words()
}

pub fn next_mode(m: Mode) -> Mode {
    m.next()
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    /// Says yes to everything and counts.
    #[derive(Default)]
    struct Yes(std::sync::Mutex<(usize, Vec<String>)>);

    impl Ui for Yes {
        fn event(&self, e: Event) {
            if let Event::Notice(t) = e {
                self.0.lock().unwrap().1.push(t);
            }
        }
        fn ask(&self, _: &Question) -> Answer {
            self.0.lock().unwrap().0 += 1;
            Answer::Yes
        }
    }

    #[test]
    fn a_project_that_cannot_be_checked_opens_but_stays_off() {
        let d = std::env::temp_dir().join(format!("td-worker-trust-{}", std::process::id()));
        let (home, root) = (Home(d.join("home")), d.join("app"));
        std::fs::create_dir_all(root.join(".touchdown")).unwrap();
        std::fs::write(root.join("AGENTS.md"), "x").unwrap();
        let ui = Yes::default();
        assert_eq!(trust(&home, &root, &ui), Ok(true));
        assert_eq!(trust(&home, &root, &ui), Ok(true));
        assert_eq!(ui.0.lock().unwrap().0, 1);
        std::fs::create_dir_all(root.join(".touchdown").join("d/".repeat(150))).unwrap();
        assert_eq!(trust(&home, &root, &ui), Ok(false));
        let seen = ui.0.lock().unwrap();
        assert!(seen.0 == 1 && seen.1.len() == 1 && seen.1[0].contains(TOO_MUCH), "{:?}", seen.1);
        std::fs::remove_dir_all(&d).unwrap();
    }
}
