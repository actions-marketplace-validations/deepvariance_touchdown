//! Conversations on disk: one `.jsonl` file each, only ever added to.

use crate::Result;
use crate::agent::{PICTURES, RAN, WENT_ON};
use crate::checkpoint::{lock, unlock};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use touchdown_models::Message;

#[derive(Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum Line {
    Start {
        time: u64,
        system: String,
    },
    Message {
        message: Message,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        by: Option<String>,
    },
    /// The user's next request begins here.
    Turn {
        id: String,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        by: Option<String>,
    },
    /// What the user added while the agent worked. It is a message too; this keeps the words.
    Added {
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        by: Option<String>,
    },
    /// The conversation was shortened; it now starts with these.
    Reset {
        messages: Vec<Message>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        by: Option<String>,
    },
    /// The same, but messages that the file has already are only named. An older version skips this line and
    /// goes on with the long conversation.
    Short {
        messages: Vec<Piece>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        by: Option<String>,
    },
    /// Opened in another window while the first one is still there. What that window writes carries its name.
    Also {
        by: String,
    },
    /// Opened again in one window that knows everything up to here.
    Again,
    /// The conversation got something from pages of these sites in the user's browser. It counts from the
    /// start to the end, whatever is shortened or taken back.
    Read {
        sites: Vec<String>,
    },
    /// The model from here on. None is the one that every new conversation gets.
    Model {
        model: Option<String>,
    },
    /// Everything since the start of this turn is forgotten.
    Rewind {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        by: Option<String>,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(untagged)]
enum Piece {
    /// The `mark` of a message that an earlier line has.
    Old(u64),
    New(Message),
}

impl Line {
    fn messages(&self) -> &[Message] {
        match self {
            Line::Message { message, .. } => std::slice::from_ref(message),
            Line::Reset { messages, .. } => messages,
            _ => &[],
        }
    }
}

/// The lines of a file. Damaged ones and those of a newer version are left out.
fn lines(file: &[u8]) -> Vec<Line> {
    // What a `Short` can name, up to the line `seen`. A file without one does not need it.
    let (mut all, mut known, mut seen): (Vec<Line>, HashMap<u64, Message>, _) = (vec![], HashMap::new(), 0);
    for l in file.split_inclusive(|b| *b == b'\n') {
        let line = match serde_json::from_str(&String::from_utf8_lossy(l)).ok() {
            Some(Line::Short { messages, by }) => {
                for l in &all[seen..] {
                    known.extend(l.messages().iter().map(|m| (mark(m), m.clone())));
                }
                seen = all.len();
                let (mut named, mut lost) = (0, 0);
                let mut whole = vec![];
                for p in messages {
                    whole.push(match p {
                        Piece::New(m) => {
                            known.insert(mark(&m), m.clone());
                            m
                        }
                        Piece::Old(id) => {
                            named += 1;
                            known.get(&id).cloned().unwrap_or_else(|| {
                                lost += 1;
                                Message::user("(A part of the conversation is damaged here.)")
                            })
                        }
                    });
                }
                // With most of it gone, the long conversation before this line says more.
                (lost * 2 <= named).then_some(Line::Reset { messages: whole, by })
            }
            l => l,
        };
        all.extend(line);
    }
    all
}

/// A message as it is kept: without the text and the pictures of pages from the user's browser. Those can be
/// letters and accounts, and a project folder is copied and shared.
fn for_disk(m: &Message) -> Message {
    match m {
        Message::Tool { id, name, text } if name == "browser" => {
            Message::Tool { id: id.clone(), name: name.clone(), text: crate::tools::without_pages(text) }
        }
        Message::User { text, .. } if text == PICTURES => {
            Message::User { text: text.clone(), images: vec![] }
        }
        m => m.clone(),
    }
}

/// Names a message by what it says. So a file that somebody edited can never give another one in its place.
/// It is saved, so it must stay the same in every version. The hasher of Rust itself does not promise that.
fn mark(m: &Message) -> u64 {
    let text = serde_json::to_string(m).unwrap_or_default();
    let sum = ring::digest::digest(&ring::digest::SHA256, text.as_bytes());
    sum.as_ref()[..8].iter().fold(0, |n, b| n << 8 | u64::from(*b))
}

pub struct Session {
    pub id: String,
    /// The model that the user chose for this conversation.
    pub(crate) model: Option<String>,
    /// The sites whose pages were in it at any time.
    pub(crate) sites: BTreeSet<String>,
    file: Option<File>,
    /// Names this window if the conversation was open in another one already.
    by: Option<String>,
    /// The `mark` of each message that the file has.
    has: HashSet<u64>,
    /// The last line could not be written whole.
    torn: bool,
}

