//! Signing in, connecting other providers, and checking that everything works.

use crate::pick::{ask, choose};
use crate::{Args, Res, ok};
use std::io::{IsTerminal, Read, Write};
use std::path::Path;
use std::process::Command;
use touchdown_core::browser::{setup as chrome, there};
use touchdown_core::config::{Config, Home, project_root};
use touchdown_core::connect::{self, Connected, Field, PROVIDERS, key_from_env};
use touchdown_core::mcp::ServerConfig;
use touchdown_core::router::{Level, Router};
use touchdown_core::rules::Rules;
use touchdown_core::{sandbox, signin};
use touchdown_models::{Cancel, Provider, Secret, login as sign_in};
use touchdown_tui::style::{bold, clean, dim, green, red, yellow};

/// Asks a yes or no question. Without a terminal the answer is no.
pub fn yes(question: &str, default: bool) -> bool {
    if !std::io::stdin().is_terminal() {
        return false;
    }
    print!("{question} [{}] ", if default { "Y/n" } else { "y/N" });
    let _ = std::io::stdout().flush();
    let mut s = String::new();
    let _ = std::io::stdin().read_line(&mut s);
    match s.trim().to_lowercase().as_str() {
        "" => default,
        "y" | "yes" => true,
        _ => false,
    }
}

/// Takes a key from a `.env` file, a pipe, the environment or a hidden prompt.
/// The second value is false when the key should not be saved because it already lives in the environment.
fn read_key(a: &Args, id: &str) -> Result<(Secret, bool), String> {
    if let Some(file) = a.get("from") {
        let text = std::fs::read_to_string(file).map_err(|e| format!("{file}: {e}"))?;
        let mut keys: Vec<(String, String)> = text
            .lines()
            .filter(|l| !l.trim_start().starts_with('#'))
            .filter_map(|l| {
                let (k, v) = l.split_once('=')?;
                Some((
                    k.trim().trim_start_matches("export ").to_lowercase(),
                    v.trim().trim_matches(['"', '\'']).to_string(),
                ))
            })
            .filter(|(_, v)| !v.is_empty())
            .collect();
        let named = keys.iter().position(|(k, _)| k.contains(id));
        let at =
            named.or_else(|| (keys.len() == 1).then_some(0)).ok_or(format!("{file} has no key for {id}"))?;
        return Ok((Secret::new(keys.swap_remove(at).1), true));
    }
    let name = connect::name(id);
    let s = if !std::io::stdin().is_terminal() {
        let mut s = String::new();
        std::io::stdin().read_to_string(&mut s).map_err(|e| e.to_string())?;
        s
    } else {
        if let (Some((var, key)), false) = (key_from_env(id), a.has("key")) {
            println!("{}", dim(&format!("Using the {name} key in {var}.")));
            return Ok((key, false));
        }
        if let Some(page) = connect::page(id) {
            println!("{}", dim(&format!("  Get a key at {page}")));
        }
        ask(&format!("Paste your {name} key:"), true)?
    };
    Ok((connect::read_key(&s)?, true))
}

/// `touchdown login`: choose a provider, paste a key, done.
pub fn login(home: &Home, a: &Args) -> Res {
    let id = match a.words.first() {
        Some(w) => w.to_lowercase(),
        // Scripts: a key without a provider belongs to TensorFactory.
        None if a.has("browser") || a.has("key") || a.has("from") || !std::io::stdin().is_terminal() => {
            "tensorfactory".into()
        }
        None => {
            let list: Vec<(String, String)> = PROVIDERS
                .iter()
                .map(|(id, name, about, _)| {
                    let found = key_from_env(id).map(|(var, _)| format!("key found in {var}"));
                    (name.to_string(), found.unwrap_or(about.to_string()))
                })
                .collect();
            // Only without a model: later people come here for another one.
            let at = match router(home)?.has_model() {
                true => 0,
                false => connect::likely(|id| key_from_env(id).is_some(), &connect::here()),
            };
            PROVIDERS[choose("Connect a model provider", &list, at)?].0.into()
        }
    };
    match id.as_str() {
        "tensorfactory" => tensorfactory(home, a),
        "chatgpt" => with_chatgpt(home),
        s if connect::is_search(s) => search(home, a, s),
        _ => other(home, a, &id),
    }
}

