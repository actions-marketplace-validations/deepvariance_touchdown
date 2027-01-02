//! Runs a program with a time limit and bounded output.

use std::io::{Read, Write};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use touchdown_models::Cancel;

/// What people type to start this program. Who used `npx` has no `touchdown`, and then only the long form works.
pub fn own_command() -> &'static str {
    match on_path(&std::env::var_os("PATH").unwrap_or_default()) {
        true => "touchdown",
        false => "npx @deepvariance/touchdown",
    }
}

fn on_path(path: &std::ffi::OsStr) -> bool {
    std::env::split_paths(path).any(|dir| {
        // npx and npm scripts add such folders only for the program that they start.
        dir.is_absolute() && !dir.ends_with("node_modules/.bin") && runs(&dir.join("touchdown"))
    })
}

#[cfg(unix)]
fn runs(p: &std::path::Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    p.metadata().is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

#[cfg(not(unix))]
fn runs(p: &std::path::Path) -> bool {
    p.is_file()
}

const KEEP_START: usize = 12_000;
const KEEP_END: usize = 24_000;
/// Test results can stand anywhere in a long output.
const KEEP_WHOLE: usize = 8_000_000;

pub struct Output {
    /// The start and the end, if it is long.
    pub text: String,
    /// All of it, or `None` if even that is too long.
    pub whole: Option<String>,
    /// `None` when it was stopped.
    pub code: Option<i32>,
    pub timed_out: bool,
    pub took: Duration,
    /// What was still running when the command was over, and was ended for that reason.
    pub left: Vec<Process>,
}

/// A program as the system lists it.
#[derive(Clone, Debug, PartialEq)]
pub struct Process {
    pid: i32,
    parent: i32,
    pub command: String,
}

impl Process {
    /// Reads `pid parent state command`. A program that has ended and only waits to be noticed is none.
    fn read(line: &str) -> Option<Process> {
        let mut rest = line.trim();
        let mut word = || {
            let (word, more) = rest.split_once(char::is_whitespace)?;
            rest = more.trim_start();
            Some(word)
        };
        let (pid, parent, state) = (word()?.parse().ok()?, word()?.parse().ok()?, word()?);
        (!state.starts_with('Z') && !rest.is_empty()).then(|| Process { pid, parent, command: rest.into() })
    }

    pub fn list(text: &str) -> Vec<Process> {
        text.lines().filter_map(Process::read).collect()
    }
}

/// The names of the programs that a command left behind, without what they started themselves.
pub fn names(left: &[Process], line: &str) -> Vec<String> {
    // For `(cd app && serve) &` the shell shows the whole line; what runs in it says more.
    let is_shell = |p: &&Process| p.command.ends_with(line.trim());
    let mut own: Vec<&Process> = left.iter().filter(|p| !is_shell(p)).collect();
    if own.is_empty() {
        own = left.iter().collect();
    }
    let top = own.iter().filter(|p| !own.iter().any(|o| o.pid == p.parent));
    let mut names: Vec<String> = top.map(|p| crate::text::one_line(&p.command, 100)).collect();
    names.dedup();
    names
}

#[derive(Default)]
struct Kept {
    start: Vec<u8>,
    end: Vec<u8>,
    dropped: usize,
    whole: Vec<u8>,
    /// There was more than `whole`.
    more: bool,
}

impl Kept {
    fn push(&mut self, mut b: &[u8]) {
        self.more |= self.whole.len() + b.len() > KEEP_WHOLE;
        if self.more {
            self.whole = vec![];
        } else {
            self.whole.extend_from_slice(b);
        }
        let room = KEEP_START.saturating_sub(self.start.len()).min(b.len());
        self.start.extend_from_slice(&b[..room]);
        b = &b[room..];
        self.end.extend_from_slice(b);
        if self.end.len() > KEEP_END * 2 {
            let cut = self.end.len() - KEEP_END;
            self.end.drain(..cut);
            self.dropped += cut;
        }
    }

    fn text(&self) -> String {
        let cut = self.end.len().saturating_sub(KEEP_END);
        let (start, end) = (String::from_utf8_lossy(&self.start), String::from_utf8_lossy(&self.end[cut..]));
        match self.dropped + cut {
            0 => format!("{start}{end}"),
            n => format!("{start}\n… {n} characters left out …\n{end}"),
        }
    }
}

/// A program and everything that it starts, in a process group of its own.
///
/// The group belongs to a small watcher, which waits on a pipe that only this program holds open. If this
/// program is killed or crashes, the pipe closes, and the watcher ends the group it is in. That can be no
/// other one: as long as the watcher is there, and until it is waited for here, nobody else gets its number.
pub(crate) struct Group {
    watcher: Child,
    _open: std::io::PipeWriter,
}

/// Commands sometimes end their own group politely, and that must not end the watcher first.
const WATCH: &str = "trap '' HUP INT QUIT TERM USR1 USR2; read -r _; kill -9 0";

impl Group {
    pub(crate) fn spawn(cmd: &mut Command) -> std::io::Result<(Child, Group)> {
        let (closed, _open) = std::io::pipe()?;
        let mut w = Command::new("/bin/sh");
        w.args(["-c", WATCH]).env_clear().current_dir("/");
        w.stdin(closed).stdout(Stdio::null()).stderr(Stdio::null());
        #[cfg(unix)]
        std::os::unix::process::CommandExt::process_group(&mut w, 0);
        let group = Group { watcher: w.spawn()?, _open };
        #[cfg(unix)]
        std::os::unix::process::CommandExt::process_group(cmd, group.watcher.id() as i32);
        if !cmd.get_envs().any(|(k, _)| k == "HOME") {
            crate::config::pass_made_up_home(cmd);
        }
        Ok((cmd.spawn()?, group))
    }

    pub(crate) fn stop(&self) {
        #[cfg(unix)]
        self.signal(libc::SIGKILL);
    }

    /// Asks everything in the group to end. The watcher does not listen to that.
    pub(crate) fn ask_to_end(&self) {
        #[cfg(unix)]
        self.signal(libc::SIGTERM);
    }

    /// The system reaches the members one after the other. In `sleep 3; rm x` the shell could see that `sleep` is
    /// gone and start `rm` before its own turn comes, so all of them are held first.
    #[cfg(unix)]
    fn signal(&self, signal: i32) {
        for s in [libc::SIGSTOP, signal, libc::SIGCONT] {
            unsafe { libc::killpg(self.watcher.id() as i32, s) };
        }
    }

    /// What runs in the group, without the watcher.
    pub(crate) fn others(&self) -> Vec<Process> {
        let watcher = self.watcher.id() as i32;
        let mut all = members(watcher);
        all.retain(|p| p.pid != watcher);
        all
    }
}

#[cfg(target_os = "macos")]
fn members(group: i32) -> Vec<Process> {
    let mut pids = [0i32; 512];
    let size = std::mem::size_of_val(&pids) as i32;
    let n = unsafe { libc::proc_listpgrppids(group, pids.as_mut_ptr().cast(), size) };
    let pids: Vec<String> = pids.iter().take(n.max(0) as usize).map(i32::to_string).collect();
    // Nearly always only the watcher is left, and then nobody has to be asked for names.
    if pids.len() < 2 {
        return vec![];
    }
    let mut ps = Command::new("/bin/ps");
    ps.args(["-ww", "-o", "pid=,ppid=,stat=,command=", "-p", &pids.join(",")]);
    ps.output().map_or(vec![], |o| Process::list(&String::from_utf8_lossy(&o.stdout)))
}

#[cfg(target_os = "linux")]
fn members(group: i32) -> Vec<Process> {
    let all = std::fs::read_dir("/proc").into_iter().flatten().flatten();
    all.filter_map(|e| {
        let pid = e.file_name().to_str()?.parse::<i32>().ok()?;
        let stat = std::fs::read_to_string(e.path().join("stat")).ok()?;
        // The name stands in brackets and may contain anything.
        let (name, rest) = stat.rsplit_once(')')?;
        let mut rest = rest.split_whitespace();
        let (state, parent, own) = (rest.next()?, rest.next()?, rest.next()?);
        if own != group.to_string() {
            return None;
        }
        let words = std::fs::read(e.path().join("cmdline")).ok()?;
        let mut words = String::from_utf8_lossy(&words).replace(['\0', '\n'], " ");
        if words.trim().is_empty() {
            // It is just being started, and its words come in a moment.
            words = name.split_once('(')?.1.into();
        }
        Process::read(&format!("{pid} {parent} {state} {words}"))
    })
    .collect()
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn members(_: i32) -> Vec<Process> {
    vec![]
}

/// In the sandbox on Linux a command has a world of its own, which ends with it. So the command is run by
/// this script, which looks around in there first and prints what is left after a line with a mark.
const LOOK_AROUND: &str = r#"mark=$1; shift; "$@"; code=$?
left() {
  for p in /proc/[0-9]*; do
    [ "${p#/proc/}" = 1 ] && continue
    state=Z
    while read -r key value more; do
      case $key in Name:) name=$value;; State:) state=$value;; PPid:) parent=$value;; esac
    done <"$p/status"
    [ "$state" = Z ] && continue
    words=$(tr '\0\n' '  ' <"$p/cmdline")
    case $words in *"$mark"*) continue;; esac
    # Without words it is just being started.
    [ -n "$words" ] || words=$name
    printf '%s\n' "${p#/proc/} $parent $state $words"
  done 2>/dev/null
}
if [ -n "$(left)" ]; then
  sleep 0.3
  all=$(left)
  [ -n "$all" ] && printf '%s\n%s\n' "$mark" "$all"