/// The start of one of the user's requests.
#[derive(Clone, Debug, PartialEq)]
pub struct Point {
    pub id: String,
    pub text: String,
}

/// A conversation as it stands after everything in its file.
#[derive(Default)]
struct Replay {
    system: String,
    model: Option<String>,
    sites: BTreeSet<String>,
    said: Vec<Said>,
    /// With the window that asked, and how many messages there were.
    points: Vec<(Point, String, usize)>,
    /// All that the user wrote, in the same way.
    words: Vec<(String, String, usize)>,
    /// How many messages there were in all, and how many when each window opened the conversation.
    count: usize,
    opened: HashMap<String, usize>,
    /// The window without a name, which is another one each time.
    first: usize,
    /// Several windows wrote here since it was last opened alone.
    shared: bool,
}

struct Said {
    message: Message,
    window: String,
    /// Its place among all messages that there ever were.
    at: usize,
}

impl Replay {
    fn read(lines: &[Line]) -> Replay {
        let mut left: Vec<&Line> = lines.iter().collect();
        // Going back means leaving out what was said after the turn began, so the last such line goes first.
        while let Some(at) = left.iter().rposition(|l| matches!(l, Line::Rewind { .. })) {
            let Line::Rewind { id, by } = left[at] else { unreachable!() };
            let start = left[..at].iter().rposition(|l| matches!(l, Line::Turn { id: i, .. } if i == id));
            // What another window said since this one opened was never here, so it stays.
            let opened = left[..at].iter().rposition(|l| match (l, by) {
                (Line::Also { by: b }, Some(by)) => b == by,
                (Line::Again, None) => true,
                _ => false,
            });
            let mut n = 0;
            left.retain(|l| {
                let stays = match l {
                    Line::Message { by: b, .. }
                    | Line::Reset { by: b, .. }
                    | Line::Turn { by: b, .. }
                    | Line::Added { by: b, .. } => b != by && opened.is_none_or(|o| n > o),
                    Line::Also { .. } | Line::Again | Line::Read { .. } => true,
                    _ => false,
                };
                n += 1;
                n - 1 != at && (stays || n - 1 > at || start.is_none_or(|s| n - 1 < s))
            });
        }
        let mut r = Replay::default();
        for l in left {
            r.add(l);
        }
        r
    }

    fn add(&mut self, l: &Line) {
        match l {
            Line::Start { system, .. } => self.system = system.clone(),
            Line::Message { message, by } => self.say(message, &self.window(by)),
            Line::Turn { id, text, by } => {
                let (window, at) = (self.window(by), self.count);
                if text != WENT_ON {
                    self.words.push((text.clone(), window.clone(), at));
                }
                self.points.push((Point { id: id.clone(), text: text.clone() }, window, at));
            }
            Line::Added { text, by } => self.words.push((text.clone(), self.window(by), self.count)),
            // What another window said since this one opened is not in its summary, so it stays.
            Line::Reset { messages, by } => {
                let w = self.window(by);
                let (since, old) = (self.since(&w), std::mem::take(&mut self.said));
                messages.iter().for_each(|m| self.say(m, &w));
                self.said.extend(old.into_iter().filter(|s| s.window != w && s.at >= since));
            }
            Line::Model { model } => self.model = model.clone(),
            Line::Read { sites } => self.sites.extend(sites.iter().cloned()),
            Line::Also { by } => {
                self.shared = true;
                self.opened.insert(by.clone(), self.count);
            }
            Line::Again => {
                self.shared = false;
                self.first += 1;
                self.opened.insert(self.window(&None), self.count);
            }
            // `lines` has made a `Reset` of each `Short`.
            Line::Rewind { .. } | Line::Short { .. } => {}
        }
    }

    fn window(&self, by: &Option<String>) -> String {
        by.clone().unwrap_or_else(|| format!("#{}", self.first))
    }

    fn since(&self, window: &str) -> usize {
        self.opened.get(window).copied().unwrap_or(0)
    }

    fn say(&mut self, message: &Message, window: &str) {
        self.shared |= !window.starts_with('#');
        self.said.push(Said { message: message.clone(), window: window.into(), at: self.count });
        self.count += 1;
    }

    /// Whether that window knows what `from` said when there were `at` messages. Without one, all is known.
    fn knows(&self, window: Option<&str>, from: &str, at: usize) -> bool {
        window.is_none_or(|w| w == from || at < self.since(w))
    }

