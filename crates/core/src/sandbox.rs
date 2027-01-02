//! Runs commands with the system's own sandbox: `sandbox-exec` on macOS, `bwrap` on Linux.

use crate::config::{Home, user_home};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

/// What a sandboxed program may do.
#[derive(Clone, Debug, Default)]
pub struct Limits {
    pub write: Vec<PathBuf>,
    /// Inside a writable folder, but still not writable.
    pub protect: Vec<PathBuf>,
    /// Never readable, on top of the usual private folders.
    pub hide: Vec<PathBuf>,
    /// If set, nothing in the home folder can be read except these and common toolchains.
    pub read_only_these: Option<Vec<PathBuf>>,
    /// Readable although it lies in a private folder.
    pub open: Vec<PathBuf>,
    pub network: bool,
    /// The user's agent for SSH answers, so that git can sign with it.
    pub sign: bool,
}

/// Doors to programs outside the sandbox that would do anything they are asked: container services,
/// and on Linux the user's own session.
const DOORS: &[&str] =
    &["/var/run/docker.sock", "/run/docker.sock", "/run/podman", "/run/containerd", "/run/user", "/run/dbus"];
/// The same in the home folder, where the whole folder is not closed.
const HOME_DOORS: &[&str] = &[
    ".1password/agent.sock",
    ".bitwarden-ssh-agent.sock",
    ".colima/default/docker.sock",
    ".colima/docker.sock",
    ".orbstack/run/docker.sock",
    ".rd/docker.sock",
];
/// All that a command with internet needs besides temporary folders and the project on a Mac: finding
/// addresses, and the builder of Nix.
const MAC_SERVICES: &[&str] = &["/private/var/run/mDNSResponder", "/nix/var/nix/daemon-socket/socket"];

/// Places in the home folder that hold keys, passwords or browser data. Closed in the sandbox and for the
/// tools that open files.
const SECRET_FOLDERS: &[&str] = &[
    ".ssh",
    ".aws",
    ".gnupg",
    ".kube",
    ".azure",
    ".config/gcloud",
    ".config/gh",
    // HeyGen's sign-in, which can spend money.
    ".hyperframes/credentials",
    ".hyperframes/dev/credentials",
    ".config/touchdown",
    ".config/tensorfactory",
    ".docker",
    ".netrc",
    ".pypirc",
    ".git-credentials",
    ".password-store",
    // Sign-ins for packages and code. Only files that no normal install has to read.
    ".cargo/credentials",
    ".cargo/credentials.toml",
    ".gem/credentials",
    ".local/share/gem/credentials",
    ".m2/settings-security.xml",
    ".terraform.d/credentials.tfrc.json",
    ".config/hub",
    ".config/glab-cli",
    "Library/Application Support/glab-cli",
    "Library/Keychains",
    "Library/Cookies",
];
/// Where browsers keep sign-ins to websites. Closed in the same way.
const BROWSERS: &[&str] = &[
    "Library/Application Support/Google",
    "Library/Application Support/Chromium",
    "Library/Application Support/Firefox",
    "Library/Application Support/BraveSoftware",
    "Library/Application Support/Microsoft Edge",
    "Library/Application Support/Microsoft Edge Beta",
    "Library/Application Support/Microsoft Edge Dev",
    "Library/Application Support/Microsoft Edge Canary",
    "Library/Application Support/Arc",
    "Library/Application Support/Vivaldi",
    "Library/Application Support/com.operasoftware.Opera",
    "Library/Application Support/com.operasoftware.OperaGX",
    "Library/Safari",
    "Library/Containers/com.apple.Safari",
    ".mozilla",
    ".config/mozilla",
    ".config/google-chrome",
    ".config/google-chrome-beta",
    ".config/google-chrome-unstable",
    ".config/google-chrome-canary",
    ".config/chromium",
    ".config/BraveSoftware",
    ".config/microsoft-edge",
    ".config/microsoft-edge-beta",
    ".config/microsoft-edge-dev",
    ".config/vivaldi",
    ".config/vivaldi-snapshot",
    ".config/opera",
    ".var/app/com.google.Chrome",
    ".var/app/org.chromium.Chromium",
    ".var/app/org.mozilla.firefox",
    ".var/app/com.brave.Browser",
    ".var/app/com.microsoft.Edge",
    ".var/app/com.vivaldi.Vivaldi",
    ".var/app/com.opera.Opera",
    "snap/chromium",
    "snap/firefox",
    "snap/brave",
    "snap/vivaldi",
    "snap/opera",
];
const TOOLCHAINS: &[&str] = &[
    ".cargo",
    ".rustup",
    ".nvm",
    ".pyenv",
    ".bun",
    ".deno",
    ".volta",
    ".asdf",
    ".local/share/mise",
    ".local/bin",
    ".local/share/uv",
    ".rbenv",
    ".fnm",
    "Library/Python",
];

pub fn available() -> bool {
    static OK: OnceLock<bool> = OnceLock::new();
    *OK.get_or_init(|| {
        // Trying it is the only honest test: it can be installed but blocked, for example inside another sandbox.
        // By its full address, so that an unusual `PATH` does not look like a missing sandbox.
        wrap(&["/bin/sh".into(), "-c".into(), ":".into()], &Limits::default())
            .is_some_and(|mut c| c.output().is_ok_and(|o| o.status.success()))
    })
}