fn router(home: &Home) -> Result<Router, String> {
    // Loaded fresh: options given for this one command must not become permanent settings.
    Ok(Router::new(home.clone(), Config::load(home)?))
}

fn report(c: &Connected) {
    println!("{} {}", green("✓"), clean(&c.text));
    c.detail.lines().for_each(|l| println!("{}", dim(&format!("  {}", clean(l)))));
}

/// Without TensorFactory there is nothing `auto` could pick from, so the user picks a model.
fn first_model(home: &Home, id: &str, c: &Connected) -> Res {
    let needed = home.key("tensorfactory", None).is_none();
    if !needed || c.models.is_empty() || !std::io::stdin().is_terminal() {
        let example = c.models.first().map_or("<model>", String::as_str);
        println!("Use one with: touchdown -m {id}:{}", clean(example));
        return ok();
    }
    let list: Vec<(String, String)> = c.models.iter().map(|m| (m.clone(), String::new())).collect();
    let at = choose("Which model should Touchdown use?", &list, 0)?;
    let mut config = Config::load(home)?;
    config.model = format!("{id}:{}", c.models[at]);
    config.save(home)?;
    println!("{} Using {}. Change it any time with /model.", green("✓"), clean(&config.model));
    ok()
}

fn tensorfactory(home: &Home, a: &Args) -> Res {
    let (key, save) = if a.has("browser") { (browser()?, true) } else { read_key(a, "tensorfactory")? };
    report(&connect::tensorfactory(&router(home)?, &key, save)?);
    println!("{}", dim("  See all models with: touchdown models"));
    ok()
}

/// Signs in on the TensorFactory page instead of pasting a key.
fn browser() -> Result<Secret, String> {
    let open = Provider::tensorfactory(None);
    let mut p = sign_in::start(&open, &connect::this_machine()).map_err(|e| e.message)?;
    println!("Your code is {}", bold(&clean(&p.code)));
    println!("Check that it matches in your browser, then approve it:\n  {}", clean(&p.url));
    connect::open_page(&p.url);
    println!("{}", dim("Waiting…"));
    sign_in::wait(&open, &mut p, &Cancel::default()).map_err(|e| e.message)
}

pub fn mcp_login(home: &Home, s: &ServerConfig) -> Result<(), String> {
    if !std::io::stdin().is_terminal() {
        return Err("Signing in to a tool server needs a terminal and a browser on this computer.".into());
    }
    signin::login(home, s, &Cancel::default(), |url| {
        println!("Continue in your browser. If it did not open, use this address:\n  {}", clean(url));
        println!("{}", dim("Waiting… Ctrl+C stops."));
        connect::open_page(url);
    })?;
    println!("Signed in to {}. Sessions that are already open need a restart to use it.", s.name);
    Ok(())
}

pub fn mcp_logout(home: &Home, s: &ServerConfig) -> Res {
    match signin::logout(home, s)? {
        true => println!("Signed out of {}.", s.name),
        false => println!("You were not signed in to {}.", s.name),
    }
    ok()
}

fn with_chatgpt(home: &Home) -> Res {
    if !std::io::stdin().is_terminal() {
        return Err("Signing in with ChatGPT needs a terminal and a browser on this computer.".into());
    }
    let c = connect::chatgpt(&router(home)?, &Cancel::default(), |url| {
        println!("Continue with ChatGPT in your browser. If it did not open, use this address:\n  {url}");
        println!("{}", dim("Waiting… Ctrl+C stops."));
    })?;
    report(&c);
    first_model(home, "chatgpt", &c)
}

fn search(home: &Home, a: &Args, id: &str) -> Res {
    let router = router(home)?;
    let c = if id == "searxng" {
        let url = match a.get("url") {
            Some(u) => u.to_string(),
            None if std::io::stdin().is_terminal() => ask("Address of your SearXNG server:", false)?,
            None => return Err("Where is it? Add --url https://…".into()),
        };
        connect::search(&router, id, Some(&url), None, false)?
    } else {
        let (key, save) = read_key(a, id)?;
        connect::search(&router, id, None, Some(&key), save)?
    };
    report(&c);
    ok()
}