fi
exit $code"#;

/// The same command, run by a script that reports after `mark` what the command leaves behind.
pub(crate) fn looking_around(argv: &[String], mark: &str) -> Vec<String> {
    let own = ["/bin/sh", "-c", LOOK_AROUND, "sh", mark].map(String::from);
    [&own[..], argv].concat()
}

impl Output {
    /// Takes the report of that script out of the output.
    pub(crate) fn take_report(&mut self, mark: &str) {
        let line = format!("{mark}\n");
        if let Some((text, report)) = self.text.split_once(&line) {
            self.left = Process::list(report);
            self.text = text.into();
        }
        if let Some((text, _)) = self.whole.as_ref().and_then(|w| w.split_once(&line)) {
            self.whole = Some(text.into());
        }
    }
}

/// The sandbox on Linux has processes of its own, which are not in our group. The system ends them when the
/// sandbox ends, but a moment later, and until then they can still write.
pub(crate) struct World {
    boxed: bool,
    first: Option<String>,
}

impl World {
    pub(crate) fn of(cmd: &Command) -> World {
        let boxed = cfg!(target_os = "linux")
            && std::path::Path::new(cmd.get_program()).file_name().is_some_and(|n| n == "bwrap");
        World { boxed, first: None }
    }

    /// Notes the first process in there. Everything else in there ends before it does.
    pub(crate) fn see(&mut self, sandbox: &Child) {
        if self.boxed && self.first.is_none() {
            let id = sandbox.id();
            let all = std::fs::read_to_string(format!("/proc/{id}/task/{id}/children")).unwrap_or_default();
            self.first = all.split_whitespace().next().map(String::from);
        }
    }

