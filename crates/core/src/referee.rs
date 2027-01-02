//! `touchdown ref`: runs the project's own tests and says what they prove, without any model.
//!
//! A wrong verdict is worse than none. So failures count as new only if the same tests passed at an earlier
//! commit, and as old only if they failed there and nothing else can explain it. When the commit fails too and
//! nobody can tell old from new, there is no verdict.

use crate::agent::{check_of, redactor};
use crate::config::{Mode, project_root};
use crate::hooks::Hooks;
use crate::redact::is_secret_file;
use crate::results::extras::{Extras, new};
use crate::results::{self, Check, Checked, blocked::Blocked};
use crate::rules::Rules;
use crate::text::move_paths;
use crate::tools::{Setup, Tools};
use crate::ui::{Event, Ui};
use crate::{Options, Result, Router, git, shell};
use regex::Regex;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock, RwLock};
use std::time::{Duration, Instant, SystemTime};
use touchdown_brain::Brain;
use touchdown_models::Cancel;

mod install;
pub mod season;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Call {
    /// All tests pass. Whether the work is right is another question.
    Touchdown,
    /// Something broke since the commit, or tests fail and there is no commit to ask.
    NoGood,
    /// Every test that fails also failed at the commit before the work.
    FailedBefore,
    /// The tests say nothing about the code.
    NoCall,
    Stopped,
}

impl Call {
    pub fn name(self) -> &'static str {
        match self {
            Call::Touchdown => "touchdown",
            Call::NoGood => "no_good",
            Call::FailedBefore => "failed_before",
            Call::NoCall => "no_call",
            Call::Stopped => "stopped",
        }
    }

    /// The exit code. 1 is for errors, such as a wrong option.
    pub fn code(self) -> u8 {
        match self {
            Call::Touchdown => 0,
            Call::NoGood => 2,
            Call::FailedBefore => 3,
            Call::NoCall => 4,
            Call::Stopped => 130,
        }
    }
}

#[derive(Clone, Debug)]
pub struct Verdict {
    pub call: Call,
    /// One to three sentences.
    pub reason: String,
    pub check: Option<String>,
    pub passed: Option<u32>,
    /// What fails and is not known to have failed at that commit.
    pub failed: Vec<String>,
    /// What fails and failed at that commit too.
    pub failed_before: Vec<String>,
    /// Whether the check, or the tests in `failed`, passed at that commit. `None` when nobody knows.
    pub passed_before: Option<bool>,
    /// A few lines of the output, when no test could be named.
    pub output: Vec<String>,
    /// The commit that the verdict compares with: its short id and first line, and why this one.
    pub commit: Option<String>,
    /// How many commits it is before the newest one.
    pub commits_ago: Option<u64>,
    pub skipped: Option<u32>,
    /// How many tests ran and how many were skipped at that commit, if that was looked up.
    pub before: Option<(u32, u32)>,
    /// Facts to know next to the verdict: fewer tests ran, or more were skipped, than at that commit.
    pub notes: Vec<String>,
    /// Test files that are not as they were at that commit. New ones are not listed.
    pub tests: Vec<TestFile>,
    /// Files of the project that the tests themselves wrote. Git does not ignore them.
    pub written: Vec<String>,
    pub boxed: bool,
    pub seconds: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct TestFile {
    pub name: String,
    pub added: u32,
    pub removed: u32,
    pub deleted: bool,
}

impl Verdict {
    fn new(call: Call, reason: impl Into<String>) -> Verdict {
        Verdict {
            call,
            reason: reason.into(),
            check: None,
            passed: None,
            failed: vec![],
            failed_before: vec![],
            passed_before: None,
            output: vec![],
            commit: None,
            commits_ago: None,
            skipped: None,
            before: None,
            notes: vec![],
            tests: vec![],
            written: vec![],
            boxed: false,
            seconds: 0.0,
        }
    }
}

/// What the last commit says about a failure.
#[derive(Debug, PartialEq)]
enum Before {
    /// The whole check passed there.
    Passed,
    /// The check fails there too, but `new` did not fail there. With `passed` they are known to have passed;
    /// otherwise they may be new tests.
    Some {
        old: Vec<String>,
        new: Vec<String>,
        passed: bool,
    },
    /// The check fails there too, and more is broken now. Says how we know.
    Worse(String),
    /// A limit for coverage is missed that was not missed there. `old` are tests that failed there too.
    Limit {
        line: String,
        old: Vec<String>,
        passed: bool,
    },
    /// Something outside of the tests fails, and it did not there. `old` are tests that failed there too.
    Extra {
        what: String,
        old: Vec<String>,
        passed: bool,
    },
    /// The same files pass in a clean copy, so the code alone is not the reason.
    OnlyHere,
    Unknown(String),
}

/// Runs the check of the project around `o.dir`. Uses `dir`, `check` and `sandbox` of the options.
/// `since` names the commit to compare with.
pub fn call(
    router: Arc<Router>,
    ui: Arc<dyn Ui>,
    cancel: Cancel,
    o: &Options,
    since: Option<&str>,
) -> Result<Verdict> {
    let began = Instant::now();
    let root = project_root(&o.dir)?;
    let mut place = Place::new()?;
    // Looked at before the tests run: what they write themselves is no work.
    let eyes = Eyes::new(&root, &place.base);
    let start = eyes.as_ref().ok().and_then(Eyes::open_files);
    let point = match &eyes {
        Ok(e) => e.choose(since, start.as_ref().is_none_or(|s| e.is_work(s))),
        Err(e) => Err(e.clone()),
    };
    // A wrong name is a mistake in the command, not a verdict.
    if let (Some(_), Err(e)) = (since, &point) {
        return Err(format!("--since: {e}"));
    }
    let brain = Brain::visit(&root, &router.home().0, &place.base.join("notes"))
        .map_err(|e| format!("the project's settings could not be read: {e}"))?;
    let set = brain.dir().join("check").exists();
    let line = match &o.check {
        Some(c) => Some(c.trim().to_string()).filter(|c| !c.is_empty()),
        // A build alone is no test.
        None => check_of(&brain, &root).filter(|_| {
            set || touchdown_brain::check_command(&root).is_some()
                && !install::only_holds_projects(&root, &o.dir)
        }),
    };
    let looked = eyes.as_ref().ok().zip(point.as_ref().ok()).and_then(|(e, p)| e.tests(p, start.as_ref()));
    let Some(line) = line else {
        let tests = looked.map_or(vec![], |t| t.files);
        let named = eyes.as_ref().ok().zip(point.as_ref().ok()).filter(|_| !tests.is_empty());
        return Ok(Verdict {
            commit: named.and_then(|(e, p)| e.about(p)),
            tests,
            ..Verdict::new(Call::NoCall, install::no_tests(&root, &o.dir, "ref"))
        });
    };
    let small = line == "make test" && touchdown_brain::has_cmake_tests(&root);
    let rules = router.config.read().unwrap().rules.clone();
    let rules = rules.and(Rules::of_project(&root, &router.home().0)?);
    // Settings of git that are in the way do not mean that there is no commit.
    let alone = point.is_err() && (eyes.is_ok() || !root.join(".git").exists());
    let mut game = Game {
        router,
        ui,
        cancel,
        root,
        line,
        rules,
        boxed: o.sandbox,
        small: o.check.is_none() && !set && small,
        point,
        repeated: true,
        same_tests: looked.as_ref().is_some_and(|l| l.same),
        alone,
        no_pytest: false,
        allowed: false,
        now: None,
        then: None,
        unsteady: vec![],
        brought: vec![],
    };
    let mut v = game.judge(&mut place, eyes.as_ref().ok())?;
    let ours = o.check.is_none() && !set;
    if v.call == Call::NoCall && game.no_pytest && ours && !game.cancel.is_stopped() {
        v = game.without_pytest(&mut place, eyes.as_ref().ok(), v)?;
    }
    if v.call == Call::NoGood && !game.unsteady.is_empty() {
        let names = game.unsteady.iter().map(|t| format!("`{}`", crate::text::one_line(t, 80)));
        let names = redactor(&game.router, &game.root).clean(&names.collect::<Vec<_>>().join(", "));
        v.notes.push(format!("Not counted, because the same code gave two answers: {names}"));
    }
    if v.call == Call::NoGood {
        v.notes.extend(asks_git(&game.root, &v.failed));
    }
    if let (Ok(eyes), Some(looked)) = (&eyes, looked) {
        game.count(&mut place, eyes, &looked, &mut v);
        v.tests = looked.files;
    }
    if let (Some(old), Some(now)) = (&start, eyes.as_ref().ok().and_then(Eyes::open_files)) {
        v.written = now.into_iter().filter(|(p, time)| old.get(p) != Some(time)).map(|(p, _)| p).collect();
    }
    let compared = v.passed_before.is_some() || v.before.is_some() || !v.tests.is_empty();
    if let (Ok(eyes), Ok(p), true) = (&eyes, &game.point, compared) {
        v.commits_ago = p.ago;
        v.commit = eyes.about(p).map(|c| redactor(&game.router, &game.root).clean(&c));
    }
    if game.cancel.is_stopped() {
        v = Verdict::new(Call::Stopped, "Stopped. Nobody knows whether the tests pass.");
    }
    Ok(Verdict {
        check: Some(redactor(&game.router, &game.root).clean(&game.line)),
        boxed: game.boxed,
        seconds: began.elapsed().as_secs_f64(),
        ..v
    })
}

struct Game {
    router: Arc<Router>,
    ui: Arc<dyn Ui>,
    cancel: Cancel,
    /// The user's folder.
    root: PathBuf,
    line: String,
    rules: Rules,
    boxed: bool,
    /// We chose a check that may leave out tests of the project.
    small: bool,
    /// What to compare with, or why there is nothing.
    point: Result<Point>,
    /// Every failure in the user's folder was seen twice.
    repeated: bool,
    /// No test changed since the commit.
    same_tests: bool,
    /// There is no earlier commit, so nothing can be compared.
    alone: bool,
    /// The check needs pytest, which is not installed.
    no_pytest: bool,
    /// The user has allowed all tests to run, so a part of them needs no second question.
    allowed: bool,
    /// The counts in the user's folder, and at the commit.
    now: Option<Checked>,
    then: Option<Checked>,
    /// Tests that looked broken, and then gave another answer for the same code.
    unsteady: Vec<String>,
    /// The files that git ignores and both copies got. What broke because of one fails in both.
    brought: Vec<String>,
}

/// A suite that is slower than this is repeated less often.
const SLOW: Duration = Duration::from_secs(20);
const VERY_SLOW: Duration = Duration::from_secs(120);

const DIFFERS: &str = "the tests behave differently in a clean copy of your project";
const NAMELESS: &str = "the check fails there too, but it does not name the same tests";
const SILENT: &str = "The check fails, but its output does not say that a test failed.";
const ONCE_MORE: &str = "A copy lacks files that git ignores. Testing it again with them.";

/// One run of the check: what the agent's own check returns, and the counts.
struct Run {
    check: Check,
    counts: Checked,
}

impl Run {
    /// It ran to its end, and says something.
    fn ended(&self) -> bool {
        !self.check.unknown() && self.counts.time > 0
    }
}

const NOT_HERE: &str = "the tests could not run in a copy";

fn refused() -> String {
    // Elsewhere there is one in every terminal.
    let ask = match cfg!(target_os = "linux") {
        true => " Without one, start the ref in a terminal: there it asks you first.",
        false => "",
    };
    format!(
        "This computer has no sandbox, and running these tests without one was not allowed. {}{ask}",
        crate::sandbox::advice()
    )
}

impl Game {
    /// The agent's tools for one folder, only to run the check with all their rules.
    fn tools(&self, root: &Path, notes: &Path, line: &str) -> Result<Tools> {
        let mut brain = Brain::visit(root, &self.router.home().0, notes).map_err(|e| e.to_string())?;
        if !self.rules.protect.is_empty() {
            // The sandbox locks what the user protects, and patterns need the list of files.
            brain.refresh().map_err(|e| e.to_string())?;
        }
        Tools::new(Setup {
            foreign: Default::default(),
            bare: false,
            root: root.into(),
            brain,
            router: self.router.clone(),
            redactor: redactor(&self.router, &self.root),
            ui: self.ui.clone(),
            cancel: self.cancel.clone(),
            mode: Arc::new(RwLock::new(Mode::Auto)),
            crew: false,
            lead: None,
            skills: vec![],
            servers: vec![],
            plugins: vec![],
            check: Some(line.into()),
            builds: false,
            undo: None,
            media: false,
            hooks: Hooks { list: vec![], root: root.into(), ..Hooks::default() },
            rules: self.rules.clone(),
            // The answer to "without a sandbox?" belongs to the user's folder, also in a copy.
            base: self.root.clone(),
            boxed: self.boxed,
            programs: None,
        })
    }

    fn run(&self, root: &Path, notes: &Path, line: &str) -> Result<Option<Run>> {
        let mut tools = self.tools(root, notes, &in_turn(line))?;
        tools.apart = root != self.root;
        tools.for_ref = true;
        if self.allowed {
            tools.open_check = HashMap::from([(String::new(), true)]).into();
        }
        let Some(check) = tools.run_check() else { return Ok(None) };
        let counts = tools.last_check.lock().unwrap().clone().unwrap_or_default();
        Ok(Some(Run { check, counts }))
    }

    fn judge(&mut self, place: &mut Place, eyes: Option<&Eyes>) -> Result<Verdict> {
        let no_call = |why: &str| Ok(Verdict::new(Call::NoCall, why));
        let Some(mut now) = self.run(&self.root, &place.base.join("notes"), &self.line)? else {
            return no_call(&refused());
        };
        self.now = now.ended().then(|| now.counts.clone());
        let text = &now.check.text.clone();
        self.no_pytest = no_pytest(&self.line, text).is_some();
        if self.cancel.is_stopped() {
            return no_call("");
        }
        if now.check.timed_out {
            let minutes = self.router.config.read().unwrap().check_minutes;
            return no_call(&format!(
                "Time ran out: the tests did not finish in {minutes} minutes. Allow more with `check_minutes` in config.toml."
            ));
        }
        if now.check.missing {
            return Ok(Verdict {
                output: end_of(text),
                ..Verdict::new(Call::NoCall, install::program(&self.root, &self.line, text))
            });
        }
        if now.check.closed {
            return no_call(&format!("No tests ran. {}", crate::cargo::CLOSED));
        }
        if let Some(u) = &now.check.unfetched {
            let mut reason = format!("{} {}", u.untested(), u.advice());
            // The change can be to blame, for example with a wrong name. Nobody can tell from here.
            match self.point.as_ref().ok().and_then(|p| Some((eyes?.changed(p)?, p))) {
                Some((mut files, p)) => {
                    files.retain(|f| u.asks(f));
                    if !files.is_empty() {
                        reason += &format!(
                            " {} changed since {}, and that can be the reason too, for example a wrong name or version of a package. Without internet, nobody can tell.",
                            crate::text::some(&files),
                            p.words
                        );
                    }
                }
                None => {
                    reason += &format!(" A wrong name or version in {} can be the reason too.", u.list());
                }
            }
            return Ok(Verdict { output: signs(text), ..Verdict::new(Call::NoCall, reason) });
        }
        if let Some(name) = no_shard(&self.root, text) {
            return no_call(&format!(
                "No tests ran. The shard `{name}` is in shard.yml, but not in `lib`. Run `shards install` once yourself, then try again."
            ));
        }
        if !now.check.ok
            && let Some(v) = self.not_installed(place, &now)?
        {
            return Ok(v);
        }
        let jvm = touchdown_brain::is_jvm_check(&self.line);
        if no_tests(text, now.counts.passed) || jvm && !touchdown_brain::has_jvm_tests(&self.root) {
            return no_call("No tests ran.");
        }
        if now.check.ok {
            let mut v = passing(&now);
            if v.call == Call::Touchdown && self.small {
                v.call = Call::NoCall;
                v.reason = "`make test` passes, but CMakeLists.txt has tests that it may leave out. Run `cmake -S . -B build` once, and they are the check. Or name the check yourself with --check.".into();
            }
            let cargo = self.line.starts_with("cargo test") && !self.line.contains("--workspace");
            if v.call == Call::Touchdown && cargo && touchdown_brain::cargo_default(&self.root) {
                v.notes.push("Only the packages in `default-members` of Cargo.toml were tested.".into());
            }
            return Ok(v);
        }
        if !now.ended() {
            return Ok(Verdict {
                output: if now.check.failed.is_empty() { end_of(text) } else { vec![] },
                passed: now.counts.passed,
                ..Verdict::new(
                    Call::NoCall,
                    "The tests were cut off before they ended, and we cannot tell why.",
                )
            });
        }
        self.repeated = !now.check.hint.starts_with("This was one run");
        let before = match (self.point.clone(), eyes) {
            (Ok(p), Some(eyes)) => {
                let what = fails(&now.check.failed);
                self.ui.event(Event::Notice(format!("{what} Comparing with {}.", p.words)));
                if let Some(v) = self.by_steps(place, &now, eyes, &p).transpose() {
                    return Ok(v.unwrap_or_else(|e| self.decide(&now, Before::Unknown(e))));
                }
                self.before(place, &mut now, eyes, &p).unwrap_or_else(Before::Unknown)
            }
            (p, _) => Before::Unknown(p.as_ref().err().cloned().unwrap_or_default()),
        };
        let there = matches!(&before, Before::Unknown(why) if why == NAMELESS)
            && self.then.as_ref().is_some_and(|t| no_result(t) && no_result(&now.counts));
        let mut v = self.decide_and_hint(&now, before, self.then.as_ref());
        v.passed = now.counts.passed;
        if v.reason == SILENT && there {
            v.reason += &self.smaller_check();
        }
        if v.output.is_empty() && now.check.failed.is_empty() {
            v.output = end_of(text);
        }
        Ok(v)
    }

    /// An agent can write a new package into the list, but not install it: it has no internet. That is no
    /// break, as long as nothing else is wrong.
    fn not_installed(&self, place: &Place, now: &Run) -> Result<Option<Verdict>> {
        // Pytest stops when it cannot load a file, and then a broken test in another one is not seen.
        let line = to_the_end(&self.line);
        let more = match line != self.line && now.check.text.contains(" Interrupted: ") {
            true => self.run(&self.root, &place.base.join("notes"), &line)?,
            false => None,
        };
        let now = more.as_ref().unwrap_or(now);
        let (text, failed) = (&now.check.text, &now.check.failed);
        let Some(name) = install::only_absent(&self.root, &self.line, text, failed) else { return Ok(None) };
        let how = install::package(&self.root, &self.line, text, name);
        let name = crate::text::one_line(name, 80);
        Ok(Some(Verdict {
            failed: failed.clone(),
            passed: now.counts.passed,
            ..Verdict::new(
                Call::NoCall,
                format!(
                    "The project asks for the package `{name}`, but it is not installed, so the tests that need it could not start. If the name is right, install it.{how}"
                ),
            )
        }))
    }

