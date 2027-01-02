//! Tells the user's browsers where Touchdown is, and takes that back.
//!
//! The browser starts a copy of this program in our own folder. Commands cannot write there, and an update
//! through npm or Homebrew does not move it away.

use super::door::{FOLDER, folder};
use crate::caches::show;
use crate::config::{Home, private_folder, user_home};
use crate::{Question, Result};
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::OnceLock;

/// The extension in the store. Its public key is in the manifest, so an unpacked copy has the same id.
pub const EXTENSION: &str = "olcmeoanlibmjnilpdomjecancdohnkj";
pub const STORE: &str = "https://chromewebstore.google.com/detail/olcmeoanlibmjnilpdomjecancdohnkj";
const HOST: &str = "com.deepvariance.touchdown";

const NO_BROWSER: &str =
    "No Chrome, Edge, Brave or Chromium was found. Open the browser once, then try again.";

/// Name, and the folder with the user's data on macOS and Linux.
const BROWSERS: &[(&str, &str, &str)] = &[
    ("Chrome", "Library/Application Support/Google/Chrome", ".config/google-chrome"),
    ("Edge", "Library/Application Support/Microsoft Edge", ".config/microsoft-edge"),
    (
        "Brave",
        "Library/Application Support/BraveSoftware/Brave-Browser",
        ".config/BraveSoftware/Brave-Browser",
    ),
    ("Chromium", "Library/Application Support/Chromium", ".config/chromium"),
];

/// What the browser hands to the program that it starts.
pub fn origin() -> String {
    format!("chrome-extension://{EXTENSION}/")
}

fn places() -> Vec<(&'static str, PathBuf)> {
    let of = |b: &(&'static str, &str, &str)| {
        (b.0, user_home().join(if cfg!(target_os = "macos") { b.1 } else { b.2 }))
    };
    BROWSERS.iter().map(of).collect()
}

fn manifest(data: &Path) -> PathBuf {
    data.join("NativeMessagingHosts").join(format!("{HOST}.json"))
}

fn copy_of(home: &Home) -> PathBuf {
    let dir = std::path::absolute(folder(home)).unwrap_or_else(|_| folder(home));
    dir.join("touchdown")
}

fn content(home: &Home) -> Value {
    json!({"name": HOST, "description": "Touchdown, a coding agent",
        "path": copy_of(home), "type": "stdio", "allowed_origins": [origin()]})
}

/// The settings that a copy of ours belongs to, if this program is one.
pub fn home_of_copy() -> Option<Home> {
    let dir = std::env::current_exe().ok()?.parent()?.to_path_buf();
    (dir.file_name()? == FOLDER).then(|| Home(dir.parent().expect("it is a folder in there").into()))
}

/// Where the user's shell finds programs. A browser that was started with a click does not know it.
pub fn path_of_shell(home: &Home) -> Option<String> {
    fs::read_to_string(folder(home).join("path")).ok().filter(|p| !p.is_empty())
}

fn keep_path(home: &Home) {
    if let Ok(p) = std::env::var("PATH")
        && path_of_shell(home).as_ref() != Some(&p)
    {
        let _ = home.write_private(&format!("{FOLDER}/path"), &p);
    }
}

/// Whether this note is about us: it names our copy.
fn ours(file: &Path, home: &Home) -> bool {
    let v: Option<Value> = fs::read(file).ok().and_then(|b| serde_json::from_slice(&b).ok());
    v.is_some_and(|v| v["path"].as_str().map(Path::new) == Some(&copy_of(home)))
}

/// The question before anything is set up. Asked in a terminal, so that no command can answer it.
pub fn offer(home: &Home) -> Result<Question> {
    let here = found();
    if here.is_empty() {
        return Err(NO_BROWSER.into());
    }
    Ok(Question {
        title: format!("Connect Touchdown with {}?", list(&here)),
        detail: format!(
            "This lets Touchdown's extension start Touchdown on this computer.\nIt puts a copy of this program into {} and one small file into the folder of each browser. Nothing else changes, and `touchdown chrome remove` takes all of it away.\nWebsites that the agent opens go to the model that you choose.",
            show(&folder(home))
        ),
        reason: "The extension asks you by itself before the agent may use websites.".into(),
        can_always: false,
        from: None,
    })
}

