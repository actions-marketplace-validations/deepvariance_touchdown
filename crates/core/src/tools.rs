//! The tools a model can call. The list is fixed for a whole session so it can be cached.

use crate::agent::{Lead, READ_OUTSIDE};
use crate::browser::Browser;
use crate::checkpoint::Checkpoints;
use crate::config::Mode;
use crate::diff::{DiffLine, counts, diff};
use crate::edit::{loose_replace, not_found, places};
use crate::entries::{self, Act, Before, By, Meant};
use crate::foreign::Foreign;
use crate::hooks::Hooks;
use crate::programs::{Programs, Started};
use crate::redact::{Redactor, is_secret_file, secret_env};
use crate::referee::no_pytest;
use crate::results::{Check, Checked};
use crate::router::{Level, Router};
use crate::rules::{Decision, Protected, Rules};
use crate::safety::{self, Verdict, real_path};
use crate::sandbox::{self, Limits};
use crate::skills::Skill;
use crate::text::{middle_cut, one_line, some};
use crate::ui::{Answer, Change, Event, Question, Ui};
use crate::{Result, fetch, folders, mcp, parallel, plugins, prompt, shell};
use ignore::{DirEntry, WalkState};
use regex::RegexBuilder;
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};
use touchdown_brain::Brain;
use touchdown_models::media::{MediaRequest, base64, estimate, frame, sniff};
use touchdown_models::web::{self, Page};
use touchdown_models::{Cancel, Image, Kind, Message, Request, ToolCall, ToolSpec};

mod browse;

pub(crate) use browse::without_pages;

const MAX_OUTPUT: usize = 30_000;

/// Nobody can answer a question or leave a pager here, and colours would only cost tokens.
const QUIET: [(&str, &str); 9] = [
    ("NO_COLOR", "1"),
    ("GIT_TERMINAL_PROMPT", "0"),
    ("PAGER", "cat"),
    ("GIT_PAGER", "cat"),
    ("GIT_EDITOR", "true"),
    // A project's own settings must not start a program whenever git looks at it.
    ("GIT_CONFIG_COUNT", "1"),
    ("GIT_CONFIG_KEY_0", "core.fsmonitor"),
    ("GIT_CONFIG_VALUE_0", "false"),
    // Composer ends a script after five minutes otherwise. The limit of the call itself still counts.
    ("COMPOSER_PROCESS_TIMEOUT", "0"),
];
/// A whole check that is faster than this may run again just to look for flaky tests.
const QUICK: Duration = Duration::from_secs(20);

/// How the edit tools left a file.
struct Wrote {
    /// Its content before the first edit, as a hash. `None` if there was no file.
    first: Option<u64>,
    last: u64,
    /// Nobody else wrote to it between the edits.
    alone: bool,
}

/// What the model hears when the user refuses without a reason.
pub const SAID_NO: &str = "The user said no. Do not try this another way.";

/// Where nobody would see a program that goes on.
const NOTHING_STAYS: &str = "Nothing can stay open here. To try something, start it and test it within one command. If the user wants to use it, name the command that starts it";

pub struct Tools {
    pub root: PathBuf,
    pub brain: Mutex<Brain>,
    pub router: Arc<Router>,
    pub redactor: Redactor,
    pub ui: Arc<dyn Ui>,
    pub cancel: Cancel,
    /// Shared with helpers.
    pub mode: Arc<RwLock<Mode>>,
    /// Can grow during a session.
    skills: RwLock<Vec<Skill>>,
    pub servers: Vec<mcp::Server>,
    pub plugins: Vec<plugins::Plugin>,
    pub check: Option<String>,
    /// The check only builds the project, because it has no tests.
    pub builds: bool,
    pub undo: Option<Arc<Checkpoints>>,
    pub specs: Vec<ToolSpec>,
    /// What the user asked for in this turn; the judge sees this and nothing the model read.
    pub request: Mutex<String>,
    /// Files that tools changed in this conversation.
    pub touched: Mutex<BTreeSet<String>>,
    /// What the edit tools wrote in this turn, or since the second look sent the work back.
    wrote: Mutex<HashMap<String, Wrote>>,
    /// The last run of the check in this conversation, and whether files changed since.
    pub last_check: Mutex<Option<Checked>>,
    /// Counted for the log.
    pub tally: Mutex<Tally>,
    /// Set by edits, cleared when the check passes.
    pub unchecked: AtomicBool,
    /// Helpers were held back because two had the same job. The next try goes through.
    same_job: AtomicBool,
    /// The model ran the check itself and it passed.
    pub self_checked: AtomicBool,
    /// The tests that failed for these files, by their id in the undo store.
    runs: Mutex<HashMap<String, Checked>>,
    /// Tests that failed twice in this turn, so a third look is a waste of time.
    pub confirmed: Mutex<HashSet<String>>,
    pub refused: AtomicU32,
    /// The user knows that the notes about connections cannot be read.
    told: AtomicBool,
    pub hooks: Hooks,
    /// Changes to the entries that the sandbox protects, which the model has not heard of yet.
    pub(crate) entry_news: Mutex<Vec<String>>,
    /// In a helper: the user's own words to the agent that started it.
    pub lead: Option<String>,
    /// The model or preset of the agent, for its helpers.
    pub choice: Mutex<String>,
    pub(crate) rules: Rules,
    protected: Protected,
    /// `protected` as places on disk, for the sandbox.
    locked: Vec<PathBuf>,
    /// Addresses the search service returned; the agent may open exactly these.
    found: Mutex<HashSet<String>>,
    seen: Mutex<HashMap<PathBuf, u64>>,
    /// Parts of files that are in the conversation word for word: file, first line, number of lines.
    shown: Mutex<HashMap<(PathBuf, usize, usize), u64>>,
    /// Problems that the quick check after edits has reported. `None` before its first run.
    problems: Mutex<Option<HashSet<String>>>,
    /// How many seconds the whole check took last time.
    whole: Mutex<f64>,
    always: Mutex<HashSet<String>>,
    /// The user's own folder, if `root` is a copy of it.
    base: PathBuf,
    /// `root` is a copy that has to stand on its own: commands cannot read the user's folder, except for
    /// what git keeps there.
    pub(crate) apart: bool,
    /// For the ref, which draws its own conclusions when pytest is missing.
    pub(crate) for_ref: bool,
    /// Commands can run in a sandbox.
    pub(crate) boxed: bool,
    /// The user's answers to running a check without one: that of the project under an empty name, and the own
    /// checks of projects in it, each by its line.
    pub(crate) open_check: Mutex<HashMap<String, bool>>,
    /// While the own check of a project runs: its last result. That is nothing for the next start.
    own_result: Mutex<Option<Checked>>,
    pub(crate) projects: Mutex<folders::Projects>,
    /// What the conversation got from web pages, tool servers and the user's browser.
    pub foreign: Arc<Foreign>,
    /// The way to the user's browser, while there is one.
    pub browser: RwLock<Option<Arc<Browser>>>,
    /// The conversation has a browser and nothing else: no files, no commands.
    pub bare: bool,
    /// The user's words in this conversation.
    said: Mutex<Vec<String>>,
    /// How often the second model was asked about a step in the browser.
    pub reviews: AtomicU32,
    /// Where programs can stay after the command. `None` where nobody would see them.
    pub programs: Option<Arc<Programs>>,
    pub(crate) next_id: AtomicU64,
}

/// What this request did so far.
#[derive(Clone, Copy, Debug, Default)]
pub struct Tally {
    pub edits: u32,
    pub failed_edits: u32,
    pub checks: u32,
    pub check_time: Duration,
}

#[derive(Default)]
pub struct Done {
    pub text: String,
    pub ok: bool,
    pub images: Vec<Image>,
}

/// The helpers in a call of `start_agents`. Some models send lists as text.
fn entries(a: &Value) -> Vec<Value> {
    let v = &a["agents"];
    let list = v.as_str().and_then(|s| serde_json::from_str(s).ok()).unwrap_or(v.clone());
    list.as_array().cloned().unwrap_or_default()
}

fn names(a: &Value) -> Vec<String> {
    entries(a).iter().map(|v| one_line(v["name"].as_str().unwrap_or("?"), 24)).collect()
}

/// What a tool returns: text for the model, and what the user sees.
struct Out {
    text: String,
    summary: String,
    diff: Vec<DiffLine>,
    images: Vec<Image>,
    change: Option<Arc<Change>>,
}

/// `1 match`, `2 matches`.
fn count(n: usize, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

fn out(text: impl Into<String>, summary: impl Into<String>) -> Result<Out> {
    Ok(Out { text: text.into(), summary: summary.into(), diff: vec![], images: vec![], change: None })
}

/// Text for people, which cannot break a build.
pub fn is_prose(p: &Path) -> bool {
    p.extension().is_some_and(|e| e == "md" || e == "txt")
}

/// Whether `search` looks into a file that is not closed. `Some(false)` is text that is too long, `None` anything else.
fn searchable(e: &DirEntry) -> Option<bool> {
    let m = e.metadata().ok().filter(|m| m.is_file())?;
    if m.len() < 2 << 20 {
        return Some(true);
    }
    let mut start = vec![];
    fs::File::open(e.path()).ok()?.take(1024).read_to_end(&mut start).ok()?;
    (!start.contains(&0)).then_some(false)
}

/// The content of a file, unless it is not text.
fn read_text(path: &Path) -> Option<String> {
    let b = fs::read(path).ok().filter(|b| !b[..b.len().min(1024)].contains(&0))?;
    Some(String::from_utf8(b).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()))
}

pub(crate) fn hash(b: &[u8]) -> u64 {
    use std::hash::{DefaultHasher, Hasher};
    let mut h = DefaultHasher::new();
    h.write(b);
    h.finish()
}

fn text_arg<'a>(a: &'a Value, k: &str) -> Result<&'a str> {
    a[k].as_str().ok_or_else(|| format!("`{k}` is missing"))
}

fn number(a: &Value, k: &str) -> Option<u64> {
    // Some models send numbers as text.
    a[k].as_u64().or_else(|| a[k].as_f64().map(|f| f as u64)).or_else(|| a[k].as_str()?.parse().ok())
}

fn truthy(a: &Value, k: &str) -> bool {
    a[k] == true || a[k] == "true"
}

