//! Connecting model providers and search services, for `touchdown login` and for `/login` in the app.
//! Nothing here asks questions or draws; a key is checked before it is saved.

use crate::config::{Config, Home, ProviderConfig, key_vars};
use crate::router::builtin;
use crate::{Result, Router, account};
use std::net::{IpAddr, TcpStream};
use std::process::{Command, Stdio};
use std::time::Duration;
use touchdown_models::login as page_login;
use touchdown_models::ollama::models_here;
use touchdown_models::{Cancel, Catalog, Error, ErrorKind, Kind, Provider, Secret, Wire, chatgpt, web};

/// Providers on offer: id, name, explanation, page that gives out keys.
pub const PROVIDERS: &[(&str, &str, &str, &str)] = &[
    (
        "tensorfactory",
        "TensorFactory",
        "every kind of model with one key",
        "https://tensorfactory.ai/settings/keys",
    ),
    ("chatgpt", "ChatGPT", "use your ChatGPT plan, no key", ""),
    ("openai", "OpenAI", "with an API key", "https://platform.openai.com/api-keys"),
    ("anthropic", "Anthropic", "with an API key", "https://console.anthropic.com/settings/keys"),
    ("google", "Google Gemini", "with an API key", "https://aistudio.google.com/apikey"),
    ("openrouter", "OpenRouter", "with an API key", "https://openrouter.ai/settings/keys"),
    ("deepseek", "DeepSeek", "with an API key", "https://platform.deepseek.com/api_keys"),
    ("groq", "Groq", "with an API key", "https://console.groq.com/keys"),
    ("mistral", "Mistral", "with an API key", "https://console.mistral.ai/api-keys"),
    ("xai", "xAI", "with an API key", "https://console.x.ai"),
    ("ollama", "Ollama", "models on this computer or in its cloud, no key", ""),
    ("lmstudio", "LM Studio", "models on this computer, no key", ""),
    ("other", "Other", "any address that speaks the OpenAI format", ""),
];

/// What happened, in words, and the models that can write code.
#[derive(Debug, Default)]
pub struct Connected {
    pub text: String,
    pub detail: String,
    pub models: Vec<String>,
}

/// What the user has to fill in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Field {
    Address,
    Name,
    Key,
}

pub fn is_search(id: &str) -> bool {
    web::SEARCH.iter().any(|s| s.0 == id)
}

pub fn name(id: &str) -> &str {
    PROVIDERS.iter().find(|p| p.0 == id).map_or(id, |p| p.1)
}

/// The page that gives out keys.
pub fn page(id: &str) -> Option<&'static str> {
    let search = || web::SEARCH.iter().find(|s| s.0 == id).map(|s| s.2);
    PROVIDERS.iter().find(|p| p.0 == id).map(|p| p.3).or_else(search).filter(|p| !p.is_empty())
}

pub fn key_from_env(id: &str) -> Option<(String, Secret)> {
    key_vars(id).into_iter().find_map(|var| {
        let key = std::env::var(&var).ok().filter(|v| !v.trim().is_empty())?;
        Some((var, Secret::new(key)))
    })
}

/// Why nothing can be asked yet, and the command that changes it. For scripts and editors, which cannot choose.
pub fn no_model(router: &Router) -> String {
    let ids = router.connected();
    let ready: Vec<String> = ids
        .iter()
        .map(|id| match key_from_env(id) {
            Some((var, _)) => format!("{} has a key in {var}", name(id)),
            None => format!("{} is connected", name(id)),
        })
        .collect();
    match &ids[..] {
        [] => "No model provider yet. Run `touchdown login` in a terminal to choose one, or set the key of one: ANTHROPIC_API_KEY, GEMINI_API_KEY, OPENAI_API_KEY, OPENROUTER_API_KEY or TENSORFACTORY_API_KEY.".into(),
        [id, more @ ..] => format!(
            "{}, but no model is chosen yet. Choose one in a terminal with `touchdown login{}`, or name it: touchdown run -m {id}:<model> \"task\"",
            ready.join(", "),
            if more.is_empty() { format!(" {id}") } else { String::new() },
        ),
    }
}

pub fn read_key(text: &str) -> Result<Secret> {
    let k = Secret::new(text);
    if k.expose().is_empty() || k.expose().contains(|c: char| c.is_whitespace() || c.is_control()) {
        return Err("That does not look like a key. Nothing was saved.".into());
    }
    Ok(k)
}