/// What is left to do in the browser.
pub fn next_steps() -> String {
    format!(
        "Now add the extension: {STORE}\nThen click its icon in the browser. To use the browser from a terminal as well, turn on \"Terminal may use this browser\" in its settings and type /chrome."
    )
}

pub fn farewell(home: &Home) -> Question {
    Question {
        title: "Remove the connection with your browser?".into(),
        detail: format!(
            "This deletes the copy of Touchdown, its key, the list of what it did in the browser and the conversations of the side panel without a project, all in {}, and the small file in the folder of each browser.",
            show(&folder(home))
        ),
        reason: "Conversations in your projects stay, and so do the keys of your model providers. The extension itself is removed in the browser.".into(),
        can_always: false,
        from: None,
    }
}

fn list(names: &[&str]) -> String {
    match names {
        [a, b] => format!("{a} and {b}"),
        [first @ .., last] if !first.is_empty() => format!("{} and {last}", first.join(", ")),
        _ => names.concat(),
    }
}

/// `install` and `remove` in words.
pub fn install_and_say(home: &Home) -> Result<String> {
    let program = std::env::current_exe().map_err(|e| format!("could not find this program: {e}"))?;
    Ok(format!("{} can start Touchdown now.\n{}", list(&install(home, &program)?), next_steps()))
}

pub fn remove_and_say(home: &Home) -> Result<String> {
    remove(home)?;
    let mut keys = home.saved_keys();
    keys.extend(home.path("chatgpt.json").exists().then(|| "chatgpt".into()));
    let keys: Vec<String> = keys.iter().map(|k| format!("`touchdown logout {k}`")).collect();
    let keys: Vec<&str> = keys.iter().map(String::as_str).collect();
    let stays = match keys[..] {
        [] => String::new(),
        _ => {
            format!("\nThe terminal still has your model providers. To remove them too, run {}.", list(&keys))
        }
    };
    Ok(format!(
        "The connection is removed. Remove the extension in your browser too: right-click its icon and choose \"Remove from Chrome\".{stays}"
    ))
}

/// The browsers on this computer. One that never ran has no folder.
pub fn found() -> Vec<&'static str> {
    places().into_iter().filter(|p| p.1.is_dir()).map(|p| p.0).collect()
}

pub fn is_set_up(home: &Home) -> bool {
    copy_of(home).is_file()
}

/// Where npm keeps what is installed for everybody: under these folders, and in the home folder under those of
/// the programs that manage versions of Node. `*` is one folder of any name.
const NPM: &[&str] = &["/usr", "/usr/local", "/opt/homebrew", "/home/linuxbrew/.linuxbrew"];
const NPM_AT_HOME: &[&str] = &[
    ".local",
    ".npm-global",
    ".nvm/versions/node/*",
    ".volta/tools/image/packages/@deepvariance/touchdown",
    ".asdf/installs/nodejs/*",
    ".local/share/mise/installs/node/*",
    ".local/share/fnm/node-versions/*/installation",
    "Library/Application Support/fnm/node-versions/*/installation",
];
const BREW: &[&str] = &["/opt/homebrew", "/usr/local", "/home/linuxbrew/.linuxbrew"];

fn is_like(dir: &Path, like: &Path) -> bool {
    let (d, l) = (dir.components(), like.components());
    d.clone().count() == l.clone().count() && d.zip(l).all(|(d, l)| l.as_os_str() == "*" || d == l)
}