    /// The messages that a window knows. Without one, all.
    fn messages(&self, window: Option<&str>) -> Vec<Message> {
        // Two windows at work write in turns, but a call and its result belong together.
        let mut parts: Vec<(&str, Vec<Message>)> = vec![];
        for s in self.said.iter().filter(|s| self.knows(window, &s.window, s.at)) {
            match parts.iter_mut().find(|p| p.0 == s.window) {
                Some(p) => p.1.push(s.message.clone()),
                None => parts.push((&s.window, vec![s.message.clone()])),
            }
        }
        let close = |(_, mut p): (_, Vec<Message>)| {
            close_open_calls(&mut p);
            p
        };
        parts.into_iter().flat_map(close).collect()
    }
}

pub struct Saved {
    pub id: String,
    pub time: u64,
    pub title: String,
}

pub fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

/// Like no other, also not one from another window.
fn new_name() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static N: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    format!("{nanos}-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed))
}

fn path(brain: &Path, id: &str) -> PathBuf {
    brain.join("sessions").join(format!("{id}.jsonl"))
}

fn saved(brain: &Path, id: &str) -> std::io::Result<Vec<Line>> {
    fs::read(path(brain, id)).map(|b| lines(&b))
}

impl Drop for Session {
    fn drop(&mut self) {
        self.let_go();
    }
}