    fn decide(&self, now: &Run, before: Before) -> Verdict {
        let mut v = self.decide_all(now, before);
        if v.call != Call::NoGood || self.brought.is_empty() {
            return v;
        }
        let names: Vec<String> = self.brought.iter().take(3).map(|p| format!("`{p}`")).collect();
        let files = match &names[..] {
            [one] => format!("{one}, which git ignores"),
            _ => format!("files that git ignores, such as {}", names.join(", ")),
        };
        // The new failures passed there with the same files, so they are sure. The others are not.
        if !v.failed_before.is_empty() {
            let these = crate::text::some(&std::mem::take(&mut v.failed_before));
            v.notes.push(format!("We cannot tell since when these fail: {these}. They may need {files}"));
        }
        v.notes.push(format!(
            "The tests at the earlier commit ran with your {files}. If that is generated, generate it again and run the ref once more"
        ));
        v
    }

    fn decide_all(&self, now: &Run, before: Before) -> Verdict {
        let (text, mut all) = (&now.check.text, now.check.failed.clone());
        let what = fails(&all);
        let there = self.point.as_ref().map_or("", |p| &p.words);
        let sure = self.brought.is_empty();
        // Why nobody can blame the code, unless the last commit shows that it did better.
        let missing = outside(text);
        let excuse = if let Some(why) = missing {
            let mut reason = format!("{why}, and they fail. That says nothing about the code.");
            if self.boxed && why == NOT_ALLOWED {
                reason += &format!(
                    " The sandbox closes files called `.env`, for example. To know, run it yourself: {}",
                    self.line
                );
            }
            Some(reason)
        } else if let Some(python) = no_pytest(&self.line, text) {
            Some(self.get_pytest(python))
        } else if let Some(p) = lacks(text) {
            let how = absent(text).map(|n| install::package(&self.root, &self.line, text, n));
            Some(format!("{p}.{}", how.unwrap_or_default()))
        } else if all.is_empty() && now.counts.extras.is_empty() && !says_fail(text) {
            Some(SILENT.into())
        } else {
            None
        };
        let excused = |failed: Vec<String>, reason: String| Verdict {
            failed,
            output: if missing.is_some() { signs(text) } else { vec![] },
            ..Verdict::new(Call::NoCall, reason)
        };
        match before {
            Before::OnlyHere => Verdict {
                failed: all,
                ..Verdict::new(
                    Call::NoCall,
                    format!(
                        "{what} They pass in a clean copy of the same files, so something that git does not track makes the difference, or they are flaky."
                    ),
                )
            },
            Before::Passed => Verdict {
                failed: all,
                passed_before: Some(true),
                ..Verdict::new(
                    Call::NoGood,
                    format!(
                        "{what} At {there}, {} passed.",
                        if now.check.failed.is_empty() { "it" } else { "the same check" }
                    ),
                )
            },
            b @ (Before::Limit { .. } | Before::Extra { .. }) => {
                let (what, old, passed, better) = match b {
                    Before::Limit { line, old, passed } => {
                        let what = format!("A limit for coverage is missed: {line}");
                        (what, old, passed, "coverage was measured, and this limit was not missed")
                    }
                    Before::Extra { what, old, passed } => (
                        format!("Something outside of the tests fails: {what}"),
                        old,
                        passed,
                        "that was not so",
                    ),
                    _ => unreachable!(),
                };
                let then = if passed { "the check passed" } else { better };
                let too = match old.len() {
                    0 => String::new(),
                    1 if sure => " 1 test fails too, as it did there.".into(),
                    n if sure => format!(" {n} tests fail too, as they did there."),
                    1 => " 1 more test fails.".into(),
                    n => format!(" {n} more tests fail."),
                };
                all.retain(|t| !old.contains(t));
                Verdict {
                    failed: all,
                    failed_before: old,
                    passed_before: passed.then_some(true),
                    ..Verdict::new(Call::NoGood, format!("{what}. At {there}, {then}.{too}"))
                }
            }
            Before::Worse(why) => {
                Verdict { failed: all, ..Verdict::new(Call::NoGood, format!("{what} At {there}, {why}.")) }
            }
            Before::Some { old, new, passed } => {
                if !new.is_empty() {
                    let more = match old.len() {
                        0 => String::new(),
                        n if sure => format!(" {n} more failed there too."),
                        1 => " 1 more fails.".into(),
                        n => format!(" {n} more fail."),
                    };
                    let that = if new.len() == 1 { "1 test fails" } else { "tests fail" };
                    let n = if new.len() == 1 { String::new() } else { format!("{} ", new.len()) };
                    let then = if passed { "passed" } else { "did not fail" };
                    let news = match (passed, new.len()) {
                        (true, _) => "",
                        (_, 1) => " It may be a new test.",
                        _ => " Some may be new tests.",
                    };
                    return Verdict {
                        reason: format!("{n}{that} that {then} at {there}.{news}{more}"),
                        failed: new,
                        failed_before: old,
                        passed_before: passed.then_some(true),
                        ..Verdict::new(Call::NoGood, "")
                    };
                }
                if let Some(e) = excuse {
                    return excused(old, e);
                }
                Verdict {
                    reason: format!(
                        "{what} {} at {there}, too, so do not blame the changes since then.",
                        if old.len() == 1 { "It failed" } else { "They failed" }
                    ),
                    failed_before: old,
                    passed_before: Some(false),
                    ..Verdict::new(Call::FailedBefore, "")
                }
            }
            Before::Unknown(why) => match excuse {
                Some(e) => excused(all, e),
                None => {
                    let once = if self.repeated { "" } else { " This was one run, so they may be flaky." };
                    let (call, reason) = if self.alone {
                        (Call::NoGood, format!("{what} We do not know since when: {why}.{once}"))
                    } else {
                        let with = match &self.point {
                            Ok(_) => format!("We compared with {there}, but cannot"),
                            Err(_) => "We cannot".into(),
                        };
                        (
                            Call::NoCall,
                            format!("{what} {with} tell whether the changes since then did it: {why}.{once}"),
                        )
                    };
                    Verdict { failed: all, ..Verdict::new(call, reason) }
                }
            },
        }
    }

    /// What `unittest` can run may show a real break. If all of it passes, that says nothing about the
    /// other tests, so `v` stays.
    fn without_pytest(&mut self, place: &mut Place, eyes: Option<&Eyes>, v: Verdict) -> Result<Verdict> {
        let Some(part) = touchdown_brain::without_pytest(&self.root) else { return Ok(v) };
        let whole = std::mem::replace(&mut self.line, part);
        let seen = (self.now.take(), self.then.take());
        self.allowed = true;
        let mut found = self.judge(place, eyes)?;
        // Unittest cannot start in a folder without `__init__.py`. Pytest can.
        let started = !found.output.iter().any(|l| l.contains("Start directory is not importable"));
        let bad = matches!(found.call, Call::NoGood | Call::FailedBefore) && started;
        if !bad && found.failed.is_empty() {
            self.line = whole;
            (self.now, self.then) = seen;
            return Ok(v);
        }
        let more = v.reason.strip_prefix("No tests ran. ").unwrap_or(&v.reason);
        found.notes.push(format!("Tests that need pytest did not run. {more}"));
        Ok(found)
    }

    /// What to do when the check fails before any test runs, now and at the commit: often only a step before
    /// the tests is in the way.
    fn smaller_check(&self) -> String {
        let there = self.point.as_ref().map_or("", |p| &p.words);
        // A command that is cut or hides a secret would be another one.
        let whole = |l: &String| l.len() < 300 && redactor(&self.router, &self.root).clean(l) == *l;
        let what = match tests_alone(&self.line, &self.root).filter(whole) {
            Some(line) => format!(
                "You can check the tests alone. If a step before them builds your code, build it yourself first each time, or they test the old build: touchdown check {}",
                crate::text::quote(&line)
            ),
            None => "You can set a check that starts only the tests, with `touchdown check`.".into(),
        };
        format!(
            " At {there}, it fails too, and no test gave a result in either place. Maybe a step before the tests does not work here or in the sandbox. {what}"
        )
    }

    fn get_pytest(&self, python: &str) -> String {
        install::pytest(&self.root, &self.line, python)
    }

    /// Runs the check on clean copies: first of the files as they are, to see whether a copy can be
    /// trusted at all, then of the commit to compare with. Both copies differ only in what git tracks or would.
    fn before(&mut self, place: &mut Place, now: &mut Run, eyes: &Eyes, point: &Point) -> Result<Before> {
        let mut state = State::read(eyes, point)?;
        // Some tools stop at the first failure, and that can be an old one in front of a new one.
        let line = to_the_end(&self.line);
        let dir = place.copy(&self.root, &state, self.boxed, &self.cancel)?;
        state.bring(&self.root, &dir)?;
        let began = Instant::now();
        let mut same = self.in_copy(place, &dir, &line)?;
        let mut took = began.elapsed();
        if same.check.ok {
            return Ok(Before::OnlyHere);
        }
        // A copy that names no test says less than the user's folder did, also with the same count.
        let named = |r: &Run| now.check.failed.is_empty() || !r.check.failed.is_empty();
        let fits = |r: &Run| r.ended() && named(r) && alike(now, r, line != self.line);
        if !fits(&same)
            && let Some(more) = state.with_ignored(&self.root, &redactor(&self.router, &self.root))
        {
            self.ui.event(Event::Notice(ONCE_MORE.into()));
            let began = Instant::now();
            let run = self.fresh(place, &more, true).and_then(|dir| self.in_copy(place, &dir, &line));
            match run.ok().filter(|r| !r.check.ok && fits(r)) {
                Some(run) => {
                    self.brought = more.brought.clone();
                    (state, same, took) = (more, run, began.elapsed())
                }
                None => state.brings_nothing = true,
            }
        }
        if !same.ended() {
            return Err(state.lacks("the tests did not run to their end in a clean copy of your project"));
        }
        let known = match alike(now, &same, line != self.line) {
            true => None,
            false => {
                let again = |place: &mut Place| {
                    let dir = self.fresh(place, &state, true)?;
                    self.in_copy(place, &dir, &line).map(Some)
                };
                let known = self.settle(place, &line, now, &same, took, again);
                Some(known.ok_or_else(|| {
                    let env = std::env::var_os("VIRTUAL_ENV").map(PathBuf::from);
                    install::far_environment(&self.root, env).unwrap_or_else(|| state.lacks(DIFFERS))
                })?)
            }
        };
        let first = now.counts.extras.clone();
        // It may have run longer, and then it knows more.
        *now = same;
        self.now = Some(now.counts.clone());
        let dir = place.copy(&self.root, &state, self.boxed, &self.cancel)?;
        state.bring_kept(&self.root, &dir)?;
        let began = Instant::now();
        let old = self.in_copy(place, &dir, &line)?;
        let took = began.elapsed();
        self.then = old.ended().then(|| old.counts.clone());
        let b = self.compare(place, &dir, &line, point, &state, now, &old)?;
        let b = self.with_limits(&line, now, &old, b);
        let b = self.with_extras(&line, Some(&first), now, &old, b);
        let again = |g: &Game, place: &mut Place, new: bool, few: Option<&str>| {
            let dir = g.fresh(place, &state, new)?;
            g.in_copy(place, &dir, few.unwrap_or(&line)).map(Some)
        };
        let (b, unsteady) = self.confirm(place, &line, took, now, &old, b, known, again);
        self.unsteady.extend(unsteady);
        Ok(b)
    }

    /// A clean copy of the files as they are, or of the commit.
    fn fresh(&self, place: &mut Place, state: &State, new: bool) -> Result<PathBuf> {
        let dir = place.copy(&self.root, state, self.boxed, &self.cancel)?;
        match new {
            true => state.bring(&self.root, &dir)?,
            false => state.bring_kept(&self.root, &dir)?,
        }
        place.tidy();
        Ok(dir)
    }

    /// A test that fails only sometimes can fail with the changes and pass at the commit by chance. So before
    /// anybody is blamed, both run again, each time in a new copy. Only another answer for the same code takes
    /// the blame away, and only from the tests that gave it. Those come back too.
    ///
    /// A test that fails every other time gets through a round once in 8 times or less, and once in 4 if the
    /// check is too slow to try a failure twice.
    #[allow(clippy::too_many_arguments)]
    fn confirm(
        &self,
        place: &mut Place,
        line: &str,
        took: Duration,
        now: &Run,
        old: &Run,
        b: Before,
        known: Option<Vec<String>>,
        again: impl Fn(&Game, &mut Place, bool, Option<&str>) -> Result<Option<Run>>,
    ) -> (Before, Vec<String>) {
        // Where the copy and the folder did not agree, only a test that failed in both can say something.
        let differs = known.is_some();
        let known = known.unwrap_or_default();
        let sure = match &b {
            Before::Passed => now.check.failed.iter().any(|t| !known.contains(t)),
            Before::Some { new, .. } => new.iter().any(|t| !known.contains(t)),
            _ => false,
        };
        if differs && !sure {
            return (Before::Unknown(DIFFERS.into()), vec![]);
        }
        // An empty name stands for the whole check, when the output names nothing or only the count is worse.
        let mut blamed = match &b {
            Before::Passed if !now.check.failed.is_empty() => now.check.failed.clone(),
            Before::Some { new, .. } if !new.is_empty() => new.clone(),
            // What a compiler says is no matter of chance.
            Before::Passed | Before::Worse(_)
                if now.check.failed.is_empty() && broken_code(&now.check.text) =>
            {
                return (b, vec![]);
            }
            Before::Passed | Before::Worse(_) => vec![String::new()],
            _ => return (b, vec![]),
        };
        blamed.retain(|t| !known.contains(t));
        self.ui.event(Event::Notice("It looks broken. Testing it again to be sure.".into()));
        let rounds = match took {
            // Here some tests are flaky for sure, so a failure that keeps coming proves less.
            _ if differs => 6,
            t if t <= SLOW => 3,
            t if t <= VERY_SLOW => 2,
            _ => 1,
        };
        let broken = |r: &Run| r.counts.broken.unwrap_or(0);
        // With fewer results than before, a test that is not named may not have run.
        let whole =
            |r: &Run| r.check.ok || tally(&r.counts).zip(tally(&now.counts)).is_some_and(|(r, n)| r.0 >= n.0);
        // Several tests can share a name, and one of them may have failed there all along.
        let each = [now, old].iter().all(|r| r.counts.each.is_some());
        let named = |r: &Run, t: &String| match &r.counts.each {
            Some(all) if each => all.iter().filter(|n| *n == t).count(),
            _ => usize::from(r.check.failed.contains(t)),
        };
        // Without all names there is only yes or no.
        let least = |r: &Run, t: &String| if r.counts.each.is_some() { named(now, t) } else { 1 };
        let passes = |r: &Run, t: &String| match t.is_empty() {
            true => r.check.ok || whole(r) && broken(r) < broken(now),
            false => named(r, t) < least(r, t) && whole(r),
        };
        let fails = |r: &Run, t: &String| match t.is_empty() {
            true if old.check.ok => !r.check.ok || !r.counts.flaky.is_empty(),
            true => broken(r) > broken(old) && broken(r) >= broken(now),
            false => named(r, t) > named(old, t) || r.counts.flaky.contains(t),
        };
        // Alone they are quick, but a test can fail only because of what runs before it.
        let mut few = results::only(line, &blamed).filter(|_| took > SLOW && !blamed[0].is_empty());
        let (mut unsteady, mut there) = (known, false);
        // A run that was cut off or could not start says nothing, so what was seen before still counts.
        let mut run =
            |new: bool, few: Option<&str>| again(self, place, new, few).ok().flatten().filter(Run::ended);
        for _ in 0..rounds {
            let mut r = run(true, few.as_deref());
            if few.is_some() && r.as_ref().is_none_or(|r| blamed.iter().any(|t| named(r, t) < least(r, t))) {
                few = None;
                r = run(true, None);
            }
            let Some(r) = r else { break };
            unsteady.extend(blamed.extract_if(.., |t| passes(&r, t)));
            if blamed.is_empty() {
                break;
            }
            let Some(r) = run(false, few.as_deref()) else { break };
            let seen = unsteady.len();
            unsteady.extend(blamed.extract_if(.., |t| fails(&r, t)));
            there |= unsteady.len() > seen;
            if blamed.is_empty() {
                break;
            }
        }
        let b = match b {
            _ if unsteady.is_empty() => b,
            _ if blamed.is_empty() && there => {
                Before::Unknown("tests fail there too, but only sometimes".into())
            }
            _ if blamed.is_empty() => Before::Unknown(
                "the same code failed and then passed. The tests are flaky, or the changes made them so"
                    .into(),
            ),
            Before::Some { old, passed, .. } => Before::Some { old, new: blamed, passed },
            _ => Before::Some { old: vec![], new: blamed, passed: true },
        };
        unsteady.retain(|t| !t.is_empty());
        (b, unsteady)
    }

    /// Other tests failed in the copy than in the user's folder. Either some of them are flaky, or the copy lacks
    /// something, and then it proves nothing. Whatever is missing is missing every time. So each test that
    /// failed in one place only has to pass there too, in another run of the same code. Returns these tests,
    /// if the others kept failing in both places.
    fn settle(
        &self,
        place: &mut Place,
        line: &str,
        now: &Run,
        same: &Run,
        took: Duration,
        again: impl Fn(&mut Place) -> Result<Option<Run>>,
    ) -> Option<Vec<String>> {
        // It can take twenty runs until this is sure, which is too long for a slow check.
        if took > SLOW {
            return None;
        }
        let set = |r: &Run| r.check.failed.iter().cloned().collect::<BTreeSet<_>>();
        let (here, there) = (set(now), set(same));
        let mut both: BTreeSet<String> = here.intersection(&there).cloned().collect();
        let mut open = [&here - &there, &there - &here];
        let mut unsteady: Vec<String> = open.iter().flatten().cloned().collect();
        let notes = place.base.join("notes");
        self.ui.event(Event::Notice("Tests fail differently in a copy. Testing it again.".into()));
        for _ in 0..3 {
            for (i, first) in [now, same].into_iter().enumerate() {
                if both.is_empty() {
                    return None;
                }
                if open[i].is_empty() {
                    continue;
                }
                let run = match i {
                    0 => self.run(&self.root, &notes, line),
                    _ => again(place),
                };
                let r = run.ok().flatten().filter(Run::ended)?;
                // With fewer results than before, a test that is not named may not have run.
                let whole =
                    r.check.ok || tally(&r.counts).zip(tally(&first.counts)).is_some_and(|(r, n)| r.0 >= n.0);
                if !whole {
                    continue;
                }
                open[i].retain(|t| r.check.failed.contains(t));
                unsteady.extend(both.iter().filter(|t| !r.check.failed.contains(t)).cloned());
                both.retain(|t| r.check.failed.contains(t));
            }
        }
        (open.iter().all(BTreeSet::is_empty) && !both.is_empty()).then_some(unsteady)
    }