/// Where the next version of this program will be, if npm, Homebrew, Cargo or our install script put it there.
/// Nowhere else: the browser's copy starts it outside the sandbox, so no command may be able to write there,
/// as it can in a project or in npm's cache. A project can have folders with the same names, so the whole way
/// counts.
fn installed_at(program: &Path) -> Option<PathBuf> {
    let at = program.to_str()?;
    if program.components().any(|c| c.as_os_str() == "..") {
        return None;
    }
    // Homebrew has a folder for each version, and one name that always leads to the newest.
    if let Some((prefix, _)) = at.split_once("/Cellar/touchdown/") {
        return BREW.contains(&prefix).then(|| PathBuf::from(prefix).join("opt/touchdown/bin/touchdown"));
    }
    let npm = at.split_once("/lib/node_modules/@deepvariance/").is_some_and(|(prefix, _)| {
        let prefix = Path::new(prefix);
        NPM.iter().any(|p| prefix == Path::new(p))
            || NPM_AT_HOME.iter().any(|p| is_like(prefix, &user_home().join(p)))
    });
    let brew = BREW.iter().any(|p| program == Path::new(p).join("opt/touchdown/bin/touchdown"));
    let ours = [user_home().join(".local/bin"), user_home().join(".cargo/bin")];
    let all = ["/usr/local/bin", "/opt/homebrew/bin", "/home/linuxbrew/.linuxbrew/bin"].map(PathBuf::from);
    let dir = program.parent()?;
    (npm || brew || ours.iter().chain(&all).any(|d| d == dir)).then(|| program.into())
}

/// The very file, and that nobody wrote to it since.
#[derive(Clone, Debug, PartialEq)]
struct Print(u64, u64, u64, i64, i64);

impl Print {
    fn of(m: &fs::Metadata) -> Print {
        use std::os::unix::fs::MetadataExt;
        Print(m.dev(), m.ino(), m.len(), m.ctime(), m.ctime_nsec())
    }
}

/// The file that this program was started from.
static STARTED: OnceLock<Option<Print>> = OnceLock::new();

/// Called first of all. A command could put another file in the place of this program while it runs, and that
/// one must never become the browser's.
pub fn note_program() {
    STARTED.get_or_init(|| {
        let m = std::env::current_exe().and_then(fs::metadata);
        m.ok().map(|m| Print::of(&m))
    });
}

fn keep_place(home: &Home, program: &Path) {
    let file = folder(home).join("program");
    // A program that was started through a link, like that of npm, may only know the link.
    let real = program.canonicalize().ok();
    let place = installed_at(program).or_else(|| installed_at(&real?));
    match place.and_then(|p| p.to_str().map(String::from)) {
        Some(p) if fs::read_to_string(&file).ok().as_ref() == Some(&p) => {}
        Some(p) => drop(home.write_private(&format!("{FOLDER}/program"), &p)),
        None => drop(fs::remove_file(file)),
    }
}

/// For the program that the browser started: takes over a newer Touchdown that was installed meanwhile, for
/// people who never open a terminal. It counts from the next start on. Returns the new version.
pub fn follow(home: &Home) -> Option<String> {
    let at = PathBuf::from(fs::read_to_string(folder(home).join("program")).ok()?);
    // A link could lead out of there.
    let real = at.canonicalize().ok()?;
    installed_at(&at).and(installed_at(&real))?;
    let mut f = fs::File::open(&real).ok()?;
    let print = Print::of(&f.metadata().ok()?);
    let o = Command::new(&real).arg("--version").stdin(Stdio::null()).output().ok()?;
    let said = String::from_utf8(o.stdout).ok()?;
    let version = said.trim().strip_prefix("touchdown ")?;
    let has = fs::read_to_string(folder(home).join("version")).ok()?;
    if number(version)? <= number(&has)? {
        return None;
    }
    // What was asked for its version is what is copied.
    (fs::metadata(&real).ok().map(|m| Print::of(&m)) == Some(print)).then_some(())?;
    put(home, &mut f, version).ok()?;
    Some(version.into())
}

