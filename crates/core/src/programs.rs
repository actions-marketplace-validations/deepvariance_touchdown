//! Apps and servers that the agent started for the user and that stay after the command: until they end,
//! somebody stops them, or Touchdown ends.

use crate::entries::{Act, Before};
use crate::shell::{Group, World};
use crate::text::{one_line, tail};
use crate::ui::{Event, Ui};
use crate::{Result, agent};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use touchdown_models::Cancel;

const MOST: usize = 4;
/// Enough to say hello or to fail.
const FIRST: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 3 });
/// To save its work after a polite request, before it is ended.
const LAST: Duration = Duration::from_secs(2);
/// Then the file starts anew, so that a chatty server does not fill the disk.
const MAX_LOG: u64 = 8_000_000;

/// Shared by everything in one window, so that a program stays when the conversation changes.
#[derive(Default)]
pub struct Programs(Mutex<Inner>);

#[derive(Default)]
struct Inner {
    dir: Option<PathBuf>,
    last: usize,
    list: Vec<Program>,
    /// What the model has not heard yet.
    news: Vec<String>,
    /// Touchdown is ending.
    closed: bool,
}

impl Inner {
    fn tell(&mut self, found: Vec<String>) {
        self.news.extend(found.into_iter().map(|f| f + "\n"));
    }
}

struct Program {
    id: usize,
    name: String,
    log: PathBuf,
    since: Instant,
    /// With an open input, because many servers end when theirs closes.
    child: Child,
    group: Group,
    /// The entries of the project that it may not change, if it runs in the sandbox.
    before: Option<Before>,
    world: World,
    ui: Arc<dyn Ui>,
}

impl Program {
    /// Also when only something that it started goes on.
    fn runs(&mut self) -> bool {
        self.world.see(&self.child);
        matches!(self.child.try_wait(), Ok(None)) || !self.group.others().is_empty()
    }

    /// The last look. Tells the user what changed in the project, and returns it for the model.
    fn look(&mut self, act: Act) -> Vec<String> {
        let said = self.before.take().map_or(vec![], |b| b.over(act));
        said.iter().for_each(|s| self.ui.event(Event::Notice(s.clone())));
        said
    }

    /// Returns what the last look found.
    fn end(mut self, act: Act) -> Vec<String> {
        self.group.ask_to_end();
        let end = Instant::now() + LAST;
        while self.runs() && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(20));
        }
        self.group.stop();
        crate::shell::reap(&mut self.child);
        self.world.wait();
        self.look(act)
    }

    /// How it ended, once it has.
    fn how(&mut self) -> String {
        match self.child.wait().ok().and_then(|s| s.code()) {
            Some(c) => format!("exit code {c}"),
            None => "ended by a signal".into(),
        }
    }

    fn said(&self) -> String {
        let bytes = std::fs::read(&self.log).unwrap_or_default();
        let text = crate::shell::plain(&String::from_utf8_lossy(&bytes));
        match tail(text.trim_end(), 4000) {
            "" => "(no output)".into(),
            t => t.into(),
        }
    }
}

pub(crate) enum Started {
    Runs { id: usize, pid: u32, log: PathBuf, said: String },
    Ended { how: String, said: String },
}