    /// The same for `npm test` with a script like `lint && test`, step by step, because a step that fails
    /// hides the ones after it. `None` when the script cannot be taken apart safely.
    fn by_steps(
        &mut self,
        place: &mut Place,
        now: &Run,
        eyes: &Eyes,
        point: &Point,
    ) -> Result<Option<Verdict>> {
        // Later steps run although one failed, and that can be `npm publish`. The sandbox holds it back.
        let name = script_of(&self.line).filter(|_| self.boxed && cfg!(unix));
        let read = |text: &str| name.and_then(|n| chain(text, n));
        let Some((script, steps)) =
            fs::read_to_string(self.root.join("package.json")).ok().and_then(|t| read(&t))
        else {
            return Ok(None);
        };
        // At the commit the script has to be the same, or the steps cannot be compared.
        let old = eyes.ask(&["show", &format!("{}:package.json", point.commit)]).ok().and_then(|t| read(&t));
        let shell = fs::read_to_string(self.root.join(".npmrc")).unwrap_or_default();
        if old.is_none_or(|o| o.0 != script) || shell.contains("script-shell") {
            return Ok(None);
        }
        let mut state = State::read(eyes, point)?;
        let dir = place.copy(&self.root, &state, self.boxed, &self.cancel)?;
        state.bring(&self.root, &dir)?;
        let began = Instant::now();
        let Some(mut same) = self.each_step(place, &dir, &script, &steps)? else { return Ok(None) };
        let mut took = began.elapsed();
        let failing = |all: &[Run]| all.iter().position(|r| !r.check.ok);
        // In the user's folder everything stopped at the first step that failed.
        let is_alike = |all: &[Run], i: usize| alike(now, &all[i], to_the_end(&steps[i]) != steps[i]);
        let named = |r: &Run| now.check.failed.is_empty() || !r.check.failed.is_empty();
        let fits = |all: &[Run]| {
            all.iter().all(Run::ended) && failing(all).is_some_and(|i| named(&all[i]) && is_alike(all, i))
        };
        if failing(&same).is_none() {
            return Ok(Some(self.decide(now, Before::OnlyHere)));
        }
        if !fits(&same)
            && let Some(more) = state.with_ignored(&self.root, &redactor(&self.router, &self.root))
        {
            self.ui.event(Event::Notice(ONCE_MORE.into()));
            let began = Instant::now();
            let run =
                self.fresh(place, &more, true).and_then(|dir| self.each_step(place, &dir, &script, &steps));
            match run.ok().flatten().filter(|all| fits(all)) {
                Some(all) => {
                    self.brought = more.brought.clone();
                    (state, same, took) = (more, all, began.elapsed())
                }
                None => state.brings_nothing = true,
            }
        }
        let first = failing(&same).ok_or(DIFFERS)?;
        if !same.iter().all(Run::ended) {
            return Err(state.lacks("the tests did not run to their end in a clean copy of your project"));
        }
        let mut known = match is_alike(&same, first) {
            true => None,
            false => {
                let again = |place: &mut Place| {
                    let dir = self.fresh(place, &state, true)?;
                    Ok(self.each_step(place, &dir, &script, &steps)?.map(|mut all| all.swap_remove(first)))
                };
                Some(
                    self.settle(place, &self.line, now, &same[first], took, again)
                        .ok_or_else(|| state.lacks(DIFFERS))?,
                )
            }
        };
        let dir = place.copy(&self.root, &state, self.boxed, &self.cancel)?;
        state.bring_kept(&self.root, &dir)?;
        let began = Instant::now();
        let Some(old) = self.each_step(place, &dir, &script, &steps)? else { return Ok(None) };
        let took = began.elapsed();
        let both = tally_steps(&same).zip(tally_steps(&old));
        (self.now, self.then) = both.map_or((None, None), |(a, b)| (Some(a), Some(b)));
        let seen = |i: usize| (i == first).then_some(&now.counts.extras);
        let fixed = |i: usize| (0..i).any(|k| same[k].check.ok && !old[k].check.ok);
        let (mut all, mut unsteady) = (vec![], vec![]);
        for (i, step) in steps.iter().enumerate().filter(|(i, _)| !same[*i].check.ok) {
            let (now, old) = (&same[i], &old[i]);
            // What an earlier step did not prepare there can be the reason for other failures.
            let helped = !old.check.ok && fixed(i);
            let b = match helped {
                true => Err("an earlier step failed there and passes now".into()),
                false => self
                    .compare(place, &dir, &to_the_end(step), point, &state, now, old)
                    .map(|b| self.with_limits(step, now, old, b))
                    .map(|b| self.with_extras(step, seen(i), now, old, b)),
            };
            // The steps before it may prepare something, so all of them run again.
            let again = |g: &Game, place: &mut Place, new: bool, _: Option<&str>| {
                let dir = g.fresh(place, &state, new)?;
                Ok(g.each_step(place, &dir, &script, &steps)?.map(|mut all| all.swap_remove(i)))
            };
            let b = b.unwrap_or_else(Before::Unknown);
            let (b, more) =
                self.confirm(place, &self.line, took, now, old, b, known.take_if(|_| i == first), again);
            unsteady.extend(more);
            let mut v = self.decide_and_hint(now, b, Some(&old.counts));
            if v.output.is_empty() && now.check.failed.is_empty() {
                v.output = end_of(&now.check.text);
            }
            all.push((redactor(&self.router, &self.root).clean(&crate::text::one_line(step, 60)), v));
        }
        self.unsteady = unsteady;
        let mut v = together(all);
        v.passed = same.iter().filter_map(|r| r.counts.passed).reduce(u32::saturating_add);
        Ok(Some(v))
    }

    /// Runs each step of the script in `dir`, also after one that fails. Npm itself starts them, so that they
    /// find the same programs and the same environment as always.
    fn each_step(
        &self,
        place: &Place,
        dir: &Path,
        script: &str,
        steps: &[String],
    ) -> Result<Option<Vec<Run>>> {
        let mut out = vec![];
        for (i, step) in steps.iter().enumerate() {
            let file = format!("step-{}", i + 1);
            // Npm gives it `-c` and the script. Anything else is something that we do not know.
            let text = format!(
                "#!/bin/sh\n[ \"$1\" = -c ] && [ \"$2\" = {} ] && [ $# = 2 ] || {{ echo '{NOT_SPLIT}'; exit 1; }}\n\
                 unset npm_config_script_shell\nexec sh -c {}\n",
                crate::text::quote(script),
                crate::text::quote(&to_the_end(step)),
            );
            let path = place.base.join(&file);
            fs::write(&path, text).map_err(|e| e.to_string())?;
            #[cfg(unix)]
            fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o700))
                .map_err(|e| e.to_string())?;
            // The copy is two folders further in.
            let line = self.line.replacen("npm ", &format!("npm --script-shell=../../{file} "), 1);
            let run = self.in_copy(place, dir, &line)?;
            if run.check.text.contains(NOT_SPLIT) {
                return Ok(None);
            }
            out.push(run);
        }
        Ok(Some(out))
    }

    /// The verdict, and which of the new failures may only show what the sandbox closes. That never changes
    /// the verdict: a test that the change broke can say the same. `old` is what the commit counted.
    fn decide_and_hint(&self, now: &Run, before: Before, old: Option<&Checked>) -> Verdict {
        let mut v = self.decide(now, before);
        // Also for a test that passed before: the code may do something now that the sandbox does not allow.
        if let (Call::NoGood, Some(old)) = (v.call, old) {
            let clean = redactor(&self.router, &self.root);
            let hint = self.hint(&v.failed, &now.counts.blocked, &old.blocked);
            v.notes.extend(hint.iter().map(|h| clean.clean(h)));
        }
        v
    }

    fn hint(&self, failed: &[String], here: &Blocked, there: &Blocked) -> Vec<String> {
        const MOST: usize = 3;
        let note = |who: &str, line: &str| {
            let why =
                if self.boxed { "the sandbox" } else { "something that is not allowed or missing here" };
            let line = crate::text::one_line(line, 100);
            format!("{who} may fail only because of {why}: {line}. To know, run it yourself: {}", self.line)
        };
        let (tied, rest): (Vec<&String>, Vec<&String>) =
            failed.iter().partition(|t| here.own.contains_key(*t));
        let mut out: Vec<String> = tied
            .iter()
            .filter_map(|t| {
                Some(note(&format!("`{}`", crate::text::one_line(t, 80)), here.own[*t].as_ref()?))
            })
            .collect();
        let more = out.len().saturating_sub(MOST);
        out.truncate(MOST);
        if more > 0 {
            out.push(format!("The same goes for {more} more."));
        }
        // Nobody knows whose line this is. What was printed there as well is no reason.
        if (!rest.is_empty() || failed.is_empty()) && here.loose.len() > there.loose.len() {
            let who = match rest.len() {
                0 => "The check".into(),
                n => format!("Some of these ({n})"),
            };
            let who = if rest.len() == 1 { format!("`{}`", crate::text::one_line(rest[0], 80)) } else { who };
            out.extend(here.loose.last().map(|l| note(&who, l)));
        }
        out
    }

    /// The same tests can fail as before while the check fails for one more reason: a limit for coverage that
    /// is missed only now. That is new if the run there shows that it measured coverage, or passed.
    fn with_limits(&self, line: &str, same: &Run, old: &Run, before: Before) -> Before {
        let (now, then) = (&same.counts.coverage, &old.counts.coverage);
        let known = |l: &&(String, String)| then.missed.iter().any(|t| t.0 == l.0);
        let Some((_, missed)) = now.missed.iter().find(|l| !known(l)) else {
            let heard = |l: &&(String, String)| known(l) || then.unsure.iter().any(|t| t.0 == l.0);
            return match (&before, now.unsure.iter().find(|l| !heard(l))) {
                (Before::Some { new, .. }, Some((_, line))) if new.is_empty() => Before::Unknown(format!(
                    "the output says that a limit for coverage is missed now ({line}), but a test may have printed that"
                )),
                _ => before,
            };
        };
        let failed = &same.check.failed;
        let passed = matches!(before, Before::Passed) && failed.is_empty();
        let why = match &before {
            Before::Some { new, .. } if new.is_empty() => String::new(),
            Before::Unknown(why) => format!("{why}, and "),
            _ if passed => String::new(),
            // It is NO GOOD already.
            _ => return before,
        };
        // Of several steps, another one may have measured there.
        let shown = then.measured && !old.counts.cut && !steps_after(line, &self.root);
        // Where the tests cannot be compared, as when they are flaky, the coverage cannot either.
        if shown && !why.is_empty() {
            return Before::Unknown(format!("{why}a limit for coverage is missed now ({missed})"));
        }
        if passed || shown {
            let old = failed.iter().filter(|t| old.check.failed.contains(t)).cloned().collect();
            return Before::Limit { line: missed.clone(), old, passed };
        }
        Before::Unknown(format!(
            "{why}a limit for coverage is missed now ({missed}), but the run there does not show whether it was missed too"
        ))
    }

    /// The same for what fails outside of the tests: it can be new although every failing test is old. `first`
    /// is what the run in the user's folder said, if it came that far.
    fn with_extras(
        &self,
        line: &str,
        first: Option<&Extras>,
        same: &Run,
        old: &Run,
        before: Before,
    ) -> Before {
        let (now, then) = (&same.counts.extras, &old.counts.extras);
        let (snapshots, errors) = (new(&now.obsolete, &then.obsolete), new(&now.errors, &then.errors));
        // An error that comes only sometimes says little.
        let once = first.map_or(vec![], |f| new(&f.errors, &now.errors));
        let once: Vec<&String> = once.into_iter().filter(|e| !then.errors.contains(e)).collect();
        let again = first.is_none_or(|f| errors.iter().all(|e| f.errors.contains(e)));
        // With others gone, it can be an old one in other words.
        let more = !errors.is_empty() && new(&then.errors, &now.errors).is_empty() && again;
        let what = match (snapshots.first(), errors.first().or(once.first())) {
            (Some(s), _) => format!("an obsolete snapshot, {s}"),
            (_, Some(e)) => format!("an unhandled error, {e}"),
            _ => return before,
        };
        let failed = &same.check.failed;
        let shown = then.summed && !old.counts.cut && !steps_after(line, &self.root);
        let sure = shown && (more || !snapshots.is_empty());
        let old = || failed.iter().filter(|t| old.check.failed.contains(t)).cloned().collect();
        match before {
            Before::Passed if failed.is_empty() => Before::Extra { what, old: vec![], passed: true },
            Before::Some { new, .. } if new.is_empty() && sure => {
                Before::Extra { what, old: old(), passed: false }
            }
            Before::Some { new, .. } if new.is_empty() => Before::Unknown(format!(
                "something outside of the tests fails now, {what}, and it is not clear whether that is new or comes only sometimes"
            )),
            Before::Unknown(_) if failed.is_empty() && sure => {
                Before::Extra { what, old: vec![], passed: false }
            }
            Before::Unknown(why) => {
                Before::Unknown(format!("{why}, and something outside of the tests fails now, {what}"))
            }
            // It is NO GOOD already.
            _ => before,
        }
    }

    /// Compares two runs of `line` in copies: of the files as they are, and of the commit in `dir`.
    #[allow(clippy::too_many_arguments)]
    fn compare(
        &self,
        place: &Place,
        dir: &Path,
        line: &str,
        point: &Point,
        state: &State,
        same: &Run,
        old: &Run,
    ) -> Result<Before> {
        let unknown = |s: &str| Ok(Before::Unknown(s.into()));
        let failed: BTreeSet<&String> = same.check.failed.iter().collect();
        if old.check.ok {
            return Ok(match () {
                _ if !old.counts.flaky.is_empty() => Before::Unknown("the tests are flaky there".into()),
                _ if no_tests(&old.check.text, old.counts.passed) => {
                    Before::Worse("there were no tests".into())
                }
                _ => Before::Passed,
            });
        }
        if !old.ended() {
            return unknown("the tests did not run to their end there");
        }
        if no_tests(&old.check.text, old.counts.passed) {
            return Ok(Before::Worse("no tests ran".into()));
        }
        // Where a step that failed hides the next one, both have to stop at the same step.
        let stops = steps_after(line, &self.root);
        let known = |f: &String| failed.contains(f);
        let reached = !stops || !old.check.failed.is_empty() && old.check.failed.iter().all(known);
        let lost = same.counts.lost || old.counts.lost;
        let more = match (same.counts.broken, old.counts.broken) {
            _ if lost => None,
            (Some(a), Some(b)) if a > b && !old.counts.early && !old.counts.cut && reached => {
                Some(Before::Worse(format!("only {b} failed")))
            }
            _ => None,
        };
        let ran = |r: &Run| r.counts.passed.unwrap_or(0) > 0 || !r.check.failed.is_empty();
        if ran(old) && !ran(same) && broken_code(&same.check.text) {
            // XCTest says when it starts, and by then it is built.
            let now = match same.check.text.contains("Test Suite '") {
                true => "they stop in the middle",
                false => "the code cannot be read or built",
            };
            return Ok(Before::Worse(format!("the tests ran, and now {now}")));
        }
        // There every test passed, and only something outside of them failed.
        let c = &old.counts;
        let alone = !c.extras.is_empty() && c.extras.summed && !c.cut && !lost && !stops;
        let all_passed = c.passed > Some(0) && c.broken.unwrap_or(0) == 0 && c.places.is_empty();
        if alone && all_passed && old.check.failed.is_empty() && !failed.is_empty() {
            return Ok(Before::Some { old: vec![], new: same.check.failed.clone(), passed: false });
        }
        if failed.is_empty() || old.check.failed.is_empty() {
            return more.map_or_else(|| unknown(NAMELESS), Ok);
        }
        // Several tests can share a name, so each failure there explains one here.
        let whole = |r: &Run| r.counts.each.clone().filter(|_| !r.counts.cut);
        let all = whole(same).zip(whole(old));
        let mut new: Vec<String> = match &all {
            Some((now, then)) => {
                let mut left = then.clone();
                let mut new = now.clone();
                new.retain(|n| left.iter().position(|o| o == n).map(|i| left.swap_remove(i)).is_none());
                new
            }
            None => same.check.failed.clone(),
        };
        // `each` has the names of groups too.
        new.retain(|n| failed.contains(n) && (all.is_some() || !old.check.failed.contains(n)));
        let mut seen = BTreeSet::new();
        new.retain(|n| seen.insert(n.clone()));
        let before: Vec<String> =
            same.check.failed.iter().filter(|f| old.check.failed.contains(f)).cloned().collect();
        // The same tests ran at both, and each failure has a name.
        let (a, b) = (&same.counts, &old.counts);
        let all_ran = self.same_tests
            && tally(a).is_some()
            && tally(a) == tally(b)
            && b.broken == Some(old.check.failed.len() as u32);
        if !new.is_empty() {
            let passed = all_ran || self.passed_there(place, dir, &new)?;
            if !passed && !(whole(old).is_some() && reached) {
                return more
                    .map_or_else(|| unknown("other tests failed there, and these may not have run"), Ok);
            }
            // They passed there, whatever the reason for the others is.
            return Ok(Before::Some { old: before, new, passed });
        }
        if let Some(more) = more {
            return Ok(more);
        }
        if !point.sure {
            return Ok(Before::Unknown(
                    "it is the same one commit earlier, which may be part of the same work. Name an older commit with --since".into(),
                ));
        }
        // Failing there can have other reasons than the code, so nothing else may explain it.
        if let Some(why) = &state.doubt {
            return unknown(why);
        }
        // Pytest names the file and the class with each test.
        let full = failed.iter().all(|f| f.contains(".py::"));
        let elsewhere = |p: &String| !old.counts.places.contains(p);
        if !full && same.counts.places.iter().any(elsewhere) {
            if all.is_some() && !stops {
                return Ok(Before::Worse("tests with the same names failed, but in other places".into()));
            }
            return unknown("tests with the same names failed there, but perhaps others");
        }
        if all.is_none() {
            return unknown("the check fails there too, but its output does not name every failure");
        }
        if let Some(name) = before.iter().find(|n| !same.counts.same_test(&old.counts, n)) {
            let name = crate::text::one_line(name, 80);
            return Ok(Before::Unknown(format!(
                "more than one test is called `{name}`, and perhaps another one of them failed there"
            )));
        }
        if stops {
            return unknown(
                "the check has several steps and stops at the first failure, so some tests may not have run",
            );
        }
        static PYTEST: OnceLock<Regex> = OnceLock::new();
        // A tool that does not fit the project can break every test. Then none of them can show anything.
        let none = |r: &Run| match r.counts.passed {
            Some(n) => n == 0,
            // Pytest leaves out what is zero. Other tools may just not say it.
            None => finds(&PYTEST, r"(?m)^=* ?\d+ (failed|errors?)\b.* in [\d.]+s", &r.check.text),
        };
        if before.len() > 1 && none(same) && none(old) {
            return unknown("no test passes there either, so the tests cannot show what changed");
        }
        Ok(Before::Some { old: before, new: vec![], passed: false })
    }

    /// Whether fewer tests ran than at the commit, or more were skipped. After a failure both runs are
    /// there already. When all is well it costs one more run, so that happens only when something changed
    /// that can leave tests out: lines gone from a test, a word such as `skip` added, or test settings.
    fn count(&mut self, place: &mut Place, eyes: &Eyes, looked: &Looked, v: &mut Verdict) {
        let Some(now) = self.now.clone() else { return };
        v.skipped = now.skipped;
        let (Some(here), Ok(point)) = (tally(&now), self.point.clone()) else { return };
        let quiet = matches!(v.call, Call::Touchdown) || here.0 == 0;
        if self.then.is_none() && !(looked.can_leave_out && quiet) {
            return;
        }
        let checked = self.then.is_some();
        match self.counted_there(place, eyes, &point, here) {
            Ok(there) => {
                v.before = Some(there);
                if there.0 > here.0 || there.1 < here.1 {
                    let tests = |n: u32| if n == 1 { "1 test".to_string() } else { format!("{n} tests") };
                    let mut s = format!("{} ran here. At {}, {} ran.", tests(here.0), point.short, tests(there.0));
                    if here.1 + there.1 > 0 {
                        s += &format!(" Skipped or expected to fail: {} now, {} then.", here.1, there.1);
                    }
                    v.notes.push(s);
                }
            }
            // After a failure the verdict says already what could not be compared.
            Err(_) if checked => {}
            Err(e) => v.notes.push(format!(
                "Tests or their settings changed since {}. How many tests ran then could not be compared: {e}.",
                point.short
            )),
        }
    }

    fn counted_there(
        &mut self,
        place: &mut Place,
        eyes: &Eyes,
        point: &Point,
        here: (u32, u32),
    ) -> Result<(u32, u32)> {
        const SILENT: &str = "the output does not say how many tests ran";
        if let Some(then) = &self.then {
            return tally(then).ok_or(SILENT.into());
        }
        self.ui.event(Event::Notice(format!("Counting the tests of {}.", point.words)));
        let state = State::read(eyes, point)?;
        let dir = place.copy(&self.root, &state, self.boxed, &self.cancel)?;
        state.bring_kept(&self.root, &dir)?;
        let old = self.in_copy(place, &dir, &self.line)?;
        let there = Some(&old).filter(|o| o.ended()).and_then(|o| tally(&o.counts)).ok_or(SILENT)?;
        if there.0 > here.0 || there.1 < here.1 {
            // A copy can run other tests than the user's folder does. Only the difference in the code counts.
            let dir = place.copy(&self.root, &state, self.boxed, &self.cancel)?;
            state.bring(&self.root, &dir)?;
            let same = self.in_copy(place, &dir, &self.line)?;
            if tally(&same.counts) != Some(here) {
                return Err(state.lacks(DIFFERS));
            }
        }
        Ok(there)
    }

    fn in_copy(&self, place: &Place, dir: &Path, line: &str) -> Result<Run> {
        self.cancel.check().map_err(|e| e.message)?;
        let mut line = move_paths(line, &self.root, dir);
        // Git ignores the build folder, so the copy makes its own.
        if line.starts_with("cmake --build build") && !dir.join("build").exists() {
            line = format!("cmake -S . -B build && {line}");
        }
        let run = self.run(dir, &place.base.join("notes-copy"), &line)?;
        self.cancel.check().map_err(|e| e.message)?;
        let mut run = run.ok_or(NOT_HERE)?;
        // People read these lines, and the copy will be gone.
        let home = |s: &mut String| *s = move_paths(s, dir, &self.root);
        home(&mut run.check.text);
        let cover = &mut run.counts.coverage;
        cover.missed.iter_mut().chain(&mut cover.unsure).for_each(|(limit, line)| {
            home(limit);
            home(line);
        });
        run.counts.extras.names().for_each(home);
        let blocked = &mut run.counts.blocked;
        blocked.own.values_mut().flatten().chain(&mut blocked.loose).for_each(home);
        Ok(run)
    }

    /// Whether exactly these tests ran and passed. A test that is not there must not count as passed.
    fn passed_there(&self, place: &Place, dir: &Path, tests: &[String]) -> Result<bool> {
        let Some(line) = results::only(&self.line, tests) else { return Ok(false) };
        if line.starts_with("go ") {
            // Without `-v` it does not say which tests ran.
            let text = self.in_copy(place, dir, &format!("{line} -v"))?.check.text;
            let ran = |t: &String| {
                text.lines().any(|l| {
                    l.trim_start()
                        .strip_prefix("--- PASS: ")
                        .is_some_and(|r| r.split_whitespace().next() == Some(t.as_str()))
                })
            };
            return Ok(tests.iter().all(ran));
        }
        let r = self.in_copy(place, dir, &line)?;
        Ok(r.check.ok && r.counts.flaky.is_empty() && r.counts.passed == Some(tests.len() as u32))
    }
}