fn put_copy(home: &Home, program: &Path) -> Result<()> {
    let print =
        STARTED.get().map(|p| p.clone().ok_or("This program was not found at its start.")).transpose()?;
    put_if(home, program, print.as_ref())
}

/// `print`: of the program that runs.
fn put_if(home: &Home, program: &Path, print: Option<&Print>) -> Result<()> {
    let bad = |e: std::io::Error| format!("could not read {}: {e}", program.display());
    let mut f = fs::File::open(program).map_err(bad)?;
    if print.is_some_and(|p| *p != Print::of(&f.metadata().unwrap())) {
        return Err(format!(
            "{} was replaced since this Touchdown was started. Start it again, then try once more.",
            program.display()
        ));
    }
    put(home, &mut f, env!("CARGO_PKG_VERSION"))
}

/// Written all at once: the browser may start it at this very moment.
fn put(home: &Home, program: &mut fs::File, version: &str) -> Result<()> {
    let to = copy_of(home);
    private_folder(&folder(home)).map_err(|e| format!("could not create {}: {e}", folder(home).display()))?;
    let new = to.with_extension(format!("{}.new", std::process::id()));
    let mut run = || -> std::io::Result<()> {
        let _ = fs::remove_file(&new);
        let mut o = fs::OpenOptions::new();
        std::os::unix::fs::OpenOptionsExt::mode(o.write(true).create_new(true), 0o700);
        let mut out = o.open(&new)?;
        std::io::copy(program, &mut out)?;
        drop(out);
        fs::rename(&new, &to)
    };
    run().map_err(|e| {
        let _ = fs::remove_file(&new);
        format!("could not copy Touchdown to {}: {e}", to.display())
    })?;
    home.write_private(&format!("{FOLDER}/version"), version)
}

/// Whether the browser's copy is newer than this program, so that a new start is the new version.
pub fn has_newer(home: &Home) -> bool {
    let has = fs::read_to_string(folder(home).join("version")).ok();
    has.and_then(|v| number(&v)) > number(env!("CARGO_PKG_VERSION"))
}

/// Whether this folder belongs to a project with git, or to the one where we are now.
fn in_project(at: &Path) -> bool {
    let home = user_home().canonicalize().unwrap_or_else(|_| user_home());
    let here = std::env::current_dir().ok().and_then(|d| crate::config::project_root(&d).ok());
    at.ancestors().take_while(|a| *a != home).any(|a| a.join(".git").exists())
        || here.is_some_and(|r| !home.starts_with(&r) && at.starts_with(r))
}

/// Connects every browser that is here. Returns their names. `program` is this program.
pub fn install(home: &Home, program: &Path) -> Result<Vec<&'static str>> {
    // The browser starts it outside the sandbox, so nothing that commands can write may be in its place.
    let real = |p: &Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
    home.create()?;
    let at = real(&home.0);
    if [real(Path::new("/tmp")), real(&std::env::temp_dir())].iter().any(|t| at.starts_with(t)) {
        return Err(format!(
            "Your settings are in a temporary folder ({}), where commands can write. The browser needs a safe place, so this does not work here.",
            home.0.display()
        ));
    }
    // The usual place is closed to commands wherever it is.
    let usual = at == real(&user_home().join(".config/touchdown"));
    if !usual && in_project(&at) {
        return Err(format!(
            "Your settings are inside a project ({}), where commands can write. The browser needs a safe place, so this does not work here.",
            home.0.display()
        ));
    }
    let here: Vec<_> = places().into_iter().filter(|p| p.1.is_dir()).collect();
    if here.is_empty() {
        return Err(NO_BROWSER.into());
    }
    put_copy(home, program)?;
    keep_place(home, program);
    keep_path(home);
    let text = serde_json::to_string_pretty(&content(home)).expect("plain JSON") + "\n";
    for (name, data) in &here {
        let file = manifest(data);
        let write = || -> std::io::Result<()> {
            fs::create_dir_all(file.parent().expect("it has a folder"))?;
            let new = file.with_extension("touchdown-new");
            fs::write(&new, &text)?;
            fs::rename(&new, &file)
        };
        write().map_err(|e| format!("could not tell {name} about Touchdown ({}): {e}", file.display()))?;
    }
    Ok(here.into_iter().map(|p| p.0).collect())
}