fn other(home: &Home, a: &Args, id: &str) -> Res {
    const ADDRESS: &str = "Address, such as https://models.example.com/v1:";
    let asks = id == "other" && std::io::stdin().is_terminal();
    let (id, url) = if asks {
        let url = ask(ADDRESS, false)?;
        (ask("A short name for it:", false)?.to_lowercase(), Some(url))
    } else {
        (id.to_string(), a.get("url").map(String::from))
    };
    let router = router(home)?;
    let mut conf = connect::settings(&router, &id, url.as_deref())?;
    if let Some(f) = a.get("format") {
        if !matches!(f, "openai" | "anthropic") {
            return Err("--format is openai or anthropic".into());
        }
        conf.format = f.into();
    }
    let number = |n: &str| {
        let read = |v| {
            touchdown_core::config::amount(v).ok_or(format!("--{n} needs a number, 0 or more, not `{v}`."))
        };
        a.get(n).map(read).transpose()
    };
    conf.context = number("context")?.map(|n| n as u64).or(conf.context);
    conf.input_price = number("input-price")?.or(conf.input_price);
    conf.output_price = number("output-price")?.or(conf.output_price);
    let mut key = if connect::is_local(&conf.base_url) { None } else { Some(read_key(a, &id)?) };
    let c = loop {
        let (k, save) = (key.as_ref().map(|k| &k.0), key.as_ref().is_some_and(|k| k.1));
        // Whoever gives the address on the command line may know a server without a list.
        match connect::provider(&router, &id, conf.clone(), k, save, a.get("url").is_some()) {
            Ok(c) => break c,
            Err(e) if e.again == [Field::Key] => {
                eprintln!("{}", clean(&e.words));
                key = Some(read_key(a, &id)?);
            }
            Err(e) if asks && !e.again.is_empty() => {
                eprintln!("{}", red(&clean(&e.words)));
                conf.base_url = connect::settings(&router, &id, Some(&ask(ADDRESS, false)?))?.base_url;
                if key.is_none() && !connect::is_local(&conf.base_url) {
                    key = Some(read_key(a, &id)?);
                }
            }
            Err(e) => return Err(e.into()),
        }
    };
    report(&c);
    first_model(home, &id, &c)
}

pub fn logout(home: &Home, name: &str) -> Res {
    let c = Config::load(home)?;
    let saved = home.saved_keys();
    let has = |id: &str| saved.iter().any(|k| k == id) || c.providers.contains_key(id) || c.web.search == id;
    // `login` writes names in small letters. In a file that somebody wrote by hand it can be different.
    let small = name.to_lowercase();
    let id = if has(name) { name } else { &small };
    let (had, ended) = connect::sign_out(home, id)?;
    if !had && id != "chatgpt" {
        let mut t = format!("There is no saved key for `{}`, so nothing was removed.", clean(name));
        if !saved.is_empty() {
            t += &format!(" Saved here: {}.", clean(&saved.join(", ")));
        }
        if let Some(w) = still_used(home, id) {
            t += &format!(" {w}");
        }
        return Err(t);
    }
    match id {
        "chatgpt" if ended? => println!("Signed out of ChatGPT."),
        "chatgpt" => println!("You were not signed in with ChatGPT."),
        _ => println!("Removed the {id} key from this computer."),
    }
    if let Some(w) = still_used(home, id) {
        println!("{}", dim(&w));
    }
    ok()
}

/// A key from another place, which `logout` does not remove.
fn still_used(home: &Home, id: &str) -> Option<String> {
    if let Some((var, _)) = key_from_env(id) {
        return Some(format!("{var} is still set in your shell and will still be used."));
    }
    let shared = id == "tensorfactory" && home.key(id, None).is_some();
    shared.then(|| "The key in ~/.config/tensorfactory/api_key is still there and will still be used.".into())
}