/// Whether a run in a copy shows the same failures as the one in the user's folder. `longer`: it was asked to
/// go on after a failure, so it can show more.
fn alike(now: &Run, same: &Run, longer: bool) -> bool {
    let set = |r: &Run| r.check.failed.iter().cloned().collect::<BTreeSet<_>>();
    // Test programs that run side by side can write into each other's lines. Then no name is given, but the
    // count still says whether it is the same. Only the copies are compared.
    let count = |r: &Run| r.counts.broken.filter(|n| *n > 0);
    let nameless = now.check.failed.is_empty() || same.check.failed.is_empty();
    let (here, there) = (set(now), set(same));
    here == there
        || nameless && count(now).is_some() && count(now) == count(same)
        || longer && here.is_subset(&there)
}

/// The name of the script that this command starts, if it does nothing else.
fn script_of(line: &str) -> Option<&str> {
    match line.split_whitespace().collect::<Vec<_>>()[..] {
        ["npm", "test" | "t"] => Some("test"),
        ["npm", "run" | "run-script", name] if !name.starts_with('-') => Some(name),
        _ => None,
    }
}

/// What the shell for one step prints when npm does not start it as we expect.
const NOT_SPLIT: &str = "touchdown ref: the steps could not be taken apart";

/// A script of package.json and its steps, if it is a plain chain like `lint && test`.
fn chain(package: &str, name: &str) -> Option<(String, Vec<String>)> {
    let v: serde_json::Value = serde_json::from_str(package).ok()?;
    let get = |n: &str| v["scripts"][n].as_str().map(str::trim).filter(|s| !s.is_empty());
    if get(&format!("pre{name}")).is_some() || get(&format!("post{name}")).is_some() {
        return None;
    }
    let script = get(name)?;
    let steps = plain_steps(script)?;
    // Npm hands over the script as it stands there.
    (v["scripts"][name].as_str() == Some(script)).then(|| (script.to_string(), steps))
}

/// Takes `a && b` apart. `None` for everything where a step alone could mean something else.
fn plain_steps(script: &str) -> Option<Vec<String>> {
    /// These change the shell itself, and the next step would not know.
    const SHELL: &[&str] = &[
        "cd", "pushd", "popd", "export", "set", "unset", "source", ".", "alias", "exit", "exec", "eval",
        "umask", "ulimit", "trap", "wait", "read", "shift", "return", "readonly", "local", "if", "for",
        "while", "until", "case", "function", "{", "!",
    ];
    let (mut steps, mut step, mut quote) = (vec![], String::new(), None);
    let mut chars = script.chars().peekable();
    while let Some(c) = chars.next() {
        match (quote, c) {
            // A quote inside quotes ends nothing.
            (Some('"'), '\\') if chars.next_if_eq(&'"').is_some() => {
                step.push_str("\\\"");
                continue;
            }
            (_, '$' | '`' | '\\' | '\n') => return None,
            (Some(q), _) if c == q => quote = None,
            (Some(_), _) => {}
            (None, '"' | '\'') => quote = Some(c),
            (None, '&') if chars.next_if_eq(&'&').is_some() => {
                steps.push(std::mem::take(&mut step));
                continue;
            }
            (None, '&' | '|' | ';' | '<' | '>' | '(' | ')' | '#') => return None,
            _ => {}
        }
        step.push(c);
    }
    steps.push(step);
    let steps: Vec<String> = steps.iter().map(|s| s.trim().to_string()).collect();
    let plain = |s: &String| {
        let first = s.split_whitespace().find(|w| !w.contains('=') || w.starts_with(['"', '\'']));
        first.is_some_and(|w| !SHELL.contains(&w))
    };
    (quote.is_none() && (2..=20).contains(&steps.len()) && steps.iter().all(plain)).then_some(steps)
}

/// The counts of all steps that have any.
fn tally_steps(runs: &[Run]) -> Option<Checked> {
    let all: Vec<(u32, u32)> = runs.iter().filter_map(|r| tally(&r.counts)).collect();
    // A step that failed without a count may have run tests or not.
    if all.is_empty() || runs.iter().any(|r| !r.check.ok && tally(&r.counts).is_none()) {
        return None;
    }
    let sum = |f: fn(&(u32, u32)) -> u32| all.iter().map(f).fold(0, u32::saturating_add);
    Some(Checked { ok: true, passed: Some(sum(|t| t.0)), skipped: Some(sum(|t| t.1)), ..Checked::default() })
}

/// One verdict from those of the steps that failed. What is surely new decides, then what nobody knows.
fn together(mut all: Vec<(String, Verdict)>) -> Verdict {
    let rank = |v: &Verdict| match v.call {
        Call::NoGood => 0,
        Call::FailedBefore => 2,
        _ => 1,
    };
    let at = (0..all.len()).min_by_key(|i| rank(&all[*i].1)).unwrap_or(0);
    let (step, mut v) = all.remove(at);
    v.reason = format!("In `{step}`: {}", v.reason);
    for (step, o) in all {
        // Only what counts as much as the first may stand next to it.
        if rank(&o) == rank(&v) {
            add(&mut v.failed, o.failed);
        }
        add(&mut v.failed_before, o.failed_before);
        if o.passed_before != v.passed_before {
            v.passed_before = None;
        }
        v.notes.push(format!("In `{step}`: {}", o.reason));
        add(&mut v.notes, o.notes);
    }
    v
}

/// Several steps can run the same test.
fn add(all: &mut Vec<String>, more: Vec<String>) {
    for m in more {
        if !all.contains(&m) {
            all.push(m);
        }
    }
}

/// .NET can test a project for several versions at once, and then they write into each other's lines.
fn in_turn(line: &str) -> String {
    static NET: OnceLock<Regex> = OnceLock::new();
    let net = NET.get_or_init(|| Regex::new(r"(^|[;&|(]\s*)dotnet test( |$)").expect("built-in pattern"));
    match line.contains("TestTfmsInParallel") {
        true => line.into(),
        false => net.replace_all(line, "${1}dotnet test -p:TestTfmsInParallel=false${2}").into_owned(),
    }
}

/// The same check, but it goes on after a test program or a part of the project that fails.
fn to_the_end(line: &str) -> String {
    static TOOL: OnceLock<Regex> = OnceLock::new();
    let tool = TOOL.get_or_init(|| {
        Regex::new(r"(^|[\s;&|(])(cargo(?: \+\S+)? test|\S*gradlew|gradle|\S*mvnw?)( |$)")
            .expect("built-in pattern")
    });
    let new = tool.replace_all(line, |c: &regex::Captures| {
        let (tool, end) = (&c[2], &c[3]);
        let (known, word): (&[&str], &str) = match tool.rsplit('/').next().unwrap_or(tool) {
            t if t.starts_with("cargo") => (&["--no-fail-fast"], "--no-fail-fast"),
            t if t.starts_with("gradle") => (&["--continue"], "--continue"),
            _ => (&["-fae", "-fn", "-ff", "--fail-"], "-fae"),
        };
        match known.iter().any(|k| line.contains(k)) {
            true => c[0].to_string(),
            false => format!("{}{tool} {word}{end}", &c[1]),
        }
    });
    static PYTEST: OnceLock<Regex> = OnceLock::new();
    let pytest = PYTEST.get_or_init(|| {
        Regex::new(r"(^|[;&|(]\s*| -m |\brun )((?:\S*/)?(?:pytest|py\.test))( |$)").expect("built-in pattern")
    });
    let word = "--continue-on-collection-errors";
    match line.contains(word) {
        true => new.into_owned(),
        false => pytest.replace_all(&new, format!("${{1}}${{2}} {word}${{3}}")).into_owned(),
    }
}

/// Whether this check has several steps with tests, so that a failure in one hides the next.
fn steps_after(line: &str, root: &Path) -> bool {
    let all = steps(line, root);
    let stops = |s: &String| {
        let has = |w: &str| {
            s.split_whitespace().any(|x| x == w || x.strip_prefix(w).is_some_and(|r| r.starts_with('=')))
        };
        ["--bail", "--fail-fast", "-failfast", "--failfast", "--stop-on-failure"].iter().any(|w| has(w))
            || has("pnpm") && (has("-r") || has("--recursive")) && !has("--no-bail")
            || has("lerna") && !has("--no-bail")
            || has("turbo") && !has("--continue")
            // What is left of these are steps that were not found, or are in a Taskfile, which is not read
            // here. There may be several.
            || matches!(s.split_whitespace().next(), Some("task" | "just" | "make" | "gmake"))
    };
    all.len() > 1 || all.iter().any(stops) || set_to_stop(root)
}

/// Whether RSpec or PHPUnit is set to stop at the first failure in the files of the project.
fn set_to_stop(root: &Path) -> bool {
    static RSPEC: OnceLock<Regex> = OnceLock::new();
    static HELPER: OnceLock<Regex> = OnceLock::new();
    static PHPUNIT: OnceLock<Regex> = OnceLock::new();
    let is = |file: &str, re: &'static OnceLock<Regex>, pattern: &str| {
        let re = re.get_or_init(|| Regex::new(pattern).expect("built-in pattern"));
        fs::read_to_string(root.join(file)).is_ok_and(|t| re.is_match(&t))
    };
    let helper = r"(?m)^[^#\n]*\bfail_fast\s*=\s*(true|\d)";
    let phpunit = r#"\bstopOn(Failure|Error|Defect)\s*=\s*["']true"#;
    is(".rspec", &RSPEC, r"(?m)^[^#\n]*--fail-fast")
        || ["spec/spec_helper.rb", "spec/rails_helper.rb"].iter().any(|f| is(f, &HELPER, helper))
        || ["phpunit.xml", "phpunit.xml.dist", "phpunit.dist.xml"].iter().any(|f| is(f, &PHPUNIT, phpunit))
}

/// The steps of a command that can run tests. Follows the scripts of package.json and the recipes of a
/// Makefile or a justfile, because there the steps are.
fn steps(line: &str, root: &Path) -> Vec<String> {
    whole_steps(line, root, 0).into_iter().map(|s| s.0).filter(|s| !s.is_empty()).collect()
}

/// Each step, and how it is written with what stands before the program, such as `CI=1 npx`. The first is empty
/// for what changes the steps after it, such as `cd`.
fn whole_steps(line: &str, root: &Path, deep: usize) -> Vec<(String, String)> {
    /// First words of steps that run no tests.
    const OTHER: &[&str] = &[
        "eslint",
        "prettier",
        "tsc",
        "vue-tsc",
        "biome",
        "standard",
        "xo",
        "oxlint",
        "stylelint",
        "dprint",
        "rimraf",
        "rm",
        "mkdir",
        "cd",
        "cp",
        "mv",
        "echo",
        "printf",
        "date",
        "export",
        "set",
        "unset",
        "source",
        ".",
        "[",
        "test",
        "true",
        "cmake",
        "tsup",
        "rollup",
        "esbuild",
        "webpack",
        "vite",
        "swc",
        "babel",
        "black",
        "ruff",
        "flake8",
        "mypy",
        "isort",
        "pylint",
        "pyright",
        "gofmt",
        "sleep",
        "clang-format",
        "rubocop",
        "publint",
        "attw",
    ];
    let mut out = vec![];
    // Scripts can call each other in a circle.
    if deep > 5 {
        return out;
    }
    for step in line.split("&&").flat_map(str::lines) {
        let step = step.trim().trim_start_matches(['@', '-', '+', '(']);
        // `CI=1 npx jest`
        let skip = |w: &&str| {
            matches!(*w, "npx" | "cross-env" | "env" | "bunx" | "exec")
                || w.contains('=') && !w.starts_with('-')
        };
        let words: Vec<&str> = step.split_whitespace().skip_while(skip).collect();
        let deeper = match words[..] {
            ["npm" | "pnpm" | "yarn" | "bun", "run" | "run-script", name, ..] => scripts(root, name),
            ["npm" | "pnpm" | "yarn", "test" | "t", ..] => scripts(root, "test"),
            ["yarn" | "pnpm", name, ..] => scripts(root, name),
            ["make" | "$(MAKE)" | "gmake", name] => {
                recipe(root, &["Makefile", "makefile", "GNUmakefile"], "make", name)
            }
            ["just", name] => touchdown_brain::just_file(root)
                .and_then(|f| recipe(root, &[f.file_name()?.to_str()?], "just", name)),
            _ => None,
        };
        let first = words.first().map_or("", |w| w.rsplit('/').next().unwrap_or(w));
        let build = matches!(
            words[..],
            ["cargo", "fmt" | "clippy" | "build" | "check", ..]
                | ["go", "vet" | "build" | "generate", ..]
                | ["npm" | "pnpm" | "yarn", "ci" | "install", ..]
                | ["python" | "python3", "-m", "black" | "ruff" | "flake8" | "mypy" | "isort" | "pip", ..]
        );
        match deeper {
            Some(lines) => out.extend(whole_steps(&lines, root, deep + 1)),
            None if words.is_empty() && !step.is_empty()
                || matches!(first, "cd" | "export" | "set" | "unset" | "source" | ".") =>
            {
                out.push((String::new(), step.into()))
            }
            None if words.is_empty() || OTHER.contains(&first) || build => {}
            // The others only print what was measured.
            None if first == "coverage" && words.get(1) != Some(&"run") => {}
            None => out.push((words.join(" "), step.into())),
        }
    }
    out
}

/// The test tools that `line` starts, without what runs before and after them. `None` when there are none that we
/// know, or nothing else.
fn tests_alone(line: &str, root: &Path) -> Option<String> {
    static TOOL: OnceLock<Regex> = OnceLock::new();
    let tool = TOOL.get_or_init(|| {
        Regex::new(concat!(
            r"^(?:(?:npx|bunx|cross-env|env|[A-Za-z_]\w*=\S*) +)*(?:(?P<node>jest|vitest|mocha|ava|tap|tape|uvu)",
            r"|node (?:\S+ )*--test|(?:\S*/)?(?:pytest|py\.test|phpunit|rspec)|(?:\S*/)?python[\d.]* -m (?:pytest|unittest)",
            r"|(?:cargo|go) test)(?: |$)"
        ))
        .expect("built-in pattern")
    });
    let mut found = vec![];
    for (step, whole) in whole_steps(line, root, 0) {
        // Then the tests need what stands before them.
        if step.is_empty() {
            return None;
        }
        let Some(c) = tool.captures(&whole) else { continue };
        // Npm finds the programs of the project itself, a shell does not.
        let own =
            c.name("node").filter(|m| !["npx ", "bunx "].iter().any(|n| whole[..m.start()].contains(n)));
        let line = match own {
            Some(m) => format!("{}npx {}", &whole[..m.start()], &whole[m.start()..]),
            None => whole,
        };
        // Only a part of something larger, such as `if`, or cut in the middle of quoted words.
        let odd = |q: char| line.matches(q).count() % 2 == 1;
        if line.contains([';', '(', ')', '`', '#']) || line.ends_with('\\') || odd('\'') || odd('"') {
            return None;
        }
        if !found.contains(&line) {
            found.push(line);
        }
    }
    let all = found.join(" && ");
    (!all.is_empty() && all != line.trim()).then_some(all)
}

/// No test passed or failed, as far as the output says.
fn no_result(c: &Checked) -> bool {
    c.failed.is_empty() && c.passed.unwrap_or(0) == 0 && c.broken.unwrap_or(0) == 0
}

