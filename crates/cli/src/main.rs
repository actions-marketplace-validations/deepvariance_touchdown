//! The `touchdown` command.

/// As in the standard library, but whoever reads may stop early, as in `touchdown doctor | head -4`. The work
/// then goes on to its end without a word, so that temporary folders go away and the exit code stays right.
macro_rules! print {
    ($($t:tt)*) => { $crate::put(format_args!($($t)*)) };
}
macro_rules! println {
    () => { $crate::put(format_args!("\n")) };
    ($($t:tt)*) => { $crate::put(format_args!("{}\n", format_args!($($t)*))) };
}
/// Nothing depends on what goes to stderr, so it does not matter when nobody reads it.
macro_rules! eprintln {
    ($($t:tt)*) => { drop(std::io::Write::write_fmt(&mut std::io::stderr(), format_args!("{}\n", format_args!($($t)*)))) };
}

mod acp;
mod args;
mod chrome;
mod json;
mod pick;
mod setup;

use args::Args;
use std::io::{IsTerminal, Read, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;
use touchdown_brain::Brain;
use touchdown_core::agent::{check_of, own_checks};
use touchdown_core::bench::{self, Runner};
use touchdown_core::connect::no_model;
use touchdown_core::referee::season;
use touchdown_core::session::Session;
use touchdown_core::trust::{Trust, fingerprint_text, open_check, open_own_check, project_extras};
use touchdown_core::{
    Agent, Config, Home, Mode, Options, Outcome, Question, Router, Ui, config, fetch, parallel, plugins,
    sandbox, skills,
};
use touchdown_models::catalog::dollars;
use touchdown_models::media::{MediaRequest, estimate, frame};
use touchdown_models::{Cancel, Kind};
use touchdown_tui::picture::{Live, Picture};
use touchdown_tui::plain::{Plain, can_ask, stop_unread};
use touchdown_tui::style::{accent, bold, clean, dim, green, red};

const HELP: &str = "\
Touchdown: a coding agent for your terminal. Give it a goal; it codes, tests and fixes until it works.

  touchdown                      start in this project
  touchdown \"fix the login bug\"  start with a task
  touchdown run \"task\"           do one task without the app, for scripts
  touchdown resume [id]          continue the last (or a given) conversation
  touchdown acp                  work inside an editor such as Zed
  touchdown undo                 take back the last change
  touchdown parallel \"a\" \"b\"     several agents at once, merged safely
  touchdown ref                  whoever wrote the code: run this project's tests and give a
                                 verdict. No model, no key. Exit code 0: TOUCHDOWN, all tests
                                 pass. 2: NO GOOD, it broke. 3: they failed before the
                                 work too. 4: NO CALL, the tests cannot tell

Models
  touchdown login [provider]     add a provider: TensorFactory, ChatGPT, Anthropic, Ollama
                                 and more, or web search: brave, tavily, exa
  touchdown logout <provider>    remove a key
  touchdown models [kind]        list models: language, image, video, speech, tts, music

Media
  touchdown image \"a red fox\" [-o fox.png] [--size 16:9] [--input photo.jpg]
  touchdown video \"waves\" [-o waves.mp4] [--seconds 5] [--input photo.jpg]
  touchdown speak \"hello\" [-o hello.wav] [--voice name]
  touchdown music \"calm piano\" [-o song.mp3] [--seconds 60] [--lyrics words.txt]
  touchdown transcribe talk.mp3

Extend
  touchdown apps                 set up Blender, HyperFrames or video editing, or remove it:
                                 choose from the list, or apps add <name>, apps remove <name>
  touchdown chrome               let Touchdown work in your browser; chrome remove takes it back,
                                 chrome log shows what it did there
  touchdown plugin list | add <folder or git address> | accept <name> | remove <name>
  touchdown skills               list skills
  touchdown skills add <link>    add one: a GitHub link, owner/repo, or a line with npx skills add
  touchdown skills remove <name>
  touchdown mcp                  list tool servers
  touchdown mcp login <name>     sign in to a tool server in the browser; logout ends it
  touchdown trust | untrust      let this project's own instructions, tools, hooks and skills count

More
  touchdown brain [forget]       what is remembered about this project
  touchdown check \"npm test\"     set the command that proves this project works
  touchdown stats                where the time and money in this project went
  touchdown config               show settings and where they are
  touchdown doctor               check that everything is ready
  touchdown bench <tasks>        measure solved tasks, time and cost

Options for a task
  -m, --model <name>    auto, fast, balanced, best, a model id, or provider:model
      --mode <mode>     auto (default), ask, or plan
      --check <cmd>     check command for this run; \"\" for none
      --limit <usd>     stop at this cost
      --since <commit>  compare with this commit (with ref)
  -C <folder>           work in another folder
      --session <id>    continue a conversation (with run); \"last\" for the newest
      --json            one JSON object per line (with run and ref)
  -q, --quiet           only the answer (with run and ref)
  -y, --yes             skip price questions for media, and the question of apps remove
  -V, --version         show the version
";

const HELP_REF: &str = "\
touchdown ref: run this project's tests and give a verdict, whoever wrote the code.
It needs no model and no key.

  touchdown ref                     find the tests, run them, and compare with the last commit
  touchdown ref --check \"npm test\"  run this command instead
  touchdown ref --since main        compare with this commit
  touchdown ref --last 20           a verdict for each of the last 20 commits

Options
      --check <cmd>     the command that tests this project
      --since <commit>  compare with this commit
      --last <number>   the record of the last commits, each compared with the one before it
  -C <folder>           look at another folder
      --json            one JSON object per line
  -q, --quiet           only the answer

Verdicts and exit codes
  0  TOUCHDOWN          all tests pass
  2  NO GOOD            it broke
  3  FAILED BEFORE TOO  the same tests failed before the work
  4  NO CALL            the tests cannot tell
  1 is an error, and 130 means that you stopped it.
  With --last: 2 if a commit broke something, else 3, 0 or 4.
";

const HELP_LOGIN: &str = "\
touchdown login: add a model provider or a web search.

  touchdown login                   choose from the list
  touchdown login <provider>        tensorfactory, chatgpt, openai, anthropic, google, openrouter,
                                    deepseek, groq, mistral, xai, ollama or lmstudio
  touchdown login <name> --url <address>
                                    your own server that speaks the OpenAI format
  touchdown login <search>          brave, tavily, exa or searxng (with --url)
  echo \"$KEY\" | touchdown login openai
                                    for scripts

Options
      --url <address>       where the server is, such as https://models.example.com/v1
      --format <name>       openai (default) or anthropic: what the server speaks
      --from <file>         read the key from a file such as .env
      --key                 ask for a key, also when the environment has one
      --browser             sign in to TensorFactory without pasting a key
      --context <tokens>    how much the models can take
      --input-price <usd>   price of a million tokens, so that costs can be counted
      --output-price <usd>

A key is checked before it is saved. `touchdown logout <provider>` removes it.
";

const COMMANDS: &[&str] = &[
    "run",
    "ref",
    "resume",
    "undo",
    "parallel",
    "login",
    "logout",
    "models",
    "connect",
    "disconnect",
    "image",
    "video",
    "speak",
    "music",
    "transcribe",
    "plugin",
    "plugins",
    "skills",
    "apps",
    "mcp",
    "trust",
    "untrust",
    "brain",
    "check",
    "stats",
    "config",
    "doctor",
    "bench",
    "acp",
    "chrome",
    "help",
];

type Res = Result<ExitCode, String>;

fn put(text: std::fmt::Arguments) {
    if let Err(e) = std::io::stdout().write_fmt(text)
        && e.kind() != std::io::ErrorKind::BrokenPipe
    {
        panic!("could not write to the terminal or file: {e}");
    }
}

fn main() -> ExitCode {
    let raw: Vec<String> = std::env::args().skip(1).collect();
    match start(raw) {
        Ok(code) => code,
        Err(e) => {
            eprintln!("{}", red(&clean(&e)));
            ExitCode::FAILURE
        }
    }
}

fn ok() -> Res {
    Ok(ExitCode::SUCCESS)
}

fn start(raw: Vec<String>) -> Res {
    // A browser starts us with the address of the extension that wants to talk, and nothing else.
    if let Some(from) = raw.first().filter(|w| w.starts_with("chrome-extension://")) {
        if *from != touchdown_core::browser::setup::origin() {
            return Err("This extension is not Touchdown's.".into());
        }
        chrome::run();
        return ok();
    }
    touchdown_core::browser::setup::note_program();
    let mut a = Args::parse(raw)?;
    // Editors sign in by adding `login` to the command that they know: `touchdown acp login`.
    if a.words.len() > 1 && a.words[0] == "acp" && a.words[1] == "login" {
        a.words.remove(0);
    }
    if a.has("help") || a.words.first().is_some_and(|w| w == "help") {
        // `| head` closing the pipe is not an error worth a crash.
        let text = match a.words.iter().find(|w| *w != "help").map(String::as_str) {
            Some("ref") => HELP_REF,
            Some("login" | "connect") => HELP_LOGIN,
            _ => HELP,
        };
        let _ = std::io::stdout().write_all(text.as_bytes());
        return ok();
    }
    if a.has("version") {
        println!("touchdown {}", env!("CARGO_PKG_VERSION"));
        return ok();
    }
    let home = Home::default_path();
    // With settings that cannot be read, nothing works by itself: the mode and the rules in there may be
    // stricter than the usual ones. Only what helps to find the mistake goes on.
    let (mut config, mistake) = match Config::load(&home) {
        Err(e) if a.words.first().is_some_and(|w| w == "doctor") => (Config::default(), Some(e)),
        c => (c?, None),
    };
    if let Some(m) = a.get("model") {
        config.model = m.into();
    }
    if let Some(l) = a.get("limit") {
        config.spend_limit_usd = config::amount(l.trim_start_matches('$'))
            .ok_or_else(|| format!("--limit needs a number of dollars, 0 or more, such as 5, not `{l}`."))?;
    }
    if let Some(m) = a.get("mode") {
        config.mode = match m {
            "auto" => Mode::Auto,
            "ask" => Mode::Ask,
            "plan" => Mode::Plan,
            _ => return Err("--mode is auto, ask or plan".into()),
        };
    }
    let dir = PathBuf::from(a.get("dir").unwrap_or("."));
    let router = Arc::new(Router::new(home.clone(), config.clone()));
    let mut o = Options::new(&dir);
    o.mode = config.mode;
    o.check = a.get("check").map(String::from);
    o.model = a.has("model");

    let command = a.words.first().cloned().unwrap_or_default();
    if !COMMANDS.contains(&command.as_str()) {
        // One bare word is far more likely a mistyped command than a task.
        if a.words.len() == 1 && !command.contains(char::is_whitespace) {
            let near = args::nearest(&command, COMMANDS)
                .map_or(String::new(), |c| format!(" Did you mean `touchdown {c}`?"));
            return Err(format!(
                "There is no command `{command}`.{near} For a task, use quotes: touchdown \"{command} …\". See touchdown help."
            ));
        }
        let first = (!a.words.is_empty()).then(|| a.words.join(" "));
        return app(router, o, first);
    }
    a.words.remove(0);
    match command.as_str() {
        "run" => run(router, o, &a),
        "ref" => referee(router, o, &a),
        "chrome" => browser(&home, &a),
        "acp" => {
            acp::run(home, config);
            ok()
        }
        "resume" => {
            let brain = Brain::open(&config::project_root(&dir)?, &home.0).map_err(|e| e.to_string())?;
            o.resume = Some(conversation(&brain, a.words.first().map_or("last", String::as_str))?);
            app(router, o, None)
        }
        "undo" => {
            let root = config::project_root(&dir)?;
            let folder =
                home.path("undo").join(touchdown_core::trust::fingerprint_text(&root.to_string_lossy()));
            let c = touchdown_core::checkpoint::Checkpoints::open(&root, &folder).ok_or("Undo needs git.")?;
            for cut in c.cut() {
                let Some(s) = c.look_at(cut, false, &Cancel::default())?.filter(|s| !s.sure) else {
                    continue;
                };
                return Err(format!(
                    "Nothing was undone. The work on \"{}\" was cut off, and your own changes since then may be among these: {}. Look at them first. Another `touchdown undo` takes back the turn before.",
                    clean(&s.title),
                    clean(&s.old.iter().map(|f| f.0.as_str()).collect::<Vec<_>>().join(", "))
                ));
            }
            let (title, files) = c.undo()?;
            println!("Undid \"{}\": {}", clean(&title), clean(&touchdown_core::text::some(&files)));
            println!("{}", dim("Files that git ignores are not covered."));
            ok()
        }
        "parallel" => run_parallel(router, &a.words, o),
        "login" | "connect" => setup::login(&home, &a),
        "logout" | "disconnect" => {
            setup::logout(&home, a.words.first().map_or("tensorfactory", String::as_str))
        }
        "models" => models(&router, a.words.first().map(String::as_str)),
        "image" => media(&router, Kind::Image, &a),
        "video" => media(&router, Kind::Video, &a),
        "speak" => media(&router, Kind::Tts, &a),
        "music" => media(&router, Kind::Music, &a),
        "transcribe" => {
            let file = a.words.first().ok_or("Which file? For example: touchdown transcribe talk.mp3")?;
            let bytes = std::fs::read(file).map_err(|e| format!("{file}: {e}"))?;
            let m = router.media_model(Kind::Speech, a.get("model"), false)?;
            let (text, cost) = router.tensorfactory().transcribe(&m, &bytes).map_err(|e| e.message)?;
            println!("{}", clean(&text));
            eprintln!("{}", dim(&format!("{} · {}", m.id, dollars(cost))));
            ok()
        }
        "plugin" | "plugins" => plugin(&home, &a.words),
        "skills" if a.words.first().is_some_and(|w| w == "add") => add_skills(&home, &a.words[1..]),
        "skills" if a.words.first().is_some_and(|w| w == "remove") => {
            fetch::remove(&home, a.words.get(1).ok_or("Which skill?")?)?;
            println!("Removed.");
            ok()
        }
        "skills" => {
            if let Some(word) = a.words.first().filter(|word| word.as_str() != "list") {
                return Err(format!("`{word}` is not a command for skills: list, add or remove."));
            }
            let root = config::project_root(&dir).ok();
            let mine = skills::own(&home, root.as_deref());
            println!("{}", bold("Yours"));
            print_skills(&mine, "None yet. Add one: touchdown skills add <GitHub link>");
            if let Some(r) = root {
                println!("\n{}", bold("This project"));
                print_skills(&skills::in_project(&r), "None.");
                if let Some(x) = project_extras(&r).filter(|x| !Trust(&home).has(&x.name, &x.print)) {
                    println!(
                        "{}",
                        dim(&format!("Off until you run `touchdown trust` ({} items).", x.summary.len()))
                    );
                }
            }
            ok()
        }
        "apps" => apps(&router, &dir, &a),
        "mcp" => {
            let mut list = touchdown_core::mcp::read(&home.path("mcp.json"))?;
            if let Ok(r) = config::project_root(&dir)
                && project_extras(&r).is_some_and(|x| Trust(&home).has(&x.name, &x.print))
            {
                list.extend(touchdown_core::mcp::read(&r.join(".mcp.json"))?);
            }
            match a.words.first().map(String::as_str) {
                None => println!("Your tool servers are read from {}", home.path("mcp.json").display()),
                Some(w @ ("login" | "logout")) => {
                    let name = a.words.get(1).ok_or(format!("Which one? touchdown mcp {w} <name>"))?;
                    let name = touchdown_core::mcp::clean_name(name);
                    list.retain(|s| s.name == name);
                    list.truncate(1);
                    let Some(s) = list.first() else {
                        return Err(format!(
                            "There is no tool server `{name}`. See them all: touchdown mcp. A project's own servers count after `touchdown trust`."
                        ));
                    };
                    if w == "logout" {
                        return setup::mcp_logout(&home, s);
                    }
                    setup::mcp_login(&home, s)?;
                }
                Some(w) => return Err(format!("`{w}` is not a command for tool servers: login or logout.")),
            }
            let here = dir.canonicalize().map_err(|e| e.to_string())?;
            let (up, down) = touchdown_core::mcp::start_all(&list, &here, &home);
            for s in &up {
                let names: Vec<_> = s.tools.iter().map(|t| t.name.as_str()).collect();
                println!("{} {} {}", green("✓"), s.name, dim(&clean(&names.join(", "))));
            }
            down.iter().for_each(|e| println!("{} {}", red("✗"), clean(e)));
            ok()
        }
        "trust" | "untrust" => {
            let root = config::project_root(&dir)?;
            let trust = Trust(&home);
            // Without a sandbox, running the project's tests needs a yes as well.
            let (check, own) = match a.get("check") {
                Some(c) => (Some(c.to_string()), vec![]),
                None => {
                    let b = Brain::open(&root, &home.0).map_err(|e| e.to_string())?;
                    let own = if sandbox::available() { vec![] } else { own_checks(&b, &root) };
                    (check_of(&b, &root), own)
                }
            };
            let check =
                check.map(|c| c.trim().to_string()).filter(|c| !c.is_empty() && !sandbox::available());
            let mut wants: Vec<(String, String)> = vec![];
            let mut list = vec![];
            if let Some(x) = project_extras(&root) {
                wants.push((x.name, x.print));
                list = x.summary;
            }
            let check = check.map(|c| (open_check(&root), c)).into_iter();
            for (name, c) in check.chain(own.into_iter().map(|c| (open_own_check(&root, &c), c))) {
                wants.push((name, fingerprint_text(&c)));
                list.push(format!("run the check `{c}` without a sandbox, so nothing contains it"));
            }
            if command == "untrust" {
                trust.forget_checks(&root)?;
                for (name, _) in &wants {
                    trust.set(name, None)?;
                }
                println!("This project's own instructions, tools, hooks and skills are off.");
                return ok();
            }
            if wants.is_empty() {
                println!("This project brings no instructions, tools, hooks or skills of its own.");
                return ok();
            }
            println!("This project wants to:");
            list.iter().for_each(|s| println!("  - {}", clean(s)));
            if setup::yes("Allow this?", false) {
                for (name, print) in &wants {
                    trust.set(name, Some(print))?;
                }
                println!("Trusted. You will be asked again if any of it changes.");
            }
            ok()
        }
        "brain" => {
            let forget = match a.words.first().map(String::as_str) {
                None => false,
                Some("forget") => true,
                Some(word) => return Err(format!("`{word}` is not a command for brain: forget.")),
            };
            let root = config::project_root(&dir)?;
            let mut b = Brain::open(&root, &home.0).map_err(|e| e.to_string())?;
            if forget {
                if !setup::yes("Delete the notes, map and saved conversations for this project?", false) {
                    return Err(match std::io::stdin().is_terminal() {
                        true => "Nothing was deleted.".into(),
                        false => "Nothing was deleted. It needs your yes in a terminal.".into(),
                    });
                }
                let folder = b.dir().to_path_buf();
                Brain::forget(&root, &home.0);
                if folder.exists() {
                    std::fs::remove_dir_all(&folder).map_err(|e| e.to_string())?;
                }
                println!("Forgotten.");
                return ok();
            }
            let r = b.refresh().map_err(|e| e.to_string())?;
            let files = if r.files == 1 { "file" } else { "files" };
            println!("{} {}\n", b.dir().display(), dim(&format!("{} {files}", r.files)));
            println!("{}", clean(&b.brief(7000)));
            ok()
        }
        "check" => {
            let root = config::project_root(&dir)?;
            let b = Brain::open(&root, &home.0).map_err(|e| e.to_string())?;
            let path = b.dir().join("check");
            let off = || {
                format!(
                    "You turned the check off for this project. Turn it on: {} check \"npm test\"",
                    touchdown_core::shell::own_command()
                )
            };
            if a.words.is_empty() {
                let line = check_of(&b, &root).unwrap_or_else(|| {
                    if std::fs::read_to_string(&path).is_ok_and(|c| c.trim().is_empty()) {
                        off()
                    } else {
                        format!(
                            "No check command found. Set one: {} check \"npm test\"",
                            touchdown_core::shell::own_command()
                        )
                    }
                });
                println!("{line}");
            } else {
                let cmd = a.words.join(" ");
                std::fs::write(&path, &cmd).map_err(|e| e.to_string())?;
                if cmd.trim().is_empty() {
                    println!("{}", off());
                } else {
                    println!("When it thinks it is done, Touchdown will run: {cmd}");
                }
            }
            ok()
        }
        "stats" => {
            let b = Brain::open(&config::project_root(&dir)?, &home.0).map_err(|e| e.to_string())?;
            let all = touchdown_core::log::read(b.dir());
            if all.is_empty() {
                println!("Nothing yet. After your next request, this shows where its time and money went.");
            } else {
                print!("{}", clean(&touchdown_core::log::table(&all)));
                println!("{}", dim("Kept only on this computer, in .brain/turns.jsonl."));
            }
            ok()
        }
        "config" => {
            println!("{}\n", dim(&home.path("config.toml").display().to_string()));
            print!("{}", toml::to_string_pretty(&config).map_err(|e| e.to_string())?);
            ok()
        }
        "doctor" => setup::doctor(&router, &dir, mistake),
        "bench" if a.words.first().is_some_and(|w| w == "reviewer") => {
            let file = a.words.get(1).map_or("bench/reviewer.json", String::as_str);
            let runs = a.get("runs").and_then(|r| r.parse().ok()).unwrap_or(1);
            print!("{}", clean(&touchdown_core::bench::reviewer(&router, Path::new(file), runs)?));
            ok()
        }
        "bench" => run_bench(&home, &config, &a),
        _ => unreachable!(),
    }
}

/// `last` or an id.
fn conversation(brain: &Brain, which: &str) -> Result<String, String> {
    match which {
        "last" => {
            let all = Session::list(brain.dir());
            Ok(all.first().ok_or("There are no earlier conversations here.")?.id.clone())
        }
        id => Ok(id.into()),
    }
}

/// The first run: choose a provider and paste a key instead of failing.
fn signed_in(router: &Router) -> Result<(), String> {
    if router.has_model() {
        return Ok(());
    }
    if !std::io::stdin().is_terminal() {
        return Err(no_model(router));
    }
    println!();
    let _ = setup::login(router.home(), &Args::default())?;
    let saved = Config::load(router.home())?;
    let mut now = router.config.write().unwrap();
    now.providers = saved.providers;
    if saved.model.contains(':') {
        now.model = saved.model;
    }
    Ok(())
}

fn app(router: Arc<Router>, o: Options, first: Option<String>) -> Res {
    if !std::io::stdin().is_terminal() || !std::io::stdout().is_terminal() {
        return Err("The app needs a terminal. For scripts, use: touchdown run \"task\"".into());
    }
    config::project_root(&o.dir)?;
    if let Ok(program) = std::env::current_exe() {
        for s in touchdown_core::browser::setup::refresh(router.home(), &program) {
            eprintln!("{}", red(&clean(&s)));
        }
    }
    touchdown_tui::run(router, o, first)?;
    ok()
}

/// Runs the project's tests and says what they prove.
fn referee(router: Arc<Router>, o: Options, a: &Args) -> Res {
    if let Some(w) = a.words.first() {
        return Err(format!(
            "`touchdown ref` takes no words, such as `{w}`. For another check: {} ref --check \"npm test\"",
            touchdown_core::shell::own_command()
        ));
    }
    let last = match a.get("last").map(|n| (n, n.parse::<usize>())) {
        None => None,
        Some((_, Ok(n))) if (1..=season::MOST).contains(&n) => Some(n),
        Some((n, _)) => {
            return Err(format!("--last needs a number from 1 to {}, such as 20, not `{n}`.", season::MOST));
        }
    };
    if last.is_some() && a.has("since") {
        return Err(
            "Use --since or --last, not both: --last compares each commit with the one before it.".into()
        );
    }
    let since = std::time::Instant::now();
    let cancel = Cancel::default();
    // A closed window must not leave the copy of the project behind either.
    stop_on(&cancel, &[libc::SIGINT, libc::SIGTERM, libc::SIGHUP]);
    let ui: Arc<dyn Ui> = match a.has("json") {
        true => Arc::new(json::Json::default()),
        false => touchdown_tui::verdict::watch(a.has("quiet")),
    };
    let cols = match std::io::stdout().is_terminal() {
        true => crossterm::terminal::size().map_or(80, |s| s.0 as usize),
        false => 80,
    };
    let show = |lines: Vec<String>| {
        let _ = std::io::stdout().write_all((lines.join("\n") + "\n").as_bytes());
    };
    if let Some(n) = last {
        let r = season::season(router, ui.clone(), cancel, &o, n);
        drop(ui);
        if a.has("json") {
            json::record(&r, since);
            return Ok(r.map_or(ExitCode::FAILURE, |r| ExitCode::from(r.call().code())));
        }
        let r = r?;
        show(touchdown_tui::verdict::record(&r, cols));
        return Ok(ExitCode::from(r.call().code()));
    }
    let v = touchdown_core::referee::call(router, ui.clone(), cancel, &o, a.get("since"));
    // Clears its line.
    drop(ui);
    if a.has("json") {
        json::verdict(&v, since);
        return Ok(v.map_or(ExitCode::FAILURE, |v| ExitCode::from(v.call.code())));
    }
    let v = v?;
    show(touchdown_tui::verdict::card(&v, cols));
    Ok(ExitCode::from(v.call.code()))
}

/// Also when another program asks this one to end. A closed window does not count, for `nohup`.
fn stop_when_asked(cancel: &Cancel) {
    stop_on(cancel, &[libc::SIGINT, libc::SIGTERM]);
}

fn stop_on(cancel: &Cancel, signals: &[i32]) {
    // The first Ctrl+C stops cleanly; a second one ends the program.
    static STOP: std::sync::OnceLock<Cancel> = std::sync::OnceLock::new();
    let _ = STOP.set(cancel.clone());
    extern "C" fn on(_: i32) {
        if let Some(c) = STOP.get() {
            if c.is_stopped() {
                unsafe { libc::_exit(130) }
            }
            c.stop();
        }
    }
    for s in signals {
        unsafe {
            libc::signal(*s, on as *const () as usize);
        }
    }
}

fn run(router: Arc<Router>, o: Options, a: &Args) -> Res {
    let since = std::time::Instant::now();
    match work(router, o, a, since) {
        // Whoever reads JSON gets the reason as JSON too.
        Err(e) if a.has("json") => {
            json::result(&Err(e), "", &Default::default(), 0, since, &[]);
            Ok(ExitCode::FAILURE)
        }
        r => r,
    }
}

fn work(router: Arc<Router>, mut o: Options, a: &Args, since: std::time::Instant) -> Res {
    let mut goal = a.words.join(" ");
    if goal.is_empty() || goal == "-" {
        if std::io::stdin().is_terminal() {
            return Err("What should it do? For example: touchdown run \"fix the failing test\"".into());
        }
        goal.clear();
        std::io::stdin().read_to_string(&mut goal).map_err(|e| e.to_string())?;
    }
    let as_json = a.has("json");
    if as_json && !router.has_model() {
        return Err(no_model(&router));
    }
    signed_in(&router)?;
    if let Some(which) = a.get("session") {
        let root = config::project_root(&o.dir)?;
        let brain = Brain::open(&root, &router.home().0).map_err(|e| e.to_string())?;
        o.resume = Some(conversation(&brain, which)?);
    }
    let cancel = Cancel::default();
    stop_when_asked(&cancel);
    stop_unread(&cancel);
    let lines = Arc::new(json::Json::new(cancel.clone()));
    let ui: Arc<dyn Ui> =
        if as_json { lines.clone() } else { Arc::new(Plain::new(a.has("quiet"), cancel.clone())) };
    let mut agent = Agent::new(router, ui, cancel, o)?;
    if as_json {
        json::start(&agent.status(), agent.root());
    }
    let r = agent.turn(goal.trim());
    agent.tools.cancel.stop();
    if let Some(u) = &agent.tools.undo {
        u.settle();
    }
    let s = agent.status();
    if as_json {
        json::result(&r, &lines.answer(), &s, agent.steps, since, &agent.changed);
        if r.is_err() {
            return Ok(ExitCode::FAILURE);
        }
    } else if !a.has("quiet") {
        let word = match &r {
            Ok(Outcome::Passed) => green("✓ Check passed"),
            Ok(Outcome::Finished) => "Done".into(),
            Ok(Outcome::Builds) => "Done. It builds; there are no tests to say more".into(),
            Ok(Outcome::Failing) => red("The check still fails"),
            Ok(Outcome::Stopped) => "Stopped".into(),
            Err(_) => red("Error"),
        };
        eprintln!(
            "\n{word} {}",
            dim(&format!(
                "· {} · {} steps · {}",
                s.model,
                agent.steps,
                if s.plan { "ChatGPT plan".into() } else { dollars(s.spent) }
            ))
        );
    }
    Ok(match r? {
        Outcome::Passed | Outcome::Finished | Outcome::Builds => ExitCode::SUCCESS,
        Outcome::Failing => ExitCode::from(2),
        Outcome::Stopped => ExitCode::from(130),
    })
}

struct Named(usize, Plain);
impl Ui for Named {
    fn event(&self, e: touchdown_core::Event) {
        use touchdown_core::Event::*;
        match e {
            ToolEnd { id, title, ok, summary, .. } => self.1.event(ToolEnd {
                id,
                title: format!("[{}] {title}", self.0 + 1),
                ok,
                summary,
                diff: vec![],
                output: String::new(),
                change: None,
            }),
            Notice(n) => self.1.event(Notice(format!("[{}] {n}", self.0 + 1))),
            _ => {}
        }
    }
    fn ask(&self, q: &touchdown_core::Question) -> touchdown_core::Answer {
        // Each agent asks for itself, so the question says which one it is.
        self.1.ask(&Question { title: format!("[{}] {}", self.0 + 1, q.title), ..q.clone() })
    }
}

fn run_parallel(router: Arc<Router>, goals: &[String], o: Options) -> Res {
    if goals.len() < 2 {
        return Err(
            "Give at least two tasks: touchdown parallel \"add tests for login\" \"fix the footer\"".into()
        );
    }
    match o.mode {
        Mode::Plan => return Err(parallel::PLAN_ONLY_READS.into()),
        Mode::Ask if !can_ask() => {
            return Err("Ask mode needs somebody at a terminal who approves each change, so nothing was started. To let the agents work alone, add `--mode auto`.".into());
        }
        _ => {}
    }
    signed_in(&router)?;
    let cancel = Cancel::default();
    stop_when_asked(&cancel);
    let ui = |i: usize| -> Arc<dyn Ui> { Arc::new(Named(i, Plain::new(false, cancel.clone()))) };
    let r = parallel::run(router.clone(), &ui, &cancel, &o.dir, goals, o.check, o.mode)?;
    println!();
    for (i, p) in r.pieces.iter().enumerate() {
        let (good, text) = touchdown_tui::describe(p);
        println!(
            "{} [{}] {} {}",
            if good { green("✓") } else { red("✗") },
            i + 1,
            clean(&p.goal),
            dim(&clean(&text))
        );
    }
    match (&r.placed, &r.branch) {
        (true, _) => {
            println!("The combined work is in your project as new commits. {}", dim(&dollars(router.spent())))
        }
        (_, Some(b)) => println!("The combined work is on the branch {b}. {}", dim(&dollars(router.spent()))),
        _ => println!("Nothing was merged."),
    }
    if r.placed { ok() } else { Ok(ExitCode::from(2)) }
}

fn models(router: &Router, kind: Option<&str>) -> Res {
    let only = kind
        .map(|w| match Kind::parse(w) {
            Kind::Other => Err(format!(
                "There is no kind of model `{w}`. Choose language, image, video, speech, tts or music."
            )),
            k => Ok(k),
        })
        .transpose()?;
    let c = router.refresh().or_else(|_| router.catalog()).map_err(|e| e.message)?;
    let p = router.config.read().unwrap().presets.clone();
    let mut out = String::new();
    for k in Kind::ALL.into_iter().filter(|k| only.is_none_or(|want| want == *k)) {
        out += &format!("{}\n", bold(k.title()));
        for m in c.of(k) {
            let tag = [(&p.fast, "fast"), (&p.balanced, "balanced"), (&p.best, "best")]
                .iter()
                .find(|(id, _)| **id == m.id)
                .map_or("", |x| x.1);
            let note = if !m.available { "coming soon".to_string() } else { m.price_text.clone() };
            let no = if k == Kind::Language && !m.tools { " · chat only, cannot code" } else { "" };
            out += &format!("  {:<46} {} {}\n", clean(&m.id), dim(&format!("{note}{no}")), accent(tag));
        }
        out.push('\n');
    }
    for id in router.connected() {
        out += &format!("{}\n", bold(&id));
        match router.other_catalog(&id) {
            Ok(c) => c.models.iter().for_each(|m| out += &format!("  {id}:{}\n", clean(&m.id))),
            Err(e) => out += &format!("  {}\n", red(&clean(&e))),
        }
    }
    let _ = std::io::stdout().write_all(out.as_bytes());
    ok()
}

fn media(router: &Router, kind: Kind, a: &Args) -> Res {
    let prompt = a.words.join(" ");
    if prompt.is_empty() && a.get("input").is_none() {
        return Err("Say what to make, in quotes.".into());
    }
    let output = a.get("out").map(Path::new);
    if let Some(dir) = output.and_then(Path::parent)
        && !dir.as_os_str().is_empty()
        && !dir.is_dir()
    {
        return Err(format!("There is no folder {}. Nothing was made.", dir.display()));
    }
    signed_in(router)?;
    let read = |f: &str| std::fs::read(f).map_err(|e| format!("{f}: {e}"));
    let input = a.get("input").map(read).transpose()?;
    let lyrics = a.get("lyrics").map(|f| std::fs::read_to_string(f).unwrap_or(f.into()));
    let m = router.media_model(kind, a.get("model"), input.is_some())?;
    let r = MediaRequest {
        prompt,
        size: a.get("size").map(String::from),
        lyrics,
        input,
        voice: a.get("voice").map(String::from),
        seconds: a
            .get("seconds")
            .map(|s| s.parse().map_err(|_| "--seconds needs a whole number"))
            .transpose()?,
    };
    let price = estimate(&m, &r);
    if price > 0.05
        && !a.has("yes")
        && !setup::yes(&format!("This costs about {}. Continue?", dollars(price)), true)
    {
        return Err("Nothing was made.".into());
    }
    let cancel = Cancel::default();
    stop_when_asked(&cancel);
    let live = std::io::stderr().is_terminal();
    let what = match kind {
        Kind::Image => "Generating image",
        _ => "Generating video",
    };
    let (shape, label) = frame(&m, &r);
    let moving = (live && matches!(kind, Kind::Image | Kind::Video))
        .then(|| Live::start(what, &r.prompt, shape, &label));
    let made = router.tensorfactory().make(&m, &r, &cancel, &mut |s| {
        if live && moving.is_none() {
            eprint!("\r{}\x1b[K", dim(&format!("{} {s}", m.id)));
        }
    });
    if let Some(l) = moving {
        l.finish(made.as_ref().ok().and_then(|m| Picture::read(&m.bytes)));
    } else if live {
        eprint!("\r\x1b[K");
    }
    let made = made.map_err(|e| e.message)?;
    let base = output.map(Path::to_path_buf).unwrap_or_else(|| {
        let words: String = r
            .prompt
            .chars()
            .map(|c| if c.is_alphanumeric() { c.to_ascii_lowercase() } else { '-' })
            .take(40)
            .collect();
        let name = words.split('-').filter(|w| !w.is_empty()).collect::<Vec<_>>().join("-");
        PathBuf::from(if name.is_empty() { "media".into() } else { name })
    });
    let named = output.is_some();
    let mut path = media_path(&base, made.extension);
    let mut n = 2;
    // Without -o, never replace something that is already there.
    while !named && path.exists() {
        path = base.with_file_name(format!(
            "{}-{n}.{}",
            base.file_name().unwrap().to_string_lossy(),
            made.extension
        ));
        n += 1;
    }
    std::fs::write(&path, &made.bytes).map_err(|e| format!("{}: {e}", path.display()))?;
    println!("{}", path.display());
    eprintln!("{}", dim(&format!("{} · {}", m.id, dollars(made.cost))));
    ok()
}

/// Media endings that `-o` can carry and have replaced by the actual file type.
const MEDIA_EXTENSIONS: &[&str] = &["png", "jpg", "jpeg", "webp", "wav", "gif", "mp4", "mp3", "flac", "ogg"];

/// Adds `extension` to `base`, replacing an existing ending only when it is a media type.
fn media_path(base: &Path, extension: &str) -> PathBuf {
    let replace = base
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| MEDIA_EXTENSIONS.iter().any(|known| known.eq_ignore_ascii_case(e)));
    if replace {
        return base.with_extension(extension);
    }
    let Some(file_name) = base.file_name() else {
        return base.with_extension(extension);
    };
    let mut name = file_name.to_os_string();
    name.push(".");
    name.push(extension);
    base.with_file_name(name)
}