impl Limits {
    /// For the agent's own shell commands. With `may` they can write to the project's `.git` folder,
    /// except to what makes git start programs.
    pub fn project(root: &Path, network: bool, may: bool) -> Limits {
        let mut write = vec![root.to_path_buf(), PathBuf::from("/private/tmp"), PathBuf::from("/tmp")];
        write.push(std::env::temp_dir());
        write.extend(crate::caches::writable());
        let mut protect: Vec<PathBuf> =
            [".brain", ".mcp.json", ".touchdown"].iter().map(|p| root.join(p)).collect();
        const STARTS: &[&str] = &["hooks", "config", "config.worktree"];
        let own = root.join(".git");
        // In a linked worktree it is a file that names the real git folder, and git itself never changes it.
        // A link that leads nowhere is no git folder either, and must not become one.
        if !may || own.is_file() || (own.is_symlink() && !own.exists()) {
            protect.push(own.clone());
        } else if own.exists() {
            protect.extend(STARTS.iter().map(|p| own.join(p)));
        }
        // In a linked git worktree the real git folder lives elsewhere.
        let link = std::fs::read_to_string(root.join(".git")).unwrap_or_default();
        let real = link.strip_prefix("gitdir:").map(|p| root.join(p.trim()));
        let near = |p: &PathBuf| {
            p.ancestors().find(|a| a.file_name().is_some_and(|n| n == ".git")).map(Path::to_path_buf)
        };
        if let Some(git) = real.and_then(|p| near(&p).or_else(|| bare(&p, &own))) {
            if may {
                protect.extend(STARTS.iter().map(|p| git.join(p)));
                write.push(git);
            } else {
                protect.push(git);
            }
        }
        let own = Home::default_path();
        let mut hide = own_secrets(&own);
        hide.push(root.join(".brain/sessions"));
        // The way to the user's browser: its key and its socket.
        hide.push(crate::browser::folder(&own));
        // Programs in there run outside the sandbox. The settings folder can be in a place that is writable.
        protect.push(own.path(crate::apps::FOLDER));
        protect.extend(crate::caches::no_sign_in());
        protect.extend(crate::cargo::inside(&write));
        // Signing needs no internet, and without it a hook of git cannot sign in anywhere with the agent.
        let sign = may && !network;
        Limits { write, protect, hide, read_only_these: None, open: opened(&own), network, sign }
    }
}

/// The user's skills bring programs that have to run in the sandbox, and so does our `npx` for one of them,
/// but they lie beside our keys. A folder that is a link to somewhere else opens nothing.
fn opened(home: &Home) -> Vec<PathBuf> {
    ["skills", crate::apps::NPX]
        .iter()
        .map(|f| (real(&home.path(f)), real(&home.0).join(f)))
        .filter_map(|(is, should)| (is == should).then_some(is))
        .collect()
}

/// Our own files with keys. The settings folder can be somewhere else than usual.
fn own_secrets(home: &Home) -> Vec<PathBuf> {
    ["keys.toml", "mcp-tokens.json", "chatgpt.json"].iter().map(|f| home.path(f)).collect()
}

/// The git folder behind a worktree of a bare repository, which can have any name. It counts only if it
/// is a git folder and names this very worktree in return.
fn bare(link: &Path, own: &Path) -> Option<PathBuf> {
    let line = |f: &str| std::fs::read_to_string(link.join(f)).ok().map(|s| link.join(s.trim_end()));
    let back = line("gitdir")?.canonicalize().ok()?;
    let git = line("commondir")?.canonicalize().ok()?;
    let is_git = git.join("HEAD").is_file() && git.join("objects").is_dir() && git.join("refs").is_dir();
    (is_git
        && back == own.canonicalize().ok()?
        && link.canonicalize().ok()?.starts_with(git.join("worktrees")))
    .then_some(git)
}

/// The private places in the home folder, also those of browsers.
pub(crate) fn private_places() -> impl Iterator<Item = &'static str> {
    SECRET_FOLDERS.iter().chain(BROWSERS).copied()
}

/// Sockets of programs outside the sandbox that would act for the user: agents that sign in with SSH,
/// terminals such as tmux, editors. Temporary folders are writable, so on a Mac they would be reached there.
/// A socket that was there before our first command is not one that a test made. Of what comes later, only
/// those are known that the environment or their usual place tells.
fn sockets(l: &Limits) -> Vec<PathBuf> {
    static BEFORE: OnceLock<Vec<PathBuf>> = OnceLock::new();
    let mut temps = vec![real(Path::new("/tmp")), real(&std::env::temp_dir())];
    temps.dedup();
    let before = BEFORE.get_or_init(|| sockets_in(&temps));
    // The project's own, unless the project is where everybody's are.
    let root = l.write.first().map(|r| real(r)).filter(|r| !temps.iter().any(|t| t.starts_with(r)));
    let mut all: Vec<PathBuf> =
        before.iter().filter(|p| root.as_ref().is_none_or(|r| !p.starts_with(r))).cloned().collect();
    let user = unsafe { libc::getuid() };
    all.extend(temps.iter().map(|t| t.join(format!("tmux-{user}/default"))));
    let named =
        |k: &str| std::env::var_os(k).map(PathBuf::from).filter(|p| p.is_absolute()).map(|p| real(&p));
    // `/tmp/tmux-501/default,1234,0`
    all.extend(named("TMUX").and_then(|p| Some(PathBuf::from(p.to_str()?.split(',').next()?))));
    all.extend(HOME_DOORS.iter().map(|d| real(&user_home().join(d))));
    let agent = named("SSH_AUTH_SOCK");
    all.retain(|p| !l.sign || Some(p) != agent.as_ref());
    all.extend(agent.filter(|_| !l.sign));
    all.sort();
    all.dedup();
    all
}

/// The sockets in these folders and two levels of folders below, the upper ones first. Databases are left out:
/// tests use them, and their usual place is a temporary folder.
fn sockets_in(folders: &[PathBuf]) -> Vec<PathBuf> {
    use std::os::unix::fs::FileTypeExt;
    let database = |n: &str| {
        n.starts_with(".s.PGSQL.")
            || n.ends_with(".sock")
                && ["mysql", "mariadb", "redis", "mongodb"].iter().any(|d| n.starts_with(d))
    };
    let (mut out, mut look) = (vec![], folders.to_vec());
    // Some temporary folders are huge, and the first command should not wait for that.
    let mut left = 50_000;
    for _ in 0..3 {
        for dir in std::mem::take(&mut look) {
            for e in std::fs::read_dir(dir).into_iter().flatten().flatten().take(left) {
                left -= 1;
                match e.file_type() {
                    Ok(t) if t.is_dir() => look.push(e.path()),
                    Ok(t) if t.is_socket() && !database(&e.file_name().to_string_lossy()) => {
                        out.push(e.path())
                    }
                    _ => {}
                }
            }
        }
    }
    out
}