pub fn specs(
    media: bool,
    search: bool,
    crew: bool,
    servers: &[mcp::Server],
    plugins: &[plugins::Plugin],
    helper: bool,
    keep: bool,
) -> Vec<ToolSpec> {
    let tool = |name: &str, description: &str, props: Value, required: &[&str]| ToolSpec {
        name: name.into(),
        description: description.into(),
        schema: json!({"type": "object", "properties": props, "required": required}),
    };
    let s = |d: &str| json!({"type": "string", "description": d});
    let n = |d: &str| json!({"type": "integer", "description": d});
    let b = |d: &str| json!({"type": "boolean", "description": d});
    let mut v = vec![
        tool(
            "read_file",
            "Read a text file or image. Lines are numbered; the numbers are not part of the file.",
            json!({"path": s("Path in the project"), "offset": n("First line, from 1"), "limit": n("Number of lines, 2000 if left out")}),
            &["path"],
        ),
        tool(
            "edit_file",
            "Replace text in a file. `old` must match the file exactly, including spaces, and appear once unless `all` is true. Include a few lines around the change to make it unique.",
            json!({"path": s("Path in the project"), "old": s("Exact text to replace"), "new": s("Text to put there"), "all": b("Replace every match")}),
            &["path", "old", "new"],
        ),
        tool(
            "write_file",
            "Create a file, or replace a whole file you have read.",
            json!({"path": s("Path in the project"), "content": s("The complete file")}),
            &["path", "content"],
        ),
        tool(
            "shell",
            "Run a shell command in the project folder: tests, builds, git, scripts. Programs left in the background are stopped when the command ends.",
            json!({"command": s("The command"), "timeout": n("Seconds, 120 if left out, at most 1200"), "network": b("Needs the internet, for example to install packages")}),
            &["command"],
        ),
        tool(
            "search",
            "Search file contents with a regular expression. Returns path:line: text.",
            json!({"pattern": s("Regular expression"), "path": s("Folder or file to search"), "glob": s("Only files like *.ts"), "ignore_case": b("Ignore upper and lower case")}),
            &["pattern"],
        ),
        tool(
            "list_files",
            "List files, newest change first. Skips what git ignores.",
            json!({"path": s("Folder"), "glob": s("Only files like **/*.test.ts")}),
            &[],
        ),
        tool(
            "find_symbol",
            "Find where a function, class or name is defined and used. Faster and more exact than search for names.",
            json!({"name": s("The name")}),
            &["name"],
        ),
        tool(
            "remember",
            "Save one lasting fact for future sessions: a decision, a habit of the user, or a lesson about this project.",
            json!({"note": s("One sentence")}),
            &["note"],
        ),
        tool(
            "read_web",
            "Read a public web page as text, for example documentation.",
            json!({"url": s("Full address"), "offset": n("Character to continue from, for a long page")}),
            &["url"],
        ),
    ];
    if keep {
        let shell = v.iter_mut().find(|t| t.name == "shell").unwrap();
        shell.description += " To start an app or a server that stays open for the user, set `keep`.";
        shell.schema["properties"]["keep"] = b(
            "Start a program that goes on after this call, such as an app the user wants to try or a dev server. Give only the command that starts the program itself, without &, nohup or `open`. Returns after a few seconds with its first output, or with the error if it ended",
        );
        shell.schema["properties"]["outside"] = b(
            "Only with keep: run it outside the sandbox, with the internet. The user is asked. For what cannot work inside, such as a desktop app that keeps its data in the user's home folder",
        );
        v.push(tool(
            "stop_program",
            "Stop a program that was started with keep.",
            json!({"id": n("Its number")}),
            &["id"],
        ));
    }
    if search {
        v.push(tool(
            "search_web",
            "Search the web. Returns titles, addresses and short texts; open the useful ones with read_web.",
            json!({"query": s("What to look for. Never include code, names or data of this project")}),
            &["query"],
        ));
    }
    if crew {
        v.push(tool(
            "start_agents",
            "Start 2 to 8 helper agents that work at the same time, each in its own copy of the project. Returns when all are done, with their work combined, checked and placed in the project folder, not committed. A helper sees nothing of this conversation, so say in each task what the user wants for that part, in the user's own words where possible, and which files it is about. Two to five sentences are enough: helpers read the project themselves and decide the details like you would. Add no requirements that the user did not ask for. Give paths from the project folder, never full paths. Give no two helpers the same file. Small things that all of them need, do yourself first.",
            json!({"agents": {"type": "array", "description": "One entry for each helper", "items": {"type": "object",
                "properties": {"name": s("One or two short words, such as login"), "task": s("The complete task")},
                "required": ["name", "task"]}}}),
            &["agents"],
        ));
    }
    // Always there, because a skill can be added at any moment.
    v.push(tool(
        "skill",
        "Load the instructions of a skill, by the names listed in your instructions or in a later note.",
        json!({"name": s("Skill name"), "arguments": s("What to use it on")}),
        &["name"],
    ));
    if !helper {
        v.push(tool(
            "add_skill",
            "Add a skill for the user, who is asked first. It can be used at once. Use this whenever the user gives a link or an install line for a skill; never run `npx skills` in the shell. To make a new skill, write a folder with a SKILL.md (a head with name and description, then the instructions) and give that folder.",
            json!({"source": s("GitHub link, owner/repo, `npx skills add` line, or folder"),
                "names": {"type": "array", "items": {"type": "string"}, "description": "Only these skills, if there are several"}}),
            &["source"],
        ));
    }
    if media {
        v.push(tool("create_media", "Make an image, a 4 or 5 second video, speech or music and save it in the project. Costs money: make only what is needed. With kind `transcript`, returns the text of an audio file.",
            json!({"kind": {"type": "string", "enum": ["image", "video", "speech", "music", "transcript"]},
                "prompt": s("What to make in plain words; for speech, the words to say; for music, style tags"),
                "path": s("Where to save it"), "size": s("Shape or size such as 16:9 or 1024x1024"),
                "input": s("Path of an image to edit or animate, or audio to transcribe"),
                "seconds": n("Length of video or music"), "lyrics": s("Song words with [verse] and [chorus]; leave out for instrumental"),
                "voice": s("Voice name for speech"), "model": s("Model id, if the user asked for one")}), &["kind"]));
    }
    for srv in servers {
        v.extend(
            srv.tools.iter().map(|t| ToolSpec { name: full_name("mcp", &srv.name, &t.name), ..t.clone() }),
        );
    }
    for p in plugins.iter().filter(|p| p.accepted) {
        v.extend(
            p.tools.iter().map(|t| ToolSpec { name: full_name("plugin", &p.name, &t.name), ..t.clone() }),
        );
    }
    v
}

fn full_name(kind: &str, owner: &str, tool: &str) -> String {
    let clean: String =
        tool.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '_' }).collect();
    // Providers allow at most 64 characters.
    crate::text::head(&format!("{kind}__{owner}__{clean}"), 64).to_string()
}

pub struct Setup {
    pub root: PathBuf,
    pub brain: Brain,
    pub router: Arc<Router>,
    pub redactor: Redactor,
    pub ui: Arc<dyn Ui>,
    pub cancel: Cancel,
    pub mode: Arc<RwLock<Mode>>,
    pub crew: bool,
    pub lead: Option<String>,
    pub skills: Vec<Skill>,
    pub servers: Vec<mcp::Server>,
    pub plugins: Vec<plugins::Plugin>,
    pub check: Option<String>,
    pub builds: bool,
    pub undo: Option<Arc<Checkpoints>>,
    pub media: bool,
    pub hooks: Hooks,
    pub rules: Rules,
    pub base: PathBuf,
    pub boxed: bool,
    pub foreign: Arc<Foreign>,
    pub bare: bool,
    pub programs: Option<Arc<Programs>>,
}

/// Tools whose answers were written by people the user may not know.
pub(crate) fn from_outside(tool: &str) -> bool {
    matches!(tool, "read_web" | "search_web" | "browser") || tool.starts_with("mcp__")
}

/// How a command runs.
#[derive(Clone, Copy, Default)]
struct How {
    boxed: bool,
    network: bool,
    /// May write to the project's `.git` folder.
    git: bool,
    /// Gets the user's keys. Only for what the user approved to run in their own name.
    keys: bool,
}

impl Tools {
    pub fn new(s: Setup) -> Result<Tools> {
        let protected = Protected::new(&s.root, &s.rules.protect)?;
        let locked = protected.list(&s.rules.protect, s.brain.map().paths());
        let last = Checked::load(s.brain.dir());
        let whole = last.as_ref().map_or(0.0, |c| c.seconds);
        let runs = last.and_then(|c| Some((c.tree.clone()?, c))).into_iter().collect();
        Ok(Tools {
            specs: if s.bare {
                vec![]
            } else {
                specs(
                    s.media,
                    s.router.search_service().is_some(),
                    s.crew,
                    &s.servers,
                    &s.plugins,
                    s.lead.is_some(),
                    s.programs.is_some(),
                )
            },
            root: s.root,
            brain: Mutex::new(s.brain),
            router: s.router,
            redactor: s.redactor,
            ui: s.ui,
            cancel: s.cancel,
            mode: s.mode,
            lead: s.lead,
            choice: Default::default(),
            skills: RwLock::new(s.skills),
            servers: s.servers,
            plugins: s.plugins,
            check: s.check,
            builds: s.builds,
            undo: s.undo,
            request: Default::default(),
            unchecked: Default::default(),
            same_job: Default::default(),
            touched: Default::default(),
            wrote: Default::default(),
            last_check: Default::default(),
            tally: Default::default(),
            self_checked: Default::default(),
            runs: Mutex::new(runs),
            confirmed: Default::default(),
            refused: Default::default(),
            told: Default::default(),
            hooks: s.hooks,
            entry_news: Default::default(),
            rules: s.rules,
            protected,
            locked,
            found: Default::default(),
            seen: Default::default(),
            shown: Default::default(),
            problems: Default::default(),
            whole: whole.into(),
            always: Default::default(),
            base: s.base,
            apart: false,
            for_ref: false,
            boxed: s.boxed,
            open_check: Default::default(),
            own_result: Default::default(),
            projects: Default::default(),
            foreign: s.foreign,
            browser: Default::default(),
            bare: s.bare,
            said: Default::default(),
            reviews: Default::default(),
            programs: s.programs,
            next_id: AtomicU64::new(1),
        })
    }

    /// Runs the calls of one answer: neighbours that only read run together, the rest in order.
    pub fn run_all(&self, calls: &[ToolCall], before_change: &mut dyn FnMut()) -> Vec<Done> {
        let mut results = Vec::with_capacity(calls.len());
        let mut i = 0;
        while i < calls.len() {
            let reads = calls[i..].iter().take_while(|c| self.only_reads(&c.name)).count();
            if reads > 1 {
                let group = &calls[i..i + reads.min(8)];
                results.extend(std::thread::scope(|s| {
                    let jobs: Vec<_> = group.iter().map(|c| s.spawn(|| self.run(c))).collect();
                    jobs.into_iter()
                        .map(|j| {
                            j.join().unwrap_or_else(|_| Done {
                                text: "The tool crashed.".into(),
                                ..Default::default()
                            })
                        })
                        .collect::<Vec<_>>()
                }));
                i += group.len();
            } else {
                if reads == 0 {
                    before_change();
                }
                results.push(self.run(&calls[i]));
                i += 1;
            }
        }
        let edited =
            |(c, d): &(&ToolCall, &Done)| d.ok && matches!(c.name.as_str(), "edit_file" | "write_file");
        if let Some(at) = calls.iter().zip(&results).rposition(|x| edited(&x))
            && let Some(new) = self.quick_problems()
        {
            results[at].text += &new;
        }
        results
    }