fn add_skills(home: &Home, words: &[String]) -> Res {
    if words.is_empty() {
        return Err("Which skill? For example: touchdown skills add https://github.com/owner/repo".into());
    }
    let found = fetch::fetch(home, &words.join(" "), &[], &Cancel::default())?;
    println!("From {}\n", clean(&found.from));
    for k in &found.skills {
        println!("  {} {}\n    {}", accent(&clean(&k.name)), dim(&fetch::contents(k)), clean(&k.description));
    }
    println!("\nA skill tells the agent how to work, so add only what you trust.");
    let n = found.skills.len();
    if !found.exact {
        println!("{}", dim("For only some of them, put their names after the link."));
    }
    let ask = if n == 1 { "Add it?".to_string() } else { format!("Add all {n}?") };
    if !words.iter().any(|w| w == "-y" || w == "--yes") && !setup::yes(&ask, false) {
        return Err("Nothing was added.".into());
    }
    for k in &found.skills {
        println!("Added {}.", clean(&fetch::install(home, k)?.name));
    }
    ok()
}

/// A question of the app, on the lines of a shell.
fn show(q: &Question) {
    let cols = crossterm::terminal::size().map_or(80, |s| s.0 as usize).clamp(20, 100);
    println!("{}\n", bold(&clean(&q.title)));
    for l in clean(&q.detail).lines() {
        let l = touchdown_tui::style::wrap(l, cols - 4);
        println!("  {}\n", l.join("\n  "));
    }
    if !q.reason.is_empty() {
        println!("  {}\n", dim(&clean(&q.reason)));
    }
}