    /// Once the sandbox has ended: until nothing in there runs any more.
    pub(crate) fn wait(&self) {
        let Some(first) = &self.first else { return };
        let at = std::path::Path::new("/proc").join(first).join("stat");
        // In a container it can stay in the list for ever, as ended. The name stands in brackets.
        let runs = || {
            let stat = std::fs::read_to_string(&at).unwrap_or_default();
            stat.rsplit_once(") ").is_some_and(|(_, s)| !s.starts_with(['Z', 'X']))
        };
        let end = Instant::now() + Duration::from_secs(1);
        while runs() && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(1));
        }
    }
}

impl Drop for Group {
    fn drop(&mut self) {
        self.stop();
        let _ = self.watcher.kill();
        reap(&mut self.watcher);
    }
}

/// Waits for a program that was ended. In rare cases macOS loses that signal when the program is held in the same
/// moment, and it would stay frozen for ever. So the signal is sent again until the program is gone.
pub(crate) fn reap(p: &mut Child) {
    let mut pause = 1;
    while let Ok(None) = p.try_wait() {
        std::thread::sleep(Duration::from_millis(pause));
        pause = (pause * 2).min(50);
        if pause == 50 {
            let _ = p.kill();
            #[cfg(unix)]
            unsafe {
                libc::kill(p.id() as i32, libc::SIGCONT);
            }
        }
    }
}

/// How long the helpers of a command that is over may take to end by themselves.
const MOMENT: Duration = Duration::from_millis(300);

/// Runs `cmd` in its own process group, so stopping it also stops what it started.
pub fn run(
    cmd: Command,
    stdin: Option<Vec<u8>>,
    timeout: Duration,
    cancel: &Cancel,
    on_line: &mut dyn FnMut(&str),
) -> std::io::Result<Output> {
    run_with(MOMENT, cmd, stdin, timeout, cancel, on_line)
}

