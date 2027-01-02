//! `touchdown run` and `parallel` when somebody ends them.
#![cfg(unix)]

#[path = "../../core/tests/common/host.rs"]
mod host;

use host::there;
use serde_json::json;
use std::fs;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use touchdown_models::fake::{Answer, Fake};

struct Bed(PathBuf, Fake);

impl Bed {
    fn new(name: &str, answers: Vec<Answer>) -> Bed {
        let dir = std::env::temp_dir().join(format!("td-run-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("app")).unwrap();
        let b = Bed(dir.canonicalize().unwrap(), Fake::new(answers));
        fs::write(b.0.join("app/a.txt"), "x").unwrap();
        for args in [&["init", "-q"][..], &["add", "-A"], &["commit", "-q", "-m", "first"]] {
            let o = Command::new("git")
                .args(["-c", "user.name=t", "-c", "user.email=t@localhost"])
                .args(args)
                .current_dir(b.0.join("app"))
                .status();
            assert!(o.unwrap().success());
        }
        b
    }

    fn start(&self, args: &[&str]) -> Command {
        let mut c = Command::new(env!("CARGO_BIN_EXE_touchdown"));
        c.args(args).current_dir(self.0.join("app")).stdin(Stdio::null());
        c.stdout(Stdio::piped()).stderr(Stdio::piped());
        c.env("HOME", &self.0).env("TOUCHDOWN_HOME", self.0.join("home"));
        c.env("TENSORFACTORY_BASE_URL", self.1.provider().base_url);
        c.env("TENSORFACTORY_API_KEY", "tf_test_key_1234567890");
        c
    }

    fn text(&self) -> String {
        fs::read_to_string(self.0.join("app/a.txt")).unwrap()
    }

    /// Runs `touchdown undo`. Returns what it said.
    fn undo(&self) -> String {
        let o = self.start(&["undo"]).output().unwrap();
        String::from_utf8_lossy(&[o.stdout, o.stderr].concat()).into_owned()
    }

    /// Lets it work until the model was asked `n` times and the last answer is being carried out.
    fn at_work(&self, c: &mut Child, n: usize) {
        let end = Instant::now() + Duration::from_secs(20);
        while self.1.chats().len() < n {
            assert!(c.try_wait().unwrap().is_none() && Instant::now() < end, "{:?}", self.1.chats().len());
            std::thread::sleep(Duration::from_millis(20));
        }
        std::thread::sleep(Duration::from_millis(500));
    }
}

impl Drop for Bed {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// Nobody is there to say yes, so without a sandbox no command runs that somebody could end.
fn no_sandbox() -> bool {
    let no = !touchdown_core::sandbox::available();
    if no {
        eprintln!("no sandbox here; skipped");
    }
    no
}

fn edit() -> Answer {
    Answer::call("edit_file", json!({"path": "a.txt", "old": "x", "new": "y"}))
}

/// Writes its file only if nobody stops it.
fn slow() -> Answer {
    Answer::call("shell", json!({"command": "sleep 3; echo late > late.txt"}))
}

#[test]
fn skills_lists_by_default_and_rejects_unknown_commands() {
    let bed = Bed::new("skills-command", vec![]);
    let bare = bed.start(&["skills"]).output().unwrap();
    let list = bed.start(&["skills", "list"]).output().unwrap();
    assert!(bare.status.success() && list.status.success());
    assert!(String::from_utf8_lossy(&bare.stdout).contains("Yours"));
    assert_eq!(bare.stdout, list.stdout);

    let typo = bed.start(&["skills", "ad", "owner/repo"]).output().unwrap();
    assert_eq!(typo.status.code(), Some(1));
    assert!(
        String::from_utf8_lossy(&typo.stderr)
            .contains("`ad` is not a command for skills: list, add or remove.")
    );
}

#[test]
fn asked_to_end_it_cleans_up() {
    if no_sandbox() {
        return;
    }
    let b = Bed::new("term", vec![edit(), slow()]);
    let mut c = b.start(&["run", "fix it"]).spawn().unwrap();
    b.at_work(&mut c, 2);
    unsafe { libc::kill(c.id() as i32, libc::SIGTERM) };
    assert_eq!(c.wait().unwrap().code(), Some(130));
    assert_eq!(b.text(), "y");
    std::thread::sleep(Duration::from_secs(3));
    assert!(!b.0.join("app/late.txt").exists());
    assert!(b.undo().contains("Undid \"fix it\""));
    assert_eq!(b.text(), "x");
}

#[test]
fn parallel_work_that_is_asked_to_end_leaves_no_copies() {
    if no_sandbox() {
        return;
    }
    let slow = || Answer::call("shell", json!({"command": "sleep 20"}));
    let b = Bed::new("copies", vec![slow(), slow()]);
    let mut c = b.start(&["parallel", "one", "two"]).spawn().unwrap();
    b.at_work(&mut c, 2);
    let copies = || fs::read_dir(b.0.join(".cache/touchdown/parallel")).map_or(0, |d| d.count());
    assert_eq!(copies(), 1);
    unsafe { libc::kill(c.id() as i32, libc::SIGTERM) };
    c.wait().unwrap();
    assert_eq!(copies(), 0);
}

#[test]
fn killed_work_can_be_taken_back() {
    if no_sandbox() {
        return;
    }
    for own in [false, true] {
        let more = Answer::call("edit_file", json!({"path": "a.txt", "old": "y", "new": "z"}));
        let b = Bed::new("kill", vec![edit(), slow(), more]);
        let mut c = b.start(&["run", "fix it"]).spawn().unwrap();
        b.at_work(&mut c, 2);
        c.kill().unwrap();
        c.wait().unwrap();
        assert_eq!(b.text(), "y");
        // The command that it had started does not go on without it.
        std::thread::sleep(Duration::from_secs(3));
        assert!(!b.0.join("app/late.txt").exists());
        if own {
            fs::write(b.0.join("app/a.txt"), "y, and mine").unwrap();
            let said = b.undo();
            assert!(said.contains("Nothing was undone") && said.contains("a.txt"), "{said}");
            assert_eq!(b.text(), "y, and mine");
            assert!(b.undo().contains("There is nothing to undo."));
        } else {
            // The next run notes it before it changes anything itself.
            assert!(b.start(&["run", "hello"]).output().unwrap().status.success());
            assert_eq!(b.text(), "z");
            assert!(b.undo().contains("Undid \"hello\""));
            let said = b.undo();
            assert!(said.contains("Undid \"fix it\": a.txt"), "{said}");
            assert_eq!(b.text(), "x");
        }
    }
}

/// Neither needs a sandbox, so this holds on every computer.
#[test]
fn servers_and_hooks_do_not_outlive_a_kill() {
    for kind in ["mcp", "hooks"] {
        let b = Bed::new(kind, vec![Answer::text("hello")]);
        let note = b.0.join("pid.txt");
        // It does not care that nobody listens or talks to it any more.
        let line =
            format!("trap '' HUP; echo $$ > '{0}.new'; mv '{0}.new' '{0}'; exec sleep 60", note.display());
        let set = match kind {
            "mcp" => json!({"mcpServers": {"deaf": {"command": "sh", "args": ["-c", line]}}}),
            _ => json!({"hooks": {"UserPromptSubmit": [{"command": "sh", "args": ["-c", line]}]}}),
        };
        fs::create_dir_all(b.0.join("home")).unwrap();
        fs::write(b.0.join(format!("home/{kind}.json")), set.to_string()).unwrap();
        let mut c = b.start(&["run", "hello"]).spawn().unwrap();
        let end = Instant::now() + Duration::from_secs(20);
        while !note.exists() {
            assert!(c.try_wait().unwrap().is_none() && Instant::now() < end, "{kind}");
            std::thread::sleep(Duration::from_millis(10));
        }
        let pid = fs::read_to_string(&note).unwrap();
        assert!(there(&pid), "{kind}");
        c.kill().unwrap();
        c.wait().unwrap();
        let end = Instant::now() + Duration::from_secs(10);
        while there(&pid) {
            assert!(Instant::now() < end, "{kind}");
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

/// It said "Removed" for any name, also when the key stayed in the file.
#[test]
fn logout_says_only_what_is_true() {
    let b = Bed::new("logout", vec![]);
    let keys = b.0.join("home/keys.toml");
    fs::create_dir_all(b.0.join("home")).unwrap();
    fs::write(&keys, "anthropic = \"made-up-1\"\nopenai = \"made-up-2\"\nMine = \"made-up-3\"\n").unwrap();
    let logout = |name: &str| {
        let mut c = b.start(&["logout", name]);
        c.env_remove("TENSORFACTORY_API_KEY").env_remove("OPENAI_API_KEY");
        let o = c.output().unwrap();
        (o.status.success(), String::from_utf8_lossy(&[o.stdout, o.stderr].concat()).into_owned())
    };
    let (good, said) = logout("opnai");
    assert!(
        !good && said.contains("no saved key for `opnai`") && said.contains("anthropic, openai"),
        "{said}"
    );
    assert!(!said.contains("made-up"), "{said}");
    assert!(logout("OpenAI").1.contains("Removed the openai key"));
    assert!(logout("Mine").0);
    let left = fs::read_to_string(&keys).unwrap();
    assert_eq!(left.trim(), "anthropic = \"made-up-1\"");
    let (good, said) = logout("openai");
    assert!(!good && said.contains("nothing was removed"), "{said}");
    // The one that other programs of TensorFactory use too.
    fs::create_dir_all(b.0.join(".config/tensorfactory")).unwrap();
    fs::write(b.0.join(".config/tensorfactory/api_key"), "made-up-4").unwrap();
    let (good, said) = logout("tensorfactory");
    assert!(!good && said.contains(".config/tensorfactory/api_key is still there"), "{said}");
    // A file that cannot be read is not the same as no key.
    fs::write(&keys, "openai = ").unwrap();
    let (good, said) = logout("openai");
    assert!(!good && said.contains("cannot be read"), "{said}");
}

#[test]
fn doctor_shows_the_check_that_you_set() {
    let b = Bed::new("doctor-check", vec![]);
    let set = b.start(&["check", "npm test"]).output().unwrap();
    assert!(set.status.success(), "{}", String::from_utf8_lossy(&set.stderr));
    let out = b.start(&["doctor"]).output().unwrap();
    let text = String::from_utf8_lossy(&out.stdout);
    let check_line = text.lines().find(|l| l.contains("check command")).unwrap_or("");
    assert!(check_line.contains("✓") && check_line.contains("npm test"), "{text}");

    // Also overrides an auto-detected check command in the project.
    fs::write(b.0.join("app/package.json"), r#"{"scripts":{"test":"vitest"}}"#).unwrap();
    let out = b.start(&["doctor"]).output().unwrap();
    let text = String::from_utf8_lossy(&out.stdout);
    let check_line = text.lines().find(|l| l.contains("check command")).unwrap_or("");
    assert!(check_line.contains("✓") && check_line.contains("npm test"), "{text}");
}

#[test]
fn doctor_leaves_no_brain_in_a_fresh_project() {
    let b = Bed::new("doctor-no-brain", vec![]);
    let _ = b.start(&["doctor"]).output().unwrap();
    assert!(!b.0.join("app/.brain").exists());
}

#[test]
fn doctor_leaves_nothing_in_the_temporary_folder() {
    let b = Bed::new("doctor-temp", vec![]);
    let temp = b.0.join("temp");
    fs::create_dir(&temp).unwrap();
    // No check at all is a choice too.
    assert!(b.start(&["check", ""]).status().unwrap().success());
    fs::write(b.0.join("app/package.json"), r#"{"scripts":{"test":"vitest"}}"#).unwrap();
    let out = b.start(&["doctor"]).env("TMPDIR", &temp).output().unwrap();
    let text = String::from_utf8_lossy(&out.stdout);
    assert!(!text.contains("npm test\n") && text.contains("check command none found"), "{text}");
    let left: Vec<_> = fs::read_dir(&temp).unwrap().flatten().map(|e| e.file_name()).collect();
    assert!(left.iter().all(|n| !n.to_string_lossy().starts_with("td-doctor")), "{left:?}");
}

#[test]
fn check_says_when_it_is_turned_off() {
    let b = Bed::new("check-off", vec![]);
    // Without a check file and nothing detected, keep the existing message.
    let none = b.start(&["check"]).output().unwrap();
    assert!(none.status.success(), "{}", String::from_utf8_lossy(&none.stderr));
    let none_out = String::from_utf8_lossy(&none.stdout);
    assert!(none_out.contains("No check command found. Set one:"), "{none_out}");

    // Even when a check command would be detected, turning it off says so in both places.
    fs::write(b.0.join("app/package.json"), r#"{"scripts":{"test":"vitest"}}"#).unwrap();
    let set_off = b.start(&["check", ""]).output().unwrap();
    assert!(set_off.status.success(), "{}", String::from_utf8_lossy(&set_off.stderr));
    let set_off_out = String::from_utf8_lossy(&set_off.stdout);
    assert!(
        set_off_out.contains("You turned the check off for this project. Turn it on:")
            && set_off_out.contains("check \"npm test\""),
        "{set_off_out}"
    );

    let show_off = b.start(&["check"]).output().unwrap();
    assert!(show_off.status.success(), "{}", String::from_utf8_lossy(&show_off.stderr));
    let show_off_out = String::from_utf8_lossy(&show_off.stdout);
    assert!(
        show_off_out.contains("You turned the check off for this project. Turn it on:")
            && show_off_out.contains("check \"npm test\""),
        "{show_off_out}"
    );

    // Spaces only count as turned off too.
    let set_ws = b.start(&["check", "   "]).output().unwrap();
    assert!(set_ws.status.success(), "{}", String::from_utf8_lossy(&set_ws.stderr));
    let set_ws_out = String::from_utf8_lossy(&set_ws.stdout);
    assert!(set_ws_out.contains("You turned the check off for this project. Turn it on:"), "{set_ws_out}");

    let show_ws = b.start(&["check"]).output().unwrap();
    assert!(show_ws.status.success(), "{}", String::from_utf8_lossy(&show_ws.stderr));
    let show_ws_out = String::from_utf8_lossy(&show_ws.stdout);
    assert!(show_ws_out.contains("You turned the check off for this project. Turn it on:"), "{show_ws_out}");

    // Setting a check command still answers as before.
    let set_on = b.start(&["check", "npm test"]).output().unwrap();
    assert!(set_on.status.success(), "{}", String::from_utf8_lossy(&set_on.stderr));
    let set_on_out = String::from_utf8_lossy(&set_on.stdout);
    assert_eq!(set_on_out.trim(), "When it thinks it is done, Touchdown will run: npm test");

    let show_on = b.start(&["check"]).output().unwrap();
    assert!(show_on.status.success(), "{}", String::from_utf8_lossy(&show_on.stderr));
    assert_eq!(String::from_utf8_lossy(&show_on.stdout).trim(), "npm test");
}

#[test]
fn models_rejects_unknown_kind_and_lists_known_ones() {
    let b = Bed::new("models-kind", vec![]);
    for bad in ["images", "other"] {
        let out = b.start(&["models", bad]).output().unwrap();
        assert_eq!(out.status.code(), Some(1), "{bad}");
        assert!(out.stdout.is_empty(), "{}", String::from_utf8_lossy(&out.stdout));
        let err = String::from_utf8_lossy(&out.stderr);
        assert!(
            err.contains(&format!(
                "There is no kind of model `{bad}`. Choose language, image, video, speech, tts or music."
            )),
            "{err}"
        );
    }
    assert!(b.1.seen.lock().unwrap().is_empty(), "should not hit the network for an unknown kind");

    let out = b.start(&["models", "image"]).output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let text = String::from_utf8_lossy(&out.stdout);
    assert!(text.contains("Images") && text.contains("pic/text-to-image"), "{text}");
    assert!(!text.contains("Coding and chat") && !text.contains("t/fast"), "{text}");
    assert!(!b.1.seen.lock().unwrap().is_empty());

    for (word, heading) in
        [("chat", "Coding and chat"), ("embedding", "Embeddings"), ("decision", "Decisions")]
    {
        let out = b.start(&["models", word]).output().unwrap();
        assert!(out.status.success(), "{word}: {}", String::from_utf8_lossy(&out.stderr));
        let text = String::from_utf8_lossy(&out.stdout);
        assert!(text.contains(heading), "{word}: {text}");
    }

    let out = b.start(&["models"]).output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let text = String::from_utf8_lossy(&out.stdout);
    assert!(text.contains("Coding and chat") && text.contains("Images"), "{text}");
}

#[test]
fn image_checks_the_output_folder_before_contacting_the_service() {
    let b = Bed::new("image-output", vec![]);
    let args = ["image", "a red fox", "-o", "pictures/fox.png"];
    let out = b.start(&args).output().unwrap();
    assert_eq!(out.status.code(), Some(1));
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(err.contains("There is no folder pictures. Nothing was made."), "{err}");
    assert!(b.1.seen.lock().unwrap().is_empty());

    fs::create_dir(b.0.join("app/pictures")).unwrap();
    for path in ["pictures/fox.png", "fox.png"] {
        let out = b.start(&["image", "a red fox", "-o", path]).output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        assert!(b.0.join("app").join(path).is_file());
    }
}

#[test]
fn image_keeps_dots_in_output_names_that_are_not_media_extensions() {
    let b = Bed::new("image-dots", vec![]);
    fs::create_dir(b.0.join("app/v1.5")).unwrap();

    for (given, saved) in [
        ("logo-1.4", "logo-1.4.png"),
        ("logo-1.5", "logo-1.5.png"),
        ("fox.png", "fox.png"),
        ("fox.PNG", "fox.png"),
        ("fox.jpg", "fox.png"),
        ("fox.JPEG", "fox.png"),
        ("fox", "fox.png"),
        ("logo-1.5.jpg", "logo-1.5.png"),
        ("v1.5/logo", "v1.5/logo.png"),
        ("v1.5/logo-1.4", "v1.5/logo-1.4.png"),
        ("new/", "new.png"),
        ("v1.5/", "v1.5.png"),
    ] {
        let out = b.start(&["image", "a red fox", "-o", given]).output().unwrap();
        assert!(out.status.success(), "{given}: {}", String::from_utf8_lossy(&out.stderr));
        let printed = String::from_utf8_lossy(&out.stdout);
        assert_eq!(printed.trim(), saved, "given -o {given}");
        assert!(b.0.join("app").join(saved).is_file(), "expected file {saved}");
    }
    // Both dotted names stay distinct instead of overwriting `logo-1.png`.
    assert!(b.0.join("app/logo-1.4.png").is_file());
    assert!(b.0.join("app/logo-1.5.png").is_file());
    assert!(!b.0.join("app/logo-1.png").exists());
}

/// Files that are there and cannot be used. The last one has no line to name.
const BROKEN: &[(&[u8], &str)] = &[
    (b"block = ['echo *']\nblok = 1\n", "line 2"),
    (b"block = ['echo *']\n\n# caf\xe9\n", "line 3 is not plain text"),
    (b"", "cannot be read"),
];

/// Writes it. Without any text it becomes a link that leads nowhere, which also root cannot read.
fn put_broken(at: PathBuf, text: &[u8]) {
    let _ = fs::remove_file(&at);
    fs::create_dir_all(at.parent().unwrap()).unwrap();
    match text.is_empty() {
        true => std::os::unix::fs::symlink("nowhere", at).unwrap(),
        false => fs::write(at, text).unwrap(),
    }
}

/// `doctor` tries the key with a request that has no messages.
fn asked_nothing(b: &Bed) -> bool {
    b.1.chats().iter().all(|c| c["messages"].as_array().is_none_or(|m| m.is_empty()))
}

fn said(c: &mut Command) -> (bool, String) {
    let o = c.output().unwrap();
    (o.status.success(), String::from_utf8_lossy(&[o.stdout, o.stderr].concat()).into_owned())
}

#[test]
fn broken_rules_of_a_project_stop_all_work() {
    let b = Bed::new("broken-rules", vec![]);
    assert!(said(&mut b.start(&["brain"])).0);
    for (text, why) in BROKEN {
        put_broken(b.0.join("app/.brain/rules.toml"), text);
        for args in [&["run", "go"][..], &["parallel", "one", "two"], &["ref", "--check", "true"]] {
            let (good, s) = said(&mut b.start(args));
            let place = "app/.brain/rules.toml";
            assert!(!good && s.contains(place) && s.contains(why), "{args:?} {why}: {s}");
        }
        assert!(asked_nothing(&b));
        let (good, s) = said(&mut b.start(&["doctor"]));
        assert!(!good && s.contains("✗ rules") && s.contains(why) && s.contains("check command"), "{s}");
    }
}

#[test]
fn broken_settings_stop_all_work_and_are_never_replaced() {
    let b = Bed::new("broken-config", vec![]);
    for (text, why) in BROKEN {
        let at = b.0.join("home/config.toml");
        put_broken(at.clone(), text);
        for args in [&["run", "go"][..], &["ref", "--check", "true"], &["config"], &["logout", "openai"]] {
            let (good, s) = said(&mut b.start(args));
            assert!(!good && s.contains("home/config.toml"), "{args:?}: {s}");
        }
        let (good, s) = said(&mut b.start(&["doctor"]));
        assert!(!good && s.contains("✗ settings") && s.contains("check command"), "{why}: {s}");
        match text.is_empty() {
            true => assert!(at.is_symlink()),
            false => assert_eq!(fs::read(&at).unwrap(), *text),
        }
    }
    // Hooks can refuse steps, so the same goes for them.
    fs::remove_file(b.0.join("home/config.toml")).unwrap();
    put_broken(b.0.join("home/hooks.json"), b"");
    let (good, s) = said(&mut b.start(&["run", "go"]));
    assert!(!good && s.contains("hooks.json cannot be read"), "{s}");
    assert!(said(&mut b.start(&["doctor"])).1.contains("✗ hooks"));
    assert!(asked_nothing(&b));
}

#[test]
fn parallel_agents_follow_the_rules_of_the_project() {
    if no_sandbox() {
        return;
    }
    let echo = || Answer::call("shell", json!({"command": "echo new > a.txt"}));
    let b = Bed::new("parallel-rules", vec![echo(), echo(), Answer::text("no"), Answer::text("no")]);
    assert!(said(&mut b.start(&["brain"])).0);
    fs::write(b.0.join("app/.brain/rules.toml"), "block = ['echo *']\n").unwrap();
    let (_, s) = said(&mut b.start(&["parallel", "one", "two"]));
    assert_eq!(b.text(), "x", "{s}");
    assert!(b.1.chats().iter().any(|c| c["messages"].to_string().contains("echo *")), "{s}");
}

#[test]
fn limits_and_prices_are_real_numbers() {
    let b = Bed::new("amounts", vec![]);
    let odd = ["nan", "NaN", "inf", "-inf", "-1", "1e999", "five", ""];
    for n in odd {
        let (good, s) = said(&mut b.start(&["run", &format!("--limit={n}"), "go"]));
        assert!(!good && s.contains("--limit needs a number of dollars, 0 or more"), "{n}: {s}");
        let price = format!("--input-price={n}");
        let (good, s) = said(&mut b.start(&["login", "mine", "--url", "http://localhost:1/v1", &price]));
        assert!(!good && s.contains("--input-price needs a number, 0 or more"), "{n}: {s}");
    }
    fs::create_dir_all(b.0.join("home")).unwrap();
    let write = |text: &str| fs::write(b.0.join("home/config.toml"), text).unwrap();
    for n in ["nan", "inf", "-inf", "-1", "-0.5"] {
        for text in [
            format!("mode = 'ask'\nspend_limit_usd = {n}\n"),
            format!("mode = 'ask'\ncheck_minutes = {n}\n"),
            format!("[providers.mine]\noutput_price = {n}\n"),
        ] {
            write(&text);
            let (good, s) = said(&mut b.start(&["run", "go"]));
            let says = s.contains("config.toml has a mistake") && s.contains("line 2");
            assert!(!good && says && s.contains("0 or more"), "{text}: {s}");
        }
    }
    assert!(asked_nothing(&b));
    // Zero means to be asked at once, and whole numbers count as well.
    write("spend_limit_usd = 0\ncheck_minutes = 3\n[providers.mine]\ninput_price = 1\n");
    for args in [&["config"][..], &["--limit", "$5", "config"], &["--limit=0.5", "config"]] {
        let (good, s) = said(&mut b.start(args));
        assert!(good, "{s}");
    }
}

#[test]
fn parallel_agents_run_the_check_that_you_set() {
    if no_sandbox() {
        return;
    }
    // The one that would be found by itself always passes.
    let go = |name: &str, set: Option<&str>, more: &[&str]| {
        let answers = std::iter::once(edit()).chain((0..40).map(|_| Answer::text("done"))).collect();
        let b = Bed::new(name, answers);
        fs::write(b.0.join("app/Makefile"), "test:\n\t@true\n").unwrap();
        for args in [&["add", "-A"][..], &["commit", "-qm", "make"]] {
            let mut c = Command::new("git");
            c.args(["-c", "user.name=t", "-c", "user.email=t@localhost"]).args(args);
            assert!(c.current_dir(b.0.join("app")).status().unwrap().success());
        }
        fs::create_dir_all(b.0.join("home")).unwrap();
        fs::write(b.0.join("home/config.toml"), "max_fix_rounds = 1\n").unwrap();
        if let Some(c) = set {
            assert!(said(&mut b.start(&["check", c])).0);
        }
        let (good, s) = said(&mut b.start(&[&["parallel", "one", "two"], more].concat()));
        // What fails its check stays on a branch.
        assert_eq!(good, b.text() == "y", "{s}");
        (good, s)
    };
    // Passes before the edit, so the failure is new.
    let fails = "echo seen here; grep -q x a.txt";
    let (good, s) = go("parallel-check", Some(fails), &[]);
    assert!(!good && s.contains("echo seen here"), "{s}");
    let (good, s) = go("parallel-option", Some("true"), &["--check", fails]);
    assert!(!good && s.contains("echo seen here"), "{s}");
    // `--check ""` means none, also when one is set.
    let (good, s) = go("parallel-none", Some(fails), &["--check", ""]);
    assert!(good && !s.contains("Check "), "{s}");
    let (good, s) = go("parallel-found", None, &[]);
    assert!(good && s.contains("Check make test"), "{s}");
}

#[test]
fn parallel_agents_do_not_start_without_leave() {
    let b = Bed::new("parallel-mode", (0..4).map(|_| edit()).collect());
    let head = || fs::read(b.0.join("app/.git/logs/HEAD")).unwrap();
    let start = head();
    let two = ["parallel", "one", "two"];
    for (mode, says) in [("plan", "Plan mode only reads"), ("ask", "Ask mode needs somebody at a terminal")] {
        let _ = fs::remove_file(b.0.join("home/config.toml"));
        let (good, option) = said(&mut b.start(&[&["--mode", mode], &two[..]].concat()));
        assert!(!good && option.contains(says) && option.contains("--mode auto"), "{option}");
        fs::create_dir_all(b.0.join("home")).unwrap();
        fs::write(b.0.join("home/config.toml"), format!("mode = '{mode}'\n")).unwrap();
        let (good, config) = said(&mut b.start(&two));
        assert!(!good && config == option, "{config}");
    }
    assert!(b.1.chats().is_empty());
    assert!(b.text() == "x" && head() == start);
    // The option counts more than the settings.
    if !no_sandbox() {
        let (_, s) = said(&mut b.start(&[&["--mode", "auto"], &two[..]].concat()));
        assert!(b.text() == "y" && head() != start, "{s}");
    }
}

/// Two agents ask one person, who answers only what is on the screen, or ends it all.
#[test]
fn parallel_agents_ask_the_person_at_the_terminal() {
    use std::io::{Read, Write};
    use std::os::fd::FromRawFd;
    for answer in ["y\n", "n\n", "stop"] {
        let mut b = Bed::new(&format!("parallel-ask-{}", answer.trim()), vec![]);
        // One edit for each agent, however slow the other one is.
        let mut edits = 0;
        b.1 = Fake::with(move |body| {
            let tried = body["messages"].as_array().unwrap().iter().any(|m| m["role"] == "tool");
            if tried || edits == 2 {
                return Answer::text("done");
            }
            edits += 1;
            edit()
        });
        let (mut person, mut terminal) = (0, 0);
        let none = std::ptr::null_mut();
        // The two last parts are a different type of pointer on each system.
        assert_eq!(unsafe { libc::openpty(&mut person, &mut terminal, none, none as _, none as _) }, 0);
        let (mut person, terminal) =
            unsafe { (fs::File::from_raw_fd(person), fs::File::from_raw_fd(terminal)) };
        // Typed before there is a question, so it answers none.
        person.write_all(b"y\ny\ny\n").unwrap();
        let mut c = b.start(&["--mode", "ask", "parallel", "one", "two"]);
        c.stdin(terminal.try_clone().unwrap()).stderr(terminal).stdout(Stdio::null());
        let mut child = c.spawn().unwrap();
        // Its copies of the terminal go, so that reading ends with the program.
        drop(c);
        let (mut seen, mut asked, mut some) = (String::new(), 0, [0; 4096]);
        while let Ok(n @ 1..) = person.read(&mut some) {
            seen += &String::from_utf8_lossy(&some[..n]);
            while seen.matches("Allow? [y/N]").count() > asked {
                assert_eq!(b.text(), "x", "{seen}");
                asked += 1;
                match answer {
                    "stop" => {
                        // The other agent may still be on its way to the model.
                        let late = Instant::now() + Duration::from_secs(20);
                        while b.1.chats().len() < 2 && Instant::now() < late {
                            std::thread::sleep(Duration::from_millis(10));
                        }
                        unsafe { assert_eq!(libc::kill(child.id() as i32, libc::SIGTERM), 0) }
                    }
                    _ => person.write_all(answer.as_bytes()).unwrap(),
                }
            }
        }
        child.wait().unwrap();
        if answer == "stop" {
            assert!(asked == 1 && b.text() == "x" && b.1.chats().len() == 2, "{seen}");
            continue;
        }
        assert_eq!(asked, 2, "{seen}");
        assert!(seen.contains("[1] Edit a.txt?") && seen.contains("[2] Edit a.txt?"), "{seen}");
        assert_eq!(b.text(), if answer == "y\n" { "y" } else { "x" }, "{seen}");
    }
}

/// As with `touchdown run "fix it" | head -4`: it costs nothing more, and ends as after Ctrl+C.
#[test]
fn work_that_nobody_reads_is_stopped() {
    if no_sandbox() {
        return;
    }
    let text = |r: &mut dyn std::io::Read| {
        let mut s = vec![];
        r.read_to_end(&mut s).unwrap();
        String::from_utf8_lossy(&s).into_owned()
    };
    let mut beds = vec![];
    for (i, more) in [&[][..], &["-q"], &["--json"], &["2>&1"]].iter().enumerate() {
        let b = Bed::new(
            &format!("unread-{i}"),
            vec![edit(), slow(), Answer::text("more"), Answer::text("more")],
        );
        let (reader, writer) = std::io::pipe().unwrap();
        let both = more == &["2>&1"];
        let mut c = b.start(&[&["run", "fix it"][..], if both { &[] } else { *more }].concat());
        if both {
            c.stderr(writer.try_clone().unwrap());
        }
        c.stdout(writer);
        let mut child = c.spawn().unwrap();
        drop(c);
        b.at_work(&mut child, 2);
        drop(reader);
        assert_eq!(child.wait().unwrap().code(), Some(130), "{more:?}");
        let said = child.stderr.take().map(|mut e| text(&mut e)).unwrap_or_default();
        assert!(!said.contains("panicked") && !said.contains("Broken pipe"), "{more:?}: {said}");
        assert_eq!((b.1.chats().len(), b.text().as_str()), (2, "y"), "{more:?}");
        beds.push(b);
    }
    // Long enough for the last one to write its file, if it still ran.
    std::thread::sleep(Duration::from_secs(3));
    for b in beds {
        assert!(!b.0.join("app/late.txt").exists());
        assert!(b.undo().contains("Undid \"fix it\""));
        assert_eq!(b.text(), "x");
    }

    // Some programs read from a socket instead. There the next line shows that the reader is gone.
    for more in [&[][..], &["--json"]] {
        let call = |old: &str, new: &str| {
            let edit = json!({"path": "a.txt", "old": old, "new": new});
            Answer::Calls("On it.".into(), vec![("edit_file".into(), edit)])
        };
        let b = Bed::new("unread-socket", vec![call("x", "y"), call("y", "z"), Answer::text("done")]);
        let (reader, writer) = std::os::unix::net::UnixStream::pair().unwrap();
        drop(reader);
        let mut c = b.start(&[&["run", "fix it"][..], more].concat());
        let o = c.stdout(std::os::fd::OwnedFd::from(writer)).output().unwrap();
        let said = String::from_utf8_lossy(&o.stderr);
        assert!(
            o.status.code() == Some(130) && !said.contains("panicked"),
            "{more:?} {:?}: {said}",
            o.status
        );
        assert_eq!(b.1.chats().len(), 1, "{more:?}");
    }
}

/// As with `touchdown doctor | head -4`, but whoever reads is gone before the first line.
#[test]
fn it_ends_quietly_when_nobody_reads_on() {
    let b = Bed::new("closed", vec![]);
    for args in [&["doctor"][..], &["config"], &["skills"], &["check"], &["brain"], &["stats"], &["help"]] {
        let code = b.start(args).output().unwrap().status.code();
        let mut c = b.start(args).spawn().unwrap();
        drop(c.stdout.take());
        let o = c.wait_with_output().unwrap();
        let s = String::from_utf8_lossy(&o.stderr);
        assert!(s.is_empty() && o.status.code() == code, "{args:?} {:?} {code:?}: {s}", o.status);
    }
}

#[test]
fn brain_forget_needs_a_terminal_and_rejects_unknown_commands() {
    let b = Bed::new("brain-forget", vec![]);
    assert!(said(&mut b.start(&["brain"])).0);
    let notes = b.0.join("app/.brain/notes.md");
    fs::write(&notes, "keep me\n").unwrap();

    let forget = b.start(&["brain", "forget"]).output().unwrap();
    assert_eq!(forget.status.code(), Some(1));
    assert!(
        String::from_utf8_lossy(&forget.stderr)
            .contains("Nothing was deleted. It needs your yes in a terminal.")
    );
    assert!(notes.exists());

    let typo = b.start(&["brain", "forgte"]).output().unwrap();
    assert_eq!(typo.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&typo.stderr).contains("`forgte` is not a command for brain: forget."));
    assert!(notes.exists());
}