/// Where the private folders really are, and the files that they link to. Many people keep their settings
/// somewhere else and only link to them.
pub(crate) fn secret_folders(home: &Path) -> Vec<PathBuf> {
    let home = real(home);
    let mut all: Vec<PathBuf> = private_places().map(|f| real(&home.join(f))).collect();
    for (i, f) in private_places().enumerate() {
        // Browsers keep thousands of files, and nobody links to single ones.
        let browser = f.starts_with("Library/") || BROWSERS.contains(&f);
        linked_files(&all[i].clone(), if browser { 1 } else { 3 }, &mut all);
    }
    all.extend(crate::caches::sign_in().iter().chain(&crate::cargo::sign_in()).map(|p| real(p)));
    // A link to the home folder or above would close everything.
    all.retain(|p| !home.starts_with(p));
    all
}

/// The files behind links in `dir` and the folders in it, such as `.gnupg/private-keys-v1.d`.
fn linked_files(dir: &Path, levels: usize, out: &mut Vec<PathBuf>) {
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let Ok(kind) = e.file_type() else { continue };
        if kind.is_symlink() {
            out.extend(e.path().canonicalize().ok().filter(|p| p.is_file()));
        } else if kind.is_dir() && levels > 1 && e.file_name() != "bin" && e.file_name() != "cli-plugins" {
            // Those two hold programs, which commands may need.
            linked_files(&e.path(), levels - 1, out);
        }
    }
}

/// Where this place really is. What is not there yet counts from the nearest folder that is.
fn real(p: &Path) -> PathBuf {
    p.canonicalize().unwrap_or_else(|_| match (p.parent(), p.file_name()) {
        (Some(dir), Some(name)) if !dir.as_os_str().is_empty() => real(dir).join(name),
        _ => p.to_path_buf(),
    })
}

/// The links on the way to `p`, each in the folder where it really is, and the place at the end, there or not.
pub(crate) fn way(p: &Path) -> (Vec<PathBuf>, PathBuf) {
    let parts = |p: &Path| p.components().rev().map(|c| c.as_os_str().to_owned()).collect::<Vec<_>>();
    let (mut left, mut at, mut links) = (parts(p), PathBuf::new(), vec![]);
    while let Some(part) = left.pop() {
        if part == ".." {
            at.pop();
            continue;
        }
        let next = at.join(part);
        match std::fs::read_link(&next) {
            // Links can lead in a circle.
            Ok(to) if links.len() < 40 => {
                left.extend(parts(&to));
                links.push(next);
            }
            _ => at = real(&next),
        }
    }
    (links, at)
}

/// Only places that the administrator fills, the last one on NixOS. This program guards all others, so
/// `PATH` and the environment have no say: a project can change both.
fn bwrap(top: &Path) -> Option<PathBuf> {
    ["usr/bin/bwrap", "bin/bwrap", "usr/local/bin/bwrap", "run/current-system/sw/bin/bwrap"]
        .iter()
        .map(|p| top.join(p))
        .find(|p| p.exists())
}

/// The next step for somebody whose computer has no sandbox that works.
pub fn advice() -> String {
    advice_for(Path::new("/"), cfg!(target_os = "linux"))
}

fn advice_for(top: &Path, linux: bool) -> String {
    // Short enough for one line of a verdict, so that it can be copied.
    const PAGE: &str = "https://github.com/deepvariance/touchdown/blob/main/docs/linux.md";
    const INSTALL: &[(&str, &str)] = &[
        ("usr/bin/apt-get", "sudo apt install bubblewrap"),
        ("usr/bin/dnf", "sudo dnf install bubblewrap"),
        ("usr/bin/pacman", "sudo pacman -S bubblewrap"),
        ("usr/bin/zypper", "sudo zypper install bubblewrap"),
        ("sbin/apk", "sudo apk add bubblewrap"),
    ];
    let has = |p: &str| top.join(p).exists();
    if !linux {
        return "A sandbox cannot start inside another one, such as that of a coding agent. Run this in a terminal of your own.".into();
    }
    if has(".dockerenv") || has("run/.containerenv") {
        return format!(
            "This looks like a container, and most of them do not allow a sandbox. Run this outside of it, if you can (more: {PAGE})."
        );
    }
    if bwrap(top).is_none() {
        let how = match INSTALL.iter().find(|(program, _)| has(program)) {
            Some((_, line)) => format!("Install a sandbox: {line}"),
            None if has("run/current-system/sw") => {
                "Add `pkgs.bubblewrap` to `environment.systemPackages`".into()
            }
            None => "Install the package `bubblewrap`".into(),
        };
        return format!("{how} (more: {PAGE}).");
    }
    let rule = top.join("proc/sys/kernel/apparmor_restrict_unprivileged_userns");
    if std::fs::read_to_string(rule).is_ok_and(|s| s.trim() == "1") {
        return format!(
            "`bubblewrap` is installed, but this system does not let it make a sandbox, as Ubuntu 24.04 does by default. Two commands allow it (see {PAGE})."
        );
    }
    format!(
        "`bubblewrap` is installed, but something does not let it make a sandbox. That is common in the sandbox of a coding agent, so run this outside of it (more: {PAGE})."
    )
}

/// A command that runs `argv` inside the limits, or `None` if this system has no sandbox.
pub fn wrap(argv: &[String], limits: &Limits) -> Option<Command> {
    wrap_with(argv, limits, &secret_folders(&user_home()))
}