/// A name for the user's own provider. The known names would mix up whose key goes where.
pub fn check_name(id: &str) -> Result<()> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err("Provider names use letters, digits and `-`.".into());
    }
    if PROVIDERS.iter().any(|p| p.0 == id) || is_search(id) {
        return Err(format!("`{id}` is taken. Choose another name."));
    }
    Ok(())
}

/// A model server on this computer, which needs no key.
pub fn is_local(url: &str) -> bool {
    ["http://localhost", "http://127.0.0.1", "http://[::1]"]
        .iter()
        .any(|l| url.strip_prefix(l).is_some_and(|r| r.is_empty() || r.starts_with([':', '/'])))
}

/// Whether a model server of this kind is running on this computer right now.
fn is_running(url: &str) -> bool {
    let port = url.split('/').nth(2).and_then(|h| h.rsplit(':').next()?.parse::<u16>().ok());
    port.is_some_and(|p| {
        TcpStream::connect_timeout(&([127, 0, 0, 1], p).into(), Duration::from_millis(100)).is_ok()
    })
}

/// The model servers that run on this computer right now, and whether they have a model to start with.
/// Takes a moment, but never half a second.
pub fn here() -> Vec<(String, bool)> {
    let url = |id| builtin(id).map(|c| c.base_url).filter(|u| is_local(u) && is_running(u));
    let running = ["ollama", "lmstudio"].into_iter().filter_map(|id| Some((id, url(id)?)));
    running.map(|(id, url)| (id.to_string(), models_here(&url).is_some_and(|n| n > 0))).collect()
}

/// The provider a new user most likely wants: the first with a key in the shell, or an Ollama that is
/// ready. Otherwise the first in the list.
pub fn likely(has_key: impl Fn(&str) -> bool, here: &[(String, bool)]) -> usize {
    let local = |id: &str| builtin(id).is_some_and(|c| is_local(&c.base_url));
    let ready = |id: &str| match local(id) {
        true => id == "ollama" && here.iter().any(|(i, models)| i == id && *models),
        false => has_key(id),
    };
    PROVIDERS.iter().position(|p| ready(p.0)).unwrap_or(0)
}

pub fn fields(router: &Router, id: &str) -> Vec<Field> {
    let known = || router.config.read().unwrap().providers.get(id).cloned().or_else(|| builtin(id));
    match id {
        "chatgpt" => vec![],
        "searxng" => vec![Field::Address],
        "other" => vec![Field::Address, Field::Name, Field::Key],
        "tensorfactory" => vec![Field::Key],
        _ if is_search(id) => vec![Field::Key],
        _ => match known() {
            Some(c) if is_local(&c.base_url) => vec![],
            Some(_) => vec![Field::Key],
            None => vec![Field::Address, Field::Key],
        },
    }
}

/// Why a sign-in did not work, for programs.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum Why {
    KeyRefused,
    KeyNeeded,
    /// There is a key, but for another address.
    NewAddress,
    Offline,
    NotRunning,
    NoModels,
    BadAddress,
    Cancelled,
    #[default]
    Other,
}

impl Why {
    fn of(e: &Error) -> Why {
        match e.kind {
            // Without an answer, nobody looked at the key.
            ErrorKind::Invalid if e.status == 0 => Why::Other,
            ErrorKind::Auth | ErrorKind::Invalid | ErrorKind::Refused => Why::KeyRefused,
            ErrorKind::Network => Why::Offline,
            ErrorKind::Cancelled => Why::Cancelled,
            _ => Why::Other,
        }
    }
}

/// Why a sign-in did not work.
#[derive(Debug, Default)]
pub struct Failed {
    pub words: String,
    pub why: Why,
    /// Nobody could say whether the key is right, so the same one is worth another try.
    pub unchecked: bool,
    /// What to ask for again.
    pub again: Vec<Field>,
}

impl From<String> for Failed {
    fn from(words: String) -> Failed {
        Failed { words, ..Default::default() }
    }
}

impl From<&str> for Failed {
    fn from(words: &str) -> Failed {
        words.to_string().into()
    }
}

impl From<Failed> for String {
    fn from(f: Failed) -> String {
        f.words
    }
}

fn refused(e: Error, id: &str, typed: bool) -> Failed {
    let (unchecked, why) = (e.can_retry(), Why::of(&e));
    let words = refusal(e, id, key_from_env(id).map(|k| k.0).filter(|_| !typed));
    Failed { words, why, unchecked, again: vec![] }
}