/// Whether the browser extension can reach us, and what is connected now.
fn browser_line(home: &Home) -> Result<String, String> {
    if !chrome::is_set_up(home) {
        return Ok("not connected; `touchdown chrome` connects one".into());
    }
    let wrong = chrome::problems(home);
    if !wrong.is_empty() {
        return Err(wrong.join(" "));
    }
    let now: Vec<String> = there::who(home).iter().map(|t| t.name()).collect();
    let version = chrome::version(home).unwrap_or_default();
    Ok(match now.is_empty() {
        true => format!("set up with Touchdown {version}; no profile lets a terminal use it now"),
        false => format!("set up with Touchdown {version}; for terminals now: {}", now.join(", ")),
    })
}

/// `mistake`: why the settings could not be read.
pub fn doctor(router: &Router, dir: &Path, mistake: Option<String>) -> Res {
    let mut good = true;
    let mut line = |state: Result<String, String>, what: &str, needed: bool| match state {
        Ok(s) => println!("{} {what} {}", green("✓"), dim(&clean(&s))),
        Err(e) => {
            good &= !needed;
            println!("{} {what} {}", if needed { red("✗") } else { yellow("!") }, clean(&e));
        }
    };
    // Nothing starts with these. The other lines are for the usual settings then.
    let home = router.home();
    let hooks = touchdown_core::hooks::read(&home.path("hooks.json"), false).err();
    let rules = project_root(dir).ok().and_then(|r| Rules::of_project(&r, &home.0).err());
    for (what, e) in [("settings", mistake), ("hooks", hooks), ("rules", rules)] {
        if let Some(e) = e {
            line(Err(e.trim_end().into()), what, true);
        }
    }
    let git = Command::new("git").arg("--version").output().ok().filter(|o| o.status.success());
    line(
        git.map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .ok_or("not found; undo and parallel agents need it".into()),
        "git",
        false,
    );
    line(
        if sandbox::available() {
            Ok("commands run in a sandbox".into())
        } else {
            Err("not available, so nothing contains commands: a second model checks them one by one, the project's check needs your yes, and plugins are off. On Linux, install bubblewrap; some systems, such as Ubuntu 24.04, also block it.".into())
        },
        "sandbox",
        false,
    );
    let p = router.tensorfactory();
    if p.key.is_some() {
        let key = p.test_key().map(|_| "signed in".into()).map_err(|e| e.message);
        line(key, "TensorFactory", router.connected().is_empty());
        for l in [("fast", Level::Fast), ("balanced", Level::Balanced), ("best", Level::Best)] {
            line(router.target(l.0, l.1).map(|t| t.name()), l.0, false);
        }
    } else if router.connected().is_empty() {
        line(Err("none yet; run touchdown login".into()), "model provider", true);
    }
    for id in router.connected() {
        line(router.other_catalog(&id).map(|c| connect::model_count(c.models.len())), &id, false);
    }
    line(browser_line(home), "browser", false);
    if let Some((name, ..)) = router.search_service() {
        line(Ok(name), "web search", false);
    }
    line(project_root(dir).map(|r| r.display().to_string()), "project", false);
    if let Ok(r) = project_root(dir) {
        struct TempDir(std::path::PathBuf);
        impl Drop for TempDir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        // Made new, or not used: in a temporary folder for everybody, one that is there already could belong
        // to somebody else and hold a link to a file of ours.
        let now = std::time::UNIX_EPOCH.elapsed().map_or(0, |d| d.as_nanos());
        let scratch = std::env::temp_dir().join(format!("td-doctor-{}-{now}", std::process::id()));
        let check = match std::fs::create_dir(&scratch) {
            Ok(()) => {
                let scratch = TempDir(scratch);
                touchdown_brain::Brain::visit(&r, &router.home().0, &scratch.0)
                    .map(|b| touchdown_core::agent::check_of(&b, &r))
            }
            Err(e) => Err(e),
        };
        let check = check.unwrap_or_else(|_| {
            touchdown_brain::check_command(&r).or_else(|| touchdown_brain::build_command(&r))
        });
        line(
            check.ok_or("none found; set one with touchdown check \"npm test\"".into()),
            "check command",
            false,
        );
    }
    if good { ok() } else { Ok(std::process::ExitCode::FAILURE) }
}