/// A script of package.json, with what npm runs before and after it.
fn scripts(root: &Path, name: &str) -> Option<String> {
    let text = fs::read_to_string(root.join("package.json")).ok()?;
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    let get = |n: String| v["scripts"][n.as_str()].as_str().unwrap_or("").to_string();
    let own = Some(get(name.into())).filter(|s| !s.is_empty())?;
    Some([get(format!("pre{name}")), own, get(format!("post{name}"))].join("\n"))
}

/// The lines of a recipe, after the recipes that it asks for.
fn recipe(root: &Path, files: &[&str], tool: &str, name: &str) -> Option<String> {
    let text = files.iter().find_map(|f| fs::read_to_string(root.join(f)).ok())?.replace("\\\n", " ");
    let is = |l: &str, name: &str| {
        let head = l.split_once(':').filter(|(_, rest)| !rest.starts_with('=')).map_or("", |x| x.0);
        !l.starts_with([' ', '\t']) && head.trim_start_matches('@').split_whitespace().any(|w| w == name)
    };
    let mut lines = text.lines().skip_while(|l| !is(l, name));
    let first = lines.next()?.split_once(':')?.1.split('#').next()?.trim_start_matches(':');
    // What it asks for can also be a file, which is no step.
    let known = |n: &&str| *n != name && text.lines().any(|l| is(l, n));
    let mut out: Vec<String> =
        first.split_whitespace().filter(known).map(|n| format!("{tool} {n}")).collect();
    out.extend(lines.take_while(|l| l.is_empty() || l.starts_with([' ', '\t'])).map(String::from));
    Some(out.join("\n"))
}

/// How many tests gave a result, and how many were skipped.
fn tally(c: &Checked) -> Option<(u32, u32)> {
    // Without the number of failures nobody knows how many ran.
    if c.cut || c.early || !c.ok && c.broken.is_none() {
        return None;
    }
    let (skipped, ran) = (c.skipped.unwrap_or(0), c.passed.unwrap_or(0) + c.broken.unwrap_or(0));
    (c.passed.is_some() || ran + skipped > 0).then_some((ran, skipped))
}

fn passing(now: &Run) -> Verdict {
    let c = &now.counts;
    if !c.flaky.is_empty() {
        return Verdict {
            failed: c.flaky.clone(),
            passed: c.passed,
            ..Verdict::new(
                Call::NoCall,
                "Flaky: these failed once and passed when the same code was tested again.",
            )
        };
    }
    // Something like `test || true` hides the exit code.
    let named = results::read(false, &now.check.text).failed;
    if !named.is_empty() {
        return Verdict {
            failed: named,
            ..Verdict::new(Call::NoCall, "The check reports success, but its output names tests that failed.")
        };
    }
    let reason = match c.passed {
        Some(n) => {
            let pass = if n == 1 { "1 test passes".into() } else { format!("{n} tests pass") };
            match c.skipped {
                None | Some(0) => format!("{pass}."),
                Some(s) => format!("{pass}, {s} skipped or expected to fail."),
            }
        }
        None => "The check passes. It does not say how many tests ran.".to_string(),
    };
    Verdict { passed: c.passed, ..Verdict::new(Call::Touchdown, reason) }
}

fn fails(failed: &[String]) -> String {
    match failed.len() {
        0 => "The check fails.".into(),
        1 => "1 test fails.".into(),
        n => format!("{n} tests fail."),
    }
}

/// The lines that say most when no test has a name: compiler errors, or else the end.
fn end_of(text: &str) -> Vec<String> {
    static ERROR: OnceLock<Regex> = OnceLock::new();
    let error = ERROR.get_or_init(|| Regex::new(r"^\s*(error\b|-->|\w*Error:)").expect("built-in pattern"));
    let found = |fits: &dyn Fn(&str) -> bool| -> Vec<String> {
        text.lines().filter(|l| fits(l)).take(4).map(|l| crate::text::one_line(l, 200)).collect()
    };
    let mut errors: Vec<String> = results::problems(text).into_iter().map(|p| p.1).take(4).collect();
    if errors.is_empty() {
        errors = found(&|l| error.is_match(l));
    }
    if !errors.is_empty() {
        return errors;
    }
    let lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
    lines[lines.len().saturating_sub(4)..].iter().map(|l| crate::text::one_line(l, 200)).collect()
}

fn finds(cell: &'static OnceLock<Regex>, pattern: &str, text: &str) -> bool {
    cell.get_or_init(|| Regex::new(pattern).expect("built-in pattern")).is_match(text)
}

/// Test tools say in many ways that there was nothing to run, and some call that a success.
fn no_tests(text: &str, passed: Option<u32>) -> bool {
    static SAYS: OnceLock<Regex> = OnceLock::new();
    static SKIPPED: OnceLock<Regex> = OnceLock::new();
    static RAN: OnceLock<Regex> = OnceLock::new();
    static GO_NONE: OnceLock<Regex> = OnceLock::new();
    // Any sign of a test that failed, or passed, is stronger than such words.
    if passed.is_some_and(|n| n > 0) || !results::read(false, text).failed.is_empty() {
        return false;
    }
    let go = finds(&GO_NONE, r"(?m)^(\?|ok) .*\[no test(s to run| files)\]$", &text.replace('\t', " "));
    let ran = text.lines().any(|l| {
        (l.starts_with("ok ") || l.starts_with("ok\t")) && !l.contains("[no tests to run]")
            || l.starts_with("FAIL")
    });
    let says = concat!(
        r"(?im)^\W*(no tests ran\b|no tests found|no test files found|no tests? (is|are) available",
        r"|no tests executed|there are no tests to run|no tests were found|executed 0 tests",
        r"|0 examples, 0 failures|0 passing\b|collected 0 items|no test specified)",
    );
    go && !ran
        || finds(&SAYS, says, text)
        // Everything was skipped: pytest, then Jest and Vitest.
        || finds(&SKIPPED, r"(?m)^=*\s*\d+ (skipped|deselected|xfailed)\b[^\n]* in [\d.]+s", text)
        || finds(&RAN, r"(?m)^\s*Tests:?\s+\d+ (skipped|todo)\b", text) && !says_fail(text)
        || passed == Some(0) && !says_fail(text) && !broken_code(text)
}

/// Whether a compiler or an interpreter could not read the code.
fn broken_code(text: &str) -> bool {
    static CODE: OnceLock<Regex> = OnceLock::new();
    let code = concat!(
        r"(?m)^\s*--> \S+:\d+:\d+|\b(SyntaxError|IndentationError|TabError)\b|error TS\d+:",
        r"|COMPILATION ERROR|\[build failed\]|\[setup failed\]",
    );
    !results::problems(text).is_empty() || finds(&CODE, code, text) || no_crystal(text)
}

/// Whether Crystal could not compile the code, as 1.22.3 says it. A shard that is not there is no error of
/// the code.
fn no_crystal(text: &str) -> bool {
    static AT: OnceLock<Regex> = OnceLock::new();
    let at = AT.get_or_init(|| Regex::new(r"(?m)^In \S+\.cr:\d+:\d+$").expect("built-in pattern"));
    let Some(at) = at.find_iter(text).last() else { return false };
    text[at.end()..].lines().any(|l| l.starts_with("Error: ")) && shard(text).is_none()
}

/// What Crystal could not find among its own files and the shards. A path such as `./a` is the project's own.
fn shard(text: &str) -> Option<&str> {
    static GONE: OnceLock<Regex> = OnceLock::new();
    let gone = r"(?m)^Error: can't find file '([^./'][^']*)'$";
    let gone = GONE.get_or_init(|| Regex::new(gone).expect("built-in pattern"));
    Some(gone.captures(text)?.get(1)?.as_str())
}

/// The shard that shard.yml asks for and that is not in `lib`. Without it nothing compiles, whatever else is
/// in the code.
fn no_shard<'a>(root: &Path, text: &'a str) -> Option<&'a str> {
    let name = shard(text)?.split('/').next()?;
    let list = fs::read_to_string(root.join("shard.yml")).ok()?;
    let asks = list.lines().any(|l| l.starts_with(' ') && l.trim().trim_end_matches(':') == name);
    (asks && fs::symlink_metadata(root.join("lib").join(name)).is_err()).then_some(name)
}

/// Whether the output says that tests or the code itself are at fault, for tools whose failures have no
/// names that we can read.
pub(crate) fn says_fail(text: &str) -> bool {
    static COUNT: OnceLock<Regex> = OnceLock::new();
    let count = concat!(
        r"(?im)\b[1-9]\d* (tests? )?(failing|failures?|failed|errors? during collection)\b",
        r"|\b(failed|failures|errors)[:=] *[1-9]|# fail [1-9]|ℹ fail [1-9]",
        // All there is when a test takes the whole program down.
        r"|test failed, to rerun pass",
    );
    broken_code(text) || finds(&COUNT, count, text)
}

const NOT_ALLOWED: &str = "Tests seem to need something that the sandbox or this computer does not allow";

/// Signs that the tests want something from outside the sandbox.
pub(crate) fn outside(text: &str) -> Option<&'static str> {
    let t = text.to_lowercase();
    let has = |all: &[&str]| all.iter().any(|s| t.contains(s));
    // Whole words in capitals: `ModuleNotFoundError` has the letters of `ENOTFOUND` in it.
    let codes =
        |all: &[&str]| text.split(|c: char| !c.is_ascii_alphanumeric() && c != '_').any(|w| all.contains(&w));
    if codes(&["ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH"])
        || has(&[
            // Without `host`, it is what bundlers say about a wrong import.
            "could not resolve host",
            "getaddrinfo",
            "gaierror",
            "nodename nor servname",
            "name or service not known",
            "name resolution",
            "failed to lookup address",
            "no such host",
            "network is unreachable",
            "no route to host",
            "dns error",
            "max retries exceeded",
            "are you connected to the internet",
            // Node says no more than this when a test uses `fetch`.
            "fetch failed",
            "failed to fetch",
            "network request failed",
            "error sending request",
            "net::err_",
            "unknownhostexception",
            "php_network_getaddresses",
        ])
    {
        return Some("Tests seem to need the internet, which they do not get here");
    }
    if codes(&["ECONNREFUSED"])
        || has(&[
            "connection refused",
            "connectionrefusederror",
            "could not connect to",
            "can't connect to",
            "connection to server at",
            "docker daemon",
            "java.net.connectexception",
        ])
    {
        return Some("Tests seem to need a service that does not answer, such as a database");
    }
    (codes(&["EPERM", "EROFS", "EACCES"])
        || has(&["operation not permitted", "read-only file system", "permission denied"]))
    .then_some(NOT_ALLOWED)
}

/// The lines that `outside` goes by, so that the user can see what is missing.
fn signs(text: &str) -> Vec<String> {
    let mut found: Vec<String> = Vec::new();
    let mut last = "";
    for line in text.lines().filter(|l| !l.trim().is_empty()) {
        if outside(line).is_some() {
            // Rust says where on the line before.
            for l in [last, line].into_iter().filter(|l| *l == line || l.contains("panicked at ")) {
                let l = crate::text::one_line(l, 200);
                if !found.contains(&l) {
                    found.push(l);
                }
            }
        }
        if found.len() >= 4 {
            break;
        }
        last = line;
    }
    found.truncate(4);
    found
}

/// The Python that was asked for pytest alone and does not have it, so that no test ran.
pub(crate) fn no_pytest<'a>(line: &'a str, text: &str) -> Option<&'a str> {
    static LINE: OnceLock<Regex> = OnceLock::new();
    let asked = LINE
        .get_or_init(|| Regex::new(r"^(\S*python[\d.]*) -m pytest( [^;&|\n]*)?$").expect("built-in pattern"));
    let line = crate::text::after_cd(line).map_or(line, |l| l.1);
    let python = asked.captures(line)?.get(1)?.as_str();
    text.lines().any(|l| l.trim_end().ends_with(": No module named pytest")).then_some(python)
}

/// The package or module that was not found.
fn absent(text: &str) -> Option<&str> {
    static PACKAGE: OnceLock<Regex> = OnceLock::new();
    let package = PACKAGE.get_or_init(|| {
        Regex::new(concat!(
            r#"No module named '?([\w.-]+)|Cannot find (?:module|package) ['"]([^./'"][^'"]*)['"]"#,
            r#"|Failed to resolve import "([^./"][^"]*)"|no required module provides package ([^\s;]+)"#,
            r"|failed to (?:get|download|load source for dependency) `([^`]+)`|no matching package named `([^`]+)`",
            r"|(?m:^Error: can't find file '([^./'][^']*)'$)",
            r"|cannot load such file -- ([^\s./][^\s]*)|No package metadata was found for ([\w.-]+)",
        ))
        .expect("built-in pattern")
    });
    package.captures(text)?.iter().skip(1).flatten().next().map(|m| m.as_str())
}

/// Whether tests could not start because something has to be installed. No test may have failed.
pub(crate) fn not_installed(root: &Path, line: &str, c: &Check) -> bool {
    install::only_absent(root, line, &c.text, &c.failed).is_some()
        || c.failed.is_empty() && lacks(&c.text).is_some()
}

/// Something that has to be installed. The code can also be at fault, for example with a wrong import.
fn lacks(text: &str) -> Option<String> {
    static PROGRAM: OnceLock<Regex> = OnceLock::new();
    if let Some(name) = absent(text) {
        return Some(format!(
            "The package or module `{}` was not found. It may not be installed",
            crate::text::one_line(name, 80)
        ));
    }
    let program = concat!(
        r"(?m)command not found|^\S*(sh|make|env)(\[\d+\])?: .*(: not found|No such file or directory)",
        r"|linker `[^`]+` not found|Unable to locate a Java Runtime|Executable doesn't exist",
        r"|error: no such command",
    );
    finds(&PROGRAM, program, text).then(|| "A program that the tests need is not installed".into())
}

// ---- the clean copy ---------------------------------------------------------------------------

/// Installed packages. Git ignores them, but nothing runs without them.
const PACKAGES: &[&str] = &["node_modules", ".venv", "venv"];

/// Common words, so these are packages only next to the file that asks for them.
const PACKAGES_OF: &[(&str, &str)] =
    &[("vendor", "composer.json"), ("deps", "mix.exs"), ("lib", "shard.yml"), ("env", "env/pyvenv.cfg")];

/// What the test command builds again from the code, and the project files that say so. `dist` is not one of
/// them: tests in JavaScript can need it, and nothing builds it for them.
const BUILT: &[(&str, &[&str])] = &[
    ("target", &["pom.xml"]),
    ("build", GRADLE),
    (".gradle", GRADLE),
    ("bin", DOTNET),
    ("obj", DOTNET),
    (".build", &["Package.swift"]),
    ("_build", &["mix.exs"]),
];
/// These can have the project's name before them.
const GRADLE: &[&str] = &[".gradle", ".gradle.kts"];
const DOTNET: &[&str] = &[".csproj", ".fsproj", ".vbproj"];

const LOCKS: &[&str] = &[
    "Cargo.lock",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lock",
    "uv.lock",
    "poetry.lock",
    "Gemfile.lock",
    "composer.lock",
    "mix.lock",
    "Package.resolved",
    "shard.lock",
];

/// Leftovers that change no test.
const LEFTOVERS: &[&str] = &[
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".hypothesis",
    ".brain",
    ".DS_Store",
    ".idea",
    ".vscode",
    "coverage",
    ".coverage",
    ".nyc_output",
    ".phpunit.cache",
    ".phpunit.result.cache",
];

/// Files that say which packages belong to the code.
const WANTS: &[&str] = &[
    "package.json",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lock",
    "bun.lockb",
    "pyproject.toml",
    "poetry.lock",
    "uv.lock",
    "Pipfile",
    "Pipfile.lock",
    "setup.py",
    "setup.cfg",
    "Gemfile",
    "Gemfile.lock",
    "composer.json",
    "composer.lock",
    "mix.exs",
    "mix.lock",
    "shard.yml",
    "shard.lock",
];

/// Files that decide which tests run.
const SETTINGS: &[&str] = &[
    "conftest.py",
    "pytest.ini",
    "tox.ini",
    "setup.cfg",
    "pyproject.toml",
    "package.json",
    "Cargo.toml",
    "Makefile",
    "go.mod",
];

fn is_setting(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    let tool = ["jest.config.", "vitest.config.", "vite.config.", "vitest.workspace.", ".mocharc"];
    SETTINGS.contains(&name) || tool.iter().any(|t| name.starts_with(t))
}

/// When a file was made or last written: the first and the last of these moments. With `strict` also
/// when it was moved here. `None` when that cannot be known.
fn times(path: &Path, strict: bool) -> Option<(SystemTime, SystemTime)> {
    let m = fs::symlink_metadata(path).ok()?;
    let made = m.created().ok();
    #[cfg(target_os = "linux")]
    let made = made.or_else(|| made_on_linux(path));
    let (made, written) = (made?, m.modified().ok()?);
    let mut last = made.max(written);
    #[cfg(unix)]
    if strict {
        let changed = std::os::unix::fs::MetadataExt::ctime(&m).max(0) as u64;
        last = last.max(SystemTime::UNIX_EPOCH + Duration::from_secs(changed));
    }
    Some((made.min(written), last))
}

/// When a file was made, from the kernel itself: the standard library cannot tell in a program built
/// with musl, as our releases are. `None` when the file system does not keep it.
#[cfg(target_os = "linux")]
fn made_on_linux(path: &Path) -> Option<SystemTime> {
    use std::os::unix::ffi::OsStrExt;
    let name = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    // SAFETY: only numbers, for which zero is a value.
    let mut s: libc::statx = unsafe { std::mem::zeroed() };
    // SAFETY: `name` ends with a zero byte, `s` has the size the kernel writes, and both outlive the call.
    let done = unsafe {
        libc::syscall(
            libc::SYS_statx,
            libc::AT_FDCWD,
            name.as_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
            libc::STATX_BTIME,
            &mut s as *mut libc::statx,
        )
    };
    if done != 0 || s.stx_mask & libc::STATX_BTIME == 0 {
        return None;
    }
    let secs = u64::try_from(s.stx_btime.tv_sec).ok()?;
    SystemTime::UNIX_EPOCH.checked_add(Duration::new(secs, s.stx_btime.tv_nsec))
}