impl Session {
    pub fn create(brain: &Path, system: &str) -> Result<Session> {
        let dir = brain.join("sessions");
        // Conversations can quote private files, and a project folder may be open to others.
        crate::config::private_folder(&dir)
            .map_err(|e| format!("could not create {}: {e}", dir.display()))?;
        let (time, mut n) = (now(), 0);
        let (id, file) = loop {
            let id = format!(
                "{time}-{}{}",
                std::process::id(),
                if n == 0 { String::new() } else { format!("-{n}") }
            );
            let mut new = OpenOptions::new();
            // A conversation can hold pictures of the user's screen.
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut new, 0o600);
            match new.append(true).create_new(true).open(path(brain, &id)) {
                Ok(f) => break (id, f),
                Err(_) if n < 100 => n += 1,
                Err(e) => return Err(format!("could not save the session: {e}")),
            }
        };
        lock(&file, false);
        let mut s = Session::new(id, Some(file), None);
        s.write(&Line::Start { time, system: system.into() });
        Ok(s)
    }

    pub fn unsaved() -> Session {
        Session::new(String::new(), None, None)
    }

    fn new(id: String, file: Option<File>, by: Option<String>) -> Session {
        Session { id, model: None, sites: BTreeSet::new(), file, by, has: HashSet::new(), torn: false }
    }

    fn write(&mut self, line: &Line) {
        if let (Some(f), Ok(mut text)) = (&mut self.file, serde_json::to_string(line)) {
            text.push('\n');
            // The rest of a broken line must not spoil this one.
            if self.torn {
                text.insert(0, '\n');
            }
            self.torn = f.write_all(text.as_bytes()).is_err();
            if self.torn {
                return;
            }
            match line {
                Line::Message { message, .. } => drop(self.has.insert(mark(message))),
                Line::Short { messages, .. } => {
                    let new =
                        messages.iter().filter_map(|p| if let Piece::New(m) = p { Some(m) } else { None });
                    self.has.extend(new.map(mark));
                }
                _ => {}
            }
        }
    }

    pub fn add(&mut self, m: &Message) {
        self.write(&Line::Message { message: for_disk(m), by: self.by.clone() });
    }

    /// Notes the model for the next start, if it is another one than before.
    pub(crate) fn uses(&mut self, model: Option<&String>) {
        if self.model.as_ref() != model {
            self.model = model.cloned();
            self.write(&Line::Model { model: self.model.clone() });
        }
    }

    /// Notes sites that are not in the file yet.
    pub(crate) fn has_read(&mut self, sites: Vec<String>) {
        let new: Vec<String> = sites.into_iter().filter(|s| !self.sites.contains(s)).collect();
        if !new.is_empty() {
            self.sites.extend(new.iter().cloned());
            self.write(&Line::Read { sites: new });
        }
    }

    /// Whether another window had the conversation open when this one opened it.
    pub fn is_shared(&self) -> bool {
        self.by.is_some()
    }

    /// Notes what the user wrote in the middle of a turn.
    pub(crate) fn added(&mut self, text: &str) {
        self.write(&Line::Added { text: text.into(), by: self.by.clone() });
    }

    /// Marks where a request begins and returns its id.
    pub fn turn(&mut self, text: &str) -> String {
        let id = new_name();
        self.write(&Line::Turn { id: id.clone(), text: text.into(), by: self.by.clone() });
        id
    }

    /// Forgets everything since that turn began. Returns what is left.
    pub fn rewind(&mut self, brain: &Path, id: &str) -> Result<Vec<Message>> {
        if !self.known(brain).iter().any(|p| p.id == id) {
            return Err("That message is not part of this conversation any more.".into());
        }
        self.write(&Line::Rewind { id: id.into(), by: self.by.clone() });
        let r = Self::load(brain, &self.id)?;
        let messages = r.messages(Some(&r.window(&self.by)));
        self.model = r.model;
        Ok(messages)
    }

    /// The user's requests in a saved conversation, oldest first.
    pub fn points(brain: &Path, id: &str) -> Vec<Point> {
        let all = saved(brain, id).map(|l| Replay::read(&l).points).unwrap_or_default();
        all.into_iter().map(|p| p.0).collect()
    }

    /// The same without those that were made in another window since this one opened.
    pub(crate) fn known(&self, brain: &Path) -> Vec<Point> {
        let Ok(r) = Self::load(brain, &self.id) else { return vec![] };
        let me = r.window(&self.by);
        r.points.iter().filter(|(_, w, at)| r.knows(Some(&me), w, *at)).map(|p| p.0.clone()).collect()
    }

    /// All that the user wrote and this window knows, oldest first.
    pub(crate) fn words(&self, brain: &Path) -> Vec<String> {
        let Ok(r) = Self::load(brain, &self.id) else { return vec![] };
        let me = r.window(&self.by);
        let known = r.words.iter().filter(|(_, w, at)| r.knows(Some(&me), w, *at));
        known.map(|p| p.0.clone()).collect()
    }

    /// For the same window, which opens the conversation once more.
    pub(crate) fn let_go(&self) {
        if let Some(f) = &self.file {
            unlock(f);
        }
    }

    /// What the user asked for in this project, in any conversation: the oldest first, each text once.
    pub fn asked(brain: &Path) -> Vec<String> {
        const MOST: usize = 500;
        let mut files: Vec<(u64, PathBuf)> = fs::read_dir(brain.join("sessions"))
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| {
                let id = e.file_name().to_str()?.strip_suffix(".jsonl")?.to_string();
                Some((id.split('-').next()?.parse().ok()?, e.path()))
            })
            .collect();
        files.sort_by(|a, b| b.cmp(a));
        // Collected from the newest to the oldest, so that a repeated text keeps its latest place.
        let (mut out, mut seen) = (vec![], HashSet::new());
        for (_, path) in files {
            let Ok(f) = File::open(path) else { continue };
            let turns: Vec<String> = BufReader::new(f)
                .split(b'\n')
                .map_while(|l| l.ok())
                // Most of a file is what tools said; that need not be understood.
                .filter(|l| l.starts_with(br#"{"type":"turn""#))
                .filter_map(|l| match serde_json::from_slice(&l).ok()? {
                    Line::Turn { text, .. } if text != WENT_ON => Some(text),
                    _ => None,
                })
                .collect();
            out.extend(turns.into_iter().rev().filter(|t| seen.insert(t.clone())));
            if out.len() >= MOST {
                out.truncate(MOST);
                break;
            }
        }
        out.reverse();
        out
    }

    /// The system prompt and messages of a saved conversation.
    pub fn read(brain: &Path, id: &str) -> Result<(String, Vec<Message>)> {
        Self::load(brain, id).map(|r| (r.messages(None), r.system)).map(|(m, s)| (s, m))
    }

    fn load(brain: &Path, id: &str) -> Result<Replay> {
        Ok(Replay::read(&Self::lines(brain, id)?))
    }

    fn lines(brain: &Path, id: &str) -> Result<Vec<Line>> {
        if id.is_empty() || !id.chars().all(|c| c.is_ascii_digit() || c == '-') {
            return Err(format!("`{id}` is not a session id"));
        }
        saved(brain, id).map_err(|_| format!("there is no session `{id}` here"))
    }

    /// Notes that the conversation was shortened to these messages.
    pub fn reset(&mut self, messages: &[Message]) {
        let piece = |m: &Message| {
            let m = for_disk(m);
            self.has.get(&mark(&m)).map_or(Piece::New(m), |id| Piece::Old(*id))
        };
        let messages = messages.iter().map(piece).collect();
        self.write(&Line::Short { messages, by: self.by.clone() });
    }

    /// Opens a saved session. Returns its original system prompt, so cached prompts stay valid.
    pub fn open(brain: &Path, id: &str) -> Result<(Session, String, Vec<Message>)> {
        let shared = Self::load(brain, id)?.shared;
        let at = path(brain, id);
        let mut file = OpenOptions::new().read(true).append(true).open(at).map_err(|e| e.to_string())?;
        // Ends a line that was cut off. The next one would be lost together with it.
        let mut last = *b"\n";
        if file.seek(SeekFrom::End(-1)).is_ok() && file.read_exact(&mut last).is_ok() && last != *b"\n" {
            file.write_all(b"\n").map_err(|e| e.to_string())?;
        }
        // An older version may have left them open to other people on this computer.
        let _ = crate::config::private_folder(&brain.join("sessions"));
        #[cfg(unix)]
        let _ = file.set_permissions(std::os::unix::fs::PermissionsExt::from_mode(0o600));
        let by = (lock(&file, false) == Some(false)).then(new_name);
        let mut s = Session::new(id.into(), Some(file), by);
        // Noted before reading, so that nothing said in between is taken for known.
        match s.by.clone() {
            Some(by) => s.write(&Line::Also { by }),
            None if shared => s.write(&Line::Again),
            None => {}
        }
        let all = Self::lines(brain, id)?;
        s.has = all.iter().flat_map(Line::messages).map(mark).collect();
        let r = Replay::read(&all);
        let messages = r.messages(None);
        (s.model, s.sites) = (r.model, r.sites);
        Ok((s, r.system, messages))
    }

    /// The one that was used last comes first.
    pub fn list(brain: &Path) -> Vec<Saved> {
        let mut out: Vec<Saved> = fs::read_dir(brain.join("sessions"))
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| {
                let id = e.file_name().to_str()?.strip_suffix(".jsonl")?.to_string();
                // The first lines are enough. All conversations together can be hundreds of megabytes.
                let lines = BufReader::new(File::open(e.path()).ok()?).split(b'\n').take(6).flatten();
                let mut said = lines.into_iter().filter_map(|l| match serde_json::from_slice(&l).ok()? {
                    Line::Message { message: Message::User { text, .. }, .. } => Some(text),
                    _ => None,
                });
                // A command that the user ran says less than what they asked for.
                let first = said.next()?;
                let title = match first.strip_prefix(RAN) {
                    Some(ran) => said.find(|t| !t.starts_with(RAN)).unwrap_or(format!("!{ran}")),
                    None => first,
                };
                let title = crate::text::one_line(&title, 70);
                let began = id.split('-').next()?.parse().ok()?;
                let used = e.metadata().ok().and_then(|m| m.modified().ok()?.duration_since(UNIX_EPOCH).ok());
                Some(Saved { time: used.map_or(began, |d| d.as_secs().max(began)), id, title })
            })
            .collect();
        out.sort_by(|a, b| b.time.cmp(&a.time).then(b.id.cmp(&a.id)));
        out
    }
}