impl Programs {
    /// Starts it and waits a moment for its first words.
    pub(crate) fn start(
        self: &Arc<Self>,
        mut cmd: Command,
        line: &str,
        cancel: &Cancel,
        ui: &Arc<dyn Ui>,
        before: Option<Before>,
    ) -> Result<Started> {
        self.room()?;
        let (id, log) = {
            let mut all = self.0.lock().unwrap();
            let dir = match &all.dir {
                Some(d) => d.clone(),
                None => all.dir.insert(folder()?).clone(),
            };
            all.last += 1;
            (all.last, dir.join(format!("{}.log", all.last)))
        };
        let failed = |e: std::io::Error| e.to_string();
        let file = File::create_new(&log).map_err(failed)?;
        let (from, to) = std::io::pipe().map_err(failed)?;
        cmd.stdin(Stdio::piped()).stdout(to.try_clone().map_err(failed)?).stderr(to);
        let world = World::of(&cmd);
        let (child, group) = Group::spawn(&mut cmd).map_err(failed)?;
        drop(cmd);
        let writing = std::thread::spawn(move || copy(from, file));
        let pid = child.id();
        let mut p = Program {
            id,
            name: one_line(line, 100),
            log,
            since: Instant::now(),
            child,
            group,
            before,
            world,
            ui: ui.clone(),
        };
        while p.runs() {
            if cancel.is_stopped() {
                let found = p.end(Act::Repair);
                self.0.lock().unwrap().tell(found);
                return Err("Stopped by the user.".into());
            }
            if p.since.elapsed() > FIRST {
                let (log, said) = (p.log.clone(), p.said());
                let mut all = self.0.lock().unwrap();
                if all.closed {
                    drop(all);
                    p.end(Act::Repair);
                    return Err("Touchdown is ending.".into());
                }
                all.list.push(p);
                drop(all);
                self.watch(id, ui.clone());
                return Ok(Started::Runs { id, pid, log, said });
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        // Everything has ended, so the rest of its words is there in a moment.
        let _ = writing.join();
        p.world.wait();
        let found = p.look(Act::Repair);
        self.0.lock().unwrap().tell(found);
        let ended = Started::Ended { how: p.how(), said: p.said() };
        let _ = std::fs::remove_file(&p.log);
        Ok(ended)
    }

    /// Tells the user, and with the next message the model, when it ends by itself.
    fn watch(self: &Arc<Self>, id: usize, ui: Arc<dyn Ui>) {
        let weak = Arc::downgrade(self);
        std::thread::spawn(move || {
            loop {
                std::thread::sleep(Duration::from_millis(300));
                let Some(all) = weak.upgrade() else { return };
                let mut all = all.0.lock().unwrap();
                let Some(at) = all.list.iter().position(|p| p.id == id) else { return };
                let p = &mut all.list[at];
                let runs = p.runs();
                let found = p.before.as_mut().map_or(vec![], Before::watch);
                if !found.is_empty() {
                    all.tell(found.clone());
                    // Whoever shows it may ask for the list of programs. If it has ended, the next look says so.
                    drop(all);
                    found.into_iter().for_each(|f| ui.event(Event::Notice(f)));
                    continue;
                }
                if runs {
                    continue;
                }
                let mut p = all.list.remove(at);
                p.world.wait();
                let found = p.before.take().map_or(vec![], |b| b.over(Act::Tell));
                all.tell(found.clone());
                let (how, time) = (p.how(), p.since.elapsed().as_secs());
                let words =
                    format!("Program {id} (`{}`) ended by itself after {time} seconds, {how}.", p.name);
                // Not the output itself: a program must not speak in the name of Touchdown.
                all.news.push(format!("{words} Read its output in {} to see why.\n", p.log.display()));
                drop(all);
                return found.into_iter().chain([words]).for_each(|f| ui.event(Event::Notice(f)));
            }
        });
    }

    /// An error if there are too many already.
    pub(crate) fn room(&self) -> Result<()> {
        match self.list() {
            l if l.len() >= MOST => Err(format!(
                "{MOST} programs run already, and that is the limit. Stop one that is not needed any more with stop_program:\n{}",
                l.join("\n")
            )),
            _ => Ok(()),
        }
    }

    /// `1: npm run dev`
    pub fn list(&self) -> Vec<String> {
        self.0.lock().unwrap().list.iter().map(|p| format!("{}: {}", p.id, p.name)).collect()
    }

    pub fn count(&self) -> usize {
        self.0.lock().unwrap().list.len()
    }

    /// Ends this program, or all of them. Returns what was ended.
    pub fn stop(&self, id: Option<usize>) -> Vec<String> {
        let ended: Vec<Program> = {
            let mut all = self.0.lock().unwrap();
            all.list.extract_if(.., |p| id.is_none_or(|i| i == p.id)).collect()
        };
        let names = ended.iter().map(|p| format!("{}: {}", p.id, p.name)).collect();
        // At the same time, so that several take no longer than one.
        let found: Vec<String> = std::thread::scope(|s| {
            let jobs: Vec<_> = ended.into_iter().map(|p| s.spawn(|| p.end(Act::Tell))).collect();
            jobs.into_iter().flat_map(|j| j.join().unwrap_or_default()).collect()
        });
        self.0.lock().unwrap().tell(found);
        names
    }

    /// The same for the user. The model hears of it with the next message.
    pub fn stop_for_user(&self, id: Option<usize>) -> Vec<String> {
        let names = self.stop(id);
        let news = names.iter().map(|n| format!("The user stopped program {n}\n"));
        self.0.lock().unwrap().news.extend(news);
        names
    }

    /// Before Touchdown ends. Nothing can be started after it.
    pub fn close(&self) {
        self.0.lock().unwrap().closed = true;
        self.stop(None);
        if let Some(d) = self.0.lock().unwrap().dir.take() {
            let _ = std::fs::remove_dir_all(d);
        }
    }

    pub(crate) fn news(&self) -> String {
        let news = std::mem::take(&mut self.0.lock().unwrap().news);
        match news.is_empty() {
            true => String::new(),
            false => format!("{}{})", crate::prompt::NOTE, news.concat().trim_end()),
        }
    }

    /// Whether this file is the output of one of these programs.
    pub(crate) fn wrote(&self, full: &Path) -> bool {
        self.0.lock().unwrap().dir.as_ref().is_some_and(|d| full.starts_with(d))
    }
}

impl Drop for Programs {
    fn drop(&mut self) {
        self.close();
    }
}

/// A new folder for the outputs that only the user can open. The sandbox can read it.
fn folder() -> Result<PathBuf> {
    let name = format!("touchdown-{}-{}", std::process::id(), agent::random_name());
    let dir = std::env::temp_dir().canonicalize().map_err(|e| e.to_string())?.join(name);
    let mut b = std::fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut b, 0o700);
    b.create(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn copy(mut from: impl Read, mut to: File) {
    let mut buf = [0; 16 * 1024];
    let mut size = 0;
    while let Ok(n @ 1..) = from.read(&mut buf) {
        size += n as u64;
        if size > MAX_LOG {
            size = n as u64;
            let _ = to.set_len(0).and_then(|_| to.seek(SeekFrom::Start(0)));
            let _ = to.write_all("(older output was left out)\n".as_bytes());
        }
        // A full disk must not hold up the program, so it goes on reading.
        let _ = to.write_all(&buf[..n]);
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::host::there;
    use crate::ui::Silent;

    fn sh(all: &Arc<Programs>, line: &str) -> Result<Started> {
        let mut c = Command::new("sh");
        c.args(["-c", line]);
        all.start(c, line, &Cancel::default(), &(Arc::new(Silent) as Arc<dyn Ui>), None)
    }

    fn gone(pid: &str) {
        let end = Instant::now() + Duration::from_secs(10);
        while there(pid) {
            assert!(Instant::now() < end, "{pid} still runs");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn a_program_stays_until_it_is_stopped() {
        let all = Arc::new(Programs::default());
        // The second one does not listen to a polite request; the first one uses it to say goodbye.
        let bye = std::env::temp_dir().join(format!("td-bye-{}", std::process::id()));
        let line = format!(
            "trap 'echo bye > \"{}\"; exit' TERM; echo $$; while :; do sleep 0.05; done",
            bye.display()
        );
        let polite = sh(&all, &line);
        let deaf = sh(&all, "trap '' TERM HUP INT; echo $$; while :; do sleep 0.05; done");
        // What puts itself in the background stays too.
        let back = sh(&all, "nohup sleep 30 >/dev/null 2>&1 & echo $!");
        let mut pids = vec![];
        for (i, p) in [polite, deaf, back].into_iter().enumerate() {
            let Ok(Started::Runs { id, said, log, .. }) = p else { panic!("{i} does not run") };
            assert!(id == i + 1 && there(&said) && all.wrote(&log), "{i}: {said}");
            pids.push(said);
        }
        assert_eq!((all.count(), all.stop(Some(9)).len(), all.stop(Some(1)).len()), (3, 0, 1));
        gone(&pids[0]);
        assert_eq!(std::fs::read_to_string(&bye).unwrap(), "bye\n");
        std::fs::remove_file(&bye).unwrap();
        assert!(there(&pids[1]) && there(&pids[2]) && all.news().is_empty());
        let dir = all.0.lock().unwrap().dir.clone().unwrap();
        assert!(dir.is_dir());
        // Touchdown ends.
        all.close();
        pids.iter().for_each(|p| gone(p));
        assert!(!dir.exists() && all.count() == 0);
        assert!(sh(&all, "sleep 30").is_err() && all.count() == 0);
    }

    #[test]
    fn says_how_a_program_ended() {
        let all = Arc::new(Programs::default());
        let t = Instant::now();
        let Ok(Started::Ended { how, said }) = sh(&all, "echo no port; exit 3") else { panic!() };
        assert_eq!((how.as_str(), said.as_str(), all.count()), ("exit code 3", "no port", 0));
        assert!(t.elapsed() < FIRST);
        // Later, by itself.
        assert!(matches!(sh(&all, "echo hello; sleep 1.5; echo crash; exit 7"), Ok(Started::Runs { .. })));
        let end = Instant::now() + Duration::from_secs(10);
        while all.count() > 0 {
            assert!(Instant::now() < end);
            std::thread::sleep(Duration::from_millis(20));
        }
        let news = all.news();
        assert!(news.contains("ended by itself") && news.contains("exit code 7"), "{news}");
        assert!(all.news().is_empty(), "said once");
        assert!(matches!(sh(&all, "sleep 30"), Ok(Started::Runs { .. })));
        assert_eq!(all.stop_for_user(None).len(), 1);
        assert!(all.news().contains("The user stopped program 3: sleep 30"));
    }

    #[test]
    fn esc_in_the_first_moment_stops_it() {
        let all = Arc::new(Programs::default());
        let cancel = Cancel::default();
        cancel.stop();
        let ui: Arc<dyn Ui> = Arc::new(Silent);
        let mut c = Command::new("sleep");
        assert!(
            all.start(
                {
                    c.arg("30");
                    c
                },
                "sleep 30",
                &cancel,
                &ui,
                None
            )
            .is_err()
        );
        assert_eq!(all.count(), 0);
    }

    #[test]
    fn a_long_output_does_not_fill_the_disk() {
        let dir = folder().unwrap();
        let file = dir.join("x");
        copy(std::io::repeat(b'a').take(MAX_LOG * 2 + 100_000), File::create_new(&file).unwrap());
        let text = std::fs::read(&file).unwrap();
        assert!(text.len() < 1_000_000 && text.starts_with(b"(older output"), "{}", text.len());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