/// The files of failed tests that ask git what is not committed. Any edit can make such a test fail, but so can a
/// real break, so this is only a hint.
fn asks_git(root: &Path, failed: &[String]) -> Option<String> {
    const LARGEST: u64 = 1_000_000;
    static ASKS: OnceLock<Regex> = OnceLock::new();
    // Also as a list of words: `["git", "status"]`.
    let asks = ASKS.get_or_init(|| {
        Regex::new(r#"\bgit["',\s\[]+(?:status|diff|diff-index|diff-files)\b"#).expect("built-in pattern")
    });
    let file = |t: &String| {
        let name = t.split("::").next()?.split(" › ").next()?;
        let plain = Path::new(name).components().all(|c| matches!(c, std::path::Component::Normal(_)));
        let path = root.join(name);
        let small = fs::symlink_metadata(&path).is_ok_and(|m| m.is_file() && m.len() <= LARGEST);
        (plain && small && !is_secret_file(Path::new(name)))
            .then(|| fs::read_to_string(&path).ok().filter(|text| asks.is_match(text)))
            .flatten()?;
        Some(format!("`{name}`"))
    };
    let files: BTreeSet<String> = failed.iter().filter_map(file).collect();
    let all = crate::text::some(&files.into_iter().collect::<Vec<_>>());
    (!all.is_empty()).then(|| format!("The tests in {all} ask git, so they may look at uncommitted changes."))
}

/// What happened to the tests since a commit.
struct Looked {
    files: Vec<TestFile>,
    can_leave_out: bool,
    /// Only code changed, and none of it holds tests. Other files can be what tests are made from.
    same: bool,
}

fn is_code(path: &str) -> bool {
    const ENDS: &[&str] = &[
        "js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts", "vue", "svelte", "py", "go", "rs", "java",
        "kt", "rb", "php", "c", "cc", "cpp", "h", "hpp", "cs", "swift", "ex", "dart", "cr",
    ];
    path.rsplit_once('.').is_some_and(|(_, e)| ENDS.contains(&e))
}

/// Where the tests of a Rust file begin, counted from 0, and the lines that only lead to tests in another file,
/// counted from 1: `#[cfg(test)]` with `mod tests;`. Without those lines, the tests there no longer run.
fn rust_tests(text: &str) -> (Option<usize>, Vec<usize>) {
    static LEADS: OnceLock<Regex> = OnceLock::new();
    let leads = LEADS.get_or_init(|| {
        Regex::new(r"^(?:pub(?:\([^)]*\))? +)?(?:mod|use) [^{}]+;(?: *//.*)?$").expect("built-in pattern")
    });
    const MARK: &str = "#[cfg(test)]";
    let lines: Vec<&str> = text.lines().map(str::trim).collect();
    let mut elsewhere = vec![];
    for (i, l) in lines.iter().enumerate() {
        if *l == "#[test]" {
            return (Some(i), elsewhere);
        }
        let Some((_, rest)) = l.split_once(MARK) else { continue };
        let between =
            |l: &str| l.is_empty() || l.starts_with("//") || l.starts_with("#[") && l.ends_with(']');
        let at = match rest.trim() {
            "" => (i + 1..lines.len()).find(|k| !between(lines[*k])),
            _ => Some(i),
        };
        let item = |k: usize| if k == i { rest.trim() } else { lines[k] };
        match at.filter(|k| leads.is_match(item(*k))) {
            Some(k) => elsewhere.extend(i + 1..=k + 1),
            None => return (Some(i), elsewhere),
        }
    }
    (None, elsewhere)
}

/// Whether the lines that lead to tests in another file surely still do: they and the lines around them are the
/// same, and no changed line can switch off something further away, as a comment or another `#[cfg]` does.
fn still_leads(old: &str, new: &str, changed: &[Line]) -> bool {
    static FAR: OnceLock<Regex> = OnceLock::new();
    let far = FAR.get_or_init(|| {
        Regex::new(r##"/\*|\*/|#!?\s*\[|\bcfg|\bmod\b|\bmacro|!\s*[{(\[]|\br#*"|\\$"##)
            .expect("built-in pattern")
    });
    // A text of several lines can begin or end here.
    let open = |l: &str| l.matches('"').count() % 2 == 1;
    if changed.iter().any(|l| far.is_match(&l.text) || open(&l.text)) {
        return false;
    }
    let around = |text: &str| {
        let lines: Vec<(usize, String)> =
            (1..).zip(text.lines().map(|l| l.trim().to_string())).filter(|(_, l)| !l.is_empty()).collect();
        let leads = rust_tests(text).1;
        let near = |i: usize| {
            let from = i.saturating_sub(1);
            lines[from..lines.len().min(i + 2)].iter().any(|(at, _)| leads.contains(at))
        };
        let near: Vec<String> = (0..lines.len()).filter(|i| near(*i)).map(|i| lines[i].1.clone()).collect();
        near
    };
    around(old) == around(new)
}

/// Git with nothing from outside that could lead it to other files, and nothing downloaded.
fn plain_git(dir: &Path) -> Command {
    let mut c = git::command(dir);
    c.env("GIT_OPTIONAL_LOCKS", "0").env("GIT_NO_LAZY_FETCH", "1");
    c.args(["-c", "core.attributesFile=/dev/null"]);
    // Set inside git hooks. Without this, work in the copy would land in the user's index.
    for k in ["INDEX_FILE", "OBJECT_DIRECTORY", "ALTERNATE_OBJECT_DIRECTORIES", "COMMON_DIR", "PREFIX"] {
        c.env_remove(format!("GIT_{k}"));
    }
    c
}

fn text(c: &mut Command) -> Result<String> {
    Ok(String::from_utf8_lossy(&git::bytes(c)?).into_owned())
}

/// Reads the user's project with git. `git diff` can write the index even when it is told not to, so
/// git gets a copy of it.
struct Eyes {
    root: PathBuf,
    index: PathBuf,
}

impl Eyes {
    fn new(root: &Path, base: &Path) -> Result<Eyes> {
        if !root.join(".git").exists() {
            return Err("this is not a git project".into());
        }
        git::check_settings(root).map_err(|_| "the project's git settings start a program")?;
        let eyes = Eyes { root: root.into(), index: base.join("index") };
        // The copy keeps its time: git reads a file again if it is not older than the index.
        if let Ok(from) = eyes.path("index")
            && let Ok(time) = fs::metadata(&from).and_then(|m| m.modified())
        {
            let copy = fs::copy(&from, &eyes.index)
                .and_then(|_| fs::File::options().write(true).open(&eyes.index)?.set_modified(time));
            copy.map_err(|_| "git's index could not be read")?;
        }
        Ok(eyes)
    }

    fn ask(&self, args: &[&str]) -> Result<String> {
        text(plain_git(&self.root).env("GIT_INDEX_FILE", &self.index).args(args))
    }

    /// One line.
    fn word(&self, args: &[&str]) -> Option<String> {
        self.ask(args).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
    }

    fn path(&self, name: &str) -> Result<PathBuf> {
        // `--git-path index` would name the copy.
        let dir = text(plain_git(&self.root).args(["rev-parse", "--git-path", name]))?;
        self.root.join(dir.trim()).canonicalize().map_err(|e| e.to_string())
    }

    fn commit(&self, name: &str) -> Option<String> {
        self.word(&["rev-parse", "-q", "--verify", "--end-of-options", &format!("{name}^{{commit}}")])
    }

    /// The files that git calls changed or new, and when they were written.
    fn open_files(&self) -> Option<Open> {
        let text = self.ask(&["status", "--porcelain", "--no-renames", "-uall", "-z"]).ok()?;
        let cargo = self.root.join("Cargo.toml").exists();
        let time = |p: &str| fs::symlink_metadata(self.root.join(p)).and_then(|m| m.modified()).ok();
        let files = list(&text).filter_map(|l| Some((l.get(3..)?, l.starts_with("??"))));
        let files = files.filter(|(p, _)| !leftover(p, cargo) && package(p).is_none());
        Some(files.map(|(p, new)| (p.to_string(), (time(p), new))).collect())
    }

    /// All files that differ from that commit, also new ones.
    fn changed(&self, p: &Point) -> Option<Vec<String>> {
        let args =
            ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", &p.commit, "--"];
        let old = self.ask(&args).ok()?;
        let new = self.ask(&["ls-files", "-o", "--exclude-standard", "-z"]).ok()?;
        Some(list(&old).chain(list(&new)).map(String::from).collect())
    }

    fn time(&self, commit: &str) -> Option<SystemTime> {
        let secs = self.word(&["log", "-1", "--format=%ct", commit])?.parse().ok()?;
        Some(SystemTime::UNIX_EPOCH + Duration::from_secs(secs))
    }

    /// Whether some of these files are newer than the last commit. A file that nobody ever added and
    /// that was there before it is no open work.
    fn is_work(&self, open: &Open) -> bool {
        let Some(head) = self.time("HEAD") else { return true };
        // Git keeps no parts of a second.
        let old = |p: &String| {
            times(&self.root.join(p), false).is_some_and(|t| t.1 < head + Duration::from_secs(1))
        };
        open.iter().any(|(p, (_, new))| !new || !old(p))
    }

    /// Names the commit in one line.
    fn about(&self, p: &Point) -> Option<String> {
        let c = crate::text::one_line(&self.word(&["log", "-1", "--format=%h %s", &p.commit])?, 70);
        Some(if p.note.is_empty() { c } else { format!("{c} ({})", p.note) })
    }

    /// The test files that changed since then, and whether that can leave tests out.
    fn tests(&self, point: &Point, open: Option<&Open>) -> Option<Looked> {
        static MARK: OnceLock<Regex> = OnceLock::new();
        let mark = MARK.get_or_init(|| {
            Regex::new(r"(?i)skip|ignore|xfail|\btodo\b|\.only\b|\bx(it|describe|test)\b|\bf(it|describe)\b|pending|expected_?failure|disabled")
                .expect("built-in pattern")
        });
        let how = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "-M"];
        let names = self.ask(&[&how[..], &["--name-status", "-z", &point.commit]].concat()).ok()?;
        let mut files = vec![];
        let mut can_leave_out = open.is_some_and(|o| o.keys().any(|p| is_setting(p)));
        let plain = |p: &str| is_code(p) && !results::is_test(p) && !is_setting(p);
        let mut same = open.is_some_and(|o| o.keys().all(|p| plain(p)));
        let mut parts = list(&names);
        while let Some(kind) = parts.next() {
            let old = parts.next()?;
            let name = if kind.starts_with(['R', 'C']) { parts.next()? } else { old };
            can_leave_out |= is_setting(old) || is_setting(name);
            same &= kind == "M" && plain(name);
            let (is_test, rust) = (results::is_test(old), old.ends_with(".rs"));
            if kind == "A" || !is_test && !rust {
                continue;
            }
            // A name such as `[id].test.ts` is this one file, not a pattern.
            let args =
                [&["--literal-pathspecs"], &how[..], &["-U0", &point.commit, "--", old, name]].concat();
            let lines = changed_lines(&self.ask(&args).ok()?);
            // In Rust the tests are often at the end of the code.
            let (start, elsewhere, led) = match is_test {
                true => (Some(0), vec![], true),
                false => {
                    let text = self.ask(&["show", &format!("{}:{old}", point.commit)]).unwrap_or_default();
                    let (start, elsewhere) = rust_tests(&text);
                    let now = fs::read_to_string(self.root.join(name)).unwrap_or_default();
                    let led = elsewhere.is_empty() || still_leads(&text, &now, &lines);
                    (start, elsewhere, led)
                }
            };
            if start.is_none() && elsewhere.is_empty() {
                continue;
            }
            same = false;
            let mut gone = lines.iter().filter(|l| !l.new && start.is_some_and(|s| l.at > s)).count();
            // The tests in the other file may no longer run.
            gone += usize::from(!led);
            let marked = lines
                .iter()
                .any(|l| l.new && mark.is_match(&l.text) && (is_test || l.text.contains("#[ignore")));
            if !is_test && gone == 0 && !marked {
                continue;
            }
            can_leave_out |= gone > 0 || marked || kind == "D";
            files.push(TestFile {
                name: name.into(),
                added: lines.iter().filter(|l| l.new).count() as u32,
                removed: lines.iter().filter(|l| !l.new).count() as u32,
                deleted: kind == "D",
            });
        }
        Some(Looked { files, can_leave_out, same })
    }

    fn point(&self, commit: &str, ago: Option<u64>, note: String, sure: bool) -> Point {
        let short = self.word(&["rev-parse", "--short", commit]).unwrap_or(commit.chars().take(7).collect());
        let words = match ago {
            Some(0) => format!("your last commit, {short}"),
            Some(1) => format!("{short}, 1 commit ago"),
            Some(n) => format!("{short}, {n} commits ago"),
            None => short.clone(),
        };
        Point { commit: commit.into(), short, words, ago, note, sure }
    }

    fn ago(&self, commit: &str) -> Option<u64> {
        self.ask(&["merge-base", "--is-ancestor", commit, "HEAD"]).ok()?;
        self.word(&["rev-list", "--count", &format!("{commit}..HEAD")])?.parse().ok()
    }

    /// The commit that the user named, or a sensible one: the last commit while there is open work. When
    /// everything is committed, the work itself is in the last commit, so that says nothing. Then it is
    /// where this branch left the main one, or else the commit before.
    fn choose(&self, since: Option<&str>, open: bool) -> Result<Point> {
        let head = self.commit("HEAD").ok_or("there is no commit yet")?;
        if let Some(name) = since {
            let c = self.commit(name).ok_or(format!("there is no commit `{name}`"))?;
            if c == head && !open {
                return Err(format!("nothing changed since `{name}`"));
            }
            return Ok(self.point(&c, self.ago(&c), "named with --since".into(), true));
        }
        if open {
            return Ok(self.point(&head, Some(0), String::new(), true));
        }
        let main = |m: &&str| {
            let base = self.word(&["merge-base", "HEAD", m]).filter(|b| *b != head)?;
            Some((self.ago(&base)?, base, m.to_string()))
        };
        let names = ["origin/HEAD", "origin/main", "origin/master", "main", "master"];
        // A local `main` can be far behind; the nearest is where the work began.
        if let Some((n, base, m)) = names.iter().filter_map(main).min_by_key(|x| x.0) {
            return Ok(self.point(&base, Some(n), format!("where your work left {m}"), true));
        }
        let before = self
            .commit("HEAD^")
            .ok_or("everything is committed, and there is no earlier commit to compare with")?;
        Ok(self.point(&before, self.ago(&before), "the commit before the last one".into(), false))
    }
}

/// What the files are compared with.
#[derive(Clone)]
struct Point {
    commit: String,
    short: String,
    words: String,
    ago: Option<u64>,
    /// Why this one.
    note: String,
    /// The work began after it. If not sure, a failure there may still belong to the work.
    sure: bool,
}

fn list(text: &str) -> impl Iterator<Item = &str> {
    text.split('\0').filter(|s| !s.is_empty())
}

/// When each file was written, and whether git does not know it.
type Open = BTreeMap<String, (Option<SystemTime>, bool)>;

#[derive(Clone)]
struct Line {
    new: bool,
    /// Its number, from 1, in the file that it is from.
    at: usize,
    text: String,
}

/// Reads a diff without context. The counts in its heads say which lines belong to a file.
fn changed_lines(diff: &str) -> Vec<Line> {
    static HEAD: OnceLock<Regex> = OnceLock::new();
    let head = HEAD.get_or_init(|| {
        Regex::new(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@").expect("built-in pattern")
    });
    let mut out = vec![];
    let (mut old, mut new) = ((0, 0), (0, 0));
    for l in diff.lines() {
        if old.1 + new.1 == 0 {
            if let Some(c) = head.captures(l) {
                let n = |i: usize| c.get(i).map_or(1, |m| m.as_str().parse::<usize>().unwrap_or(0));
                (old, new) = ((n(1), n(2)), (n(3), n(4)));
            }
            continue;
        }
        let (side, is_new) = match l.as_bytes().first() {
            Some(b'-') if old.1 > 0 => (&mut old, false),
            Some(b'+') if new.1 > 0 => (&mut new, true),
            _ => continue,
        };
        out.push(Line { new: is_new, at: side.0, text: l[1..].into() });
        side.0 += 1;
        side.1 -= 1;
    }
    out
}

fn leftover(path: &str, cargo: bool) -> bool {
    path.split('/').any(|c| LEFTOVERS.contains(&c) || c.ends_with(".pyc") || cargo && c == "target")
}

/// The folder of installed packages that this path is in.
fn package(path: &str) -> Option<String> {
    let parts: Vec<&str> = path.trim_end_matches('/').split('/').collect();
    parts.iter().position(|c| PACKAGES.contains(c)).map(|i| parts[..=i].join("/"))
}

/// The same for a folder that has to have a certain file next to it. Only when git ignores all of it:
/// otherwise it is the project's own, and the commit has its part.
fn package_of(root: &Path, path: &str) -> Option<String> {
    let path = path.strip_suffix('/')?;
    let folder = root.join(path);
    let name = folder.file_name()?;
    let (_, file) = PACKAGES_OF.iter().find(|(dir, _)| name == *dir)?;
    folder.with_file_name(file).is_file().then(|| path.to_string())
}

/// A folder that git ignores as a whole, next to the project file that it is built from. The copies start
/// without it, so both are built fresh. Where that fails, no test has a name, and nothing is compared.
fn built_again(root: &Path, path: &str) -> bool {
    let Some(folder) = path.strip_suffix('/').map(|p| root.join(p)) else { return false };
    let Some((_, files)) = BUILT.iter().find(|(dir, _)| folder.file_name().is_some_and(|n| n == *dir)) else {
        return false;
    };
    let next = folder.parent().and_then(|d| fs::read_dir(d).ok()).into_iter().flatten().flatten();
    next.filter(|e| e.path().is_file()).any(|e| {
        let name = e.file_name().to_string_lossy().into_owned();
        files.iter().any(|f| if f.starts_with('.') { name.ends_with(f) } else { name == *f })
    })
}

fn not_in_git(path: &str) -> String {
    format!("the tests may need `{path}`, which is not in git")
}

/// Such a file never goes into a copy, and we do not look into it.
fn may_be_secret(path: &str) -> bool {
    const PARTS: &[&str] =
        &["secret", "credential", "password", "passwd", "passphrase", "apikey", "authtoken", "accesstoken"];
    const WORDS: &[&str] = &[
        "private", "key", "keys", "auth", "env", "pass", "pwd", "pw", "dsn", "cert", "certs", "login",
        "token", "tokens",
    ];
    // `dbPassword` and `DBPassword` are two words.
    let mut words = String::new();
    let all: Vec<char> = path.chars().collect();
    for (i, c) in all.iter().enumerate() {
        let after_small = i > 0 && (all[i - 1].is_lowercase() || all[i - 1].is_ascii_digit());
        let before_small = i > 0 && all.get(i + 1).is_some_and(|n| n.is_lowercase());
        if c.is_uppercase() && (after_small || before_small) {
            words.push(' ');
        }
        words.extend(c.to_lowercase());
    }
    let whole: String = path.to_lowercase().chars().filter(char::is_ascii_alphanumeric).collect();
    is_secret_file(Path::new(path))
        || PARTS.iter().any(|p| whole.contains(p))
        || words.split(|c: char| !c.is_ascii_alphanumeric()).any(|w| WORDS.contains(&w))
}

/// Whether a text speaks of secrets at all, or holds something that could be one. It rather says yes: the file
/// then stays where it is, and the verdict is only less sure.
fn speaks_of_secrets(text: &str) -> bool {
    static SIGNS: OnceLock<Regex> = OnceLock::new();
    static LONG: OnceLock<Regex> = OnceLock::new();
    let signs = SIGNS.get_or_init(|| {
        Regex::new(concat!(
            r"(?i)secret|credential|passw|passphrase|pwd|(?:api|access|private|signing|encryption|account)[ _-]?key|",
            r"bearer|connection[ _-]?string|",
            // `scheme://user:pass@host`, also without a user.
            r"://[^\s/@]*:[^\s/@]+@|",
            // `smtp_pass = "x"`, `"token": "x"`, `auth => 'x'`, `pass: str = "x"`
            r#"(?:pass|token|auth|authorization|dsn|key|login|pin|salt)["'`\]]*\s*(?::[^=\n"'`]*)?(?:=>|:=|=|:)?\s*[a-z]{0,2}["'`][^"'`\s]"#
        ))
        .expect("built-in pattern")
    });
    let long = LONG.get_or_init(|| Regex::new(r"[A-Za-z0-9+/=_-]{24,}").expect("built-in pattern"));
    // The number of a commit is no secret, and tools write it next to a version.
    let commit = |s: &str| s.len() == 40 && s.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f'));
    let random =
        |s: &str| s.chars().any(|c| c.is_ascii_digit()) && s.chars().any(|c| c.is_ascii_alphabetic());
    signs.is_match(text) || long.find_iter(text).any(|m| !commit(m.as_str()) && random(m.as_str()))
}

/// How the project differs from its last commit.
#[derive(Clone)]
struct State {
    commit: String,
    /// The user's store of commits, which the copy reads.
    objects: PathBuf,
    /// Tracked files, and whether they are gone.
    changed: Vec<(String, bool)>,
    /// Files that git does not know.
    new: Vec<String>,
    /// Those of them that were there before the commit and did not change since, so they belong to it too.
    kept: Vec<String>,
    packages: BTreeSet<String>,
    /// Notes of exact package versions that git ignores. They belong to the packages.
    locks: Vec<String>,
    /// Git submodules with files in them, at the same commit then and now.
    modules: BTreeSet<String>,
    /// Why a test could fail in the last commit's copy although it passed there at the time.
    doubt: Option<String>,
    /// What git ignores and the copies lack. A name with `/` at its end is a folder.
    ignored: Vec<String>,
    /// Those of them that both copies get, see [`State::with_ignored`].
    brought: Vec<String>,
    /// Bringing them did not help.
    brings_nothing: bool,
}

impl State {
    /// An error says why no clean copy can be trusted.
    fn read(eyes: &Eyes, point: &Point) -> Result<State> {
        let (root, commit) = (&eyes.root, point.commit.clone());
        let e = |_| "git could not compare your files with that commit".to_string();
        if eyes.word(&["config", "--get", "core.sparseCheckout"]).is_some_and(|v| v == "true") {
            return Err("only a part of the project is checked out".into());
        }
        let mut modules = vec![];
        for c in [commit.as_str(), "HEAD"] {
            let all = eyes.ask(&["ls-tree", "-r", "-z", c]).map_err(e)?;
            let links = list(&all).filter(|l| l.starts_with("160000")).map(String::from);
            modules.push(links.collect::<Vec<_>>());
            if eyes.ask(&["grep", "-q", "-e", "filter=", c, "--", ":(glob)**/.gitattributes"]).is_ok() {
                return Err("the project uses git filters, such as large file storage".into());
            }
        }
        let own = eyes.path("info/attributes").ok().and_then(|p| fs::read_to_string(p).ok());
        if own.is_some_and(|t| t.contains("filter=")) {
            return Err("the project uses git filters".into());
        }
        let diff = eyes
            .ask(&["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-status", "-z", &commit])
            .map_err(e)?;
        let parts: Vec<&str> = list(&diff).collect();
        let changed: Vec<(String, bool)> =
            parts.as_chunks::<2>().0.iter().map(|[kind, p]| (p.to_string(), *kind == "D")).collect();
        let same = modules[0] == modules[1];
        let modules: BTreeSet<String> =
            modules.concat().iter().filter_map(|l| Some(l.split_once('\t')?.1.to_string())).collect();
        // One that was never downloaded is an empty folder, and it will be in the copy too.
        let filled = |p: &String| fs::read_dir(root.join(p)).is_ok_and(|mut d| d.next().is_some());
        let modules: BTreeSet<String> = modules.into_iter().filter(filled).collect();
        // Git names those at another commit, but we never let it look into them on its own.
        let clean = |p: &String| {
            let dir = root.join(p);
            let status = ["status", "--porcelain", "-uall"];
            dir.join(".git").exists() && text(plain_git(&dir).args(status)).is_ok_and(|s| s.trim().is_empty())
        };
        if !same || changed.iter().any(|(p, _)| modules.contains(p)) || !modules.iter().all(clean) {
            return Err("a git submodule changed since then".into());
        }
        let others = ["ls-files", "-o", "--exclude-standard", "-z"];
        let untracked = eyes.ask(&others).map_err(e)?;
        let ignored =
            eyes.ask(&["ls-files", "-o", "-i", "--exclude-standard", "--directory", "-z"]).map_err(e)?;

        let cargo = root.join("Cargo.toml").exists();
        let cmake = root.join("CMakeLists.txt").exists();
        let (mut new, mut kept, mut packages, mut doubt) = (vec![], vec![], BTreeSet::new(), None);
        let (mut locks, mut lacking) = (vec![], vec![]);
        let time = eyes.time(&commit).ok_or("that commit has no date")?;
        // Another clock can have been wrong. Then nothing shows what is older than the commit.
        let time = Some(time).filter(|t| *t <= SystemTime::now());
        for (p, is_new) in list(&untracked).map(|p| (p, true)).chain(list(&ignored).map(|p| (p, false))) {
            let own = || package_of(root, p).filter(|_| !is_new);
            if let Some(folder) = package(p).or_else(own) {
                packages.insert(folder);
            } else if leftover(p, cargo) || cmake && p == "build/" {
                // Made again when it is needed.
            } else if !is_new && LOCKS.contains(&p.rsplit('/').next().unwrap_or(p)) {
                locks.push(p.to_string());
            } else if !is_new && built_again(root, p) {
                // The copy builds its own.
            } else if !is_new || is_secret_file(Path::new(p)) {
                // Also a report that the run writes itself. A test can read the one of the run before: in the copies
                // that is missing, and the user's own is from the changed code.
                doubt.get_or_insert_with(|| not_in_git(p));
                if !is_new {
                    lacking.push(p.to_string());
                }
            } else if p.ends_with('/') {
                return Err("there is another git project inside this one".into());
            } else {
                match times(&root.join(p), true) {
                    Some((_, last)) if time.is_some_and(|t| last < t) => kept.push(p.to_string()),
                    // Git keeps no parts of a second.
                    Some((first, _)) if time.is_some_and(|t| first >= t + Duration::from_secs(1)) => {}
                    _ => {
                        doubt.get_or_insert(format!(
                            "the tests may need `{p}`, and it is not clear whether it was there then"
                        ));
                    }
                }
                new.push(p.to_string());
            }
        }
        let wants = |p: &str| {
            let name = p.rsplit('/').next().unwrap_or(p);
            WANTS.contains(&name) || name.starts_with("requirements") && name.ends_with(".txt")
        };
        if changed.iter().map(|c| &c.0).chain(&new).any(|p| wants(p)) {
            doubt.get_or_insert("the packages that the project needs changed since then".into());
        }
        let objects = eyes.path("objects")?;
        Ok(State {
            commit,
            objects,
            changed,
            new,
            kept,
            packages,
            locks,
            modules,
            doubt,
            ignored: lacking,
            brought: vec![],
            brings_nothing: false,
        })
    }

    /// The same, but both copies also get the small files of code that git ignores, such as a `_version.py` that
    /// a build wrote. `None` when there are none, or one may hold a secret.
    ///
    /// Both get the same file, so a test that passes at the commit and fails now shows a break in what git
    /// knows. But a test that fails in both shows nothing: the file itself can be broken, or lead to the user's
    /// own folder, which is closed to a copy. So the doubt always stays, however old the file is.
    fn with_ignored(&self, root: &Path, secrets: &crate::redact::Redactor) -> Option<State> {
        const MOST: usize = 50;
        const LARGEST: u64 = 1_000_000;
        let code: Vec<String> = self.ignored.iter().filter(|p| is_code(p)).cloned().collect();
        let open = |p: &String| {
            let path = root.join(p);
            let small = fs::symlink_metadata(&path).is_ok_and(|m| m.is_file() && m.len() <= LARGEST);
            // Read only if its name says nothing of a secret.
            small
                && !may_be_secret(p)
                && fs::read_to_string(&path)
                    .is_ok_and(|text| !speaks_of_secrets(&text) && secrets.clean(&text) == text)
        };
        if code.is_empty() || code.len() > MOST || !code.iter().all(open) {
            return None;
        }
        Some(State { brought: code, ..self.clone() })
    }

    /// The reason, with what the copies lack: that is where to look.
    fn lacks(&self, why: &str) -> String {
        let tried = |p: &&String| !(self.brings_nothing || self.brought.contains(p)) || !is_code(p);
        let mut all: Vec<&String> = self.ignored.iter().filter(tried).collect();
        all.sort_by_key(|p| !is_code(p));
        match all[..] {
            [] => why.into(),
            [one] => format!("{why}. The copy lacks `{one}`, which git ignores"),
            [first, ..] => {
                format!("{why}. The copy lacks `{first}` and {} more that git ignores", all.len() - 1)
            }
        }
    }

    /// Makes the copy of that commit equal to the user's files.
    fn bring(&self, root: &Path, copy: &Path) -> Result<()> {
        let gone: Vec<&String> = self.changed.iter().filter(|c| c.1).map(|c| &c.0).collect();
        let there = self.changed.iter().filter(|c| !c.1).map(|c| &c.0).chain(&self.new).collect();
        self.put(root, copy, gone, there)?;
        self.put(root, copy, vec![], self.locks.iter().chain(&self.brought).collect())
    }

    /// Adds what git did not know at that commit either.
    fn bring_kept(&self, root: &Path, copy: &Path) -> Result<()> {
        let free = |p: &&String| fs::symlink_metadata(copy.join(p)).is_err();
        self.put(
            root,
            copy,
            vec![],
            self.kept.iter().chain(&self.locks).chain(&self.brought).filter(free).collect(),
        )
    }

    fn put(&self, root: &Path, copy: &Path, gone: Vec<&String>, there: Vec<&String>) -> Result<()> {
        let work = || -> std::io::Result<()> {
            for p in &gone {
                inside(copy, p)?;
                fs::remove_file(copy.join(p))?;
                let mut dir = Path::new(p).parent();
                while let Some(d) =
                    dir.filter(|d| !d.as_os_str().is_empty() && fs::remove_dir(copy.join(d)).is_ok())
                {
                    dir = d.parent();
                }
            }
            for p in &there {
                inside(copy, p)?;
                let (from, to) = (root.join(p), copy.join(p));
                if let Some(d) = to.parent() {
                    fs::create_dir_all(d)?;
                }
                match fs::remove_file(&to) {
                    Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e),
                    _ => {}
                }
                let kind = fs::symlink_metadata(&from)?.file_type();
                if kind.is_symlink() {
                    #[cfg(unix)]
                    std::os::unix::fs::symlink(fs::read_link(&from)?, &to)?;
                } else if kind.is_file() {
                    fs::copy(&from, &to)?;
                    // On some systems the copy is as old as the file. Cargo would then take what it built from
                    // another copy for newer, and test that.
                    let now = |f: fs::File| f.set_modified(SystemTime::now());
                    let _ = fs::File::options().write(true).open(&to).and_then(now);
                } else {
                    return Err(std::io::Error::other("not a file"));
                }
            }
            Ok(())
        };
        work().map_err(|_| "your files could not be copied".into())
    }
}

/// Refuses a path that leads through a link, which could end in the user's own files.
fn inside(copy: &Path, path: &str) -> std::io::Result<()> {
    let up = Path::new(path).ancestors().skip(1).filter(|a| !a.as_os_str().is_empty());
    for a in up {
        if copy.join(a).is_symlink() {
            return Err(std::io::Error::other("a link is in the way"));
        }
    }
    Ok(())
}

const NAME: &str = "touchdown-ref-";

/// A private temporary folder, which goes away at the end.
struct Place {
    base: PathBuf,
    copies: usize,
}

impl Place {
    fn new() -> Result<Place> {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let temp = std::env::temp_dir().canonicalize().map_err(|e| e.to_string())?;
        sweep(&temp);
        let nanos = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let base = temp.join(format!("{NAME}{}-{nanos}{n}", std::process::id()));
        let mut b = fs::DirBuilder::new();
        // Other people on this computer must not read the project here.
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut b, 0o700);
        b.create(&base).map_err(|e| format!("{}: {e}", base.display()))?;
        Ok(Place { base, copies: 0 })
    }

    /// One copy at a time is enough on the disk.
    fn tidy(&self) {
        for e in fs::read_dir(&self.base).into_iter().flatten().flatten() {
            if e.file_name().to_string_lossy().starts_with("used-") {
                let _ = fs::remove_dir_all(e.path());
            }
        }
    }

    /// The commit with the installed packages, under the project's own name. Always a new folder
    /// at the same address: git never works in one where tests ran, because they could have changed it.
    fn copy(&mut self, root: &Path, state: &State, boxed: bool, cancel: &Cancel) -> Result<PathBuf> {
        let stop = || cancel.check().map_err(|e| e.message);
        let failed = |_| "a clean copy could not be made".to_string();
        let name = root.file_name().ok_or("the project has no name")?;
        let (work, used) = (self.base.join("work"), self.base.join(format!("used-{}", self.copies)));
        let earlier = work.exists();
        if earlier {
            fs::rename(&work, &used).map_err(|e| failed(e.to_string()))?;
        }
        self.copies += 1;
        let dir = work.join(name);
        fs::create_dir_all(&dir).map_err(|e| failed(e.to_string()))?;
        text(plain_git(&dir).args(["init", "-q", "--template="])).map_err(failed)?;
        let store = format!("{}\n", state.objects.display());
        fs::write(dir.join(".git/objects/info/alternates"), store).map_err(|e| failed(e.to_string()))?;
        text(plain_git(&dir).args(["checkout", "-q", "--detach", &state.commit])).map_err(failed)?;
        for p in state.packages.iter().chain(&state.modules) {
            stop()?;
            let to = dir.join(p);
            inside(&dir, p).map_err(|e| failed(e.to_string()))?;
            let module = state.modules.contains(p);
            if module {
                // Git made an empty folder.
                let _ = fs::remove_dir(&to);
            }
            if fs::symlink_metadata(&to).is_ok() {
                continue;
            }
            if earlier {
                fs::rename(used.join(name).join(p), &to).map_err(|e| failed(e.to_string()))?;
                continue;
            }
            if let Some(d) = to.parent() {
                fs::create_dir_all(d).map_err(|e| failed(e.to_string()))?;
            }
            packages(&root.join(p), &to, (root, &dir), boxed, cancel)?;
            if module && fs::symlink_metadata(to.join(".git")).is_ok_and(|m| m.is_file()) {
                // It leads to the git folder of the user's project, which the copy does not have.
                fs::remove_file(to.join(".git")).map_err(|e| failed(e.to_string()))?;
            }
        }
        // Dependencies need not be built twice. The files of the new copy are newer than what was built
        // from the first, so cargo builds the project itself again.
        let built = used.join(name).join("target");
        if earlier && root.join("Cargo.toml").exists() && !dir.join("target").exists() {
            let _ = fs::rename(built, dir.join("target"));
        }
        stop()?;
        Ok(dir)
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.base);
    }
}