    /// Runs the user's quick check after edits, if there is one. Returns only problems that are new.
    fn quick_problems(&self) -> Option<String> {
        let set = self.router.config.read().unwrap().edit_check.clone();
        let line = match set.as_str() {
            "" => return None,
            "auto" => crate::results::quick(&self.root)?.to_string(),
            l => l.to_string(),
        };
        if !self.boxed || self.cancel.is_stopped() {
            return None;
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let o = self.execute(id, &line, How { boxed: true, ..How::default() }, 30, None).ok()?;
        if o.timed_out {
            return None;
        }
        let all = if o.code == Some(0) { vec![] } else { crate::results::problems(&shell::plain(&o.text)) };
        let mut known = self.problems.lock().unwrap();
        let title = match &*known {
            Some(_) => "New problems found by a quick check:",
            None => {
                "Problems that a quick check finds in the changed files. Some may be older than your change:"
            }
        };
        let touched = self.touched.lock().unwrap();
        let new: Vec<&String> = all
            .iter()
            .filter(|(bare, full)| match &*known {
                Some(k) => !k.contains(bare),
                // Nobody knows what was wrong before the first edit, so only the edited files count.
                None => touched.iter().any(|t| full.contains(t.as_str())),
            })
            .map(|x| &x.1)
            .take(10)
            .collect();
        let text = new.into_iter().cloned().collect::<Vec<_>>().join("\n");
        *known = Some(all.into_iter().map(|x| x.0).collect());
        (!text.is_empty()).then(|| format!("\n({title})\n{}", self.redactor.clean(&text)))
    }

    /// Forgets what belongs to one turn.
    pub(crate) fn new_turn(&self) {
        self.same_job.store(false, Ordering::Relaxed);
        self.forget_writes();
    }

    /// From here on, `only_ours` counts anew.
    pub(crate) fn forget_writes(&self) {
        self.wrote.lock().unwrap().clear();
    }

    /// Whether nobody but the edit tools changed this file since `then`: no command, no helper, no user.
    pub(crate) fn only_ours(&self, undo: &Checkpoints, then: &str, path: &str) -> bool {
        let wrote = self.wrote.lock().unwrap();
        let Some(w) = wrote.get(path) else { return false };
        let now = fs::read(self.root.join(path)).ok().map(|b| hash(&b));
        w.alone && now == Some(w.last) && undo.content(then, path).map(|b| hash(&b)) == w.first
    }

    /// The conversation lost some of its text, so a file must be sent again when it is asked for.
    pub fn forget_reads(&self) {
        self.shown.lock().unwrap().clear();
    }

    fn only_reads(&self, name: &str) -> bool {
        matches!(
            name,
            "read_file" | "search" | "list_files" | "find_symbol" | "skill" | "read_web" | "search_web"
        )
    }

    pub fn run(&self, call: &ToolCall) -> Done {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let args: Value = match serde_json::from_str::<Value>(&call.arguments) {
            Ok(v @ Value::Object(_)) => v,
            _ => {
                return Done {
                    text: "Error: the arguments were not valid JSON, or were cut off. Try again; split very long content into smaller edits.".into(),
                    ..Default::default()
                };
            }
        };
        let title = self.redactor.clean(&self.title(&call.name, &args));
        let path = args["path"].as_str().map(String::from);
        self.ui.event(Event::ToolStart { id, title: title.clone(), name: call.name.clone(), path });
        let mut result = if self.cancel.is_stopped() {
            Err("Stopped by the user.".into())
        } else {
            self.hook_before(call, &args).and_then(|_| self.dispatch(id, &call.name, &args))
        };
        if matches!(call.name.as_str(), "edit_file" | "write_file") {
            let mut t = self.tally.lock().unwrap();
            t.edits += 1;
            t.failed_edits += result.is_err() as u32;
        }
        let added = self.hook_after(call, &args, &result);
        if !added.is_empty() {
            let text = match &mut result {
                Ok(o) => &mut o.text,
                Err(e) => e,
            };
            *text += &format!("\n(From a hook.) {added}");
        }
        let (ok, o) = match result {
            Ok(o) => (true, o),
            Err(e) => (
                false,
                Out {
                    summary: one_line(&e, 160),
                    text: format!("Error: {e}"),
                    diff: vec![],
                    images: vec![],
                    change: None,
                },
            ),
        };
        let clean = |s: &str| self.redactor.clean(s);
        let diff = o.diff.into_iter().map(|d| DiffLine { text: clean(&d.text), ..d }).collect();
        // Hidden first: half a secret at the cut would not be known as one.
        let text = middle_cut(&clean(&o.text), MAX_OUTPUT * 2);
        self.ui.event(Event::ToolEnd {
            id,
            title,
            ok,
            summary: clean(&o.summary),
            diff,
            output: text.clone(),
            change: o.change,
        });
        Done { text, ok, images: o.images }
    }

    fn hook_input(&self, call: &ToolCall, args: &Value) -> Value {
        json!({"tool_use_id": call.id, "tool_name": call.name, "tool_input": args})
    }

    /// For the user now, and for the model with the next message.
    fn tell(&self, said: Vec<String>) {
        said.iter().for_each(|s| self.ui.event(Event::Notice(self.redactor.clean(s))));
        self.entry_news.lock().unwrap().extend(said);
    }

    pub fn hook_failures(&self, failed: Vec<String>) {
        self.tell(std::mem::take(&mut *self.hooks.told.lock().unwrap()));
        failed.into_iter().for_each(|f| self.ui.event(Event::Notice(self.redactor.clean(&f))));
    }

    fn hook_before(&self, call: &ToolCall, args: &Value) -> Result<()> {
        if !self.hooks.has("PreToolUse") {
            return Ok(());
        }
        let said = self.hooks.run("PreToolUse", self.hook_input(call, args), &self.cancel);
        self.hook_failures(said.failed);
        match said.deny {
            Some(why) => Err(format!("The user's hook does not allow this: {why}. Do not work around it.")),
            None => Ok(()),
        }
    }

    fn hook_after(&self, call: &ToolCall, args: &Value, result: &Result<Out>) -> String {
        if !self.hooks.has("PostToolUse") || self.cancel.is_stopped() {
            return String::new();
        }
        let mut input = self.hook_input(call, args);
        let text = match result {
            Ok(o) => o.text.as_str(),
            Err(e) => e,
        };
        input["tool_result"] = middle_cut(&self.redactor.clean(text), MAX_OUTPUT).into();
        let said = self.hooks.run("PostToolUse", input, &self.cancel);
        self.hook_failures(said.failed);
        said.context.trim().to_string()
    }

    /// What the user sees of a call: `Edit src/app.ts`.
    pub fn title(&self, name: &str, a: &Value) -> String {
        let s = |k: &str| a[k].as_str().unwrap_or("");
        match name {
            "read_file" => format!("Read {}", s("path")),
            "edit_file" => format!("Edit {}", s("path")),
            "write_file" => format!("Write {}", s("path")),
            "shell" if truthy(a, "keep") => format!("Start {}", one_line(s("command"), 200)),
            "shell" => format!("Run {}", one_line(s("command"), 200)),
            "stop_program" => format!("Stop program {}", number(a, "id").unwrap_or(0)),
            "search" => format!("Search {}", one_line(s("pattern"), 80)),
            "list_files" => format!(
                "List {}",
                [s("path"), s("glob")]
                    .iter()
                    .filter(|x| !x.is_empty())
                    .copied()
                    .collect::<Vec<_>>()
                    .join(" ")
            ),
            "find_symbol" => format!("Find {}", s("name")),
            "remember" => format!("Remember {}", one_line(s("note"), 500)),
            "skill" => format!("Skill {}", s("name")),
            "add_skill" => format!("Add skill {}", one_line(s("source"), 120)),
            "create_media" => format!("Create {} {}", s("kind"), s("path")),
            "start_agents" => format!("Agents {}", names(a).join(", ")),
            "browser" => browse::title(a),
            "read_web" => format!("Open {}", one_line(s("url"), 200)),
            "search_web" => format!("Search the web for {}", one_line(s("query"), 120)),
            _ => match name.splitn(3, "__").collect::<Vec<_>>()[..] {
                [_, owner, tool] => format!("{owner}: {tool}"),
                _ => name.into(),
            },
        }
        .trim_end()
        .to_string()
    }

    fn dispatch(&self, id: u64, name: &str, a: &Value) -> Result<Out> {
        // Models also call tools that they were not given.
        if self.bare && name != "browser" {
            return Err(format!("there is no tool `{name}` here, only `browser`"));
        }
        match self.rules.tool(name) {
            Decision::Block(rule) => return Err(format!("The user's rule `{rule}` blocks this tool.")),
            Decision::Ask(rule) => {
                let why = format!("your rule `{rule}` asks for this");
                self.ask("Use this tool?", &format!("{} {a}", self.title(name, a)), &why, None)?;
            }
            _ => {}
        }
        if from_outside(name) {
            self.foreign.got_text();
        }
        match name {
            "read_file" => self.read(a),
            "edit_file" => self.edit(a),
            "write_file" => self.write(a),
            "shell" => self.shell(id, a),
            "stop_program" => self.stop_program(a),
            "search" => self.search(a),
            "list_files" => self.list(a),
            "find_symbol" => {
                let mut brain = self.brain.lock().unwrap();
                brain.refresh().map_err(|e| e.to_string())?;
                let text = brain.find(text_arg(a, "name")?);
                let n = text.lines().filter(|l| l.contains(':') && !l.ends_with(':')).count();
                out(middle_cut(&self.redactor.clean(&text), MAX_OUTPUT), format!("{n} places"))
            }
            "remember" => {
                let note = self.redactor.clean(text_arg(a, "note")?);
                if note.contains("[hidden secret]") {
                    return Err("notes must not contain secrets".into());
                }
                if self.foreign.has_text() {
                    let why = "The agent has read web pages or used tool servers in this conversation, and a note counts in every later session. Say no if you did not expect it.";
                    self.ask("Save this note?", &note, why, None)?;
                }
                let new = self
                    .brain
                    .lock()
                    .unwrap()
                    .remember(crate::text::head(&note, 500))
                    .map_err(|e| e.to_string())?;
                out(
                    if new { "Saved." } else { "Already known." },
                    if new { "saved" } else { "already known" },
                )
            }
            "skill" => {
                let name = text_arg(a, "name")?;
                let s = self
                    .skills()
                    .into_iter()
                    .find(|s| s.name == name)
                    .ok_or_else(|| format!("no skill `{name}`"))?;
                let request = self.request.lock().unwrap().clone();
                if s.by_hand && !names_skill(&request, name) {
                    return Err(format!("only the user can start the skill `{name}`, with /{name}"));
                }
                out(s.load(a["arguments"].as_str().unwrap_or(""))?, "loaded")
            }
            "add_skill" => self.add_skill(a),
            "create_media" => self.media(id, a),
            "start_agents" => self.start_agents(id, a),
            "read_web" => self.read_web(a),
            "search_web" => self.search_web(a),
            "browser" => self.browse(id, a),
            _ => self.external(name, a),
        }
    }

    // ---- permission -------------------------------------------------------------------------

    fn ask(&self, title: &str, detail: &str, reason: &str, key: Option<String>) -> Result<()> {
        if key.as_ref().is_some_and(|k| self.always.lock().unwrap().contains(k)) {
            return Ok(());
        }
        let q = Question {
            title: title.into(),
            detail: self.redactor.clean(detail),
            reason: reason.into(),
            can_always: key.is_some(),
            from: None,
        };
        match self.ui.ask(&q) {
            Answer::Yes => Ok(()),
            Answer::Always => {
                self.always.lock().unwrap().extend(key);
                Ok(())
            }
            Answer::No(why) => Err(match why.filter(|w| !w.is_empty()) {
                Some(w) => format!("The user said no: {w}"),
                None => SAID_NO.into(),
            }),
        }
    }

    /// The skills that can be used now.
    pub fn skills(&self) -> Vec<Skill> {
        self.skills.read().unwrap().clone()
    }

    /// Looks for skills that were added or removed since. Returns those of the project that are off.
    pub fn refresh_skills(&self) -> Vec<String> {
        // A helper uses what the agent that started it had.
        if self.lead.is_some() {
            return vec![];
        }
        let (skills, off) = crate::skills::now(self.router.home(), &self.root, &self.skills());
        *self.skills.write().unwrap() = skills;
        off
    }

    fn add_skill(&self, a: &Value) -> Result<Out> {
        if self.mode() == Mode::Plan {
            return Err("Plan mode is on: nothing may be changed.".into());
        }
        let names: Vec<String> =
            a["names"].as_array().into_iter().flatten().filter_map(|n| Some(n.as_str()?.into())).collect();
        let home = self.router.home();
        let mut source = text_arg(a, "source")?.to_string();
        // A folder in the project, as the model names it.
        let here = self.root.join(&source);
        if here.join("SKILL.md").is_file() || source.starts_with('.') {
            source = here.to_string_lossy().into_owned();
        }
        // An address that the model made up can carry data out, so it is looked at before the download.
        if fetch::address(&source)?.is_some() {
            let key = format!("skill {source}");
            if !browse::has_path(&self.request.lock().unwrap(), &source) {
                match self.mode() {
                    Mode::Ask => self.ask_out("Download this skill?", &source, "", Some(key.clone()))?,
                    _ => self.judge_out(
                        &format!("download the skill {source} to look at it"),
                        "the address goes out to the internet",
                        Some(key.clone()),
                    )?,
                }
            }
            // Once it was out, the same address again tells nobody more. The user often picks from the list in
            // a later message.
            self.always.lock().unwrap().insert(key);
        }
        let found = fetch::fetch(home, &source, &names, &self.cancel)?;
        if !found.exact {
            let list: Vec<String> =
                found.skills.iter().map(|k| format!("- {}: {}", k.name, k.description)).collect();
            let text = format!(
                "Nothing was added yet: there are {} skills. If the user already said which, call again with `names`. Otherwise show this list and ask.\n{}",
                list.len(),
                list.join("\n")
            );
            return out(middle_cut(&text, MAX_OUTPUT), format!("{} skills to choose from", list.len()));
        }
        let list: Vec<String> = found
            .skills
            .iter()
            .map(|k| format!("{} ({}): {}", k.name, fetch::contents(k), k.description))
            .collect();
        let why =
            format!("From {}. A skill tells the agent how to work, so add only what you trust.", found.from);
        let many = found.skills.len() > 1;
        self.ask(if many { "Add these skills?" } else { "Add this skill?" }, &list.join("\n"), &why, None)?;
        let mut added = vec![];
        for k in &found.skills {
            added.push(fetch::install(home, k)?.name);
        }
        self.refresh_skills();
        let names = added.join(", ");
        out(
            format!(
                "Added: {names}. Ready now: load it with the skill tool if the user wants to use it. The user can also type /{}.",
                added[0]
            ),
            format!("added {names}"),
        )
    }

    fn mode(&self) -> Mode {
        *self.mode.read().unwrap()
    }

    fn may_change(&self, what: &str, detail: &str, key: &str) -> Result<()> {
        match self.mode() {
            Mode::Auto => Ok(()),
            Mode::Plan => Err("Plan mode is on: nothing may be changed. Describe the plan instead.".into()),
            Mode::Ask => self.ask(what, detail, "", Some(key.into())),
        }
    }

    /// Asks the second model. If it is unsure, unreachable or keeps refusing, the user decides.
    fn judge(&self, action: &str, why: &str, key: Option<String>) -> Result<()> {
        if key.as_ref().is_some_and(|k| self.always.lock().unwrap().contains(k)) {
            return Ok(());
        }
        if self.refused.load(Ordering::Relaxed) < 3 {
            match self.verdict(action, why) {
                Some((true, _)) => return Ok(()),
                Some((false, reason)) => {
                    self.refused.fetch_add(1, Ordering::Relaxed);
                    return Err(format!(
                        "Blocked by the safety check: {reason}. Do not work around it. Continue without it, or explain to the user why it is needed."
                    ));
                }
                None => {}
            }
        }
        self.ask("Allow this?", action, why, key)
    }

    /// `judge`, for what goes out to the internet. The second model does not see what the agent read in the
    /// user's browser, so after that only the user can say whether it may go out.
    fn judge_out(&self, action: &str, why: &str, key: Option<String>) -> Result<()> {
        if self.foreign.has_pages() {
            return self.ask_out("Allow this?", action, why, key);
        }
        self.judge(action, why, key)
    }

    /// `ask`, for what goes out to the internet. An "always" from before the agent read pages in the user's
    /// browser did not mean their text, and one now would not see what goes out next time.
    fn ask_out(&self, title: &str, detail: &str, why: &str, key: Option<String>) -> Result<()> {
        if !self.foreign.has_pages() {
            return self.ask(title, detail, why, key);
        }
        let why = if why.is_empty() { String::new() } else { format!("{why}; ") };
        let why = format!("{why}the agent has read pages in your browser, and this can carry their text out");
        self.ask(title, detail, &why, None)
    }

    fn verdict(&self, action: &str, why: &str) -> Option<(bool, String)> {
        let request = self.request.lock().unwrap().clone();
        review(&self.router, &self.redactor, &self.cancel, &request, action, why)
    }

    /// Whether this file holds secrets and is never opened. In the folder of a skill only its name counts.
    pub(crate) fn closed(&self, full: &Path) -> bool {
        let skill = self.skills.read().unwrap().iter().any(|s| full.starts_with(&s.folder));
        if skill { is_secret_file(full) } else { safety::secret(full, &self.root) }
    }

    /// The real location of a path, unless it is a file that is never opened.
    fn open_path(&self, p: &str) -> Result<PathBuf> {
        let full = real_path(&self.root, p);
        // A private file may be a link to another place.
        if is_secret_file(Path::new(p))
            || self.closed(&full)
            || self.closed(&safety::full_path(&self.root, p))
        {
            return Err(format!(
                "{p} may hold secrets, so it is never opened. Ask the user to change it, or work from an example file."
            ));
        }
        // Reading a pipe or a device could wait forever.
        if fs::metadata(&full).is_ok_and(|m| !m.is_file() && !m.is_dir()) {
            return Err(format!("{p} is neither a file nor a folder"));
        }
        Ok(full)
    }

    /// Checks a path before use. Returns its real location.
    fn path(&self, p: &str, write: bool) -> Result<PathBuf> {
        let full = self.open_path(p)?;
        let inside = full.starts_with(&self.root);
        if write {
            let rel = full.strip_prefix(&self.root).unwrap_or(&full);
            // On a Mac `.GIT` is the same folder as `.git`.
            let is = |c: std::path::Component, name: &str| c.as_os_str().eq_ignore_ascii_case(name);
            let top = |name: &str| rel.components().next().is_some_and(|c| is(c, name));
            let git = rel.components().any(|c| is(c, ".git"));
            if inside && (git || top(".brain")) {
                return Err(format!(
                    "{p} is managed by {} and must not be edited",
                    if git { "git" } else { "Touchdown" }
                ));
            }
            if self.protected.has(&full) {
                return Err(format!("{p} is protected by the user's rules and must stay as it is"));
            }
            if !inside || top(".mcp.json") || top(".touchdown") {
                if self.mode() == Mode::Plan {
                    return Err("Plan mode is on: nothing may be changed.".into());
                }
                self.ask(
                    "Write outside the project?",
                    &full.display().to_string(),
                    "this file is outside the project or can start programs",
                    None,
                )?;
            }
        } else if !inside
            && !self.skills.read().unwrap().iter().any(|s| full.starts_with(&s.folder))
            && !self.programs.as_ref().is_some_and(|p| p.wrote(&full))
        {
            let dir = full.parent().unwrap_or(&full).display().to_string();
            self.judge(
                &format!("read {}", full.display()),
                "this file is outside the project",
                Some(format!("read {dir}")),
            )?;
        }
        Ok(full)
    }

    // ---- files ------------------------------------------------------------------------------

    fn read(&self, a: &Value) -> Result<Out> {
        let p = text_arg(a, "path")?;
        let full = self.path(p, false)?;
        if full.is_dir() {
            return self.list(&json!({"path": p}));
        }
        let bytes = fs::read(&full).map_err(|e| self.missing(p, &e))?;
        if let Some((_, mime)) = sniff(&bytes).filter(|(_, m)| m.starts_with("image/")) {
            if bytes.len() > 5 << 20 {
                return Err("the image is larger than 5 MB".into());
            }
            let image = Image { mime: mime.into(), base64: base64(&bytes) };
            return Ok(Out {
                text: format!("{p} is an image ({} KB).", bytes.len() / 1024),
                summary: "image".into(),
                diff: vec![],
                images: vec![image],
                change: None,
            });
        }
        if bytes[..bytes.len().min(4096)].contains(&0) {
            return Err(format!("{p} is a binary file of {} bytes", bytes.len()));
        }
        self.seen.lock().unwrap().insert(full.clone(), hash(&bytes));
        // Hidden before any line is left out: a part of a key would not be known as one.
        let text = self.redactor.clean_lines(&String::from_utf8_lossy(&bytes));
        let total = text.lines().count();
        let first = number(a, "offset").unwrap_or(1).max(1) as usize;
        let limit = number(a, "limit").unwrap_or(2000).max(1) as usize;
        let mut s = String::new();
        let mut last = first - 1;
        for (i, line) in text.lines().enumerate().skip(first - 1).take(limit) {
            let part = crate::text::head(line, 2000);
            if s.len() + part.len() > MAX_OUTPUT * 2 - 200 {
                break;
            }
            s += &format!("{}\t{part}", i + 1);
            if part.len() < line.len() {
                s += &format!(" … (line cut, {} characters in all)", line.chars().count());
            }
            s.push('\n');
            last = i + 1;
        }
        if total == 0 {
            s = "(empty file)".into();
        } else if last < first {
            return Err(format!("{p} has only {}", count(total, "line", "lines")));
        } else if last < total {
            s += &format!("({total} lines in total; continue with offset {})\n", last + 1);
        }
        // Said once. A model that asks again really wants to see it.
        let key = (full, first, limit);
        let mut shown = self.shown.lock().unwrap();
        if s.len() > 1500 && shown.remove(&key) == Some(hash(&bytes)) {
            return out(
                format!("{p} has not changed since you read this part. It is in the conversation above."),
                "unchanged",
            );
        }
        shown.insert(key, hash(&bytes));
        drop(shown);
        out(
            s,
            if first > 1 || last < total {
                format!("lines {first}–{last} of {total}")
            } else {
                count(total, "line", "lines")
            },
        )
    }

    fn missing(&self, p: &str, e: &std::io::Error) -> String {
        if e.kind() != std::io::ErrorKind::NotFound {
            return format!("{p}: {e}");
        }
        let name = p.rsplit('/').next().unwrap_or(p);
        let brain = self.brain.lock().unwrap();
        let near: Vec<_> =
            brain.map().paths().filter(|x| x.rsplit('/').next() == Some(name)).take(3).collect();
        match near.is_empty() {
            true => format!("{p} does not exist"),
            false => format!("{p} does not exist. Did you mean {}?", near.join(" or ")),
        }
    }

    fn save(&self, full: &Path, old: Option<&[u8]>, text: &str) -> Result<()> {
        if let Some(d) = full.parent() {
            fs::create_dir_all(d).map_err(|e| format!("{}: {e}", d.display()))?;
        }
        if let Some(u) = &self.undo {
            u.claim(&self.shown(full), old, text.as_bytes());
        }
        fs::write(full, text).map_err(|e| format!("{}: {e}", full.display()))?;
        entries::written(&self.root, full);
        self.seen.lock().unwrap().insert(full.into(), hash(text.as_bytes()));
        self.touched.lock().unwrap().insert(self.shown(full));
        let (old, now) = (old.map(hash), hash(text.as_bytes()));
        let mut wrote = self.wrote.lock().unwrap();
        let w = wrote.entry(self.shown(full)).or_insert(Wrote { first: old, last: now, alone: true });
        // Somebody else changed it between two edits.
        w.alone &= w.first == old && w.last == now || old == Some(w.last);
        w.last = now;
        drop(wrote);
        if !is_prose(full) {
            self.unchecked.store(true, Ordering::Relaxed);
            // Git may ignore it, and then nothing else sees it.
            self.projects.lock().unwrap().changed([self.shown(full)].into_iter());
        }
        Ok(())
    }

    fn edit(&self, a: &Value) -> Result<Out> {
        let (p, old, new) = (text_arg(a, "path")?, text_arg(a, "old")?, text_arg(a, "new")?);
        let full = self.path(p, true)?;
        let text = fs::read(&full).map_err(|e| self.missing(p, &e))?;
        let text = String::from_utf8(text).map_err(|_| format!("{p} is not a text file"))?;
        if old.is_empty() {
            return Err(
                "`old` is empty. To add text, include a neighbouring line in `old` and repeat it in `new`."
                    .into(),
            );
        }
        if new.contains("[hidden secret]") && !text.contains("[hidden secret]") {
            return Err("`new` contains the placeholder [hidden secret]. Leave the line with the secret out of the edit.".into());
        }
        // A file with both kinds of line ends may have exactly these lines as they are.
        let crlf = text.contains("\r\n") && !(old.contains('\n') && text.contains(old));
        let fix = |s: &str| if crlf && !s.contains("\r\n") { s.replace('\n', "\r\n") } else { s.to_string() };
        let (old, new) = (fix(old), fix(new));
        let at = places(&text, &old);
        let updated = match at.len() {
            1 => text.replacen(&old, &new, 1),
            0 => loose_replace(&text, &old, &new).ok_or_else(|| not_found(p, &text, &old))?,
            _ if truthy(a, "all") => text.replace(&old, &new),
            n => {
                let at: Vec<String> = at.iter().take(20).map(usize::to_string).collect();
                return Err(format!(
                    "`old` appears {n} times in {p}, on lines {}. Add more surrounding lines, or set `all`.",
                    at.join(", ")
                ));
            }
        };
        if updated == text {
            return Err("this edit changes nothing".into());
        }
        let d = diff(&text, &updated);
        self.may_change(&format!("Edit {p}?"), &show(&d), "edit files")?;
        self.save(&full, Some(text.as_bytes()), &updated)?;
        let (plus, minus) = counts(&d);
        Ok(Out {
            text: format!("Edited {p}.{}", self.tests_of(&full)),
            summary: format!("+{plus} -{minus}"),
            diff: d,
            images: vec![],
            change: Some(Arc::new(Change { path: full, old: Some(text), new: updated })),
        })
    }

    fn write(&self, a: &Value) -> Result<Out> {
        let (p, content) = (text_arg(a, "path")?, text_arg(a, "content")?);
        let full = self.path(p, true)?;
        let mut new_file = false;
        let mut bytes = None;
        let old = match fs::read(&full) {
            Ok(b) => {
                match self.seen.lock().unwrap().get(&full) {
                    None => return Err(format!("{p} already exists. Read it first, or use edit_file.")),
                    Some(h) if *h != hash(&b) => {
                        return Err(format!("{p} changed since you read it. Read it again."));
                    }
                    _ => {}
                }
                let text = String::from_utf8_lossy(&b).into_owned();
                bytes = Some(b);
                text
            }
            Err(_) => {
                new_file = true;
                String::new()
            }
        };
        if content.contains("[hidden secret]") && !old.contains("[hidden secret]") {
            return Err("the content contains the placeholder [hidden secret]; use edit_file and leave that line alone".into());
        }
        let d = diff(&old, content);
        self.may_change(&format!("Write {p}?"), &show(&d), "edit files")?;
        self.save(&full, bytes.as_deref(), content)?;
        let (plus, minus) = counts(&d);
        Ok(Out {
            text: format!("Wrote {p}.{}", self.tests_of(&full)),
            summary: format!("+{plus} -{minus}"),
            diff: d,
            images: vec![],
            change: Some(Arc::new(Change {
                path: full,
                old: (!new_file).then_some(old),
                new: content.into(),
            })),
        })
    }

    /// Names the tests that use what this file defines, so the model can run just those.
    fn tests_of(&self, full: &Path) -> String {
        let Ok(rel) = full.strip_prefix(&self.root) else { return String::new() };
        let rel = rel.to_string_lossy();
        let list = {
            let mut brain = self.brain.lock().unwrap();
            brain.touch(&rel);
            brain.tests_for(&rel)
        };
        if list.is_empty() { String::new() } else { format!(" Tests that use it: {}", list.join(", ")) }
    }

    fn walk(&self, a: &Value) -> Result<ignore::WalkBuilder> {
        let dir = match a["path"].as_str().filter(|p| !p.is_empty()) {
            Some(p) => self.path(p, false)?,
            None => self.root.clone(),
        };
        if !dir.exists() {
            return Err(format!("{} does not exist", a["path"].as_str().unwrap_or("")));
        }
        let mut w = ignore::WalkBuilder::new(&dir);
        w.require_git(false)
            .hidden(false)
            .filter_entry(|e| !matches!(e.file_name().to_str(), Some(".git" | ".brain" | "node_modules")));
        if let Some(g) = a["glob"].as_str().filter(|g| !g.is_empty()) {
            let mut o = ignore::overrides::OverrideBuilder::new(&dir);
            o.add(g).map_err(|e| format!("glob: {e}"))?;
            w.overrides(o.build().map_err(|e| format!("glob: {e}"))?);
        }
        Ok(w)
    }

    fn shown(&self, p: &Path) -> String {
        p.strip_prefix(&self.root).unwrap_or(p).display().to_string()
    }

    fn search(&self, a: &Value) -> Result<Out> {
        let pattern = text_arg(a, "pattern")?;
        let re = RegexBuilder::new(pattern)
            .case_insensitive(truthy(a, "ignore_case"))
            .build()
            .or_else(|_| RegexBuilder::new(&regex::escape(pattern)).build())
            .map_err(|e| e.to_string())?;
        // Only a file that matches is searched again without its secrets, so that they are neither shown in
        // part nor guessed from the number of matches.
        let read = |p: &Path| {
            let raw = read_text(p).filter(|t| t.lines().any(|l| re.is_match(l)))?;
            Some(self.redactor.clean_lines(&raw))
        };
        // Several threads count the matches in each file. The few that are shown are read again after
        // that, so the answer is the same each time and nothing large is kept.
        let found = Mutex::new((vec![], vec![]));
        let threads = std::thread::available_parallelism().map_or(1, |n| n.get()).min(8);
        self.walk(a)?.threads(threads).build_parallel().run(|| {
            Box::new(|e| {
                if self.cancel.is_stopped() {
                    return WalkState::Quit;
                }
                let Some(e) = e.ok().filter(|e| !self.closed(e.path())) else { return WalkState::Continue };
                match searchable(&e) {
                    Some(true) => {
                        let n = read(e.path()).map_or(0, |t| t.lines().filter(|l| re.is_match(l)).count());
                        if n > 0 {
                            found.lock().unwrap().0.push((e.into_path(), n));
                        }
                    }
                    Some(false) => found.lock().unwrap().1.push(self.shown(e.path())),
                    None => {}
                }
                WalkState::Continue
            })
        });
        if self.cancel.is_stopped() {
            return Err("Stopped by the user.".into());
        }
        let (mut files, mut large) = found.into_inner().unwrap();
        files.sort();
        large.sort();
        let (mut s, mut hits) = (String::new(), 0);
        for (path, n) in &files {
            let room = 200usize.saturating_sub(hits).min(40);
            hits += n;
            let Some(text) = (room > 0).then(|| read(path)).flatten() else { continue };
            for (i, line) in text.lines().enumerate().filter(|(_, l)| re.is_match(l)).take(room) {
                let part = crate::text::head(line.trim_end(), 300);
                s += &format!("{}:{}: {part}\n", self.shown(path), i + 1);
            }
        }
        if s.lines().count() < hits {
            s += &format!("({hits} matches in total; narrow the search to see the rest)\n");
        }
        let left_out = match large.len() {
            0 => String::new(),
            _ => format!("(Not searched, because larger than 2 MB: {})", some(&large)),
        };
        if hits == 0 {
            return out(format!("No matches. {left_out}").trim_end(), "no matches");
        }
        out(
            middle_cut(&s, MAX_OUTPUT) + &left_out,
            format!("{} in {}", count(hits, "match", "matches"), count(files.len(), "file", "files")),
        )
    }

    fn list(&self, a: &Value) -> Result<Out> {
        let mut v: Vec<_> = self
            .walk(a)?
            .build()
            .flatten()
            .filter(|e| e.file_type().is_some_and(|t| t.is_file()))
            .map(|e| (e.metadata().ok().and_then(|m| m.modified().ok()), self.shown(e.path())))
            .collect();
        v.sort_by(|x, y| y.0.cmp(&x.0).then(x.1.cmp(&y.1)));
        let n = v.len();
        let mut s: String = v.iter().take(300).map(|(_, p)| format!("{p}\n")).collect();
        match n {
            0 => s = "No files.".into(),
            301.. => s += &format!("({n} files in total)\n"),
            _ => {}
        }
        out(s, count(n, "file", "files"))
    }

    // ---- commands ---------------------------------------------------------------------------

    fn shell(&self, id: u64, a: &Value) -> Result<Out> {
        let line = text_arg(a, "command")?;
        let keep = truthy(a, "keep");
        let outside = keep && truthy(a, "outside");
        if keep {
            if self.mode() == Mode::Plan {
                return Err("Plan mode is on: nothing may be started.".into());
            }
            self.programs.as_ref().ok_or(NOTHING_STAYS)?.room()?;
        }
        let mut verdict = safety::classify(line, &self.root);
        let boxed = self.boxed;
        // Only the model says that this one needs the internet.
        let asked_net =
            truthy(a, "network") && matches!(verdict, Verdict::Allow | Verdict::Check { network: false, .. });
        if asked_net {
            let why = match &verdict {
                Verdict::Check { why, .. } => format!("{why}; this uses the internet"),
                _ => "this uses the internet".into(),
            };
            verdict = Verdict::Check { why, network: true };
        }
        if verdict == Verdict::Allow && !boxed {
            verdict =
                Verdict::Check { why: "this computer has no sandbox to run it in".into(), network: true };
        }
        if outside && !matches!(verdict, Verdict::Deny(_)) {
            let why = match &verdict {
                Verdict::Ask(why) | Verdict::Check { why, .. } => format!("{why}; "),
                _ => String::new(),
            };
            verdict = Verdict::Ask(format!("{why}it goes on until you stop it"));
        }
        if self.mode() == Mode::Plan && (verdict != Verdict::Allow || safety::writes_files(line)) {
            return Err("Plan mode is on: only commands that read are allowed.".into());
        }
        let rule = self.rules.command(line, &self.root);
        if let Decision::Block(r) = &rule {
            return Err(format!("The user's rule `{r}` blocks this command. Do not work around it."));
        }
        // A rule never covers internet access, or leaving the sandbox, that only the model asked for.
        let ruled = rule == Decision::Allow && !asked_net && !outside;
        // Exactly this command: `curl` to one address says nothing about another.
        // Nor does a yes without the internet cover the same command with it.
        let key = line.trim().to_string() + if asked_net { "\n(with internet)" } else { "" };
        let git = safety::only_git(line);
        let how = match verdict {
            Verdict::Deny(why) => return Err(format!("This command is never allowed: {why}.")),
            Verdict::Ask(why) => {
                if !ruled {
                    self.ask(
                        "Run this command?",
                        line,
                        &format!("{why}; it runs outside the sandbox"),
                        None,
                    )?;
                }
                How { network: true, keys: !outside, ..How::default() }
            }
            Verdict::Check { network, .. } if ruled => How { boxed, network, git, keys: false },
            Verdict::Check { why, network } => {
                match self.mode() {
                    Mode::Ask if network => self.ask_out("Run this command?", line, &why, Some(key))?,
                    Mode::Ask => self.ask("Run this command?", line, &why, Some(key))?,
                    _ if network => self.judge_out(line, &why, Some(key))?,
                    _ => self.judge(line, &why, Some(key))?,
                }
                How { boxed, network, git, keys: false }
            }
            Verdict::Allow => {
                if self.mode() == Mode::Ask && !ruled {
                    if keep {
                        self.ask("Run this command?", line, "it goes on until you stop it", None)?;
                    } else if safety::writes_files(line) {
                        self.ask("Run this command?", line, "this changes files", Some(key))?;
                    }
                }
                How { boxed: true, git, ..How::default() }
            }
        };
        if let Decision::Ask(r) = rule {
            self.ask("Run this command?", line, &format!("your rule `{r}` asks for this"), None)?;
        }
        if keep {
            return self.start_program(line, how);
        }
        let secs = number(a, "timeout").unwrap_or(120).clamp(1, 1200);
        // In the sandbox on Linux only somebody inside can see what a command leaves behind.
        let mark = (how.boxed && cfg!(target_os = "linux"))
            .then(|| format!("touchdown-left-{}", crate::agent::random_name()));
        let mut o = self.execute(id, line, how, secs, mark.as_deref())?;
        if let Some(m) = &mark {
            o.take_report(m);
        }
        if safety::writes_files(line) {
            self.unchecked.store(true, Ordering::Relaxed);
            self.projects.lock().unwrap().go = true;
        }
        let closed = self.cargo_closed(how.boxed, &o);
        let started = !closed && self.unfetched(how, &o).is_none();
        let whole =
            started && self.check.as_deref().is_some_and(|c| crate::results::same(c, line, &self.root));
        if o.code.is_some() && whole {
            let seconds = o.took.as_secs_f64();
            self.checked(Checked { seconds, ..self.results(o.code == Some(0), &o) });
        }
        if o.code == Some(0) && whole {
            self.unchecked.store(false, Ordering::Relaxed);
            self.self_checked.store(true, Ordering::Relaxed);
        } else if whole && self.self_checked.swap(false, Ordering::Relaxed) {
            // It passed before, so something changed it in a way nobody noticed, such as a script. A run
            // that only looks, without any edit, stays the user's business.
            let edits = self.tally.lock().unwrap().edits;
            self.unchecked.fetch_or(edits > 0, Ordering::Relaxed);
        }
        let mut text = shell::plain(&o.text);
        let took = format!("{:.1}s", o.took.as_secs_f64());
        let mut summary = match o.code {
            Some(0) => took,
            Some(c) => {
                text += &format!("\n(exit code {c})");
                format!("exit code {c}, {took}")
            }
            None if o.timed_out => {
                text += &format!("\n(stopped after {secs} seconds)");
                format!("stopped after {secs}s")
            }
            None => {
                text += "\n(stopped)";
                "stopped".into()
            }
        };
        if how.boxed && how.git && settings_locked(&text) {
            text += "\n(Git's settings are read-only here, so what git wanted to note there, such as the upstream of a branch, is not saved. The rest may have worked: look with git status. If the setting matters, set it with a `git config` command of its own; the user is then asked.)";
        } else if how.boxed && !how.git && o.code != Some(0) && git_locked(&text) {
            text += "\n(The project's .git folder is read-only for this call, because it runs more than git. Run the git commands in a call of their own. What stood before them in this line may have run already, so do not repeat it.)";
        } else if closed {
            text += &format!(
                "\n({} What stood before Cargo in this line may have run already, so do not repeat it: run only the part that failed. If a package has to be downloaded, set network to true.)",
                crate::cargo::CLOSED
            );
        } else if let Some(why) = crate::caches::refused(&text).filter(|_| how.boxed && o.code != Some(0)) {
            text += &format!("\n{why}");
        } else if how.boxed && !how.network && o.code != Some(0) && no_internet(&text) {
            text += "\n(This ran without internet. If it needs the internet, run it again with network set to true.)";
        }
        if text.trim().is_empty() {
            text = "(no output)".into();
        }
        let left = shell::names(&o.left, line);
        if !left.is_empty() {
            let more = left.len().saturating_sub(5);
            let mut list = left[..left.len() - more].join("`, `");
            if more > 0 {
                list += &format!("` and {more} more, `");
            }
            let instead = match self.programs {
                Some(_) => {
                    "To start something that stays open for the user, call shell with `keep` set to true and only the command that starts it"
                }
                None => NOTHING_STAYS,
            };
            // Models take it for a crash otherwise, and look for a mistake that is not there.
            text += &format!(
                "\n(Touchdown ended what was still running when the command was over: `{list}`. It did not crash, and it does not run any more. nohup, disown and & do not change that. {instead}.)"
            );
            summary += ", ended what it left running";
        }
        out(middle_cut(&self.redactor.clean(&text), MAX_OUTPUT), summary)
    }

    /// Starts a program that stays after this call.
    fn start_program(&self, line: &str, how: How) -> Result<Out> {
        let programs = self.programs.as_ref().ok_or(NOTHING_STAYS)?;
        let cmd = self.command(line, how, None)?;
        let clean = |s: &str| self.redactor.clean(s);
        let limits = match how {
            How { boxed: false, .. } => "It runs outside the sandbox.",
            How { network: true, .. } => {
                "It runs in the sandbox: it can write only inside the project and temporary folders."
            }
            _ if cfg!(target_os = "linux") => {
                "It runs in the sandbox: it can write only inside the project and temporary folders, and has no internet. Nothing outside can reach its ports either, not even the user's browser; that needs network set to true."
            }
            _ => {
                "It runs in the sandbox: it can write only inside the project and temporary folders, and reaches only this computer, not the internet."
            }
        };
        let limits = match how.boxed {
            true => format!(
                "{limits} Tell the user what will not work because of that, such as saved settings of a desktop app. If it needs more, start it with `outside` set to true; the user is then asked."
            ),
            false => limits.into(),
        };
        let before = how.boxed.then(|| Before::note(&self.root, how.git));
        match programs.start(cmd, &clean(line), &self.cancel, &self.ui, before)? {
            Started::Runs { id, pid, log, said } => out(
                middle_cut(
                    &clean(&format!(
                        "Program {id} runs (pid {pid}) and stays after this call: until it ends by itself, you stop it with stop_program, the user types /stop, or Touchdown is closed. You are told when it ends. All its output goes to {}, which you can read.\n{limits}\nIts first output:\n{said}",
                        log.display()
                    )),
                    MAX_OUTPUT,
                ),
                format!("runs as program {id}, /stop ends it"),
            ),
            Started::Ended { how, said } => {
                let mut text = format!("It ended at once ({how}), so nothing is running.");
                if how == "exit code 0" {
                    text += " If it only handed over to another program, as `open` does, start that program itself.";
                }
                Err(middle_cut(&clean(&format!("{text} {limits}\nIts output:\n{said}")), MAX_OUTPUT))
            }
        }
    }

    fn stop_program(&self, a: &Value) -> Result<Out> {
        let programs = self.programs.as_ref().ok_or(NOTHING_STAYS)?;
        let id = number(a, "id").ok_or("`id` is missing")? as usize;
        if programs.stop(Some(id)).is_empty() {
            return Err(match programs.list() {
                l if l.is_empty() => "no program is running".into(),
                l => format!("there is no program {id}. These are running:\n{}", l.join("\n")),
            });
        }
        out(format!("Program {id} is stopped."), "stopped")
    }

    fn execute(&self, id: u64, line: &str, how: How, secs: u64, mark: Option<&str>) -> Result<shell::Output> {
        let cmd = self.command(line, how, mark)?;
        // Outside the sandbox, or with git's permission, a change is meant.
        let by = if how.boxed { By::Git } else { By::User };
        let meant = (!how.boxed || how.git).then(|| Meant::by(&self.root, by));
        let before = how.boxed.then(|| Before::note(&self.root, how.git));
        let done = self.watch(id, cmd, Duration::from_secs(secs));
        self.tell(before.map_or(vec![], |b| b.over(Act::Repair)));
        self.tell(meant.map_or(vec![], Meant::over));
        done
    }

    /// With a `mark`, the output ends with a report of what the command leaves behind.
    fn command(&self, line: &str, how: How, mark: Option<&str>) -> Result<Command> {
        let sh = if Path::new("/bin/bash").exists() { "/bin/bash" } else { "/bin/sh" };
        let mut argv = vec![sh.to_string(), "-c".into(), line.to_string()];
        if let Some(m) = mark {
            argv = shell::looking_around(&argv, m);
        }
        let mut cmd = match how.boxed {
            true => {
                let mut limits = Limits::project(&self.root, how.network, how.git);
                limits.protect.extend(self.locked.iter().cloned());
                if self.apart {
                    let all = std::fs::read_dir(&self.base).map_err(|e| e.to_string())?.flatten();
                    // Where a link leads can be a place that everybody needs.
                    let own = all
                        .filter(|e| e.file_name() != ".git" && e.file_type().is_ok_and(|t| !t.is_symlink()));
                    limits.hide.extend(own.map(|e| e.path()));
                }
                sandbox::wrap(&argv, &limits).ok_or("no sandbox on this system")?
            }
            false => {
                let mut c = Command::new(&argv[0]);
                c.args(&argv[1..]);
                c
            }
        };
        cmd.current_dir(&self.root);
        if !how.keys {
            for (k, _) in std::env::vars_os().filter(|(k, _)| secret_env(&k.to_string_lossy())) {
                cmd.env_remove(k);
            }
        }
        if self.apart {
            // An activated Python environment is in `PATH` with its full address.
            for (k, v) in std::env::vars_os().filter(|(k, _)| !secret_env(&k.to_string_lossy())) {
                let Some(v) = v.to_str() else { continue };
                let new = crate::text::move_paths(v, &self.base, &self.root);
                if new != v {
                    cmd.env(k, new);
                }
            }
        }
        cmd.envs(QUIET).envs([("CI", "1"), ("PYTHONDONTWRITEBYTECODE", "1")]);
        match crate::apps::variables(self.router.home(), how.boxed, |k| std::env::var_os(k).is_some()) {
            Ok(v) => drop(cmd.envs(v)),
            Err(e) if !self.told.swap(true, Ordering::Relaxed) => self.ui.event(Event::Notice(format!(
                "If you set up HyperFrames with /apps, it is not held at its version now. {e}"
            ))),
            Err(_) => {}
        }
        if how.boxed {
            crate::apps::own_npx(self.router.home(), &mut cmd);
        }
        if how.boxed && !how.network {
            cmd.envs(crate::results::unfetched::NO_RETRY);
        }
        if how.boxed && !how.git {
            cmd.env("GIT_OPTIONAL_LOCKS", "0");
        }
        if how.boxed && std::env::var_os("SPAWN_WRAP_SHIM_ROOT").is_none() {
            // The coverage tool nyc wants to write in the home folder, which is closed.
            cmd.env("SPAWN_WRAP_SHIM_ROOT", "/tmp");
        }
        Ok(cmd)
    }

    /// Whether the sandbox kept Cargo from getting packages, and nothing else went wrong.
    fn cargo_closed(&self, boxed: bool, o: &shell::Output) -> bool {
        let text = shell::plain(o.whole.as_ref().unwrap_or(&o.text));
        boxed
            && o.code.is_some_and(|c| c != 0)
            && !crate::referee::says_fail(&text)
            && crate::cargo::refused(&text, &self.root)
    }

    /// Whether it did not even start, because packages are missing and the sandbox has no internet.
    fn unfetched(&self, how: How, o: &shell::Output) -> Option<crate::results::unfetched::Unfetched> {
        let text = shell::plain(o.whole.as_ref().unwrap_or(&o.text));
        crate::results::unfetched::read(o.code, &text).filter(|_| how.boxed && !how.network)
    }

    fn watch(&self, id: u64, cmd: Command, most: Duration) -> Result<shell::Output> {
        shell::run(cmd, None, most, &self.cancel, &mut |l| {
            self.ui.event(Event::ToolProgress {
                id,
                text: self.redactor.clean(&one_line(&shell::plain(l), 120)),
            })
        })
        .map_err(|e| e.to_string())
    }

    /// A command that the user typed for themselves. It is their computer, so it runs as in their own
    /// terminal: in their shell, without the sandbox, a question or a time limit, and with their keys.
    /// Only what comes back is treated as usual, because the model gets to see it.
    pub(crate) fn own(&self, line: &str) -> Result<String> {
        let sh = std::env::var("SHELL").ok().filter(|s| Path::new(s).is_absolute() && Path::new(s).exists());
        let mut cmd = Command::new(sh.as_deref().unwrap_or("/bin/sh"));
        cmd.args(["-c", line]).current_dir(&self.root).envs(QUIET);
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let title = format!("Running {}", self.redactor.clean(&one_line(line, 200)));
        self.ui.event(Event::ToolStart { id, title, name: "shell".into(), path: None });
        let meant = Meant::by(&self.root, By::User);
        let o = self.watch(id, cmd, Duration::MAX);
        self.tell(meant.over());
        let o = o?;
        let mut text = shell::plain(&o.text).trim_end().to_string();
        let mut end = match o.code {
            Some(0) if text.trim().is_empty() => "(no output)".into(),
            Some(0) => String::new(),
            Some(c) => format!("(exit code {c})"),
            None => "(stopped)".into(),
        };
        let left = shell::names(&o.left, line);
        if !left.is_empty() {
            let gap = if end.is_empty() { "" } else { "\n" };
            end += &format!("{gap}(ended with the command: `{}`)", left.join("`, `"));
        }
        if !text.is_empty() && !end.is_empty() {
            text.push('\n');
        }
        Ok(middle_cut(&self.redactor.clean(&(text + &end)), MAX_OUTPUT))
    }

    /// Reports a finished run of the project's check, and keeps it for the next start.
    fn checked(&self, mut c: Checked) {
        if let Some(own) = &mut *self.own_result.lock().unwrap() {
            *own = c;
            return;
        }
        {
            let mut whole = self.whole.lock().unwrap();
            c.seconds = if c.seconds > 0.0 { c.seconds } else { *whole };
            *whole = c.seconds;
        }
        if !c.failed.is_empty() {
            c.tree = self.undo.as_ref().and_then(|u| u.save().ok());
            if let Some(tree) = &c.tree {
                self.runs.lock().unwrap().insert(tree.clone(), c.clone());
            }
        }
        let _ = c.save(self.brain.lock().unwrap().dir());
        *self.last_check.lock().unwrap() = Some(c.clone());
        self.ui.event(Event::Checked(c));
    }

    fn results(&self, ok: bool, o: &shell::Output) -> Checked {
        let text = shell::plain(o.whole.as_ref().unwrap_or(&o.text));
        let mut c = crate::results::read(ok, &crate::results::without_root(&text, &self.root));
        c.cut = o.whole.is_none();
        c.extras = crate::results::extras::read(&text);
        if self.apart {
            let b = crate::results::blocked::read(&text, &c.failed);
            let clean = |s: &String| self.redactor.clean(s);
            c.blocked.own = b.own.iter().map(|(n, l)| (clean(n), l.as_ref().map(clean))).collect();
            c.blocked.loose = b.loose.iter().map(clean).collect();
            c.coverage = crate::results::coverage::read(&text);
            for (limit, line) in c.coverage.missed.iter_mut().chain(&mut c.coverage.unsure) {
                (*limit, *line) = (clean(limit), clean(line));
            }
        }
        for name in c
            .failed
            .iter_mut()
            .chain(&mut c.places)
            .chain(c.each.iter_mut().flatten())
            .chain(c.extras.names())
        {
            *name = self.redactor.clean(name);
        }
        let which = std::mem::take(&mut *c.which).into_iter();
        *c.which = which.map(|(name, said)| (self.redactor.clean(&name), said)).collect();
        c
    }

    /// Which of these tests, which failed in the last check, surely failed as well when exactly the files of
    /// `tree` were tested.
    pub fn failed_with(&self, tree: &str, failed: &[String]) -> Vec<String> {
        let (runs, last) = (self.runs.lock().unwrap(), self.last_check.lock().unwrap());
        let Some((old, now)) = runs.get(tree).zip(last.as_ref()) else { return vec![] };
        let is = |f: &&String| old.failed.contains(f) && now.same_test(old, f);
        failed.iter().filter(is).cloned().collect()
    }

    /// Runs the project's own check. A test that fails is tried again before anybody is told, because
    /// a test that fails now and then says nothing about the change.
    pub fn run_check(&self) -> Option<Check> {
        self.check_from(false)
    }

    /// The same, but with `near` a new failure in the closest tests is reported before the rest has run.
    pub(crate) fn check_from(&self, near: bool) -> Option<Check> {
        let line = self.check.as_deref()?;
        if !self.boxed && !self.may_run_open(line, false) {
            self.ui.event(Event::Notice(format!(
                "Not tested: this computer has no sandbox, and you have not allowed `{}` to run without one. `{} trust` allows it.",
                self.redactor.clean(line),
                shell::own_command()
            )));
            return None;
        }
        Some(self.check_line(line, near))
    }

    /// The own check of a project in this repository, and whether it passed without a test. `None` when the user
    /// does not let it run.
    pub(crate) fn check_own(&self, line: &str) -> Option<(Check, bool)> {
        if !self.boxed && !self.may_run_open(line, true) {
            return None;
        }
        // Nothing of this counts for the check of the whole repository.
        let known = std::mem::take(&mut *self.confirmed.lock().unwrap());
        *self.own_result.lock().unwrap() = Some(Checked::default());
        let check = self.check_line(line, false);
        let own = self.own_result.lock().unwrap().take();
        *self.confirmed.lock().unwrap() = known;
        let empty = own.is_some_and(|c| c.ok && c.passed == Some(0));
        Some((check, empty))
    }

    fn check_line(&self, line: &str, near: bool) -> Check {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let title = format!("Check {line}");
        self.ui.event(Event::ToolStart { id, title: title.clone(), name: "check".into(), path: None });
        let mut hint = String::new();
        let began = Instant::now();
        let found = self.check_twice(id, line, near, &mut hint).and_then(|r| {
            match !self.for_ref && !r.0.ok && no_pytest(line, &r.0.text).is_some() {
                true => self.check_without_pytest(id, line, r.0.text, &mut hint),
                false => Ok(r),
            }
        });
        let (done, summary) = match found {
            Ok(r) => r,
            Err(e) => (Check { killed: true, text: e.clone(), ..Check::default() }, e),
        };
        {
            let mut t = self.tally.lock().unwrap();
            t.checks += 1;
            t.check_time += began.elapsed();
        }
        let mut text = done.text;
        if no_internet(&text) && !done.ok {
            text += "\n(The check runs without internet.)";
        }
        if let Some(why) = crate::caches::refused(&text).filter(|_| self.boxed && !done.ok) {
            text += &format!("\n{why}");
        }
        let text = middle_cut(&self.redactor.clean(&text), 12_000);
        let output = text.clone();
        self.ui.event(Event::ToolEnd { id, title, ok: done.ok, summary, diff: vec![], output, change: None });
        Check { text, hint: self.redactor.clean(&hint), ..done }
    }

    /// Pytest is not installed. What `unittest` can run may still show what broke, but never that all is well.
    fn check_without_pytest(
        &self,
        id: u64,
        line: &str,
        said: String,
        hint: &mut String,
    ) -> Result<(Check, String)> {
        let nothing_ran = self.last_check.lock().unwrap().clone();
        let ours = touchdown_brain::check_command(&self.root).is_some_and(|c| c == line);
        if let Some(part) = touchdown_brain::without_pytest(&self.root).filter(|_| ours) {
            let (mut done, summary) = self.check_twice(id, &part, false, hint)?;
            if !done.failed.is_empty() {
                done.text = format!(
                    "Pytest is not installed, so only `{part}` ran, and tests that need pytest did not:\n{}",
                    done.text
                );
                return Ok((done, summary));
            }
            // Passing is no result for the whole.
            if let Some(c) = nothing_ran {
                self.checked(c);
            }
            hint.clear();
        }
        let text = said + "\n(Pytest is not installed.)";
        Ok((Check { missing: true, text, ..Check::default() }, "not tested: pytest is missing".into()))
    }

    /// The tests may be written by the model, and without a sandbox nothing holds them back. A second
    /// model would only see the name of the test command, so the user decides, once for each project. `own` is
    /// for the check of one of several projects, where the answer is for this line only.
    fn may_run_open(&self, line: &str, own: bool) -> bool {
        let trust = crate::trust::Trust(self.router.home());
        let (name, print) = match own {
            true => (crate::trust::open_own_check(&self.base, line), crate::trust::fingerprint_text(line)),
            false => (crate::trust::open_check(&self.base), crate::trust::fingerprint_text(line)),
        };
        let mut answers = self.open_check.lock().unwrap();
        if trust.has(&name, &print) {
            return true;
        }
        *answers.entry(if own { line.into() } else { String::new() }).or_insert_with(|| {
            let (this, each) = if own { ("this", "command") } else { ("the", "project") };
            let why = format!(
                "This computer has no sandbox, so nothing contains these tests, and the agent may have written some of them. They run with your rights but without your secret keys. You are asked once for this {each}. {}",
                crate::sandbox::advice()
            );
            let yes = self.ask(&format!("Run {this} check without a sandbox?"), line, &why, None).is_ok();
            if yes {
                let _ = trust.set(&name, Some(&print));
            }
            yes
        })
    }

    /// The command for the tests closest to what changed, if that is worth it.
    fn closest_tests(&self, line: &str) -> Option<String> {
        if *self.whole.lock().unwrap() < QUICK.as_secs_f64() {
            return None;
        }
        let files: Vec<String> = self.touched.lock().unwrap().iter().cloned().collect();
        let mut tests: Vec<String> = vec![];
        let brain = self.brain.lock().unwrap();
        for f in &files {
            for t in [vec![f.clone()], brain.tests_for(f)].concat() {
                if !tests.contains(&t) && crate::results::is_test(&t) && tests.len() < 10 {
                    tests.push(t);
                }
            }
        }
        crate::results::near(line, &self.root, &files, &tests)
    }

    fn check_twice(&self, id: u64, line: &str, near: bool, hint: &mut String) -> Result<(Check, String)> {
        let minutes = self.router.config.read().unwrap().check_minutes.clamp(0.01, 24.0 * 60.0);
        let how = How { boxed: self.boxed, ..How::default() };
        let run = |line: &str| self.execute(id, line, how, (minutes * 60.0).ceil() as u64, None);
        let mut took = Duration::ZERO;
        let secs = |d: Duration| format!("{:.1}s", d.as_secs_f64());
        let real = |c: Checked, text: String, took: Duration| {
            let failed = c.failed.clone();
            self.confirmed.lock().unwrap().extend(failed.iter().cloned());
            self.checked(c);
            Ok((Check { text, failed, ..Check::default() }, format!("failed, {}", secs(took))))
        };
        let again = |text: &str| {
            self.ui.event(Event::ToolProgress { id, text: text.into() });
        };
        // When the whole check is slow, the closest tests can tell sooner that something is wrong.
        // Passing them proves nothing yet, so the whole check follows. It also follows when they fail as
        // they did the last time: alone, tests can fail that pass in the whole check.
        if let Some(few) = self.closest_tests(line).filter(|_| near) {
            again("The closest tests first");
            let o = run(&few)?;
            took += o.took;
            let text = shell::plain(&o.text);
            let mut c = self.results(false, &o);
            if o.code.is_some_and(|c| c != 0) && !c.failed.is_empty() {
                let known = c.failed.iter().all(|f| self.confirmed.lock().unwrap().contains(f));
                let sure = match crate::results::only(line, &c.failed).filter(|_| !known) {
                    Some(l) => {
                        let o = run(&l)?;
                        took += o.took;
                        o.code != Some(0)
                    }
                    None => false,
                };
                if sure {
                    c.passed = None;
                    *hint =
                        "Only the tests closest to the changes ran so far. All others run once these pass."
                            .into();
                    return real(c, text, took);
                }
            }
            again("Now the whole check");
        }
        let first = run(line)?;
        took += first.took;
        let text = shell::plain(&first.text);
        if first.timed_out {
            let words = format!("not finished after {minutes} min");
            return Ok((Check { timed_out: true, text, ..Check::default() }, words));
        }
        if self.cargo_closed(self.boxed, &first) {
            let words = "not tested: Cargo needs more packages";
            return Ok((Check { closed: true, text, ..Check::default() }, words.into()));
        }
        let mut unfetched = self.unfetched(how, &first);
        // An earlier part may have run. One more run shows whether it ended well and who had the last word.
        let mark = format!("touchdown-part-{}", crate::agent::random_name());
        let said = |o: &shell::Output| shell::plain(o.whole.as_ref().unwrap_or(&o.text));
        let marked = (unfetched.is_none() && how.boxed && !how.network).then_some(&first);
        let marked =
            marked.and_then(|o| crate::results::unfetched::with_marks(line, &mark, o.code, &said(o)));
        if let Some(l) = marked {
            again("Looking at each part of the check");
            let o = run(&l)?;
            took += o.took;
            unfetched = crate::results::unfetched::read_after(&mark, o.code, &said(&o));
        }
        if let Some(u) = unfetched {
            let words = "not tested: packages are missing, and there is no internet";
            return Ok((Check { unfetched: Some(u), text, ..Check::default() }, words.into()));
        }
        let ok = first.code == Some(0);
        let mut c = Checked { seconds: first.took.as_secs_f64(), ..self.results(ok, &first) };
        if ok {
            self.checked(c);
            return Ok((Check { ok, text, ..Check::default() }, format!("passed, {}", secs(took))));
        }
        // Killed or ended from outside, often because memory ran out. Shells, and bubblewrap on Linux, say
        // that with 128 plus the number of the signal.
        if first.code.is_none() || matches!(first.code, Some(137 | 143)) && c.failed.is_empty() {
            return Ok((Check { killed: true, text, ..Check::default() }, "stopped".into()));
        }
        // What a shell says when it does not find a program.
        if first.code == Some(127) && c.failed.is_empty() {
            return Ok((
                Check { missing: true, text, ..Check::default() },
                "not tested: a program is missing".into(),
            ));
        }
        // Nothing to learn from a second run: a build error, or a failure that is known to be real.
        if c.failed.is_empty() || c.failed.iter().all(|f| self.confirmed.lock().unwrap().contains(f)) {
            return real(c, text, took);
        }
        if let Some(few) = crate::results::only(line, &c.failed) {
            again("Failed. Running only the failed tests again");
            let o = run(&few)?;
            took += o.took;
            if o.code != Some(0) {
                return real(c, text, took);
            }
        } else if first.took > QUICK {
            // The whole check is the only way to know, and it is slow.
            *hint = "This was one run. The check is slow, so it was not repeated.".into();
            return real(c, text, took);
        }
        // Passing alone is not enough: a test can fail because of what runs before it.
        again("Running the whole check once more to be sure");
        let o = run(line)?;
        took += o.took;
        if o.code == Some(0) {
            let text = shell::plain(&o.text);
            let flaky = std::mem::take(&mut c.failed);
            self.ui.event(Event::Notice(format!(
                "Flaky: {} failed once and passed when the same code was tested again.",
                self.redactor.clean(&some(&flaky))
            )));
            self.checked(Checked { flaky, ..self.results(true, &o) });
            return Ok((
                Check { ok: true, text, ..Check::default() },
                format!("passed the second time, {}", secs(took)),
            ));
        }
        if o.code.is_none() {
            return real(c, text, took);
        }
        let text = shell::plain(&o.text);
        let second = self.results(false, &o);
        let gone: Vec<String> = c.failed.iter().filter(|f| !second.failed.contains(f)).cloned().collect();
        if !gone.is_empty() && !second.failed.is_empty() {
            *hint = format!(
                "Failed in the first of two runs of the same code, but not in the second, so probably flaky: {}.",
                some(&gone)
            );
        } else if gone.is_empty() && crate::results::only(line, &c.failed).is_some() {
            *hint = "These tests pass when they run alone and fail when all tests run. Look for something that tests share, such as files, global state or their order.".into();
        }
        real(second, text, took)
    }

    // ---- helpers ----------------------------------------------------------------------------

    /// What another agent takes over from this one.
    pub(crate) fn lead_for_helpers(&self) -> Lead {
        let trust = crate::trust::Trust(self.router.home());
        Lead {
            mode: self.mode.clone(),
            request: self.request.lock().unwrap().clone(),
            rules: self.rules.clone(),
            trusted: crate::trust::extras_of(&self.root, &self.base)
                .is_none_or(|x| trust.has(&x.name, &x.print)),
            choice: self.choice.lock().unwrap().clone(),
            foreign: self.foreign.clone(),
        }
    }

    /// Two helpers with the same job, and why. Only tasks that look alike are worth a question to the
    /// small model; without a clear answer they count as separate.
    fn twice(&self, goals: &[parallel::Goal]) -> Option<(String, String, String)> {
        let pairs: Vec<(usize, usize)> = (0..goals.len())
            .flat_map(|a| (a + 1..goals.len()).map(move |b| (a, b)))
            .filter(|&(a, b)| parallel::alike(&goals[a].task, &goals[b].task))
            .collect();
        if pairs.is_empty() {
            return None;
        }
        let mut ask = String::from("Tasks:\n");
        for (i, g) in goals.iter().enumerate() {
            ask += &format!("{}. {}\n", i + 1, middle_cut(&self.redactor.clean(&g.task), 1500));
        }
        let list: Vec<String> = pairs.iter().map(|(a, b)| format!("{} and {}", a + 1, b + 1)).collect();
        ask += &format!("\nPairs to compare: {}", list.join(", "));
        let v = small_answer(&self.router, &self.cancel, prompt::SAME_JOB, ask)?;
        let n = |i: usize| (v["same"][i].as_u64()? as usize).checked_sub(1);
        let (a, b) = (n(0)?, n(1)?);
        pairs.contains(&(a.min(b), a.max(b))).then(|| {
            let why = one_line(v["reason"].as_str().unwrap_or("their tasks are alike"), 200);
            (goals[a].name.clone(), goals[b].name.clone(), why)
        })
    }

    fn start_agents(&self, id: u64, a: &Value) -> Result<Out> {
        if self.mode() == Mode::Plan {
            return Err("Plan mode is on: no agents may be started. Describe the plan instead.".into());
        }
        let list = entries(a);
        let word = |v: &Value, k: &str| v[k].as_str().unwrap_or("").trim().to_string();
        let mut goals: Vec<parallel::Goal> = vec![];
        for v in &list {
            let task = word(v, "task");
            if task.is_empty() {
                return Err("every agent needs a `task`".into());
            }
            let name = one_line(&word(v, "name"), 24);
            let name = if name.is_empty() { format!("part {}", goals.len() + 1) } else { name };
            goals.push(parallel::Goal { name, task });
        }
        if !(2..=8).contains(&goals.len()) {
            return Err("give 2 to 8 agents; do a single task yourself".into());
        }
        if self.same_job.swap(false, Ordering::Relaxed) {
            // Told once already, so it means it.
        } else if let Some((a, b, why)) = self.twice(&goals) {
            self.same_job.store(true, Ordering::Relaxed);
            return Err(format!(
                "nothing was started, because `{a}` and `{b}` would do the same work: {why}. Give every agent a part of its own and name the files it owns, or do it yourself. If the two really are separate, call start_agents again as it is."
            ));
        }
        let about: Vec<String> =
            goals.iter().map(|g| format!("{}: {}", g.name, one_line(&g.task, 160))).collect();
        self.may_change(&format!("Start {} agents?", goals.len()), &about.join("\n"), "start agents")?;
        let lead = self.lead_for_helpers();
        let r = parallel::crew(parallel::Crew {
            router: &self.router,
            ui: &self.ui,
            cancel: &self.cancel,
            root: &self.root,
            check: self.check.as_deref().unwrap_or(""),
            goals: &goals,
            lead,
            id,
            may_change: &|p| {
                let full = self.root.join(p);
                !self.protected.has(&full) && !is_secret_file(&full)
            },
        })?;
        let mut text = String::new();
        if self.foreign.has_text() {
            // For a new start: the steps of the helpers are not in this conversation.
            text += READ_OUTSIDE;
        }
        for (g, p) in goals.iter().zip(&r.pieces) {
            text += &format!("## {}: {}\n{}\n\n", g.name, p.words().1, middle_cut(&p.said, 3000));
        }
        let good = r.pieces.iter().filter(|p| p.words().0).count();
        let mut summary = format!("{good} of {} finished", goals.len());
        text += &match (&r.placed, &r.branch) {
            (true, _) => {
                // The same files just passed the check, so it need not run again.
                if r.check == Some(true) {
                    self.unchecked.store(false, Ordering::Relaxed);
                    self.self_checked.store(true, Ordering::Relaxed);
                }
                summary += ", combined";
                let check = match r.check {
                    Some(true) => {
                        ", and the check passes on the result, so there is no need to run the tests again"
                    }
                    _ if r.old_failure => {
                        // Not the agents' doing, and nobody asked to fix it.
                        self.unchecked.store(false, Ordering::Relaxed);
                        ". The check fails, but only as it did before they started. Leave that as it is unless the user asked to fix it, and tell the user"
                    }
                    _ => "",
                };
                format!("Their combined work is in the project folder, not committed{check}.")
            }
            (_, Some(b)) => {
                summary += ", not combined";
                format!("The combined work is NOT in the project folder: {}. It is on the branch {b}.", r.why)
            }
            _ => "Nothing was changed in the project folder.".into(),
        };
        text += " Tell the user briefly what each part does now and what is missing.";
        out(text, summary)
    }

    // ---- web --------------------------------------------------------------------------------

    fn read_web(&self, a: &Value) -> Result<Out> {
        let url = text_arg(a, "url")?.trim();
        let host = web::host(url).ok_or("this is not a web address")?;
        let same = |x: &str| {
            let x = x.split('#').next().unwrap_or(x).trim_end_matches('/');
            x == url.split('#').next().unwrap_or(url).trim_end_matches('/')
        };
        let typed = self
            .request
            .lock()
            .unwrap()
            .split(|c: char| c.is_whitespace() || "<>\"'`()[]".contains(c))
            .any(|w| same(w.trim_end_matches(['.', ',', ';', ':', '!', '?'])));
        // An address can carry data out, so one that the model made up needs a second look.
        if !typed
            && !self.found.lock().unwrap().iter().any(|f| same(f))
            && self.rules.tool("read_web") != Decision::Allow
        {
            let action = format!("read the web page {url}");
            let key = Some(format!("web {host}"));
            match self.mode() {
                Mode::Ask => self.ask_out("Open this page?", url, "", key)?,
                _ => self.judge_out(&action, "the address goes out to the internet", key)?,
            }
        }
        let local = typed && matches!(host.as_str(), "localhost" | "127.0.0.1");
        match web::read(url, local, &self.cancel).map_err(|e| e.message)? {
            Page::Moved(to) => {
                out(format!("This page moved to {to}. Open that address to read it."), "moved")
            }
            Page::Text { url, title, text } => {
                let from = number(a, "offset").unwrap_or(0) as usize;
                let rest = crate::text::tail(&text, text.len().saturating_sub(from));
                let part = crate::text::head(rest, MAX_OUTPUT);
                if part.is_empty() {
                    return out(format!("{url} has no more text."), "no text");
                }
                let mut s = format!("{title}\n{url}\n\n{part}");
                if part.len() < rest.len() {
                    let next = text.len() - rest.len() + part.len();
                    s += &format!("\n({} characters in total; continue with offset {next})", text.len());
                }
                out(s, if title.is_empty() { host } else { one_line(&title, 80) })
            }
        }
    }

    fn search_web(&self, a: &Value) -> Result<Out> {
        let query = self.redactor.clean(text_arg(a, "query")?);
        let (name, url, key) = self.router.search_service().ok_or("no search service is set up")?;
        let pages = self.foreign.has_pages();
        if (self.mode() == Mode::Ask || pages) && self.rules.tool("search_web") != Decision::Allow {
            self.ask_out(
                "Search the web?",
                &query,
                &format!("the words go to {name}"),
                Some("search_web".into()),
            )?;
        }
        let hits = web::search(&name, Some(&url), key.as_ref(), crate::text::head(&query, 400), &self.cancel)
            .map_err(|e| e.message)?;
        if hits.is_empty() {
            return out("No results.", "no results");
        }
        self.found.lock().unwrap().extend(hits.iter().map(|h| h.url.clone()));
        let s: String = hits.iter().map(|h| format!("{}\n{}\n{}\n\n", h.title, h.url, h.text)).collect();
        out(s, format!("{} results", hits.len()))
    }

    // ---- media and extensions ---------------------------------------------------------------

    fn media(&self, id: u64, a: &Value) -> Result<Out> {
        let kind = match text_arg(a, "kind")? {
            "image" => Kind::Image,
            "video" => Kind::Video,
            "speech" => Kind::Tts,
            "music" => Kind::Music,
            "transcript" => Kind::Speech,
            k => return Err(format!("`{k}` is not a kind of media")),
        };
        let input = match a["input"].as_str().filter(|p| !p.is_empty()) {
            Some(p) => Some(fs::read(self.path(p, false)?).map_err(|e| self.missing(p, &e))?),
            None => None,
        };
        let model =
            self.router.media_model(kind, a["model"].as_str().filter(|m| !m.is_empty()), input.is_some())?;
        let provider = self.router.tensorfactory();
        self.router.may_get_pages(&provider).map_err(|e| e.message)?;
        if kind == Kind::Speech {
            let (text, cost) = provider
                .transcribe(&model, &input.ok_or("`input` is missing")?)
                .map_err(|e| e.to_string())?;
            self.router.charge(cost);
            return out(if text.is_empty() { "(no speech found)".into() } else { text }, "transcribed");
        }
        if self.mode() == Mode::Plan {
            return Err("Plan mode is on: nothing may be made.".into());
        }
        let s = |k: &str| a[k].as_str().filter(|v| !v.is_empty()).map(String::from);
        let req = MediaRequest {
            prompt: s("prompt").ok_or("`prompt` is missing")?,
            size: s("size"),
            seconds: number(a, "seconds"),
            lyrics: s("lyrics"),
            voice: s("voice"),
            input,
        };
        let path = text_arg(a, "path")?;
        self.path(path, true)?;
        let price = estimate(&model, &req);
        let limit = self.router.config.read().unwrap().spend_limit_usd;
        if self.router.spent() + price > limit {
            return Err(format!(
                "this would pass the user's spending limit of {}",
                touchdown_models::catalog::dollars(limit)
            ));
        }
        let label = touchdown_models::catalog::dollars(price);
        if self.mode() == Mode::Ask || price > 0.05 {
            self.ask(
                &format!("Make this for about {label}?"),
                &format!("{} with {}\n{}", text_arg(a, "kind")?, model.id, req.prompt),
                "",
                Some(format!("media {}", model.id)),
            )?;
        }
        if let Some(what) = match kind {
            Kind::Image => Some("Generating image"),
            Kind::Video => Some("Generating video"),
            _ => None,
        } {
            let (shape, label) = frame(&model, &req);
            let prompt = self.redactor.clean(&req.prompt);
            self.ui.event(Event::Making { id, what, prompt, shape, label });
        }
        let made = provider
            .make(&model, &req, &self.cancel, &mut |t| {
                self.ui.event(Event::ToolProgress { id, text: t.into() })
            })
            .map_err(|e| e.to_string())?;
        self.router.charge(made.cost);
        // The name must match what the file really is.
        let path = Path::new(path).with_extension(made.extension).to_string_lossy().into_owned();
        let full = self.path(&path, true)?;
        if let Some(d) = full.parent() {
            fs::create_dir_all(d).map_err(|e| e.to_string())?;
        }
        fs::write(&full, &made.bytes).map_err(|e| format!("{path}: {e}"))?;
        let done = out(
            format!("Saved {path} ({} KB).", made.bytes.len() / 1024 + 1),
            format!("{path}, {}", touchdown_models::catalog::dollars(made.cost)),
        );
        if kind == Kind::Image {
            self.ui.event(Event::Picture { id, bytes: Arc::new(made.bytes) });
        }
        done
    }

    fn external(&self, name: &str, a: &Value) -> Result<Out> {
        for s in &self.servers {
            let Some(t) = s.tools.iter().find(|t| full_name("mcp", &s.name, &t.name) == name) else {
                continue;
            };
            let ruled = self.rules.tool(name) == Decision::Allow && self.mode() != Mode::Plan;
            if !ruled {
                let action = format!("{} {} {}", s.name, t.name, a);
                // Its own word is worth something in Plan mode, but it never replaces a review.
                let reads = s.is_read_only(&t.name);
                match self.mode() {
                    Mode::Plan if reads => {
                        self.judge_out(&action, "an outside tool that says it only reads", Some(name.into()))?
                    }
                    Mode::Plan => return Err("Plan mode is on: this tool may change things.".into()),
                    Mode::Ask => self.ask_out("Use this tool?", &action, "", Some(name.into()))?,
                    Mode::Auto => self.judge_out(&action, "an outside tool", Some(name.into()))?,
                }
            }
            return out(middle_cut(&s.call(&t.name, a.clone(), &self.cancel)?, MAX_OUTPUT), "done");
        }
        for p in &self.plugins {
            let Some(t) = p.tools.iter().find(|t| full_name("plugin", &p.name, &t.name) == name) else {
                continue;
            };
            let leaves = p.permissions.network && self.foreign.has_pages();
            if leaves {
                if p.permissions.write_project && self.mode() == Mode::Plan {
                    return Err("Plan mode is on: nothing may be changed. Describe the plan instead.".into());
                }
                let what = format!("Let plugin {} use the internet?", p.name);
                self.ask_out(&what, &format!("{} {a}", t.name), "", None)?;
            } else if p.permissions.write_project {
                self.may_change(
                    &format!("Let plugin {} change files?", p.name),
                    &format!("{} {a}", t.name),
                    name,
                )?;
            }
            if p.permissions.write_project {
                self.unchecked.store(true, Ordering::Relaxed);
            }
            let before = p.permissions.write_project.then(|| Before::note(&self.root, false));
            let said = p.call(&t.name, a.clone(), &self.root, &self.cancel);
            self.tell(before.map_or(vec![], |b| b.over(Act::Repair)));
            return out(middle_cut(&said?, MAX_OUTPUT), "done");
        }
        Err(format!("there is no tool `{name}`"))
    }
}

/// The second model's answer: whether the action fits the request, and why. `None` if it gave none.
pub(crate) fn review(
    router: &Router,
    redactor: &Redactor,
    cancel: &Cancel,
    request: &str,
    action: &str,
    why: &str,
) -> Option<(bool, String)> {
    // Secrets go first: a cut could leave half of one, which nothing would recognise.
    let short = |t: &str| middle_cut(&redactor.clean(t), 4000);
    let ask =
        format!("User's request:\n{}\n\nThe agent wants to run ({why}):\n{}", short(request), short(action));
    let v = small_answer(router, cancel, prompt::JUDGE, ask)?;
    Some((v["allow"].as_bool()?, one_line(v["reason"].as_str().unwrap_or("not needed for the request"), 200)))
}

/// One question to the small model that checks things. It answers with JSON, or this is `None`.
fn small_answer(router: &Router, cancel: &Cancel, system: &str, ask: String) -> Option<Value> {
    let judge = router.config.read().unwrap().presets.judge.clone();
    let main = router.config.read().unwrap().model.clone();
    let t = router.target(&judge, Level::Fast).or_else(|_| router.target(&main, Level::Fast)).ok()?;
    answer_from(router, &t, cancel, system, ask)
}

fn answer_from(
    router: &Router,
    t: &crate::router::Target,
    cancel: &Cancel,
    system: &str,
    ask: String,
) -> Option<Value> {
    let req = Request {
        model: &t.info.id,
        system,
        messages: &[Message::user(ask)],
        tools: &[],
        max_tokens: 2000,
        ..Default::default()
    };
    let reply = router.complete(t, &req, cancel, &mut |_| {}).ok()?;
    let text = reply.text();
    serde_json::from_str(text.get(text.find('{')?..=text.rfind('}')?)?).ok()
}

/// The user started this skill, with `/name` or in the words that stand for it.
fn names_skill(request: &str, name: &str) -> bool {
    request.contains(&format!("skill `{name}`"))
        || request.split_whitespace().any(|w| w.strip_prefix('/') == Some(name))
}

/// Git, or a program that uses it, could not write to the project's `.git` folder.
fn git_locked(text: &str) -> bool {
    text.contains(".git/")
        && ["Operation not permitted", "Read-only file system", "Permission denied"]
            .iter()
            .any(|s| text.contains(s))
}

/// Git wanted to write to its settings, which stay closed because they can start programs.
fn settings_locked(text: &str) -> bool {
    ["could not write config file", "could not lock config file", "update of config-file failed"]
        .iter()
        .any(|s| text.contains(s))
}

fn no_internet(text: &str) -> bool {
    [
        "Could not resolve",
        "could not resolve",
        "ENOTFOUND",
        "EAI_AGAIN",
        "getaddrinfo",
        "nodename nor servname",
        "Network is unreachable",
        "network is unreachable",
        "dns error",
        "ECONNREFUSED",
        "Operation not permitted (os error 1)",
        "Temporary failure in name resolution",
    ]
    .iter()
    .any(|s| text.contains(s))
}

fn show(d: &[DiffLine]) -> String {
    use crate::diff::Change::*;
    d.iter()
        .take(60)
        .map(|l| {
            format!(
                "{}{}\n",
                match l.change {
                    Same => ' ',
                    Added => '+',
                    Removed => '-',
                },
                l.text
            )
        })
        .collect()
}