fn number(v: &str) -> Option<(u64, u64, u64)> {
    let mut p = v.trim().split('.').map(|n| n.parse().ok());
    Some((p.next()??, p.next()??, p.next()??))
}

/// Puts this program in place of the copy, unless the copy is newer, and the notes right.
pub fn renew(home: &Home, program: &Path) -> Result<()> {
    let has = version(home).and_then(|v| number(&v));
    if program != copy_of(home) && has <= number(env!("CARGO_PKG_VERSION")) {
        install(home, program)?;
    }
    Ok(())
}

/// At every start: a newer Touchdown takes the place of the copy, and a note that somebody changed is put
/// right. Returns what the user should know.
pub fn refresh(home: &Home, program: &Path) -> Vec<String> {
    if !is_set_up(home) || program == copy_of(home) {
        return vec![];
    }
    let mut told = vec![];
    keep_place(home, program);
    keep_path(home);
    let has = version(home).and_then(|v| number(&v));
    if has < number(env!("CARGO_PKG_VERSION"))
        && let Err(e) = put_copy(home, program)
    {
        told.push(e);
    }
    told.extend(problems(home));
    told
}

/// The version of the copy that the browser starts.
pub fn version(home: &Home) -> Option<String> {
    fs::read_to_string(folder(home).join("version")).ok()
}

/// Notes in the browsers' folders that somebody changed.
pub fn problems(home: &Home) -> Vec<String> {
    let mut told = vec![];
    for (name, data) in places() {
        let file = manifest(&data);
        let Ok(b) = fs::read(&file) else { continue };
        if serde_json::from_slice::<Value>(&b).ok().as_ref() != Some(&content(home)) {
            told.push(format!(
                "The note that tells {name} where Touchdown is was changed ({}). If that was not you, run `touchdown chrome` to put it right.",
                file.display()
            ));
        }
    }
    told
}