fn run_with(
    moment: Duration,
    mut cmd: Command,
    stdin: Option<Vec<u8>>,
    timeout: Duration,
    cancel: &Cancel,
    on_line: &mut dyn FnMut(&str),
) -> std::io::Result<Output> {
    let started = Instant::now();
    let (mut reader, writer) = std::io::pipe()?;
    cmd.stdout(writer.try_clone()?).stderr(writer);
    cmd.stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() });
    let mut world = World::of(&cmd);
    let (mut child, group) = Group::spawn(&mut cmd)?;
    // Holds the write end of the pipe; the reader would never finish otherwise.
    drop(cmd);
    if let (Some(bytes), Some(mut pipe)) = (stdin, child.stdin.take()) {
        std::thread::spawn(move || pipe.write_all(&bytes));
    }
    let kept = Arc::new(Mutex::new(Kept::default()));
    let sink = kept.clone();
    let reading = std::thread::spawn(move || {
        let mut buf = [0; 16 * 1024];
        while let Ok(n @ 1..) = reader.read(&mut buf) {
            sink.lock().unwrap().push(&buf[..n]);
        }
    });
    let (mut timed_out, mut stopped) = (false, false);
    let mut shown = Instant::now();
    let mut pause = 1;
    let code = loop {
        world.see(&child);
        if let Some(status) = child.try_wait()? {
            break status.code();
        }
        timed_out = started.elapsed() > timeout;
        if timed_out || cancel.is_stopped() {
            group.stop();
            let _ = child.kill();
            reap(&mut child);
            stopped = true;
            break None;
        }
        if shown.elapsed() > Duration::from_millis(300) {
            shown = Instant::now();
            let text = {
                let k = kept.lock().unwrap();
                String::from_utf8_lossy(if k.end.is_empty() { &k.start } else { &k.end }).into_owned()
            };
            if let Some(l) = text.lines().rev().find(|l| !l.trim().is_empty()) {
                on_line(l);
            }
        }
        std::thread::sleep(Duration::from_millis(pause));
        pause = (pause * 2).min(25);
    };
    // A background program may still hold the pipe; give it a moment to say something.
    let wait = Instant::now();
    while !reading.is_finished() && wait.elapsed() < moment {
        std::thread::sleep(Duration::from_millis(2));
    }
    // Helpers that end by themselves in this moment are not worth a word.
    let mut left = if stopped { vec![] } else { group.others() };
    while !left.is_empty() && wait.elapsed() < moment {
        std::thread::sleep(Duration::from_millis(20));
        left = group.others();
    }
    // Also when nothing holds the pipe: a program that writes to a file would go on unseen.
    drop(group);
    world.wait();
    let kept = std::mem::take(&mut *kept.lock().unwrap());
    let whole = (!kept.more).then(|| String::from_utf8_lossy(&kept.whole).into_owned());
    Ok(Output { text: kept.text(), whole, code, timed_out, took: started.elapsed(), left })
}