/// The connection with the user's browser: sets it up, removes it, or shows what was done with it.
fn browser(home: &Home, a: &Args) -> Res {
    use touchdown_core::browser::{log, setup as chrome, there};
    match a.words.first().map(String::as_str) {
        Some("log") => {
            let all = log::read(home);
            if all.is_empty() {
                println!("Nothing was done in a browser in the last 30 days.");
            }
            all.iter().for_each(|l| println!("{}", clean(&log::line(l))));
            return ok();
        }
        Some("remove") => {
            if !chrome::is_set_up(home) {
                println!("Touchdown is not connected with a browser.");
                return ok();
            }
            show(&chrome::farewell(home));
            if !(a.has("yes") || setup::yes("Remove it?", false)) {
                return Err("Nothing was removed.".into());
            }
            println!("{}", clean(&chrome::remove_and_say(home)?));
            return ok();
        }
        Some(w) => return Err(format!("`{w}` is not a command for chrome: remove or log.")),
        None => {}
    }
    if chrome::is_set_up(home) {
        // The user asks for it here, so this program takes the place of the copy, also with the same version.
        let program = std::env::current_exe().map_err(|e| e.to_string())?;
        chrome::renew(home, &program)?;
        let all = there::who(home);
        match all.is_empty() {
            true => println!("Touchdown is set up for your browser. {}", chrome::next_steps()),
            false => all.iter().for_each(|t| println!("{} {} is connected.", green("✓"), clean(&t.name()))),
        }
        return ok();
    }
    // A command of the agent could open a terminal of its own and answer there. The sandbox prevents that.
    if !sandbox::available() {
        return Err("Nothing was set up. Without a sandbox, a command of the agent could answer here for you. Open Touchdown and type /chrome there.".into());
    }
    show(&chrome::offer(home)?);
    if !setup::yes("Connect it?", false) {
        return Err("Nothing was set up. It needs your yes in a terminal.".into());
    }
    println!("{}", clean(&chrome::install_and_say(home)?));
    ok()
}