/// Takes everything away that belongs to the browser: the notes, the copy, the key, what was said in the
/// panel. Returns the names of the browsers that knew us.
pub fn remove(home: &Home) -> Result<Vec<&'static str>> {
    let mut names = vec![];
    for (name, data) in places() {
        let file = manifest(&data);
        if ours(&file, home) {
            fs::remove_file(&file).map_err(|e| format!("could not delete {}: {e}", file.display()))?;
            // Only if nobody else uses it.
            let _ = fs::remove_dir(file.parent().expect("it has a folder"));
            names.push(name);
        }
    }
    let dir = folder(home);
    match fs::symlink_metadata(&dir) {
        Ok(m) if m.is_dir() => {
            fs::remove_dir_all(&dir).map_err(|e| format!("could not delete {}: {e}", dir.display()))?
        }
        Ok(_) => return Err(format!("{} is not a folder of ours, so it stays.", dir.display())),
        Err(_) => {}
    }
    let _ = fs::remove_file(home.path("chrome.lock"));
    Ok(names)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_places_of_installers_are_followed() {
        let at = |p: &str| installed_at(Path::new(p)).map(|p| p.display().to_string());
        let same = |p: &str| assert_eq!(at(p).as_deref(), Some(p));
        same("/opt/homebrew/lib/node_modules/@deepvariance/touchdown/bin/touchdown");
        same("/usr/local/bin/touchdown");
        for brew in ["/opt/homebrew", "/home/linuxbrew/.linuxbrew"] {
            let new = at(&format!("{brew}/Cellar/touchdown/0.16.0/bin/touchdown"));
            assert_eq!(new, Some(format!("{brew}/opt/touchdown/bin/touchdown")));
        }
        let home = |p: &str| user_home().join(p).display().to_string();
        let npm = "lib/node_modules/@deepvariance/touchdown/bin/touchdown";
        same(&home(&format!(".nvm/versions/node/v22.1.0/{npm}")));
        same(&home(".local/bin/touchdown"));
        same("/opt/homebrew/opt/touchdown/bin/touchdown");
        for p in [
            format!("shop/{npm}"),
            format!("shop/.nvm/versions/node/v22.1.0/{npm}"),
            format!(".nvm/versions/node/v22.1.0/x/{npm}"),
            format!(".nvm/versions/node/../../../shop/{npm}"),
            "shop/Cellar/touchdown/9.0.0/bin/touchdown".into(),
            "shop/.cargo/bin/touchdown".into(),
        ] {
            assert_eq!(at(&home(&p)), None, "{p}");
        }
        for p in [
            "/Users/a/.npm/_npx/1/lib/node_modules/@deepvariance/touchdown/bin/touchdown",
            "/Users/a/shop/node_modules/@deepvariance/touchdown/bin/touchdown",
            "/Users/a/touchdown/target/release/touchdown",
            "/tmp/touchdown",
        ] {
            assert_eq!(at(p), None, "{p}");
        }
    }

    /// One test, because all of it is about the same made-up home.
    #[test]
    fn comes_and_goes_without_a_trace() {
        let top = user_home().join("setup-test");
        let _ = fs::remove_dir_all(&top);
        let home = Home(top.join("own"));
        let program = top.join("program");
        home.create().unwrap();
        fs::write(&program, "one").unwrap();
        for (_, p) in places() {
            let _ = fs::remove_dir_all(p);
        }
        assert!(install(&home, &program).unwrap_err().contains("was found"));
        assert!(!is_set_up(&home), "nothing is left after an error");
        let all = places();
        fs::create_dir_all(&all[0].1).unwrap();
        fs::create_dir_all(all[2].1.join("NativeMessagingHosts")).unwrap();
        let other = all[2].1.join("NativeMessagingHosts/other.json");
        fs::write(&other, "{}").unwrap();

        assert_eq!(install(&home, &program).unwrap(), ["Chrome", "Brave"]);
        assert_eq!(found(), ["Chrome", "Brave"]);
        let v: Value = serde_json::from_slice(&fs::read(manifest(&all[0].1)).unwrap()).unwrap();
        assert_eq!(v["allowed_origins"], json!(["chrome-extension://olcmeoanlibmjnilpdomjecancdohnkj/"]));
        assert_eq!(fs::read_to_string(v["path"].as_str().unwrap()).unwrap(), "one");
        assert!(refresh(&home, &program).is_empty());

        // The same version stays, an older one is replaced.
        fs::write(&program, "two").unwrap();
        refresh(&home, &program);
        assert_eq!(fs::read_to_string(copy_of(&home)).unwrap(), "one");
        home.write_private("chrome/version", "0.0.9").unwrap();
        refresh(&home, &program);
        assert_eq!(fs::read_to_string(copy_of(&home)).unwrap(), "two");

        // Asked for by the user, the same version comes in again, but never an older one.
        fs::write(&program, "three").unwrap();
        renew(&home, &program).unwrap();
        assert_eq!(fs::read_to_string(copy_of(&home)).unwrap(), "three");
        home.write_private("chrome/version", "99.0.0").unwrap();
        fs::write(&program, "four").unwrap();
        renew(&home, &program).unwrap();
        assert_eq!(fs::read_to_string(copy_of(&home)).unwrap(), "three");

        // Installed in a usual place, the browser's program finds a newer one by itself.
        let bin = user_home().join(".local/bin");
        fs::create_dir_all(&bin).unwrap();
        let there = bin.join("touchdown");
        let release = |v: &str| {
            fs::write(&there, format!("#!/bin/sh\necho touchdown {v}\n")).unwrap();
            fs::set_permissions(&there, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        };
        assert_eq!(follow(&home), None, "it was started from another place");
        release("100.0.0");
        refresh(&home, &there);
        assert_eq!(follow(&home).as_deref(), Some("100.0.0"));
        assert!(fs::read_to_string(copy_of(&home)).unwrap().contains("100.0.0"));
        assert_eq!(follow(&home), None, "once is enough");
        // A link to a place where commands can write is not followed.
        fs::remove_file(&there).unwrap();
        fs::write(&program, "#!/bin/sh\necho touchdown 101.0.0\n").unwrap();
        std::os::unix::fs::symlink(&program, &there).unwrap();
        assert_eq!(follow(&home), None);
        fs::remove_file(&there).unwrap();

        // npm puts a link into a folder of its own, and Node versions have one each.
        let npm =
            user_home().join(".nvm/versions/node/v22/lib/node_modules/@deepvariance/touchdown/bin/touchdown");
        fs::create_dir_all(npm.parent().unwrap()).unwrap();
        fs::write(&npm, "").unwrap();
        let link = user_home().join(".nvm/versions/node/v22/bin");
        fs::create_dir_all(&link).unwrap();
        std::os::unix::fs::symlink(&npm, link.join("touchdown")).unwrap();
        keep_place(&home, &link.join("touchdown"));
        let kept = fs::read_to_string(folder(&home).join("program")).unwrap();
        assert_eq!(kept, npm.canonicalize().unwrap().to_str().unwrap());
        fs::remove_dir_all(user_home().join(".nvm")).unwrap();

        // A note that leads somewhere else is named, and it is not ours to delete.
        let mut bad = v.clone();
        bad["path"] = "/somewhere/else".into();
        fs::write(manifest(&all[2].1), bad.to_string()).unwrap();
        assert!(refresh(&home, &program)[0].contains("tells Brave"));
        assert_eq!(remove(&home).unwrap(), ["Chrome"]);
        assert!(manifest(&all[2].1).exists() && other.exists());
        assert!(!folder(&home).exists() && !all[0].1.join("NativeMessagingHosts").exists());
        assert_eq!(fs::read_dir(&home.0).unwrap().count(), 0, "nothing is left in our folder");
        assert!(refresh(&home, &program).is_empty() && remove(&home).unwrap().is_empty());

        // Keys are for the terminal too, so they stay, and the user hears how to remove them.
        assert!(!remove_and_say(&home).unwrap().contains("logout"));
        home.write_private("keys.toml", "openai = \"made-up\"\n").unwrap();
        home.write_private("chatgpt.json", "{}").unwrap();
        let said = remove_and_say(&home).unwrap();
        assert!(said.ends_with("run `touchdown logout openai` and `touchdown logout chatgpt`."), "{said}");

        // A project's own commands can write in it.
        fs::create_dir_all(top.join("shop/.git")).unwrap();
        let inside = Home(top.join("shop/own"));
        assert!(install(&inside, &program).unwrap_err().contains("inside a project"));
        assert!(!is_set_up(&inside));

        // Another file in the place of the program that runs is not taken.
        let print = Print::of(&fs::metadata(&program).unwrap());
        put_if(&home, &program, Some(&print)).unwrap();
        let was = fs::read(copy_of(&home)).unwrap();
        fs::write(top.join("new"), "evil").unwrap();
        fs::rename(top.join("new"), &program).unwrap();
        assert!(put_if(&home, &program, Some(&print)).unwrap_err().contains("was replaced"));
        assert_eq!(fs::read(copy_of(&home)).unwrap(), was);

        let temp = Home(std::env::temp_dir().join(format!("td-setup-{}", std::process::id())));
        assert!(install(&temp, &program).unwrap_err().contains("temporary"));
        fs::remove_dir_all(&temp.0).unwrap();
        fs::remove_dir_all(&top).unwrap();
        for (_, p) in places() {
            let _ = fs::remove_dir_all(p);
        }
    }
}