/// `var` is where the key came from, if nobody typed it.
fn refusal(e: Error, id: &str, var: Option<String>) -> String {
    match (e.kind, var) {
        (ErrorKind::Auth | ErrorKind::Invalid | ErrorKind::Refused, Some(var)) => {
            format!(
                "{} did not accept the key in {var}. Correct it in your shell, or remove it there and paste a key here.",
                name(id)
            )
        }
        (_, Some(var)) => {
            format!("The key in {var} could not be checked: {}.", e.message.trim_end_matches('.'))
        }
        (ErrorKind::Auth | ErrorKind::Invalid | ErrorKind::Refused, None) => {
            "The key was not accepted, so it was not saved. Copy it again and retry.".into()
        }
        _ => {
            format!("The key could not be checked, so it was not saved: {}.", e.message.trim_end_matches('.'))
        }
    }
}

/// Says how to start it, where that is known. At another address it may be anything.
fn not_running(id: &str, url: &str) -> String {
    let usual = builtin(id).is_some_and(|c| c.base_url == url);
    match id {
        "ollama" if usual => "Nothing answers: Ollama is not running. Install it if you do not have it yet, start its app or `ollama serve`, then try again.".into(),
        "lmstudio" if usual => "Nothing answers: the server of LM Studio is not running. Start it with `lms server start`, then try again.".into(),
        _ => format!("Nothing answers at {url}. Start it, then try again."),
    }
}

/// The address may be wrong, unless it is the usual one of that provider.
fn no_models(id: &str, url: &str) -> String {
    let hint = match (builtin(id).is_some_and(|c| c.base_url == url), url.ends_with("/v1")) {
        (true, _) => "",
        (_, true) => " Check the address, and whether a model is loaded there.",
        _ => " Check the address; many end in /v1.",
    };
    format!("No models were found at {url}.{hint}")
}

fn keep(home: &Home, id: &str, key: Option<&Secret>) -> Result<()> {
    key.map_or(Ok(()), |k| home.save_key(id, Some(k)))
}

/// A key in the environment wins over a saved one, which is confusing when nobody says so.
fn hidden_by_env(id: &str, key: Option<&Secret>) -> String {
    match key_from_env(id) {
        Some((var, old)) if key.is_some_and(|k| k.expose() != old.expose()) => {
            format!("{var} is set in your shell and is used instead of this key. Remove it there first.")
        }
        _ => String::new(),
    }
}

pub fn tensorfactory(router: &Router, key: &Secret, save: bool) -> Result<Connected, Failed> {
    let p = Provider { key: Some(key.clone()), ..router.tensorfactory() };
    p.test_key().map_err(|e| refused(e, "tensorfactory", save))?;
    if save {
        keep(router.home(), "tensorfactory", Some(key))?;
    }
    // A model of another provider chosen earlier would leave the new key unused.
    let mut detail = vec![];
    let mut config = Config::load(router.home())?;
    if is_other(&config.model) {
        config.model = Config::default().model;
        config.save(router.home())?;
        detail.push("Models are chosen automatically again. Change that with /model.".to_string());
    }
    router.learn()?;
    let mut text = "TensorFactory is ready.".to_string();
    if let Ok(c) = router.refresh() {
        let kinds: Vec<String> = Kind::ALL
            .iter()
            .map(|k| (c.of(*k).count(), k.title().to_lowercase()))
            .filter(|(n, _)| *n > 0)
            .map(|(n, t)| format!("{n} {t}"))
            .collect();
        text = format!("TensorFactory is ready with {}.", model_count(c.models.len()));
        detail.insert(0, format!("{}.", kinds.join(", ")));
    }
    detail.push(hidden_by_env("tensorfactory", save.then_some(key)));
    detail.retain(|d| !d.is_empty());
    Ok(Connected { text, detail: detail.join("\n"), models: vec![] })
}

/// `openai:<model>` and the like, but not TensorFactory's own `maker/model:variant`.
pub fn is_other(model: &str) -> bool {
    model.split_once(':').is_some_and(|(id, _)| !id.contains('/'))
}

/// The settings to use for a provider: known ones, with the user's address if there is one.
pub fn settings(router: &Router, id: &str, url: Option<&str>) -> Result<ProviderConfig> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err("Provider names use letters, digits and `-`.".into());
    }
    // Loaded fresh: options given for one command must not become permanent settings.
    let old = Config::load(router.home())?.providers.get(id).cloned().or_else(|| builtin(id));
    let c = match (url, old) {
        (Some(u), old) => {
            ProviderConfig { base_url: u.trim().trim_end_matches('/').into(), ..old.unwrap_or_default() }
        }
        (None, Some(old)) => old,
        (None, None) => return Err(format!("Where is {id}? Add --url https://…/v1")),
    };
    check_address(&c.base_url)?;
    Ok(c)
}