/// `secret` are the private folders. What `limits` opens in them is readable, but not what it hides.
fn wrap_with(argv: &[String], limits: &Limits, secret: &[PathBuf]) -> Option<Command> {
    crate::caches::prepare(&limits.write);
    let boxed = limits.write.first().filter(|_| limits.write.contains(&crate::caches::own()));
    let cargo = boxed.and_then(|root| crate::cargo::own(argv, root));
    let mut limits = limits.clone();
    limits.write.extend(cargo.clone());
    limits.hide.extend(sockets(&limits));
    let limits = &limits;
    let mut c = if cfg!(target_os = "macos") {
        let mut c = Command::new("/usr/bin/sandbox-exec");
        c.arg("-p").arg(mac_profile(limits, secret)).args(argv);
        c
    } else if cfg!(target_os = "linux") {
        let mut c = Command::new(bwrap(Path::new("/"))?);
        c.args(linux_args(limits, secret)).args(argv);
        c
    } else {
        return None;
    };
    crate::caches::point(&mut c, &limits.write);
    crate::config::pass_made_up_home(&mut c);
    if let Some(own) = cargo {
        crate::cargo::point(&mut c, &own);
    }
    Some(c)
}

/// The folders above these places that a command could rename, the outer ones first. The places are real ones.
fn folders_above<'a>(places: impl Iterator<Item = &'a PathBuf>, write: &[PathBuf]) -> Vec<PathBuf> {
    let write: Vec<PathBuf> = write.iter().map(|p| real(p)).collect();
    let mut above: Vec<PathBuf> = places
        .flat_map(|p| p.ancestors().skip(1).map(Path::to_path_buf).collect::<Vec<_>>())
        .filter(|a| write.iter().any(|w| a.starts_with(w)))
        .collect();
    above.sort();
    above.dedup();
    above
}

fn mac_profile(l: &Limits, secret: &[PathBuf]) -> String {
    let home = real(&user_home());
    let named = |p: &Path| format!("\"{}\"", p.to_string_lossy().replace('\\', "\\\\").replace('"', "\\\""));
    let q = |p: &Path| named(&real(p));
    let sub = |p: &Path| format!("(subpath {})", q(p));
    let subs = |v: &[PathBuf]| v.iter().map(|p| sub(p)).collect::<Vec<_>>().join(" ");
    let mut s = String::from("(version 1)\n(allow default)\n(deny file-write*)\n");
    s += "(allow file-write* (literal \"/dev/null\") (literal \"/dev/tty\") (literal \"/dev/ptmx\") \
          (literal \"/dev/dtracehelper\") (regex #\"^/dev/(ttys|fd/|std)\"))\n";
    if !l.write.is_empty() {
        s += &format!("(allow file-write* {})\n", subs(&l.write));
    }
    // A link in the place of one of these folders would open the place where it leads, from the next command on.
    for p in &l.write {
        s += &format!(
            "(deny file-write-unlink (literal {0}))\n(deny file-write-create (require-all (literal {0}) (vnode-type SYMLINK)))\n",
            q(p)
        );
    }
    // Git and we follow links, so a new one in the place of an old one would lead to other files.
    let (links, protect): (Vec<_>, Vec<_>) = l.protect.iter().map(|p| way(p)).unzip();
    let links = links.concat();
    if !protect.is_empty() {
        s += &format!("(deny file-write* {})\n", subs(&protect));
    }
    if !links.is_empty() {
        let links: Vec<String> = links.iter().map(|p| format!("(literal {})", named(p))).collect();
        s += &format!("(deny file-write* {})\n", links.join(" "));
    }
    if let Some(only) = &l.read_only_these {
        let mut ok = only.clone();
        ok.extend(TOOLCHAINS.iter().map(|t| home.join(t)));
        s += &format!("(deny file-read-data {})\n(allow file-read-data {})\n", sub(&home), subs(&ok));
    }
    // The last rule counts.
    if !secret.is_empty() {
        s += &format!("(deny file-read-data file-write* {})\n", subs(secret));
    }
    if !l.open.is_empty() {
        s += &format!("(allow file-read-data {})\n", subs(&l.open));
    }
    if !l.hide.is_empty() {
        s += &format!("(deny file-read-data file-write* {})\n", subs(&l.hide));
    }
    let secret: Vec<PathBuf> = secret.iter().chain(&l.hide).cloned().collect();
    // The rules go by path, so the folders above a closed place keep their names.
    let closed: Vec<PathBuf> = secret.iter().map(|p| real(p)).chain(protect).chain(links).collect();
    let above = folders_above(closed.iter(), &l.write);
    if !above.is_empty() {
        let above: Vec<String> = above.iter().map(|p| format!("(literal {})", q(p))).collect();
        s += &format!("(deny file-write-unlink {})\n", above.join(" "));
    }
    s += "(deny file-read-data file-write* (regex #\"/\\.env(\\.[^/]*)?$\"))\n\
          (allow file-read-data (regex #\"/\\.env\\.(example|sample|template|dist)$\"))\n";
    if !l.write.is_empty() {
        s += &format!(
            "(allow file-write* (require-all (regex #\"/\\.env\\.(example|sample|template|dist)$\") (require-any {})))\n",
            subs(&l.write)
        );
    }
    // Ways to ask another, unsandboxed program to do the work.
    s += "(deny appleevent-send)\n(deny process-exec (literal \"/usr/bin/open\") (literal \"/usr/bin/osascript\") \
          (literal \"/usr/bin/security\") (literal \"/bin/launchctl\") (literal \"/usr/bin/crontab\") \
          (literal \"/usr/bin/at\") (literal \"/usr/bin/sudo\"))\n";
    if l.network {
        // A path stands for a socket here, so this leaves the internet as it is.
        let services: Vec<String> = MAC_SERVICES.iter().map(|p| format!("(literal \"{p}\")")).collect();
        s += &format!(
            "(deny network-outbound (subpath \"/\"))\n(allow network-outbound {})\n",
            services.join(" ")
        );
    } else {
        s += "(deny network*)\n(allow network-bind network-inbound (local ip \"localhost:*\"))\n\
              (allow network-outbound (remote ip \"localhost:*\"))\n";
    }
    if !l.write.is_empty() {
        // By its name too: a rule for `network*` does not lift one for `network-outbound`.
        s += &format!("(allow network* network-outbound {})\n", subs(&l.write));
    }
    // The last rule counts. A closed file is still an open socket, so what is hidden is named here too.
    let doors = DOORS.iter().map(PathBuf::from).chain(secret);
    let doors: Vec<String> = doors.map(|p| sub(&p)).collect();
    s += &format!("(deny network-outbound {})\n", doors.join(" "));
    s
}