/// Removes what an earlier run left when it was killed.
fn sweep(temp: &Path) {
    for e in fs::read_dir(temp).into_iter().flatten().flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let pid = name.strip_prefix(NAME).and_then(|n| n.split_once('-'));
        if pid.is_some_and(|(p, _)| !crate::checkpoint::runs(p)) {
            let _ = fs::remove_dir_all(e.path());
        }
    }
}

/// Copies a folder of installed packages. A project that is itself installed there ("editable") would
/// lead back to the user's files, and the tests of the last commit would then run the new code. So such
/// notes get the address of the copy. That is safe only in the sandbox, which closes the user's folder:
/// whatever still leads there fails.
fn packages(
    from: &Path,
    to: &Path,
    (root, copy): (&Path, &Path),
    boxed: bool,
    cancel: &Cancel,
) -> Result<()> {
    const BACK: &str = "the installed packages point to your working files";
    if !boxed && leads_back(from, root) {
        return Err(BACK.into());
    }
    let mut c = Command::new("/bin/cp");
    if cfg!(target_os = "macos") {
        // Shares the space on disk until one side changes.
        c.args(["-c", "-R", "-p"]);
    } else {
        c.args(["-a", "--reflink=auto"]);
    }
    c.arg(from).arg(to);
    let o = shell::run(c, None, Duration::from_secs(300), cancel, &mut |_| {});
    if !o.is_ok_and(|o| o.code == Some(0)) {
        return Err("the installed packages could not be copied".into());
    }
    if boxed {
        lead_to_copy(to, root, copy).map_err(|_| "the installed packages could not be copied")?;
        if leads_back(to, root) {
            return Err(BACK.into());
        }
    }
    Ok(())
}

fn files_of_packages(dir: &Path) -> impl Iterator<Item = ignore::DirEntry> {
    ignore::WalkBuilder::new(dir).standard_filters(false).max_depth(Some(5)).build().flatten()
}

/// How Python notes a package that is installed "editable", and where PHP's Composer notes the folders of
/// all classes.
fn is_note(name: &str) -> bool {
    let php = name.starts_with("autoload") && name.ends_with(".php") || name == "installed.php";
    php || name.ends_with(".pth") || name.ends_with(".egg-link") || name.starts_with("__editable__")
}

/// Changes the user's folder to the copy in such notes, and in the programs of a Python environment,
/// which name their Python with its full address.
fn lead_to_copy(dir: &Path, root: &Path, copy: &Path) -> std::io::Result<()> {
    for e in files_of_packages(dir).filter(|e| e.file_type().is_some_and(|t| t.is_file())) {
        let program = e.path().parent() == Some(&dir.join("bin"));
        if !program && !is_note(&e.file_name().to_string_lossy()) {
            continue;
        }
        match String::from_utf8(fs::read(e.path())?) {
            Ok(old) => {
                let new = move_paths(&old, root, copy);
                if new != old {
                    fs::write(e.path(), new)?;
                }
            }
            // Python makes these again from the note itself.
            Err(_) if e.path().extension().is_some_and(|x| x == "pyc") => fs::remove_file(e.path())?,
            Err(_) => {}
        }
    }
    Ok(())
}