pub fn check_address(url: &str) -> Result<()> {
    if is_local(url) || url.starts_with("https://") || is_own_network(url) {
        return Ok(());
    }
    Err("The address must start with https://, or your key could be read by others. Only on this computer and in your own network http:// is fine.".into())
}

/// A computer in the same home or office. Its address is a number, or a name that ends in `.local`.
fn is_own_network(url: &str) -> bool {
    let Some(host) = web::host(url) else { return false };
    let ip = host.trim_matches(['[', ']']).parse::<IpAddr>();
    match ip {
        Ok(IpAddr::V4(a)) => a.is_private() || a.is_loopback() || a.is_link_local(),
        Ok(IpAddr::V6(a)) => a.is_loopback() || a.is_unique_local() || a.is_unicast_link_local(),
        Err(_) => host.ends_with(".local") && host.len() > 6,
    }
}

/// An address as people type it: without `http://`, or without the `/v1` at the end.
pub fn whole_address(typed: &str) -> Result<String> {
    let t = typed.trim().trim_end_matches('/');
    let bad = || "That is not the address of a server. Example: http://localhost:11434".to_string();
    let url = match t.contains("://") {
        true => t.to_string(),
        false => {
            let near = format!("http://{t}");
            if is_local(&near) || is_own_network(&near) { near } else { format!("https://{t}") }
        }
    };
    web::host(&url).ok_or_else(bad)?;
    let (_, rest) = url.split_once("://").ok_or_else(bad)?;
    if rest.contains(['?', '#']) || rest.contains(char::is_whitespace) {
        return Err(bad());
    }
    let url = if rest.contains('/') { url } else { format!("{url}/v1") };
    check_address(&url)?;
    Ok(url)
}

/// What a key is trusted to: the scheme, the computer and the port.
fn server(url: &str) -> Option<(bool, String, u16)> {
    let (scheme, rest) = url.split_once("://")?;
    let safe = scheme.eq_ignore_ascii_case("https");
    let place = rest.split(['/', '?', '#']).next()?;
    let port = place.rsplit_once(':').and_then(|p| p.1.parse().ok());
    Some((safe, web::host(url)?, port.unwrap_or(if safe { 443 } else { 80 })))
}

/// A saved key was given for one server. Another one under the same name does not get it.
fn key_stays(home: &Home, id: &str, new: &str) -> Result<(), Failed> {
    if !home.saved_keys().iter().any(|k| k == id) {
        return Ok(());
    }
    let old = Config::load(home)?.providers.get(id).cloned().or_else(|| builtin(id)).map(|c| c.base_url);
    if old.as_deref().and_then(server).is_some_and(|o| server(new) == Some(o)) {
        return Ok(());
    }
    let words = format!(
        "The saved key of {} is for {}, not for {new}. Give the key for the new address too, or remove the old one first with `touchdown logout {id}`.",
        name(id),
        old.as_deref().unwrap_or("another address")
    );
    Err(Failed { again: vec![Field::Key], why: Why::NewAddress, ..words.into() })
}

/// A short name for a server that has none: `models.example.com` becomes `models-example-com`.
pub fn name_of_address(url: &str) -> String {
    let host = web::host(url).unwrap_or_default();
    let name: String = host.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    let name = name.trim_matches('-').to_string();
    if check_name(&name).is_ok() { name } else { format!("{name}-server").trim_matches('-').into() }
}