/// Removes colours and progress-bar rewrites, which only cost tokens.
pub fn plain(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\x1b' => match chars.next() {
                Some('[') => while chars.next().is_some_and(|c| !('@'..='~').contains(&c)) {},
                Some(']') => while chars.next().is_some_and(|c| c != '\x07' && c != '\\') {},
                _ => {}
            },
            '\r' if chars.peek() == Some(&'\n') => {}
            '\r' => out.truncate(out.rfind('\n').map_or(0, |i| i + 1)),
            '\n' | '\t' => out.push(c),
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    out
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::host::there;

    #[cfg(unix)]
    #[test]
    fn a_command_for_people_who_used_npx() {
        use std::os::unix::fs::PermissionsExt;
        let top = std::env::temp_dir().join(format!("td-own-command-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&top);
        let (npx, bin) = (top.join("_npx/1/node_modules/.bin"), top.join("bin"));
        for d in [&npx, &bin] {
            std::fs::create_dir_all(d).unwrap();
            std::fs::write(d.join("touchdown"), "").unwrap();
        }
        let mode = |d: &std::path::Path, m| {
            std::fs::set_permissions(d.join("touchdown"), std::fs::Permissions::from_mode(m)).unwrap()
        };
        mode(&npx, 0o755);
        mode(&bin, 0o644);
        let path = std::env::join_paths([&npx, &bin]).unwrap();
        assert!(!on_path(&path) && !on_path("".as_ref()) && !on_path(".".as_ref()));
        mode(&bin, 0o755);
        assert!(on_path(&path));
        std::fs::remove_dir_all(&top).unwrap();
    }

    #[test]
    fn a_line_that_is_stopped_does_not_go_on() {
        let dir = std::env::temp_dir().join(format!("td-line-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // macOS reaches the newest first: what the shells wait for, then many others, and only then the shells.
        let line =
            "for i in $(seq 20); do (until [ -e go ]; do sleep 0.1; done; sleep 30; echo $i >> late) & done
            for i in $(seq 200); do sleep 30 & done; touch go; wait";
        for round in 0..10 {
            let mut c = Command::new("/bin/bash");
            let (mut child, group) = Group::spawn(c.args(["-c", line]).current_dir(&dir)).unwrap();
            let end = Instant::now() + Duration::from_secs(30);
            while !dir.join("go").exists() {
                assert!(Instant::now() < end, "it does not start");
                std::thread::sleep(Duration::from_millis(20));
            }
            std::thread::sleep(Duration::from_millis(400));
            if round % 2 == 0 {
                group.ask_to_end()
            } else {
                group.stop()
            }
            child.wait().unwrap();
            drop(group);
            std::thread::sleep(Duration::from_millis(50));
            let late = std::fs::read_to_string(dir.join("late")).unwrap_or_default();
            assert!(late.is_empty(), "{} of 20 lines went on in round {round}", late.lines().count());
            std::fs::remove_file(dir.join("go")).unwrap();
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_program_that_missed_the_signal_is_ended() {
        // It is frozen and nobody has ended it yet, as after a signal that got lost.
        let mut c = Command::new("/bin/sleep").arg("60").spawn().unwrap();
        unsafe { libc::kill(c.id() as i32, libc::SIGSTOP) };
        let began = Instant::now();
        reap(&mut c);
        assert!(began.elapsed() < Duration::from_secs(20));
        assert!(!c.try_wait().unwrap().unwrap().success());
    }

    fn sh(s: &str, ms: u64) -> Output {
        sh_with(MOMENT, s, ms)
    }

    fn sh_with(moment: Duration, s: &str, ms: u64) -> Output {
        let mut c = Command::new("sh");
        c.args(["-c", s]);
        run_with(moment, c, None, Duration::from_millis(ms), &Cancel::default(), &mut |_| {}).unwrap()
    }

    #[test]
    fn commands_end_with_this_program_and_nothing_else_does() {
        use std::io::BufRead;
        // Not ours: a group of its own, as anything else on this computer.
        let mut other = Command::new("sleep");
        std::os::unix::process::CommandExt::process_group(&mut other, 0);
        let mut other = other.arg("30").spawn().unwrap();
        let start = |line: &str| {
            let mut c = Command::new("sh");
            let (mut child, group) = Group::spawn(c.args(["-c", line]).stdout(Stdio::piped())).unwrap();
            let mut pids = String::new();
            std::io::BufReader::new(child.stdout.take().unwrap()).read_line(&mut pids).unwrap();
            let mut pids: Vec<String> = pids.split_whitespace().map(String::from).collect();
            pids.push(child.id().to_string());
            (child, group, pids)
        };
        // It ignores a polite request, also from the command itself, and so does what it started.
        let line = "trap '' HUP TERM; sleep 30 & a=$!; (trap '' TERM; exec sleep 30) & sleep 0.3; kill 0; echo $a $!; wait";
        let (mut child, mut group, pids) = start(line);
        assert_eq!((pids.len(), there(&pids[1]), there(&pids[2])), (3, true, true));
        assert!(group.watcher.try_wait().unwrap().is_none());
        // What the system does when this program is gone, however it went: it closes the pipe.
        group._open = std::io::pipe().unwrap().1;
        let end = Instant::now() + Duration::from_secs(10);
        while child.try_wait().unwrap().is_none() || pids.iter().any(|p| there(p)) {
            assert!(Instant::now() < end, "{pids:?}");
            std::thread::sleep(Duration::from_millis(10));
        }
        // Until the watcher is waited for, its number belongs to nobody else.
        let id = group.watcher.id().to_string();
        assert_eq!(unsafe { libc::kill(id.parse().unwrap(), 0) }, 0);
        drop(group);
        // Without an accident everything ends with the group, the watcher too.
        let (mut child, group, pids) = start("sleep 30 & echo $!; wait");
        let id = group.watcher.id().to_string();
        drop(group);
        child.wait().unwrap();
        assert!(!there(&id));
        // What the command started is dead too, but it is the system that takes it off the list.
        let end = Instant::now() + Duration::from_secs(10);
        while pids.iter().any(|p| there(p)) {
            assert!(Instant::now() < end, "{pids:?}");
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(other.try_wait().unwrap().is_none());
        other.kill().unwrap();
        other.wait().unwrap();
    }

    #[test]
    fn says_what_a_command_left_behind() {
        let left = |line: &str| {
            let o = sh(line, 5000);
            assert!(o.took < Duration::from_secs(3), "{line}");
            names(&o.left, line)
        };
        for line in [
            "sleep 30 >/dev/null 2>&1 &",
            "nohup sleep 30 >/dev/null 2>&1 & echo x",
            "(sleep 30 >/dev/null 2>&1 &); sleep 0.1; echo x",
            "(cd / && sleep 30; echo x) >/dev/null 2>&1 & sleep 0.1",
            // It does not listen to a polite request.
            "(trap '' TERM HUP; exec sleep 30) >/dev/null 2>&1 & sleep 0.1",
        ] {
            assert_eq!(left(line), ["sleep 30"], "{line}");
        }
        assert_eq!(left("sleep 30 & sleep 31 & sleep 0.1"), ["sleep 30", "sleep 31"]);
        // Nothing is left, or it ends by itself in that moment. On a busy computer even a short sleep can take
        // longer than the usual moment, so here it is long. It is over as soon as nothing is left.
        let long = Duration::from_secs(20);
        for line in
            ["true", "exit 3", "sleep 0.1 &", "(sleep 0.1; true) >/dev/null 2>&1 &", "sleep 30 & kill $!"]
        {
            let o = sh_with(long, line, 20_000);
            assert!(o.left.is_empty() && o.took < long, "{line}: {:?} after {:?}", o.left, o.took);
        }
        // Who ran out of time hears that, and nothing else.
        assert!(sh("sleep 30 & sleep 30", 200).left.is_empty());
    }

    #[test]
    fn reads_the_report_from_inside_a_sandbox() {
        let line = "serve &";
        let argv = looking_around(&["bash".into(), "-c".into(), line.into()], "MARK-1");
        assert_eq!((argv[4].as_str(), argv[5].as_str(), argv.len()), ("MARK-1", "bash", 8));
        let text =
            "started\nMARK-1\n7 1 S bash -c serve &\n8 7 S node serve.js \n9 8 S node worker\n10 1 Z old\n";
        let mut o = sh("true", 5000);
        (o.text, o.whole) = (text.into(), Some(text.into()));
        o.take_report("MARK-1");
        assert_eq!((o.text.as_str(), o.whole.as_deref()), ("started\n", Some("started\n")));
        assert_eq!(names(&o.left, line), ["node serve.js"]);
        #[cfg(target_os = "linux")]
        {
            // Everything on this computer is around here, so it reports more than this one.
            let line = "sleep 30.5 >/dev/null 2>&1 & exit 4";
            let argv = looking_around(&["sh".into(), "-c".into(), line.into()], "MARK-2");
            let mut c = Command::new(&argv[0]);
            c.args(&argv[1..]);
            let mut o = run(c, None, Duration::from_secs(20), &Cancel::default(), &mut |_| {}).unwrap();
            o.take_report("MARK-2");
            assert_eq!(o.code, Some(4));
            assert!(o.left.iter().any(|p| p.command == "sleep 30.5"), "{:?}", o.left);
        }
    }

    #[test]
    fn collects_limits_and_stops() {
        let o = sh("echo a; echo b >&2; exit 3", 5000);
        assert_eq!((o.text.as_str(), o.code), ("a\nb\n", Some(3)));
        let o = sh("sleep 5", 200);
        assert!(o.timed_out && o.took < Duration::from_secs(2));
        let o = sh("yes | head -c 1000000", 5000);
        assert!(o.text.len() < 40_000 && o.text.contains("left out"));
        assert_eq!(o.whole.unwrap().len(), 1_000_000);
        let o = sh("yes | head -c 9000000", 5000);
        assert!(o.whole.is_none() && o.text.len() < 40_000);
        let o = sh("sleep 30 & echo started", 5000);
        assert!(o.text.contains("started") && o.took < Duration::from_secs(2));
        assert_eq!(names(&o.left, ""), ["sleep 30"]);
        assert_eq!(plain("\x1b[31mred\x1b[0m\n10%\r20%\rdone\r\n"), "red\ndone\n");
    }
}