/// Ready-made connections: lists them, sets one up or removes it.
fn apps(router: &Router, dir: &Path, a: &Args) -> Res {
    use touchdown_core::apps::{APPS, find, places};
    let home = router.home();
    let app = match (a.words.first().map(String::as_str), a.words.get(1)) {
        (None | Some("list"), _) if std::io::stdin().is_terminal() && std::io::stdout().is_terminal() => {
            let state = |on| if on { "set up · " } else { "" };
            let rows: Vec<_> = APPS
                .iter()
                .map(|p| (p.name.to_string(), format!("{}{}", state(p.is_on(home)), p.about)))
                .collect();
            &APPS[pick::choose("Set up", &rows, 0)?]
        }
        (None | Some("list"), _) => {
            for p in APPS {
                println!("{} {}", p.id, if p.is_on(home) { "(set up)" } else { "" });
                println!("  {}", p.about);
            }
            println!("Set one up: touchdown apps add <name>. Remove it: touchdown apps remove <name>");
            return ok();
        }
        (Some("add" | "remove"), None) => return Err("Which one? See them all: touchdown apps".into()),
        (Some("add" | "remove"), Some(name)) => find(name)?,
        (Some(w), _) => return Err(format!("`{w}` is not a command for apps: add or remove.")),
    };
    let remove = match a.words.first().map(String::as_str) {
        Some("add") => false,
        Some("remove") => true,
        _ => app.is_on(home),
    };
    let agrees = |q: &Question| {
        show(q);
        remove && a.has("yes") || setup::yes(if remove { "Remove it?" } else { "Set it up?" }, false)
    };
    if remove {
        if !agrees(&app.farewell(home)?) {
            return Err("Nothing was removed.".into());
        }
        println!("{}", clean(&app.remove(home)?));
        return ok();
    }
    // A command of the agent could open a terminal of its own and answer there. The sandbox prevents that.
    if !sandbox::available() {
        return Err(format!(
            "Nothing was set up. Without a sandbox, a command of the agent could answer here for you. Open Touchdown and type /apps add {} there.",
            app.id
        ));
    }
    let root = config::project_root(dir).unwrap_or(home.0.clone());
    let places = places(&root);
    if !agrees(&app.offer(home, &places, router.tensorfactory().key.is_some())?) {
        return Err(match std::io::stdin().is_terminal() {
            true => "Nothing was set up.".into(),
            // It can bring programs that run outside the sandbox, so no script and no agent agrees to it.
            false => "Nothing was set up. It needs your yes in a terminal, also with -y.".into(),
        });
    }
    let cancel = Cancel::default();
    stop_on(&cancel, &[libc::SIGINT, libc::SIGTERM, libc::SIGHUP]);
    println!("{}", dim("Setting it up. If it has to be downloaded, this can take a few minutes."));
    println!("{} {}", green("✓"), clean(&app.add(home, &places, &root, &cancel)?));
    println!("{}", dim("A conversation that is open already sees it after a restart."));
    ok()
}