/// Any provider except TensorFactory and ChatGPT. The key is saved only when `save` is set. Without
/// `unlisted`, a server that names no models is not taken.
pub fn provider(
    router: &Router,
    id: &str,
    conf: ProviderConfig,
    key: Option<&Secret>,
    save: bool,
    unlisted: bool,
) -> Result<Connected, Failed> {
    check_address(&conf.base_url).map_err(|words| Failed { why: Why::BadAddress, ..words.into() })?;
    if !save {
        key_stays(router.home(), id, &conf.base_url)?;
    }
    let local = is_local(&conf.base_url);
    let wire = if conf.format == "anthropic" { Wire::Anthropic } else { Wire::OpenAi };
    let p = Provider { id: id.into(), wire, base_url: conf.base_url.clone(), key: key.cloned() };
    let address = || if builtin(id).is_none() { vec![Field::Address, Field::Key] } else { vec![] };
    let models = match Catalog::fetch(&p) {
        Ok(c) => {
            // OpenRouter shows its list to everyone, so the list says nothing about the key.
            if id == "openrouter" {
                p.test_key().map_err(|e| refused(e, id, save))?;
            }
            c.models
        }
        Err(e) if local && key.is_none() && matches!(e.kind, ErrorKind::Auth | ErrorKind::Refused) => {
            let words = format!("{} asks for a key.", conf.base_url);
            return Err(Failed { again: vec![Field::Key], why: Why::KeyNeeded, ..words.into() });
        }
        Err(e) if local && e.kind == ErrorKind::Network && !is_running(&conf.base_url) => {
            let words = not_running(id, &conf.base_url);
            return Err(Failed { again: address(), why: Why::NotRunning, ..words.into() });
        }
        // Some servers have no list, and at a wrong address there is none either.
        Err(e) if e.kind == ErrorKind::Invalid && builtin(id).is_none() => vec![],
        // It is something else, such as a website.
        Err(e) if local && e.kind == ErrorKind::Network => vec![],
        Err(e) => return Err(refused(e, id, save)),
    };
    if id == "ollama" && models.is_empty() {
        let words = "Ollama is running, but it has no models yet. Get one that can use tools with `ollama pull <name>`, then try again.";
        return Err(Failed { why: Why::NoModels, ..words.into() });
    }
    let none = models.is_empty().then(|| no_models(id, &conf.base_url));
    if let Some(words) = none.clone().filter(|_| !unlisted) {
        return Err(Failed { again: address(), why: Why::NoModels, ..words.into() });
    }
    let saved = key.filter(|_| save);
    keep(router.home(), id, saved)?;
    let mut config = Config::load(router.home())?;
    config.providers.insert(id.into(), conf);
    config.save(router.home())?;
    router.learn()?;
    Ok(Connected {
        text: match none {
            Some(words) => {
                format!("{} is saved. {words} If it has no list, name a model yourself.", name(id))
            }
            None => format!("{} is ready: {}.", name(id), model_count(models.len())),
        },
        detail: hidden_by_env(id, saved),
        models: models.into_iter().filter(|m| m.kind == Kind::Language && m.tools).map(|m| m.id).collect(),
    })
}

/// A service for web searches. The first search shows whether a key works, because each one may cost money.
pub fn search(
    router: &Router,
    id: &str,
    url: Option<&str>,
    key: Option<&Secret>,
    save: bool,
) -> Result<Connected> {
    let mut config = Config::load(router.home())?;
    config.web.url.clear();
    if id == "searxng" {
        let url = url.map(str::trim).ok_or("Where is it? Add --url https://…")?;
        web::host(url).ok_or("That is not a web address.")?;
        config.web.url = url.trim_end_matches('/').into();
    }
    let saved = key.filter(|_| save);
    keep(router.home(), id, saved)?;
    config.web.search = id.into();
    config.save(router.home())?;
    router.learn()?;
    Ok(Connected {
        text: format!(
            "Touchdown can now search the web with {id}. What it searches for goes to that service."
        ),
        detail: hidden_by_env(id, saved),
        models: vec![],
    })
}

/// "Sign in with ChatGPT": the user's plan pays, and OpenAI's page asks for the permission.
/// `show` gets the address, in case the browser does not open.
pub fn chatgpt(router: &Router, cancel: &Cancel, show: impl FnOnce(&str)) -> Result<Connected> {
    chatgpt_page(router, cancel, |url| {
        show(url);
        open_page(url);
    })
}

/// The same, where `open` alone shows the page.
fn chatgpt_page(router: &Router, cancel: &Cancel, open: impl FnOnce(&str)) -> Result<Connected> {
    let p = chatgpt::start(&account::load(router.home())).map_err(|e| e.message)?;
    open(&p.url);
    let new = p.finish(Duration::from_secs(600), cancel).map_err(|e| match e.kind {
        ErrorKind::Cancelled => "The sign-in was stopped.".into(),
        _ => e.message,
    })?;
    account::save(router.home(), &new)?;
    router.learn()?;
    let models = router.other_catalog("chatgpt")?.models;
    Ok(Connected {
        text: format!("Signed in with ChatGPT: {}.", model_count(models.len())),
        detail: "Using ChatGPT plan. See and manage its usage: https://chatgpt.com/settings/usage".into(),
        models: models.into_iter().map(|m| m.id).collect(),
    })
}