fn linux_args(l: &Limits, secret: &[PathBuf]) -> Vec<String> {
    let user = user_home();
    let home = real(&user);
    let s = |p: &Path| p.to_string_lossy().into_owned();
    let mut a: Vec<String> = [
        "--die-with-parent",
        "--new-session",
        "--unshare-pid",
        "--ro-bind",
        "/",
        "/",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
    ]
    .iter()
    .map(|x| x.to_string())
    .collect();
    let hide = |a: &mut Vec<String>, p: &Path| {
        if p.is_dir() {
            a.extend(["--tmpfs".into(), s(p)]);
        } else if p.exists() {
            a.extend(["--ro-bind".into(), "/dev/null".into(), s(p)]);
        }
    };
    // A mount cannot be made at the end of a link with a full address. Where the home folder is replaced by an
    // empty one, the links in it are gone too, so a place in there keeps its name.
    let at = |p: &Path| match p.strip_prefix(&user).or_else(|_| p.strip_prefix(&home)) {
        Ok(rest) if l.read_only_these.is_some() => home.join(rest),
        _ => real(p),
    };
    if let Some(only) = &l.read_only_these {
        hide(&mut a, &home);
        for p in only.iter().cloned().chain(TOOLCHAINS.iter().map(|t| home.join(t))).filter(|p| p.exists()) {
            a.extend(["--ro-bind".into(), s(&p), s(&at(&p))]);
        }
    }
    for p in l.write.iter().filter(|p| p.exists()) {
        a.extend(["--bind".into(), s(&real(p)), s(&at(p))]);
    }
    // A folder above a closed place could be renamed, and the next command would find the place open under its
    // new name. A mount cannot be renamed. This comes first, because it covers what is mounted below it.
    let hidden: Vec<PathBuf> = l.hide.iter().map(|p| real(p)).collect();
    let existing: Vec<&PathBuf> = secret.iter().chain(&hidden).filter(|p| p.exists()).collect();
    for p in folders_above(existing.into_iter(), &l.write) {
        a.extend(["--bind".into(), s(&p), s(&p)]);
    }
    // The same for the folders around what a protected link leads through. The link itself cannot be held by a
    // mount, and neither can what is not there: `entries` looks at those when the command is over.
    let ways = l.protect.iter().map(|p| way(p)).filter(|(links, _)| !links.is_empty());
    let ways: Vec<PathBuf> = ways.flat_map(|(links, end)| links.into_iter().chain([end])).collect();
    for p in folders_above(ways.iter(), &l.write).iter().filter(|p| p.exists()) {
        a.extend(["--bind".into(), s(p), s(p)]);
    }
    for p in l.protect.iter().filter(|p| p.exists()) {
        a.extend(["--ro-bind".into(), s(&real(p)), s(&at(p))]);
    }
    // `/var/run` is often a link, and a mount through a link fails.
    let mut doors: Vec<PathBuf> = DOORS.iter().filter_map(|d| Path::new(d).canonicalize().ok()).collect();
    doors.dedup();
    secret.iter().for_each(|p| hide(&mut a, p));
    // The last mount counts.
    for p in l.open.iter().filter(|p| p.exists()) {
        a.extend(["--ro-bind".into(), s(&real(p)), s(&at(p))]);
    }
    hidden.iter().chain(&doors).for_each(|p| hide(&mut a, p));
    // The project comes first in the list. Its parts may have `.env` files of their own.
    let deep = |i| if i == 0 { Some(5) } else { Some(1) };
    let places = l.write.iter().enumerate().map(|(i, p)| (p, deep(i), false));
    // Skills are small, so all of them is looked at.
    for (root, deep, whole) in places.chain(l.open.iter().map(|p| (p, None, true))) {
        let walk = ignore::WalkBuilder::new(root)
            .standard_filters(false)
            .max_depth(deep)
            .filter_entry(move |e| {
                whole
                    || !matches!(
                        e.file_name().to_str(),
                        Some(".git" | "node_modules" | "target" | ".venv" | "venv")
                    )
            })
            .build();
        for e in walk.flatten().filter(|e| e.depth() > 0) {
            let name = e.file_name().to_string_lossy();
            // It can be a link too, for example to the one of the main working copy.
            let at = real(e.path());
            // A link to a folder would close all of it, and the Mac does not do that either.
            let folder = e.path_is_symlink() && at.is_dir();
            if name.starts_with(".env") && !folder && !crate::redact::is_example(&name) {
                hide(&mut a, &at);
            }
        }
    }
    if !l.network {
        a.push("--unshare-net".into());
    }
    a.push("--".into());
    a
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::net::{UnixListener, UnixStream};
    use std::time::Duration;

    #[test]
    fn our_own_keys_are_closed_in_any_folder() {
        let home = Home(std::env::temp_dir().join(format!("td-own-{}", std::process::id())));
        for name in ["keys.toml", "mcp-tokens.json", "chatgpt.json"] {
            home.write_private(name, "needle").unwrap();
            assert!(crate::redact::is_secret_file(&home.path(name)), "{name}");
            if available() {
                let mut limits = Limits::project(&std::env::temp_dir(), false, false);
                limits.hide.extend(own_secrets(&home));
                let argv = ["cat".to_string(), home.path(name).to_string_lossy().into_owned()];
                let o = wrap(&argv, &limits).unwrap().output().unwrap();
                assert!(!String::from_utf8_lossy(&o.stdout).contains("needle"), "{name}");
            }
        }
        let limits = Limits::project(&std::env::temp_dir(), false, false);
        assert!(own_secrets(&Home::default_path()).iter().all(|p| limits.hide.contains(p)));
        std::fs::remove_dir_all(&home.0).unwrap();
    }

    #[test]
    fn skills_can_run_their_programs_and_the_rest_of_our_folder_is_closed() {
        let dir = std::env::temp_dir().join(format!("td-open-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let dir = dir.canonicalize().unwrap();
        let home = Home(dir.join("own"));
        let deep = "own/skills/a/1/2/3/4/5/6/.env.local";
        let chat = "own/skills/a/.brain/sessions/x";
        let npx = "own/apps/hyperframes/npx";
        let server = "own/apps/blender/uv/x";
        for f in [
            npx,
            server,
            "own/skills/a/run.sh",
            "own/keys.toml",
            "own/skills/a/.env",
            deep,
            chat,
            "other/key",
        ] {
            std::fs::create_dir_all(dir.join(f).parent().unwrap()).unwrap();
            std::fs::write(dir.join(f), "echo needle").unwrap();
        }
        // A link in the skills folder leads nowhere new.
        std::os::unix::fs::symlink(dir.join("own/keys.toml"), dir.join("own/skills/a/link")).unwrap();
        // The project can be a skill itself.
        let limits = Limits {
            open: opened(&home),
            hide: vec![dir.join("own/skills/a/.brain/sessions")],
            ..Default::default()
        };
        assert_eq!(limits.open, [dir.join("own/skills"), dir.join("own/apps/hyperframes")]);
        let secret = [home.0.clone()];
        if available() {
            let run = |f: &str| {
                let argv = ["sh".to_string(), dir.join(f).to_string_lossy().into_owned()];
                let o = wrap_with(&argv, &limits, &secret).unwrap().output().unwrap();
                String::from_utf8_lossy(&o.stdout).contains("needle")
            };
            assert!(run("own/skills/a/run.sh") && run(npx));
            for f in ["own/keys.toml", server, "own/skills/a/link", "own/skills/a/.env", deep, chat] {
                assert!(!run(f), "{f}");
            }
            for f in ["own/skills/a/new", npx] {
                let argv = ["touch".to_string(), dir.join(f).to_string_lossy().into_owned()];
                assert!(!wrap_with(&argv, &limits, &secret).unwrap().output().unwrap().status.success());
            }
        }
        // The same on Linux, where the last mount counts, as far as it can be seen on any computer.
        let args = linux_args(&limits, &secret);
        let at = |how: &str, f: &str| {
            let f = dir.join(f).to_string_lossy().into_owned();
            args.windows(2).position(|w| w[0] == how && w[1] == f)
        };
        let open = at("--ro-bind", "own/skills").unwrap();
        assert!(at("--tmpfs", "own").unwrap() < open);
        assert!(at("--tmpfs", "own/skills/a/.brain/sessions").unwrap() > open);
        for f in ["own/skills/a/.env", deep] {
            assert!(at("/dev/null", f).unwrap() > open, "{f}");
        }

        // A link to somewhere else, to the folder with the keys, or to another part of it opens nothing.
        for to in ["other", "own", "own/more"] {
            let _ = std::fs::remove_dir_all(dir.join("own/skills"));
            let _ = std::fs::remove_file(dir.join("own/skills"));
            std::fs::create_dir_all(dir.join(to)).unwrap();
            std::os::unix::fs::symlink(dir.join(to), dir.join("own/skills")).unwrap();
            assert_eq!(opened(&home), [dir.join("own/apps/hyperframes")], "{to}");
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn programs_of_connections_cannot_be_changed_from_inside() {
        let root = std::env::temp_dir();
        let limits = Limits::project(&root, false, false);
        let home = Home::default_path();
        assert!(limits.protect.contains(&home.path(crate::apps::FOLDER)));
        // Also when the whole settings folder is in a place that commands may write.
        let d = root.join(format!("td-protect-{}", std::process::id()));
        let uv = d.join("own").join(crate::apps::FOLDER).join("blender/uv");
        std::fs::create_dir_all(&uv).unwrap();
        if available() {
            let folder = d.join("own").join(crate::apps::FOLDER);
            let limits = Limits { write: vec![d.clone()], protect: vec![folder], ..Default::default() };
            let argv = ["touch".to_string(), uv.join("x").to_string_lossy().into_owned()];
            assert!(!wrap(&argv, &limits).unwrap().output().unwrap().status.success());
        }
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn bubblewrap_is_found_on_nixos_too() {
        let top = std::env::temp_dir().join(format!("td-bwrap-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&top);
        let file = |p: &str| {
            std::fs::create_dir_all(top.join(p).parent().unwrap()).unwrap();
            std::fs::write(top.join(p), "").unwrap();
        };
        // Places that people and projects fill do not count.
        file("home/me/.nix-profile/bin/bwrap");
        file("project/bin/bwrap");
        assert_eq!(bwrap(&top), None);
        file("nix/store/1-bubblewrap/bin/bwrap");
        for (to, at) in [
            ("../nix/store/2-system", "run/current-system"),
            ("../../1-bubblewrap/bin", "nix/store/2-system/sw/bin"),
        ] {
            std::fs::create_dir_all(top.join(at).parent().unwrap()).unwrap();
            std::os::unix::fs::symlink(to, top.join(at)).unwrap();
        }
        assert_eq!(bwrap(&top), Some(top.join("run/current-system/sw/bin/bwrap")));
        file("usr/bin/bwrap");
        assert_eq!(bwrap(&top), Some(top.join("usr/bin/bwrap")));
        std::fs::remove_dir_all(&top).unwrap();
    }

    #[test]
    fn says_how_to_get_a_sandbox() {
        let top = std::env::temp_dir().join(format!("td-advice-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&top);
        let file = |p: &str, text: &str| {
            std::fs::create_dir_all(top.join(p).parent().unwrap()).unwrap();
            std::fs::write(top.join(p), text).unwrap();
        };
        let says = |words: &str| {
            let a = advice_for(&top, true);
            assert!(a.contains(words), "{words}: {a}");
        };
        assert!(advice_for(&top, false).contains("a terminal of your own"));
        std::fs::create_dir_all(&top).unwrap();
        says("Install the package `bubblewrap`");
        file("usr/bin/apt-get", "");
        says("sudo apt install bubblewrap");
        file("usr/bin/bwrap", "");
        says("something does not let it");
        let rule = "proc/sys/kernel/apparmor_restrict_unprivileged_userns";
        file(rule, "1\n");
        says("Two commands allow it");
        // A container shows the rule of the computer around it, and nothing installed inside helps.
        file(".dockerenv", "");
        says("looks like a container");
        std::fs::remove_file(top.join(".dockerenv")).unwrap();
        file(rule, "0\n");
        says("something does not let it");
        std::fs::remove_dir_all(&top).unwrap();
        // The page is there, and its address with the signs around it fits into one line of 78.
        assert!(include_str!("../../../docs/linux.md").contains("sudo apparmor_parser -r"));
        let longest = |a: String| a.split(' ').map(str::len).max().unwrap();
        assert!(longest(advice_for(Path::new("/nowhere"), true)) <= 78);
    }

    #[test]
    fn private_places_are_closed_where_links_lead() {
        let home = std::env::temp_dir().join(format!("td-private-{}", std::process::id()));
        for d in ["dot/azure", "dot/plain", ".docker/cli-plugins", ".config", ".gnupg/private-keys-v1.d"] {
            std::fs::create_dir_all(home.join(d)).unwrap();
        }
        let home = home.canonicalize().unwrap();
        let link = |to: &str, at: &str| std::os::unix::fs::symlink(home.join(to), home.join(at)).unwrap();
        for f in ["dot/azure/token", "dot/login", "dot/plain/notes", "dot/key", "dot/program"] {
            std::fs::write(home.join(f), "needle").unwrap();
        }
        link("dot/azure", ".azure");
        link("dot/login", ".docker/config.json");
        link("dot/plain", ".docker/more");
        link("dot/key", ".gnupg/private-keys-v1.d/key");
        link("dot/program", ".docker/cli-plugins/program");
        link("", ".config/gh");
        let closed = secret_folders(&home);
        assert!(closed.contains(&home.join("dot/azure")) && closed.contains(&home.join("dot/login")));
        assert!(closed.contains(&home.join("dot/key")) && !closed.contains(&home.join("dot/program")));
        // Neither a whole folder behind a link in there, nor the home folder.
        assert!(!closed.iter().any(|p| home.join("dot/plain").starts_with(p)), "{closed:?}");
        if available() {
            let mut limits = Limits::project(&home.join("dot"), false, false);
            // As links, which is how some of them come.
            limits.hide.extend([home.join(".azure"), home.join(".docker/config.json")]);
            for (f, open) in [("dot/azure/token", false), ("dot/login", false), ("dot/plain/notes", true)] {
                let argv = ["cat".to_string(), home.join(f).to_string_lossy().into_owned()];
                let o = wrap(&argv, &limits).unwrap().output().unwrap();
                assert_eq!(String::from_utf8_lossy(&o.stdout).contains("needle"), open, "{f} {o:?}");
            }
        }
        std::fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn a_closed_place_stays_closed_when_folders_are_renamed() {
        let root = std::env::temp_dir().join(format!("td-renamed-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("cloud/azure")).unwrap();
        std::fs::write(root.join("cloud/azure/token"), "needle").unwrap();
        if available() {
            let mut limits = Limits::project(&root, false, false);
            limits.hide.push(root.join("cloud/azure"));
            let run = |line: &str| {
                let argv = ["sh", "-c", line].map(String::from);
                let o = wrap(&argv, &limits).unwrap().current_dir(&root).output().unwrap();
                String::from_utf8_lossy(&[o.stdout, o.stderr].concat()).into_owned()
            };
            let text = run("mv cloud other; cat cloud/azure/token other/azure/token");
            assert!(!text.contains("needle"), "{text}");
            // The next command looks for closed places anew.
            let text = run("cat cloud/azure/token other/azure/token");
            assert!(!text.contains("needle") && root.join("cloud").exists(), "{text}");
            // The rest of the project works as before.
            let text = run("mkdir a cloud/b && echo ok > a/f && mv a c && mv c cloud/b/c && cat cloud/b/c/f");
            assert_eq!(text, "ok\n");
        }
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// Else our own tests would make package caches in the home folder of whoever runs them.
    #[test]
    fn the_tests_use_a_made_up_home_folder() {
        let h = user_home();
        assert!(std::env::var_os("HOME").is_none_or(|real| h != Path::new(&real)), "{}", h.display());
        // Whatever a program is started with: in the sandbox, beside it, or as git.
        let passes = |c: &Command| c.get_envs().any(|(k, v)| k == "HOME" && v == Some(h.as_os_str()));
        assert!(wrap(&["true".into()], &Limits::default()).is_none_or(|c| passes(&c)));
        assert!(passes(&crate::git::command(Path::new("/"))));
        let says = |c: Command| {
            let o = crate::shell::run(c, None, Duration::from_secs(10), &Default::default(), &mut |_| {});
            o.unwrap().text
        };
        let mut c = Command::new("sh");
        c.args(["-c", "echo $HOME"]);
        assert_eq!(says(c).trim(), h.to_string_lossy());
        // One that was given another home keeps it.
        let mut c = Command::new("sh");
        c.args(["-c", "echo $HOME"]).env("HOME", "/other");
        assert_eq!(says(c), "/other\n");
    }

    /// Bubblewrap cannot make a mount at the end of a link with a full address, and then no command runs at all.
    #[test]
    fn on_linux_no_mount_lies_behind_a_link() {
        let d = std::env::temp_dir().join(format!("td-mounts-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("dot/touchdown/apps")).unwrap();
        ["dot/touchdown/skills", "dot/cache/box", "app"]
            .iter()
            .for_each(|p| std::fs::create_dir_all(d.join(p)).unwrap());
        let d = d.canonicalize().unwrap();
        std::fs::write(d.join("dot/touchdown/keys.toml"), "").unwrap();
        std::os::unix::fs::symlink(d.join("dot"), d.join(".config")).unwrap();
        let limits = Limits {
            write: vec![d.join("app"), d.join(".config/cache/box")],
            protect: vec![d.join(".config/touchdown/apps")],
            open: vec![d.join(".config/touchdown/skills")],
            hide: vec![d.join(".config/touchdown/keys.toml")],
            ..Default::default()
        };
        let args = linux_args(&limits, &[real(&d.join(".config/touchdown"))]);
        for p in ["cache/box", "touchdown/apps", "touchdown/skills", "touchdown/keys.toml", "touchdown"] {
            let to = d.join("dot").join(p).to_string_lossy().into_owned();
            assert!(args.contains(&to), "{p}: {args:?}");
        }
        assert!(!args.iter().any(|a| a.contains("/.config/")), "{args:?}");
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn on_linux_what_a_protected_link_leads_to_is_closed() {
        let d = std::env::temp_dir().join(format!("td-way-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("app/sub/git")).unwrap();
        std::fs::create_dir_all(d.join("out/git")).unwrap();
        let d = d.canonicalize().unwrap();
        let app = d.join("app");
        for (to, end) in [("sub/git".into(), "app/sub/git"), (d.join("out/git"), "out/git")] {
            std::os::unix::fs::symlink(to, app.join(".git")).unwrap();
            let args = linux_args(
                &Limits {
                    write: vec![app.clone()],
                    protect: vec![app.join(".git"), app.join(".brain")],
                    ..Default::default()
                },
                &[],
            );
            let at = |how: &str, p: &Path| {
                let p = p.to_string_lossy();
                args.windows(3).position(|w| w[0] == how && w[1] == p && w[2] == p)
            };
            // The place itself, because no mount can be made at a link, and after the folder that is around it.
            let closed = at("--ro-bind", &d.join(end)).unwrap();
            assert!(at("--ro-bind", &app.join(".git")).is_none(), "{args:?}");
            if end.starts_with("app") {
                assert!(at("--bind", &app.join("sub")).unwrap() < closed, "{args:?}");
            }
            // Nothing is made for what is not there.
            assert!(!args.iter().any(|a| a.contains(".brain")), "{args:?}");
            std::fs::remove_file(app.join(".git")).unwrap();
        }
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn on_linux_the_env_file_behind_a_link_is_closed() {
        let d = std::env::temp_dir().join(format!("td-env-link-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("copy")).unwrap();
        let d = d.canonicalize().unwrap();
        std::fs::write(d.join("env"), "needle").unwrap();
        std::os::unix::fs::symlink(d.join("env"), d.join("copy/.env")).unwrap();
        std::os::unix::fs::symlink(&d, d.join("copy/.env-all")).unwrap();
        let limits = Limits { write: vec![d.join("copy")], ..Default::default() };
        let args = linux_args(&limits, &[]);
        let named = |p: &Path| args.iter().any(|a| Path::new(a) == p);
        assert!(named(&d.join("env")) && !named(&d.join("copy/.env")), "{args:?}");
        // A link to a folder would close all in it, and one around the project the project.
        std::fs::create_dir_all(d.join("shared")).unwrap();
        std::os::unix::fs::symlink(d.join("shared"), d.join("copy/.env.d")).unwrap();
        assert!(!linux_args(&limits, &[]).iter().any(|a| Path::new(a) == d.join("shared")));
        assert!(!named(&d) && !named(&d.join("copy/.env-all")), "{args:?}");
        if cfg!(target_os = "linux") && available() {
            let argv = ["sh", "-c", "echo works; cat \"$0\"", &d.join("copy/.env").to_string_lossy()]
                .map(String::from);
            let o = wrap(&argv, &limits).unwrap().output().unwrap();
            assert_eq!(String::from_utf8_lossy(&o.stdout), "works\n", "{o:?}");
        }
        std::fs::remove_dir_all(&d).unwrap();
    }

    /// Runs only where such a service is up, or where the test may stand in for one (as root).
    #[test]
    fn container_services_are_out_of_reach() {
        let system = PathBuf::from("/var/run/docker.sock");
        let _own = UnixListener::bind(&system).ok();
        // Not the whole temp folder: other tests delete files there while the sandbox starts.
        let d = std::env::temp_dir().join(format!("td-doors-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        for door in [system, user_home().join(".docker/run/docker.sock")] {
            if !available() || UnixStream::connect(&door).is_err() {
                eprintln!("nothing answers at {}", door.display());
                continue;
            }
            let py = "import socket, sys; socket.socket(socket.AF_UNIX).connect(sys.argv[1])";
            let argv = ["python3", "-c", py, &door.to_string_lossy()].map(String::from);
            for network in [false, true] {
                let limits = Limits::project(&d, network, true);
                let o = wrap(&argv, &limits).unwrap().output().unwrap();
                let text = String::from_utf8_lossy(&[o.stdout, o.stderr].concat()).into_owned();
                let refused = ["refused", "not permitted", "No such file"].iter().any(|r| text.contains(r));
                assert!(!o.status.success() && refused, "{text:?}");
            }
            eprintln!("{} was there and stayed out of reach", door.display());
        }
        std::fs::remove_dir_all(&d).unwrap();
    }
}
