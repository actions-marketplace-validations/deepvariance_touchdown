//! Programs outside the sandbox that take orders over a socket, such as agents for SSH and terminals. One test
//! and one process, because it needs folders of its own and looks at what was there before the first command.
#![cfg(unix)]

use std::fs;
use std::os::unix::net::UnixListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use touchdown_core::config::use_made_up_home;
use touchdown_core::sandbox::{Limits, available, wrap};

/// The full address can be longer than a socket allows.
fn listen(at: &Path) -> UnixListener {
    fs::create_dir_all(at.parent().unwrap()).unwrap();
    let _ = fs::remove_file(at);
    std::env::set_current_dir(at.parent().unwrap()).unwrap();
    UnixListener::bind(at.file_name().unwrap()).unwrap()
}

struct Ends(Child, PathBuf);

impl Drop for Ends {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
        let _ = fs::remove_dir_all(&self.1);
    }
}

const ASK: &str = "import os, socket, sys
at, name = os.path.split(sys.argv[1])
try:
    os.chdir(at)
    socket.socket(socket.AF_UNIX).connect(name)
    print('open', end='')
except OSError: print('closed', end='')";

#[test]
fn commands_do_not_reach_programs_that_would_act_for_the_user() {
    let home = use_made_up_home();
    let _ = fs::remove_dir_all(home);
    let root = home.join("app");
    fs::create_dir_all(&root).unwrap();
    let temp = PathBuf::from(format!("/tmp/td-doors-{}", std::process::id()));
    fs::create_dir_all(temp.join("T")).unwrap();
    let temp = temp.canonicalize().unwrap();
    let t = temp.join("T");
    let agent = t.join("sign/agent");
    fs::create_dir_all(agent.parent().unwrap()).unwrap();
    unsafe {
        std::env::set_var("TMPDIR", &t);
        std::env::set_var("SSH_AUTH_SOCK", &agent);
        std::env::remove_var("TMUX");
    }
    let mut start = Command::new("ssh-agent");
    start.args(["-D", "-a"]).arg(&agent).env("HOME", home).stdout(Stdio::null());
    let _end = Ends(start.spawn().unwrap(), temp.clone());

    let mut closed = vec![
        t.join("ssh-abc/agent.1"),
        t.join("com.apple.launchd.abc/Listeners"),
        t.join("nvim.me/abc/nvim.1.0"),
        t.join("old.sock"),
        temp.join("tmux-1/other"),
        home.join(".gnupg/S.gpg-agent"),
        home.join(".ssh/agent/s.abc"),
        home.join(".1password/agent.sock"),
        home.join(".colima/default/docker.sock"),
        // The way to the user's browser.
        home.join(".config/touchdown/chrome/doors/abc"),
    ];
    let key = home.join(".config/touchdown/chrome/key");
    if cfg!(target_os = "macos") {
        closed.push(home.join("anywhere/else"));
    }
    let mut open = vec![root.join("server.sock"), t.join(".s.PGSQL.5432"), t.join("mysql.sock")];
    let mut all: Vec<UnixListener> = closed.iter().chain(&open).map(|p| listen(p)).collect();
    if !available() {
        return eprintln!("not tested: no sandbox here");
    }
    // From here on, a test may have started it.
    open.push(t.join("test-1/new.sock"));
    // But no test uses the terminal of the user, or their agent, whenever they start it.
    let user = Command::new("id").arg("-u").output().unwrap().stdout;
    let tmux = t.join(format!("tmux-{}/default", String::from_utf8_lossy(&user).trim()));
    closed.extend([tmux, t.join("inside/tmux")]);
    all.extend(closed.iter().rev().take(2).chain(open.last()).map(|p| listen(p)));
    unsafe { std::env::set_var("TMUX", format!("{},1,0", t.join("inside/tmux").display())) };
    closed.push(agent.clone());

    let run = |argv: &[&str], network, git| {
        let argv: Vec<String> = argv.iter().map(|a| a.to_string()).collect();
        let mut c = wrap(&argv, &Limits::project(&root, network, git)).unwrap();
        let o = c.current_dir(&root).env("GIT_CONFIG_NOSYSTEM", "1").output().unwrap();
        String::from_utf8_lossy(&[o.stdout, o.stderr].concat()).into_owned()
    };
    let ask = |p: &Path, network, git| run(&["python3", "-c", ASK, &p.to_string_lossy()], network, git);
    let mut wrong = vec![];
    for network in [false, true] {
        for (list, should) in [(&closed, "closed"), (&open, "open")] {
            for p in list {
                let is = ask(p, network, false);
                if is != should {
                    wrong.push(format!("{} is {is}, network {network}", p.display()));
                }
            }
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
    fs::write(&key, "needle").unwrap();
    for network in [false, true] {
        let (at, near) = (key.display(), key.parent().unwrap().display());
        let line = format!(
            "cat '{at}'; ls '{near}'; ln '{at}' k; mv '{near}' k; echo x > '{at}'; cat k k/key; echo ran"
        );
        let text = run(&["sh", "-c", &line], network, false);
        assert!(text.contains("ran\n") && !text.contains("needle"), "{text}");
        assert_eq!(fs::read_to_string(&key).unwrap(), "needle");
    }

    // Under another name it would be reached.
    for (from, to, name) in [("old.sock", "a", "a"), ("tmux-1", "b", "b/other"), ("sign", "c", "c/agent")] {
        let from = [t.join(from), temp.join(from)].into_iter().find(|p| p.exists()).unwrap();
        let line = format!("mv '{0}' '{1}'; ln '{0}' '{1}'", from.display(), root.join(to).display());
        run(&["sh", "-c", &line], false, false);
        assert!(from.exists() && ask(&root.join(name), false, false) == "closed", "{}", from.display());
    }

    // What tests do all the time: a server of their own, in the project and in a temporary folder.
    const BOTH: &str = "import os, socket, sys, tempfile
for d in [tempfile.mkdtemp(), '.']:
    os.chdir(d); s = socket.socket(socket.AF_UNIX); s.bind('x'); s.listen()
    socket.socket(socket.AF_UNIX).connect('x'); print('works')
    os.chdir(sys.argv[1])";
    for network in [false, true] {
        let text = run(&["python3", "-c", BOTH, &root.to_string_lossy()], network, false);
        assert_eq!(text, "works\nworks\n", "network {network}");
        fs::remove_file(root.join("x")).unwrap();
    }

    // Git can sign with the agent, as before, but only when nothing else runs and there is no internet.
    let key = home.join("made-up");
    let made = |c: &mut Command| {
        let o = c.env("HOME", home).current_dir(&root).output().unwrap();
        assert!(o.status.success(), "{o:?}");
    };
    made(Command::new("ssh-keygen").args(["-q", "-t", "ed25519", "-N", "", "-C", "made-up", "-f"]).arg(&key));
    made(Command::new("ssh-add").arg("-q").arg(&key));
    made(Command::new("git").args(["init", "-q"]));
    let public = format!("key::{}", fs::read_to_string(key.with_extension("pub")).unwrap().trim());
    for (k, v) in [
        ("user.name", "t"),
        ("user.email", "t@localhost"),
        ("gpg.format", "ssh"),
        ("commit.gpgSign", "true"),
        ("user.signingKey", &public),
    ] {
        made(Command::new("git").args(["config", k, v]));
    }
    let text = run(&["git", "commit", "-q", "--allow-empty", "-m", "a"], false, true);
    let commit = run(&["git", "cat-file", "commit", "HEAD"], false, true);
    assert!(text.is_empty() && commit.contains("BEGIN SSH SIGNATURE"), "{text}{commit}");
    assert_eq!(ask(&agent, true, true), "closed");
}