/// Signs in on a page of the provider, where it has one. `open` gets its address, and the code that the user
/// compares there.
pub fn on_a_page(
    router: &Router,
    id: &str,
    cancel: &Cancel,
    open: impl FnOnce(&str, Option<&str>),
) -> Result<Connected, Failed> {
    let failed = |e: Error| Failed { why: Why::of(&e), ..e.message.into() };
    match id {
        "chatgpt" => chatgpt_page(router, cancel, |url| open(url, None)).map_err(|words| Failed {
            why: if cancel.is_stopped() { Why::Cancelled } else { Why::Other },
            ..words.into()
        }),
        "tensorfactory" => {
            let p = Provider { key: None, ..router.tensorfactory() };
            let mut wait = page_login::start(&p, &this_machine()).map_err(failed)?;
            open(&wait.url, Some(&wait.code));
            let key = page_login::wait(&p, &mut wait, cancel).map_err(failed)?;
            tensorfactory(router, &key, true)
        }
        _ => Err(format!("{} has no sign-in on a page. Use a key.", name(id)).into()),
    }
}

/// The name of this computer, so that the user knows it again in a list of sign-ins.
pub fn this_machine() -> String {
    let name = Command::new("hostname").output().ok();
    let name = name.map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).unwrap_or_default();
    if name.is_empty() { "computer".into() } else { name }
}

/// Asks a connected provider again, with what is saved. Changes nothing.
pub fn test(router: &Router, id: &str) -> Result<(), Failed> {
    let none = || Failed { why: Why::KeyNeeded, ..format!("{} is not connected.", name(id)).into() };
    if id == "tensorfactory" {
        let p = router.tensorfactory();
        p.key.as_ref().ok_or_else(none)?;
        return p.test_key().map_err(|e| refused(e, id, true));
    }
    if !router.connected().iter().any(|c| c == id) {
        return Err(none());
    }
    let p = router.provider(id).map_err(Failed::from)?;
    if id == "chatgpt" {
        router.learn()?;
        return Ok(router.other_catalog(id).map(|_| ())?);
    }
    let near = p.key.is_none();
    let list = Catalog::fetch(&p).map_err(|e| match e.kind {
        ErrorKind::Network if near && !is_running(&p.base_url) => {
            Failed { why: Why::NotRunning, ..not_running(id, &p.base_url).into() }
        }
        _ => refused(e, id, true),
    })?;
    if id == "openrouter" {
        p.test_key().map_err(|e| refused(e, id, true))?;
    }
    if list.models.is_empty() {
        return Err(Failed { why: Why::NoModels, ..no_models(id, &p.base_url).into() });
    }
    Ok(())
}

/// Removes a provider's key and settings. Returns whether there was anything, and for ChatGPT what became of
/// the sign-out there.
pub fn sign_out(home: &Home, id: &str) -> Result<(bool, Result<bool>)> {
    let mut c = Config::load(home)?;
    let had = home.saved_keys().iter().any(|k| k == id) || c.providers.contains_key(id) || c.web.search == id;
    let ended = if id == "chatgpt" { account::sign_out(home) } else { Ok(true) };
    // Also without a key, because this says so if the file cannot be read.
    home.save_key(id, None)?;
    if !had && id != "chatgpt" {
        return Ok((false, ended));
    }
    c.providers.remove(id);
    if c.web.search == id {
        c.web = Default::default();
    }
    if c.model.starts_with(&format!("{id}:")) {
        c.model = Config::default().model;
    }
    c.save(home)?;
    Ok((had, ended))
}

/// Everything the app collected for one sign-in.
pub struct Login {
    pub id: String,
    pub url: Option<String>,
    pub key: Option<Secret>,
}

pub fn login(
    router: &Router,
    l: &Login,
    cancel: &Cancel,
    show: impl FnOnce(&str),
) -> Result<Connected, Failed> {
    let (id, url) = (l.id.as_str(), l.url.as_deref());
    // A key from the environment is used, but it stays where it is.
    let (found, save) = (key_from_env(id).map(|(_, k)| k), l.key.is_some());
    let key = l.key.as_ref().or(found.as_ref());
    match id {
        "tensorfactory" => tensorfactory(router, key.ok_or("A key is needed.")?, save),
        "chatgpt" => Ok(chatgpt(router, cancel, show)?),
        _ if is_search(id) => Ok(search(router, id, url, key, save)?),
        _ => provider(router, id, settings(router, id, url)?, key, save, false),
    }
}

/// "1 model", "2 models": how many models a provider has, in words.
pub fn model_count(n: usize) -> String {
    format!("{n} model{}", if n == 1 { "" } else { "s" })
}