/// A session that stopped mid-tool has calls without results, which every API rejects.
pub fn close_open_calls(messages: &mut Vec<Message>) {
    let Some(at) = messages.iter().rposition(|m| matches!(m, Message::Assistant { .. })) else { return };
    let Message::Assistant { calls, .. } = &messages[at] else { return };
    let missing: Vec<Message> = calls
        .iter()
        .filter(|c| !messages[at..].iter().any(|m| matches!(m, Message::Tool { id, .. } if *id == c.id)))
        .map(|c| Message::Tool {
            id: c.id.clone(),
            name: c.name.clone(),
            text: "Stopped before it finished.".into(),
        })
        .collect();
    let end = messages[at + 1..].iter().take_while(|m| matches!(m, Message::Tool { .. })).count();
    messages.splice(at + 1 + end..at + 1 + end, missing);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn messages_are_found_again_after_a_broken_line_and_beside_another_window() {
        let dir = std::env::temp_dir().join(format!("td-session-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let mut one = Session::create(&dir, "S").unwrap();
        let say = |t: &str| Message::user(t);
        one.add(&say("a"));
        // The disk was full in the middle of a line.
        one.file.as_mut().unwrap().write_all(br#"{"type":"mess"#).unwrap();
        one.torn = true;
        one.add(&say("b"));
        let (mut two, _, _) = Session::open(&dir, &one.id).unwrap();
        two.add(&say("two"));
        one.add(&say("c"));
        two.add(&say("two again"));
        one.add(&say("d"));
        one.reset(&[say("summary"), say("b"), say("c"), say("d")]);
        let (_, all) = Session::read(&dir, &one.id).unwrap();
        for t in ["summary", "b", "c", "d", "two", "two again"] {
            assert!(all.contains(&say(t)), "{t}: {all:?}");
        }
        // The second one names a message that only the first one holds.
        one.reset(&[say("shorter"), say("summary"), say("d")]);
        let last = fs::read_to_string(path(&dir, &one.id)).unwrap().lines().last().unwrap().to_string();
        assert!(last.contains("shorter") && !last.contains("summary"), "{last}");
        two.reset(&[say("a"), say("two again")]);
        let (_, all) = Session::read(&dir, &one.id).unwrap();
        for t in ["shorter", "summary", "d", "a", "two again"] {
            assert_eq!(all.iter().filter(|m| **m == say(t)).count(), 1, "{t}: {all:?}");
        }
        assert_eq!(all.len(), 5);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_file_that_somebody_edited_never_gives_another_message() {
        let dir = std::env::temp_dir().join(format!("td-edited-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let say = |t: &str| Message::user(t);
        let mut s = Session::create(&dir, "S").unwrap();
        // Lines of the same length, so that a line taken out moves each one to where another one was.
        for t in ["m0", "m1", "m2", "m3", "m4", "m5"] {
            s.add(&say(t));
        }
        let kept = ["m3", "m4", "m5"].map(say);
        s.reset(&[&[say("summary")], &kept[..]].concat());
        s.add(&say("m6"));
        s.reset(&[&[say("shorter"), say("summary")], &kept[..], &[say("m6")]].concat());
        let file = path(&dir, &s.id);
        let whole = fs::read_to_string(&file).unwrap();
        let after = |edit: &dyn Fn(&str) -> Option<String>| {
            fs::write(&file, whole.lines().filter_map(edit).map(|l| l + "\n").collect::<String>()).unwrap();
            let all = Session::read(&dir, &s.id).unwrap().1.into_iter();
            all.map(|m| if let Message::User { text, .. } = m { text } else { panic!() }).collect::<Vec<_>>()
        };
        let good = ["shorter", "summary", "m3", "m4", "m5", "m6"];
        assert_eq!(after(&|l| Some(l.into())), good);
        // An early line that is longer or gone changes nothing for those that were kept.
        assert_eq!(after(&|l| Some(l.replace("m1", "m1 and more"))), good);
        assert_eq!(after(&|l| (!l.contains("m1")).then(|| l.into())), good);
        // One that is lost keeps its place.
        let gone = "(A part of the conversation is damaged here.)";
        let lost = after(&|l| (!l.contains("m4")).then(|| l.into()));
        assert_eq!(lost, ["shorter", "summary", "m3", gone, "m5", "m6"]);
        // Without most of them the long conversation goes on. The second line still finds the first summary.
        let lost = after(&|l| (!l.contains("m4") && !l.contains("m5")).then(|| l.into()));
        assert_eq!(lost, ["shorter", "summary", "m3", gone, gone, "m6"]);
        let lost = after(&|l| (!["m3", "m4", "m5"].iter().any(|m| l.contains(m))).then(|| l.into()));
        assert_eq!(lost, ["m0", "m1", "m2", "m6"]);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_message_has_the_same_mark_after_saving() {
        // Without exact reading, some of these come back a little different.
        let thinking = (1..2000).map(|i| serde_json::json!({"n": 1.0 / f64::from(i)})).collect();
        let m = Message::Assistant { text: "t".into(), reasoning: "r".into(), thinking, calls: vec![] };
        let back: Message = serde_json::from_str(&serde_json::to_string(&m).unwrap()).unwrap();
        assert_eq!(mark(&back), mark(&m));
        // If one of these changes, conversations that older versions shortened are no longer found.
        let answer = Message::Assistant {
            text: "hi".into(),
            reasoning: String::new(),
            thinking: vec![],
            calls: vec![],
        };
        let tool = Message::Tool { id: "1".into(), name: "shell".into(), text: "hi".into() };
        assert_eq!(
            [Message::user("hi"), answer, tool].map(|m| mark(&m)),
            [0x1b0a_09ed_d314_84a3, 0xacb1_60c6_6e64_394f, 0x6ad4_5fec_ead1_3055]
        );
    }
}