fn leads_back(dir: &Path, root: &Path) -> bool {
    files_of_packages(dir).any(|e| {
        if e.path_is_symlink() {
            // Links inside the folder come along and stay right. A full path into the project does not.
            return fs::read_link(e.path()).is_ok_and(|l| l.is_absolute() && l.starts_with(root));
        }
        let text = |b: Vec<u8>| String::from_utf8_lossy(&b).into_owned();
        is_note(&e.file_name().to_string_lossy())
            && fs::read(e.path()).map(text).is_ok_and(|t| move_paths(&t, root, Path::new("/")) != t)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_check_that_is_pytest_alone_lacks_pytest() {
        let said = "/usr/bin/python3: No module named pytest";
        let quoted = ["cd 'my back' && python3 -m pytest -q", r"cd 'it'\''s' && python3 -m pytest -q"];
        let double = "cd \"my back\" && python3 -m pytest -q";
        let plain = ["python3 -m pytest -q", "cd api && .venv/bin/python -m pytest"];
        for line in plain.into_iter().chain(quoted).chain([double]) {
            assert!(no_pytest(line, said).is_some(), "{line}");
        }
        // Something else runs after it, so its message does not mean that nothing was tested.
        for line in [
            "python3 -m pytest -q; npm test",
            "python3 -m pytest -q\nnpm test",
            "cd 'a; b && python3 -m pytest -q",
        ] {
            assert_eq!(no_pytest(line, said), None, "{line}");
        }
    }

    const NO_SHARD: &str = "Showing last frame. Use --error-trace for full trace.\n\nIn src/cart.cr:1:1\n\n 1 | require \"far/deep\"\n     ^\nError: can't find file 'far/deep'\n\nIf you're trying to require a shard:\n- Did you remember to run `shards install`?\n";

    #[cfg(unix)]
    #[test]
    fn only_folders_of_programs_that_ended_are_removed() {
        let temp = std::env::temp_dir().join(format!("td-sweep-{}", std::process::id()));
        let mut live = Command::new("sleep").arg("60").spawn().unwrap();
        // It ends, and nobody asks how, so it stays on the list of the system.
        let mut listed = Command::new("sleep").arg("60").spawn().unwrap();
        listed.kill().unwrap();
        let mut gone = Command::new("true").spawn().unwrap();
        gone.wait().unwrap();
        let named = |pid: &dyn std::fmt::Display| temp.join(format!("{NAME}{pid}-1"));
        let kept = [named(&std::process::id()), named(&live.id()), named(&1), named(&0), named(&"x")];
        let old = [named(&listed.id()), named(&gone.id())];
        for d in kept.iter().chain(&old).chain([&temp.join("other-1-1")]) {
            fs::create_dir_all(d.join("copy")).unwrap();
        }
        let end = Instant::now() + Duration::from_secs(10);
        while old.iter().any(|d| d.exists()) {
            assert!(Instant::now() < end, "{:?}", old.map(|d| d.exists()));
            sweep(&temp);
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(kept.iter().all(|d| d.join("copy").exists()) && temp.join("other-1-1/copy").exists());
        live.kill().unwrap();
        live.wait().unwrap();
        listed.wait().unwrap();
        fs::remove_dir_all(&temp).unwrap();
    }

    #[test]
    fn knows_when_no_test_ran() {
        for text in [
            "no tests ran in 0.01s",
            "NO TESTS RAN",
            "No tests found, exiting with code 1",
            "?   \tx/a\t[no test files]\nok  \tx/b\t0.1s [no tests to run]",
            "3 skipped in 0.02s",
            "Tests:       2 skipped, 2 total",
            "  0 passing (1ms)",
            "Finished in 0.0 seconds\n0 examples, 0 failures",
            "test result: ok. 0 passed; 0 failed; 1 ignored",
            "----\nRan 0 tests in 0.000s\n\nOK",
        ] {
            assert!(no_tests(text, results::read(true, text).passed), "{text}");
        }
        for text in [
            "?   \tx/a\t[no test files]\nok  \tx/b\t0.1s",
            "1 passed, 3 skipped in 0.02s",
            "FAILED a.py::test_x\n1 failed, 2 skipped in 0.02s",
            "Tests:       1 failed, 2 skipped, 3 total",
            "  10 passing (1ms)",
            "test result: FAILED. 0 passed; 2 failed; 0 ignored",
            "test result: ok. 0 passed; 0 failed; 0 ignored\nthread caused non-unwinding panic. aborting.\nerror: test failed, to rerun pass `--test a`",
            "error[E0425]: cannot find value\n --> src/lib.rs:1:2",
            "",
        ] {
            assert!(!no_tests(text, results::read(true, text).passed), "{text}");
        }
    }

    #[test]
    fn blames_the_code_only_for_what_the_code_can_do() {
        for text in [
            "requests.exceptions.ConnectionError: Max retries exceeded with url",
            "socket.gaierror: [Errno 8] nodename nor servname provided, or not known",
            "dial tcp: lookup example.com: no such host",
            "Error: connect ECONNREFUSED 127.0.0.1:5432",
            "Error: getaddrinfo ENOTFOUND example.com",
            "code: 'ENOTFOUND'",
            "  error: 'fetch failed'\n  code: 'ERR_TEST_FAILURE'",
            "java.net.UnknownHostException: example.com",
            "psycopg.OperationalError: connection to server at \"localhost\" failed",
            "PermissionError: [Errno 1] Operation not permitted",
        ] {
            assert!(outside(text).is_some(), "{text}");
        }
        for text in [
            "AssertionError: 1 != 2",
            "Could not resolve \"./a\"",
            "superman",
            "not found",
            "ModuleNotFoundError: No module named 'x'",
            "importlib.metadata.PackageNotFoundError: No package metadata was found for toolz",
            "{ code: 'MODULE_NOT_FOUND' }",
        ] {
            assert_eq!(outside(text), None, "{text}");
        }
        for text in [
            "/usr/bin/python3: No module named pytest",
            "ModuleNotFoundError: No module named 'requests'",
            "Error: Cannot find module 'express'",
            "importlib.metadata.PackageNotFoundError: No package metadata was found for toolz",
            "make: pytest: No such file or directory",
            "sh: 1: jest: not found",
            NO_SHARD,
        ] {
            assert!(lacks(text).is_some(), "{text}");
        }
        for text in ["Error: Cannot find module './a'", "FileNotFoundError: a.txt", "page not found"] {
            assert_eq!(lacks(text), None, "{text}");
        }
        for text in
            ["12 passing\n3 failing", "10 examples, 2 failures", "Failures: 1", "a.go:3:4: undefined: x"]
        {
            assert!(says_fail(text), "{text}");
        }
        // Crystal 1.22.3.
        let broken = NO_SHARD.replace("can't find file 'far/deep'", "undefined method 'sizes' for Cart");
        let own = NO_SHARD.replace("'far/deep'", "'./gone' relative to '/w/src/cart.cr'");
        assert!(says_fail(&broken) && says_fail(&own) && lacks(&own).is_none());
        for text in ["10 examples, 0 failures", "something went wrong", NO_SHARD] {
            assert!(!says_fail(text), "{text}");
        }
    }

    #[test]
    fn files_whose_names_speak_of_secrets_stay_where_they_are() {
        for p in [
            "src/secrets.py",
            "local_keys.py",
            "config/api-token.ts",
            ".env.ts",
            "a/credentials.js",
            "mySecrets.py",
            "dbPassword.ts",
            "DBPassword.ts",
            "dbpassword.ts",
            "apiKey.js",
            "userPass.go",
            "authToken.ts",
            "APIKeys.kt",
            "db2Pwd.py",
        ] {
            assert!(may_be_secret(p), "{p}");
        }
        for p in ["src/shop/_version.py", "src/keyboard.ts", "tokenizer.py", "gen/parser.c", "compass.ts"] {
            assert!(!may_be_secret(p), "{p}");
        }
        for text in [
            r#"{"PASSWORD": "hunter2"}"#,
            "db = 'postgres://user:pass@host/db'",
            "url = 'redis://:pass@host'",
            r#"smtp_pass = "x1""#,
            "SMTP_PASS: str = 'x1'",
            "const apiKey = 'x'",
            "'auth' => 'x'",
            r#"config["token"] = "x""#,
            "headers = 'Authorization: Bearer x'",
            "export const id = 'aB3dE5gH7jK9mN1pQ3sT5vW7'",
            "password = 1234",
        ] {
            assert!(speaks_of_secrets(text), "{text}");
        }
        for text in [
            "__version__ = version = '1.2.dev0+g1a2b3c4'\n__version_tuple__ = (1, 2, 'dev0')\n",
            "commit = '0123456789abcdef0123456789abcdef01234567'\n",
            "import { a } from 'https://example.com/a@1'\nexport function monitor() {}\n",
        ] {
            assert!(!speaks_of_secrets(text), "{text}");
        }
    }

    #[test]
    fn asks_the_tool_to_go_on_after_a_failure() {
        for (line, want) in [
            ("cargo test -q --workspace", "cargo test --no-fail-fast -q --workspace"),
            ("cd a && cargo +nightly test", "cd a && cargo +nightly test --no-fail-fast"),
            ("cargo test --no-fail-fast", "cargo test --no-fail-fast"),
            ("./gradlew test", "./gradlew --continue test"),
            ("mvn -q test", "mvn -fae -q test"),
            ("npm test", "npm test"),
            ("python3 -m pytest -q", "python3 -m pytest --continue-on-collection-errors -q"),
            ("uv run pytest", "uv run pytest --continue-on-collection-errors"),
            ("cd a && .venv/bin/pytest -x", "cd a && .venv/bin/pytest --continue-on-collection-errors -x"),
            ("pytest --continue-on-collection-errors", "pytest --continue-on-collection-errors"),
            ("pip install pytest && make test", "pip install pytest && make test"),
        ] {
            assert_eq!(to_the_end(line), want);
        }
    }

    #[test]
    fn tests_versions_of_dotnet_in_turn() {
        for (line, want) in [
            ("dotnet test", "dotnet test -p:TestTfmsInParallel=false"),
            ("cd a && dotnet test b.csproj", "cd a && dotnet test -p:TestTfmsInParallel=false b.csproj"),
            ("dotnet test -p:TestTfmsInParallel=true", "dotnet test -p:TestTfmsInParallel=true"),
            ("dotnet tests.dll", "dotnet tests.dll"),
        ] {
            assert_eq!(in_turn(line), want);
        }
    }

    #[test]
    fn finds_the_tests_of_a_rust_file() {
        for (text, want) in [
            ("fn a() {}\n#[cfg(test)]\nmod tests {\n}\n", (Some(1), vec![])),
            ("#[cfg(test)]\nmod tests;\nfn a() {}\n", (None, vec![1, 2])),
            ("#[cfg(test)] mod tests; // there\nfn a() {}\n", (None, vec![1])),
            ("#[cfg(test)]\n#[path = \"t.rs\"]\npub(crate) mod tests;\nfn a() {}\n", (None, vec![1, 2, 3])),
            ("#[cfg(test)]\nuse a::b;\nfn a() {}\n#[test]\nfn b() {}\n", (Some(3), vec![1, 2])),
            ("#[cfg(test)]\nuse a::{\n    b,\n};\n", (Some(0), vec![])),
            ("#[cfg(test)]\nfn helper() {}\n", (Some(0), vec![])),
            ("fn a() {}\n", (None, vec![])),
        ] {
            assert_eq!(rust_tests(text), want, "{text}");
        }
    }

    #[test]
    fn knows_whether_a_file_still_leads_to_its_tests() {
        let old = "use a::b;\n\nfn a() {\n    1\n}\n\n#[cfg(test)]\nmod tests;\n\nfn c() {\n    2\n}\n";
        let leads = |from: &str, to: &str| {
            let new = old.replacen(from, to, 1);
            assert_ne!(old, new);
            // Without git, every line that is only in one of them.
            let only = |a: &str, b: &str, new: bool| {
                let other: Vec<&str> = b.lines().collect();
                let lines = a.lines().filter(|l| !other.contains(l));
                lines.map(|l| Line { new, at: 1, text: l.into() }).collect::<Vec<_>>()
            };
            let changed = [only(old, &new, false), only(&new, old, true)].concat();
            still_leads(old, &new, &changed)
        };
        assert!(
            leads("    1", "    3")
                && leads("    2", "    4\n    // more")
                && leads("use a::b;", "use a::c;")
        );
        for (from, to) in [
            ("#[cfg(test)]", "#[cfg(any())]\n#[cfg(test)]"),
            ("#[cfg(test)]", "#[cfg(any())]\n\n#[cfg(test)]"),
            ("mod tests;", "#[path = \"none.rs\"]\nmod tests;"),
            ("#[cfg(test)]\nmod tests;", "/*\n#[cfg(test)]\nmod tests;\n*/"),
            ("#[cfg(test)]\nmod tests;", "// #[cfg(test)]\n// mod tests;"),
            ("use a::b;", "#![cfg(any())]\nuse a::b;"),
            ("    1", "    /*"),
            ("use a::b;", "const A: &str = \""),
            ("use a::b;", "macro_rules! none { ($($t:tt)*) => {} }\nnone! {"),
            ("mod tests;", "mod others;"),
            ("mod tests;\n", ""),
            ("\nfn c()", "}\nfn c()"),
        ] {
            assert!(!leads(from, to), "{to}");
        }
    }

    #[test]
    fn names_the_command_that_runs_only_the_tests() {
        let root = std::env::temp_dir().join(format!("td-alone-{}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        let alone = |scripts: &str, line: &str| {
            fs::write(root.join("package.json"), format!("{{\"scripts\": {{{scripts}}}}}")).unwrap();
            tests_alone(line, &root)
        };
        for (scripts, want) in [
            (
                r#""pretest": "if [ -d .git ]; then npm run build; fi", "test": "node --test --enable-source-maps out/*.js""#,
                Some("node --test --enable-source-maps out/*.js"),
            ),
            (
                r#""test": "npm run build && CI=1 jest -w 2", "build": "tsc && node pack.js""#,
                Some("CI=1 npx jest -w 2"),
            ),
            (r#""test": "node a.js && npx vitest run""#, Some("npx vitest run")),
            (r#""test": "node a.js && cross-env A=1 mocha""#, Some("cross-env A=1 npx mocha")),
            (r#""test": "my-tool test""#, None),
            (r#""test": "node a.js && cd app && jest""#, None),
            (r#""test": "node a.js && jest -t 'a && b'""#, None),
        ] {
            assert_eq!(alone(scripts, "npm test").as_deref(), want, "{scripts}");
        }
        assert_eq!(alone("", "sh gen.sh && python3 -m pytest -q").as_deref(), Some("python3 -m pytest -q"));
        assert_eq!(alone("", "python3 -m pytest -q"), None);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn takes_only_plain_chains_apart() {
        let steps = |s: &str| plain_steps(s).unwrap_or_default();
        // As in iamkun/dayjs: the quotes stay as they are.
        assert_eq!(steps(r#"a "x \" && y" && b"#), [r#"a "x \" && y""#, "b"]);
        assert_eq!(steps("eslint . && CI=1 jest 'a && b' && tsc"), ["eslint .", "CI=1 jest 'a && b'", "tsc"]);
        for other in [
            "jest",
            "cd a && jest",
            "A=1 && jest",
            "export A=1 && jest",
            "lint || true && jest",
            "lint; jest && tsc",
            "(lint && jest) && tsc",
            "jest > out && tsc",
            "server & jest && tsc",
            "lint && jest $FILES",
            "lint && jest \"$FILES\"",
            "lint && && jest",
            "lint && 'jest",
            r"lint && jest a\ b",
            r#"lint && jest \"a\""#,
            r#"lint && jest "a\\" && b"#,
            r#"lint && jest 'a\"'"#,
            "! lint && jest",
        ] {
            assert_eq!(plain_steps(other), None, "{other}");
        }
        let package = |more: &str| format!("{{\"scripts\":{{\"test\":\"a && b\"{more}}}}}");
        assert!(chain(&package(""), "test").is_some());
        assert!(chain(&package(",\"pretest\":\"c\""), "test").is_none());
        assert_eq!((script_of("npm run unit"), script_of("npm test -- x")), (Some("unit"), None));
    }

    #[test]
    fn finds_steps_that_hide_others() {
        let root = std::env::temp_dir().join(format!("td-steps-{}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        let stops = |scripts: &str, line: &str| {
            fs::write(root.join("package.json"), format!("{{\"scripts\": {{{scripts}}}}}")).unwrap();
            steps_after(line, &root)
        };
        for (scripts, want) in [
            (r#""test": "jest""#, false),
            (r#""test": "eslint . && tsc --noEmit && CI=1 npx vitest run""#, false),
            (r#""test": "node --test a.js && node --test b.js""#, true),
            (r#""test": "npm run lint && npm run unit", "lint": "eslint .", "unit": "ava""#, false),
            (r#""test": "npm run unit && npm run types", "unit": "borp", "types": "tsd""#, true),
            // As in iamkun/dayjs.
            (r#""test": "TZ=Asia/Tokyo npm run tz", "tz": "date && jest a.test --coverage=false""#, false),
            (r#""test": "ava", "posttest": "node smoke.js""#, true),
            (r#""test": "mocha --bail""#, true),
            (r#""test": "pnpm -r test""#, true),
        ] {
            assert_eq!(stops(scripts, "npm test"), want, "{scripts}");
        }
        assert!(stops("", "dotnet test a && dotnet test b"));
        assert!(!stops("", "cmake --build build && ctest --test-dir build --output-on-failure"));
        assert!(stops("", "task test"));
        assert!(!stops("", "pytest task"));
        fs::create_dir_all(root.join("spec")).unwrap();
        for (file, no, yes) in [
            (".rspec", "--color\n--no-fail-fast\n", "--color\n--fail-fast\n"),
            ("spec/spec_helper.rb", "# c.fail_fast = true\nc.fail_fast = false\n", "  c.fail_fast = 3\n"),
            (
                "phpunit.xml",
                "<phpunit stopOnFailure=\"false\">",
                "<phpunit colors=\"true\"\n stopOnFailure=\"true\">",
            ),
        ] {
            for (text, want) in [(no, false), (yes, true)] {
                fs::write(root.join(file), text).unwrap();
                assert_eq!(steps_after("bundle exec rspec", &root), want, "{file}: {text}");
            }
            fs::remove_file(root.join(file)).unwrap();
        }
        let make = |text: &str| {
            fs::write(root.join("Makefile"), text).unwrap();
            steps_after("make test", &root)
        };
        assert!(!make("X := 1\ntest: build\n\t@pytest -q\nbuild:\n\tmkdir -p out\n"));
        assert!(make("test: unit\n\tpytest slow\nunit:\n\tpytest fast\n"));
        assert!(!make("a: b\nb: a\ntest: a\n\tpytest\n"));
        assert!(make("include more.mk\n"), "the steps are somewhere else");
        for name in ["justfile", "Justfile", ".justfile"] {
            let just = |text: &str| {
                fs::write(root.join(name), text).unwrap();
                steps_after("just test", &root)
            };
            assert!(!just("test:\n    pytest\n"), "{name}");
            assert!(just("test:\n    pytest a\n    pytest b\n"), "{name}");
            fs::remove_file(root.join(name)).unwrap();
        }
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn reads_which_lines_changed() {
        // A removed line that starts with `-- ` looks like the head of a file.
        let d = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -3,2 +3 @@ fn a\n--- old\n-two\n+new\n@@ -9,0 +9,1 @@\n+more\n\\ No newline\n";
        let l: Vec<_> = changed_lines(d).into_iter().map(|l| (l.new, l.at, l.text)).collect();
        assert_eq!(
            l,
            [
                (false, 3, "-- old".into()),
                (false, 4, "two".into()),
                (true, 3, "new".into()),
                (true, 9, "more".into())
            ]
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_tells_when_a_file_was_made() {
        let path = std::env::temp_dir().join(format!("td-made-{}", std::process::id()));
        fs::write(&path, "x").unwrap();
        let old = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000_000);
        fs::File::options().write(true).open(&path).unwrap().set_modified(old).unwrap();
        let made = made_on_linux(&path);
        // With musl the standard library does not know, and not every file system keeps it.
        if let Ok(known) = fs::symlink_metadata(&path).unwrap().created() {
            assert_eq!(made, Some(known));
        }
        if let Some(made) = made {
            assert!(made > old);
            assert_eq!(times(&path, false), Some((old, made)));
        }
        fs::remove_file(&path).unwrap();
        assert_eq!(made_on_linux(&path), None);
    }
}