pub fn open_page(url: &str) {
    let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
    let _ = Command::new(opener).arg(url).stdout(Stdio::null()).stderr(Stdio::null()).spawn();
}

#[cfg(test)]
mod tests {
    use super::*;
    use touchdown_models::fake::{Answer, Fake};

    fn bed(name: &str, answers: Vec<Answer>) -> (Router, Fake) {
        let dir = std::env::temp_dir().join(format!("td-connect-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let fake = Fake::new(answers);
        (Router::for_test(Home(dir), Config::default(), fake.provider()), fake)
    }

    #[test]
    fn one_model_is_not_models() {
        assert_eq!(model_count(1), "1 model");
        assert_eq!(model_count(2), "2 models");
        assert_eq!(model_count(0), "0 models");
    }

    #[test]
    fn only_good_keys_are_saved() {
        let bad = Answer::Raw(401, r#"{"error":{"message":"no"}}"#.into());
        let good = Answer::Raw(400, r#"{"error":{"message":"empty"}}"#.into());
        let (r, _fake) = bed("keys", vec![bad, good]);
        let saved = || std::fs::read_to_string(r.home().path("keys.toml")).unwrap_or_default();
        let config = Config { model: "openai:x".into(), ..Default::default() };
        config.save(r.home()).unwrap();
        let key = read_key(" tf_new_key_123 \n").unwrap();
        assert!(tensorfactory(&r, &key, true).unwrap_err().words.contains("not accepted"));
        assert!(!saved().contains("tf_new_key_123"));
        let done = tensorfactory(&r, &key, true).unwrap();
        assert!(done.text.contains("ready with 6 models"), "{done:?}");
        assert!(saved().contains("tf_new_key_123"));
        assert_eq!(Config::load(r.home()).unwrap().model, "auto");
        assert!(read_key("two words").is_err() && read_key(" ").is_err());
        std::fs::remove_dir_all(&r.home().0).unwrap();
    }

    #[test]
    fn the_likely_provider_is_the_first_that_is_ready() {
        let id = |keys: &[&str], here: &[(&str, bool)]| {
            let here: Vec<_> = here.iter().map(|(i, m)| (i.to_string(), *m)).collect();
            PROVIDERS[likely(|k| keys.contains(&k), &here)].0
        };
        assert_eq!(id(&[], &[]), "tensorfactory");
        assert_eq!(id(&["groq", "openai"], &[("ollama", true)]), "openai");
        assert_eq!(id(&[], &[("ollama", true)]), "ollama");
        assert_eq!(id(&[], &[("ollama", false), ("lmstudio", true)]), "tensorfactory");
        // A key for Ollama's website does not mean that it runs here.
        assert_eq!(id(&["ollama"], &[]), "tensorfactory");
    }

    #[test]
    fn a_model_server_that_is_off_says_how_to_start_it() {
        let usual = |id: &str| builtin(id).unwrap().base_url;
        let words = not_running("ollama", &usual("ollama"));
        assert!(words.contains("Install it") && words.contains("`ollama serve`"), "{words}");
        assert!(not_running("lmstudio", &usual("lmstudio")).contains("lms server start"));
        // At an address of one's own it need not be on this computer's usual port, or be that program.
        let own = "http://localhost:9/v1";
        assert_eq!(
            not_running("ollama", own),
            format!("Nothing answers at {own}. Start it, then try again.")
        );
        let off = ProviderConfig { base_url: "http://127.0.0.1:1/v1".into(), ..Default::default() };
        let e = provider(&bed("off", vec![]).0, "ollama", off, None, false, false).unwrap_err().words;
        assert_eq!(e, "Nothing answers at http://127.0.0.1:1/v1. Start it, then try again.");
        // It runs, but nobody has downloaded a model. Then it is not connected.
        let (l, r) = (std::net::TcpListener::bind("127.0.0.1:0").unwrap(), bed("empty", vec![]).0);
        let url = format!("http://{}/v1", l.local_addr().unwrap());
        std::thread::spawn(move || {
            use std::io::{Read, Write};
            let (mut s, _) = l.accept().unwrap();
            let _ = s.read(&mut [0; 4096]);
            let body = r#"{"object":"list","data":null}"#;
            write!(s, "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len())
        });
        let conf = ProviderConfig { base_url: url, ..Default::default() };
        let e = provider(&r, "ollama", conf, None, false, false).unwrap_err().words;
        assert!(e.contains("no models yet") && e.contains("ollama pull"), "{e}");
        assert!(Config::load(r.home()).unwrap().providers.is_empty());
    }

    #[test]
    fn a_server_without_a_list_is_taken_only_from_whoever_names_it() {
        use std::io::{Read, Write};
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let conf = ProviderConfig {
            base_url: format!("http://{}/v1", l.local_addr().unwrap()),
            ..Default::default()
        };
        std::thread::spawn(move || {
            for _ in 0..2 {
                let (mut s, _) = l.accept().unwrap();
                let _ = s.read(&mut [0; 4096]);
                let _ = write!(s, "HTTP/1.1 404 X\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{{}}");
            }
        });
        let (r, _fake) = bed("unlisted", vec![]);
        let e = provider(&r, "work", conf.clone(), None, false, false).unwrap_err();
        assert!(e.words.starts_with("No models were found at http://127"), "{e:?}");
        assert_eq!(e.again, [Field::Address, Field::Key]);
        assert!(Config::load(r.home()).unwrap().providers.is_empty());
        let c = provider(&r, "work", conf.clone(), None, false, true).unwrap();
        assert!(c.text.contains("work is saved. No models were found"), "{c:?}");
        assert_eq!(Config::load(r.home()).unwrap().providers.len(), 1);
        std::fs::remove_dir_all(&r.home().0).unwrap();
    }

    #[test]
    fn a_wrong_key_from_the_shell_is_named() {
        let e = |status| Error::from_response(status, "{}");
        let shell = refusal(e(401), "openai", Some("OPENAI_API_KEY".into()));
        assert!(shell.contains("OpenAI did not accept the key in OPENAI_API_KEY"), "{shell}");
        let typed = refusal(e(401), "openai", None);
        assert!(typed.contains("Copy it again") && !typed.contains("OPENAI"), "{typed}");
        assert!(refused(e(503), "nobody", true).words.contains("could not be checked, so it was not saved"));
    }

    #[test]
    fn a_saved_key_does_not_follow_to_another_address() {
        let (r, one) = bed("moved", vec![]);
        let two = Fake::new(vec![]);
        let go = |url: &str, key: Option<&str>| {
            let l = Login { id: "work".into(), url: Some(url.into()), key: key.map(Secret::new) };
            login(&r, &l, &Cancel::default(), |_| {})
        };
        go(&one.url, Some("work_key_123")).unwrap();
        let e = go(&two.url, None).unwrap_err();
        assert!(e.why == Why::NewAddress && e.again == [Field::Key], "{e:?}");
        assert!(two.seen.lock().unwrap().is_empty());
        assert_eq!(r.provider("work").unwrap().base_url, one.url, "nothing changed");
        // Another path on the same server, and a new address with its key.
        go(&one.url, None).unwrap();
        go(&two.url, Some("work_key_123")).unwrap();
        assert_eq!(r.provider("work").unwrap().base_url, two.url);
        let same = |a: &str, b: &str| server(a).is_some() && server(a) == server(b);
        assert!(same("https://a.example/v1", "https://A.example:443/v2"));
        for other in ["http://a.example/v1", "https://a.example:8443/v1", "https://b.example/v1"] {
            assert!(!same("https://a.example/v1", other), "{other}");
        }
        std::fs::remove_dir_all(&r.home().0).unwrap();
    }

    #[test]
    fn a_new_provider_works_at_once() {
        let (r, fake) = bed("own", vec![]);
        assert!(r.target("work:t/best", crate::router::Level::Fast).is_err());
        assert_eq!(fields(&r, "work"), [Field::Address, Field::Key]);
        let l = Login { id: "work".into(), url: Some(format!("{}/", fake.url)), key: None };
        let done = login(&r, &l, &Cancel::default(), |_| {}).unwrap();
        assert_eq!(done.models, ["t/fast", "t/balanced", "t/best"]);
        assert_eq!(r.target("work:t/best", crate::router::Level::Fast).unwrap().name(), "work:t/best");
        assert!(fields(&r, "work").is_empty());
        let l = Login { id: "far".into(), url: Some("http://example.com/v1".into()), key: None };
        assert!(login(&r, &l, &Cancel::default(), |_| {}).unwrap_err().words.contains("https://"));
        assert!(
            check_name("work").is_ok() && check_name("tensorfactory").is_err() && check_name("a b").is_err()
        );
        assert!(is_other("openai:x") && !is_other("a/b:free") && !is_other("auto"));
        std::fs::remove_dir_all(&r.home().0).unwrap();
    }
}