fn print_skills(v: &[skills::Skill], none: &str) {
    if v.is_empty() {
        println!("  {}", dim(none));
    }
    v.iter().for_each(|s| println!("  {} {}", accent(&clean(&s.name)), dim(&clean(&s.description))));
}

fn plugin(home: &Home, words: &[String]) -> Res {
    let arg = |what: &str| words.get(1).cloned().ok_or(format!("Which {what}?"));
    match words.first().map_or("list", String::as_str) {
        "list" => {
            let all = plugins::installed(home);
            if all.is_empty() {
                println!("No plugins. Add one: touchdown plugin add github:owner/name");
            }
            for p in all {
                let state = if p.accepted { green("on") } else { red("changed, off") };
                println!(
                    "{} {} {state}\n  {}\n  {}",
                    bold(&p.name),
                    p.version,
                    clean(&p.description),
                    dim(&format!("may: {}", p.permissions.list().join(", ")))
                );
            }
        }
        "add" => {
            let p = plugins::add(home, &arg("plugin")?, |p| {
                println!("{} {}\n{}\n", bold(&p.name), clean(&p.version), clean(&p.description));
                println!(
                    "It adds: {}",
                    p.tools
                        .iter()
                        .map(|t| t.name.clone())
                        .chain(
                            skills::find(&p.folder.join("skills"))
                                .into_iter()
                                .map(|s| format!("skill {}", clean(&s.name)))
                        )
                        .collect::<Vec<_>>()
                        .join(", ")
                );
                println!("It may:  {}", p.permissions.list().join(", "));
                setup::yes("Install?", false)
            })?;
            println!("Installed {}.", p.name);
        }
        "accept" => {
            let name = arg("plugin")?;
            let p = plugins::installed(home)
                .into_iter()
                .find(|p| p.name == name)
                .ok_or(format!("There is no plugin `{name}`."))?;
            println!("{} may: {}", p.name, p.permissions.list().join(", "));
            if setup::yes("Its files changed. Accept this version?", false) {
                plugins::accept(home, &name)?;
                println!("Accepted.");
            }
        }
        "remove" => {
            plugins::remove(home, &arg("plugin")?)?;
            println!("Removed.");
        }
        w => return Err(format!("`{w}` is not a plugin command: list, add, accept or remove.")),
    }
    ok()
}

fn run_bench(home: &Home, config: &Config, a: &Args) -> Res {
    let dir = a.words.first().ok_or("Which folder of tasks? For example: touchdown bench bench/tasks")?;
    let tasks = bench::tasks(Path::new(dir))?;
    let mut runners = vec![];
    for m in a.get("model").unwrap_or("auto").split(',') {
        runners.push(Runner::Own { model: m.into(), brief: true });
        if a.has("compare-brain") {
            runners.push(Runner::Own { model: m.into(), brief: false });
        }
    }
    // name=command with {goal}, for example: --agent 'other=other-agent -p {goal}'
    if a.has("only-agent") {
        runners.clear();
    }
    if let Some((name, command)) = a.get("agent").and_then(|x| x.split_once('=')) {
        runners.push(Runner::Other { name: name.into(), command: command.into() });
    }
    let runs: usize = a.get("runs").unwrap_or("1").parse().map_err(|_| "--runs needs a number")?;
    let limit = config.spend_limit_usd;
    let cancel = Cancel::default();
    stop_when_asked(&cancel);
    let jobs: usize = a.get("jobs").unwrap_or("4").parse().map_err(|_| "--jobs needs a number")?;
    let log = a.get("out").map(std::fs::File::create).transpose().map_err(|e| e.to_string())?;
    let work: Vec<_> =
        (0..runs).flat_map(|_| tasks.iter().flat_map(|t| runners.iter().map(move |r| (t, r)))).collect();
    let next = std::sync::atomic::AtomicUsize::new(0);
    let state = std::sync::Mutex::new((Vec::new(), 0.0, log, None));
    std::thread::scope(|s| {
        for _ in 0..jobs.clamp(1, 16) {
            s.spawn(|| {
                loop {
                    let Some((t, r)) = work.get(next.fetch_add(1, std::sync::atomic::Ordering::Relaxed))
                    else {
                        return;
                    };
                    if cancel.is_stopped() || state.lock().unwrap().1 >= limit {
                        return;
                    }
                    let result = bench::run_one(home, config, t, r, &cancel);
                    let mut st = state.lock().unwrap();
                    match result {
                        Ok(s) => {
                            st.1 += s.cost.unwrap_or(0.0);
                            eprintln!(
                                "{} {:<28} {:<44} {:>6.1}s {}",
                                if s.solved { green("✓") } else { red("✗") },
                                s.task,
                                s.runner,
                                s.seconds,
                                dim(&s.note)
                            );
                            if let Some(f) = &mut st.2 {
                                let _ = writeln!(f, "{}", serde_json::to_string(&s).unwrap());
                            }
                            st.0.push(s);
                        }
                        Err(e) => {
                            st.3 = Some(e);
                            cancel.stop();
                        }
                    }
                }
            });
        }
    });
    let (scores, total, _, failed) = state.into_inner().unwrap();
    if let Some(e) = failed {
        return Err(e);
    }
    if scores.len() < work.len() {
        eprintln!("Stopped early after {} of {} runs, at {}.", scores.len(), work.len(), dollars(total));
    }
    println!("\n{}", bench::table(&scores));
    ok()
}
