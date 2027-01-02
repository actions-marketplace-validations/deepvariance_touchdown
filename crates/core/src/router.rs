//! Finds the right model and provider for each request, and counts what it costs.

use crate::config::{Config, Home, ProviderConfig};
use crate::pictures::Pictures;
use crate::{Result, account};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime};
use touchdown_models::{
    Cancel, Catalog, Delta, Error, ErrorKind, Kind, Message, ModelInfo, Provider, Reply, Request, Secret,
    Wire, ollama, ollama::Runs, web,
};

/// How hard the work is; `Auto` maps these to models.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Level {
    Fast,
    Balanced,
    Best,
}

/// Assumed when nobody says how much a model can take.
const USUAL: u64 = 128_000;

/// Below this, a model has forgotten the first file before it has read the third.
const LITTLE: u64 = 32_000;

/// How long an answer about where models run is used. Several are often described at once.
const PLACES: Duration = Duration::from_secs(2);

/// What Ollama said about a model.
#[derive(Clone, Copy, Default)]
struct Room {
    /// What it really has.
    real: Option<u64>,
    /// What it could have.
    most: Option<u64>,
    /// How often nothing useful came back.
    misses: u8,
    asked: bool,
}

#[derive(Clone)]
pub struct Target {
    pub provider: Provider,
    pub info: ModelInfo,
}

impl Target {
    pub fn context(&self) -> u64 {
        self.info.context.unwrap_or(USUAL)
    }
    /// The name a user would type to pick it.
    pub fn name(&self) -> String {
        match self.provider.is_tensorfactory() {
            true => self.info.id.clone(),
            false => format!("{}:{}", self.provider.id, self.info.id),
        }
    }
}

/// The names of the providers that the user agreed to in one browser profile. The browser changes it while
/// a conversation runs.
pub type Agreed = Arc<RwLock<Vec<String>>>;

/// Some of its models are run by companies that may keep what they get, or train on it. So pages from the
/// user's own browser go there only after a yes. Also found when it was added under another name.
fn needs_yes(p: &Provider) -> Option<&'static str> {
    let there = web::host(&p.base_url);
    let theirs = there.is_some_and(|h| h == "tensorfactory.ai" || h.ends_with(".tensorfactory.ai"));
    (p.is_tensorfactory() || theirs).then_some("TensorFactory")
}

pub struct Router {
    home: Home,
    pub config: RwLock<Config>,
    catalog: RwLock<Catalog>,
    others: Mutex<Vec<(String, Catalog)>>,
    /// Replaces the TensorFactory address in tests.
    test: Option<Provider>,
    spent: Mutex<f64>,
    rooms: Mutex<HashMap<String, Room>>,
    /// Where the models of each server run.
    places: Mutex<HashMap<String, (Instant, ollama::Places)>>,
    told: AtomicBool,
    /// What the user pasted. Every agent can be sent a message with it.
    pub pictures: Pictures,
    /// The browser profiles whose pages are in the conversation. `None` when there are no pages in it.
    pages: Mutex<Option<Vec<Agreed>>>,
    /// Held while the user is asked about the spending limit.
    pub(crate) limit: Mutex<()>,
}

impl Router {
    pub fn new(home: Home, config: Config) -> Router {
        Router {
            home,
            config: RwLock::new(config),
            catalog: Default::default(),
            others: Default::default(),
            test: None,
            spent: Mutex::new(0.0),
            rooms: Default::default(),
            places: Default::default(),
            told: Default::default(),
            pictures: Pictures::default(),
            pages: Mutex::default(),
            limit: Mutex::default(),
        }
    }

    pub fn for_test(home: Home, mut config: Config, provider: Provider) -> Router {
        crate::config::use_made_up_home();
        config.presets.fast = "t/fast".into();
        config.presets.judge = "t/fast".into();
        config.presets.balanced = "t/balanced".into();
        config.presets.best = "t/best".into();
        Router { test: Some(provider), ..Router::new(home, config) }
    }

    /// A model for people: its name, and who runs it.
    pub fn describe(&self, choice: &str) -> serde_json::Value {
        let Ok(t) = self.target(choice, Level::Balanced) else {
            return serde_json::json!({"id": choice, "name": choice, "provider": "", "local": false,
                "ask": false});
        };
        let name = t.info.id.rsplit('/').next().unwrap_or(&t.info.id).to_string();
        let name = match choice {
            "auto" | "fast" | "balanced" | "best" => {
                format!("{}{}", choice[..1].to_uppercase(), &choice[1..])
            }
            _ => name,
        };
        let ask = needs_yes(&t.provider);
        let mut provider = ask.unwrap_or(crate::connect::name(&t.provider.id)).to_string();
        let here = !t.provider.is_tensorfactory() && crate::connect::is_local(&t.provider.base_url);
        let (mut local, mut runs) = (false, None);
        if here || t.provider.id == "ollama" {
            match self.runs(&t) {
                Runs::There => local = here,
                // Also if the user gave this Ollama another name.
                Runs::Cloud => (provider, runs) = (crate::connect::name("ollama").into(), Some("cloud")),
                Runs::Far(host) => provider = host,
                Runs::Unknown => runs = here.then_some("unknown"),
            }
        }
        let mut v = serde_json::json!({"id": choice, "name": name, "provider": provider, "local": local,
            "ask": ask.is_some()});
        if let Some(r) = runs {
            v["runs"] = r.into();
        }
        v
    }

    /// Where a model runs, as its server says. Ollama passes some models on to its own servers, and other
    /// programs on this computer may do the same with no word about it.
    fn runs(&self, t: &Target) -> Runs {
        let mut all = self.places.lock().unwrap();
        let p = &t.provider;
        if all.get(&p.base_url).is_none_or(|x| x.0.elapsed() > PLACES) {
            let now = ollama::places(p);
            all.insert(p.base_url.clone(), (Instant::now(), now));
        }
        all[&p.base_url].1.of(&t.info.id, p.id == "ollama")
    }

    /// From now on the conversation holds pages of this browser profile. Without a profile nobody knows
    /// whose they are, as after an old conversation was opened again.
    pub fn holds_pages(&self, of: Option<&Agreed>) {
        let mut all = self.pages.lock().unwrap();
        let all = all.get_or_insert_default();
        if let Some(a) = of.filter(|a| !all.iter().any(|x| Arc::ptr_eq(x, a))) {
            all.push(a.clone());
        }
    }

    /// The profile in which an old conversation goes on answers for the pages in it.
    pub(crate) fn goes_on_in(&self, of: &Agreed) {
        if self.pages.lock().unwrap().is_some() {
            self.holds_pages(Some(of));
        }
    }

    /// The conversation is empty again.
    pub(crate) fn forget_pages(&self) {
        *self.pages.lock().unwrap() = None;
    }

    /// The name of the provider if it may not get this conversation, because pages are in it and the user
    /// has not agreed. Looked at before every request, whoever makes it.
    pub fn closed_to(&self, p: &Provider) -> Option<&'static str> {
        let name = needs_yes(p)?;
        let pages = self.pages.lock().unwrap();
        let of = pages.as_ref()?;
        let agreed = |a: &Agreed| a.read().unwrap().iter().any(|n| n == name);
        (of.is_empty() || !of.iter().all(agreed)).then_some(name)
    }

    pub(crate) fn may_get_pages(&self, p: &Provider) -> Result<(), Error> {
        self.closed_to(p).map_or(Ok(()), |name| {
            let why = format!(
                "This conversation holds text from pages in your browser. Agree in Touchdown's panel there before {name} gets it, or choose another model."
            );
            Err(Error::new(ErrorKind::Invalid, why))
        })
    }

    pub fn home(&self) -> &Home {
        &self.home
    }

    pub fn tensorfactory(&self) -> Provider {
        self.test.clone().unwrap_or_else(|| {
            let mut p = Provider::tensorfactory(self.home.key("tensorfactory", None));
            // For benchmarks and development. Never plain http to another computer: the key would be readable.
            if let Ok(url) = std::env::var("TENSORFACTORY_BASE_URL")
                && (url.starts_with("https://") || url.starts_with("http://127.0.0.1:"))
            {
                p.base_url = url;
            }
            p
        })
    }

    /// The model list. A copy from the last hour is used at once; an older one is replaced.
    pub fn catalog(&self) -> Result<Catalog, Error> {
        {
            let c = self.catalog.read().unwrap();
            if !c.models.is_empty() {
                return Ok(c.clone());
            }
        }
        let path = self.home.path("models.json");
        let age = std::fs::metadata(&path)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| SystemTime::now().duration_since(t).ok());
        let saved = || -> Option<Catalog> { serde_json::from_slice(&std::fs::read(&path).ok()?).ok() };
        if self.test.is_none()
            && age.is_some_and(|a| a < Duration::from_secs(3600))
            && let Some(c) = saved().filter(|c| !c.models.is_empty())
        {
            *self.catalog.write().unwrap() = c.clone();
            return Ok(c);
        }
        match self.refresh() {
            Ok(c) => Ok(c),
            // Without a connection the old list is still useful.
            Err(e) => saved().filter(|c| !c.models.is_empty()).ok_or(e),
        }
    }

    pub fn refresh(&self) -> Result<Catalog, Error> {
        let c = Catalog::fetch(&self.tensorfactory())?;
        if self.test.is_none() {
            let _ = self.home.write_private("models.json", &serde_json::to_string(&c).unwrap_or_default());
        }
        *self.catalog.write().unwrap() = c.clone();
        Ok(c)
    }

    /// Takes over what a sign-in just saved. Options given for this run only, such as the model, stay.
    pub fn learn(&self) -> Result<()> {
        let saved = Config::load(&self.home)?;
        let mut now = self.config.write().unwrap();
        (now.providers, now.web) = (saved.providers, saved.web);
        // An old list may belong to another key or address.
        self.others.lock().unwrap().clear();
        Ok(())
    }

    pub fn provider(&self, id: &str) -> Result<Provider> {
        if id == "tensorfactory" {
            return Ok(self.tensorfactory());
        }
        if id == "chatgpt" {
            let a = account::ready(&self.home).map_err(|e| e.message)?;
            return Ok(Provider {
                id: id.into(),
                wire: Wire::Responses,
                base_url: touchdown_models::chatgpt::API.into(),
                key: Some(Secret::new(a.access)),
            });
        }
        let config = self.config.read().unwrap();
        let conf = config
            .providers
            .get(id)
            .cloned()
            .or_else(|| builtin(id))
            .ok_or_else(|| format!("`{id}` is not connected. Run `touchdown login {id}`."))?;
        let wire = if conf.format == "anthropic" { Wire::Anthropic } else { Wire::OpenAi };
        let key = self.home.key(id, conf.key_env.as_deref());
        let local = ["http://localhost", "http://127.0.0.1", "http://[::1]"]
            .iter()
            .any(|p| conf.base_url.starts_with(p));
        if key.is_some() && !local && !conf.base_url.starts_with("https://") {
            return Err(format!("`{id}` must use https, or your key could be read by others"));
        }
        if key.is_none() && !local {
            return Err(format!("no API key for `{id}`. Run `touchdown login {id}`."));
        }
        Ok(Provider { id: id.into(), wire, base_url: conf.base_url, key })
    }

    /// Other providers that are ready to use.
    /// Whether any model can be asked: TensorFactory picks one by itself, for the others the user chose one.
    pub fn has_model(&self) -> bool {
        crate::connect::is_other(&self.config.read().unwrap().model) || self.tensorfactory().key.is_some()
    }

    pub fn connected(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.config.read().unwrap().providers.keys().cloned().collect();
        ids.extend(
            ["openai", "anthropic", "google", "openrouter", "deepseek", "groq", "mistral", "xai"]
                .iter()
                .filter(|b| self.home.key(b, None).is_some())
                .map(|s| s.to_string()),
        );
        if account::load(&self.home).signed_in() {
            ids.push("chatgpt".into());
        }
        ids.sort();
        ids.dedup();
        ids
    }

    pub fn other_catalog(&self, id: &str) -> Result<Catalog> {
        if let Some((_, c)) = self.others.lock().unwrap().iter().find(|(i, _)| i == id) {
            return Ok(c.clone());
        }
        let c = Catalog::fetch(&self.provider(id)?).map_err(|e| e.to_string())?;
        self.others.lock().unwrap().push((id.into(), c.clone()));
        Ok(c)
    }

    /// Turns a choice (`auto`, `fast`, a model id, `openai:<model>`) into something to call.
    pub fn target(&self, choice: &str, auto: Level) -> Result<Target> {
        let presets = self.config.read().unwrap().presets.clone();
        let level = match choice {
            "auto" => Some(auto),
            "fast" => Some(Level::Fast),
            "balanced" => Some(Level::Balanced),
            "best" => Some(Level::Best),
            _ => None,
        };
        let wanted = match level {
            Some(Level::Fast) => presets.fast,
            Some(Level::Balanced) => presets.balanced,
            Some(Level::Best) => presets.best,
            None => choice.to_string(),
        };
        if let Some((id, model)) = wanted.split_once(':').filter(|(id, _)| !id.contains('/')) {
            return self.other_target(id, model);
        }
        let provider = self.tensorfactory();
        if provider.key.is_none() {
            // Someone who only brought their own provider should not need a second account.
            return Err(
                "TensorFactory has no key yet. Run `touchdown login`, or choose a model of another provider."
                    .into(),
            );
        }
        let catalog = self.catalog().map_err(|e| e.to_string())?;
        let usable = |m: &&ModelInfo| m.kind == Kind::Language && m.available && m.tools;
        let info = match level {
            None => {
                let m = catalog.find(&wanted)?;
                if m.kind != Kind::Language {
                    return Err(format!(
                        "{} makes {}, it cannot write code",
                        m.id,
                        m.kind.title().to_lowercase()
                    ));
                }
                if !m.available {
                    return Err(format!("{} is not available right now", m.id));
                }
                if !m.tools {
                    return Err(format!("{} cannot use tools, so it cannot work on code", m.id));
                }
                m.clone()
            }
            // If a preset disappears from the list, take the closest price that still works.
            Some(l) => catalog
                .get(&wanted)
                .filter(usable)
                .cloned()
                .or_else(|| {
                    let price = match l {
                        Level::Fast => 0.4,
                        Level::Balanced => 0.9,
                        Level::Best => 2.0,
                    };
                    catalog
                        .models
                        .iter()
                        .filter(usable)
                        .filter(|m| m.context.unwrap_or(0) >= 64_000 && m.token_price.is_some())
                        .min_by(|a, b| {
                            let far = |m: &ModelInfo| (m.token_price.unwrap().1 - price).abs();
                            far(a).total_cmp(&far(b))
                        })
                        .cloned()
                })
                .ok_or("no coding model is available right now")?,
        };
        Ok(Target { provider, info })
    }

    fn other_target(&self, id: &str, model: &str) -> Result<Target> {
        let provider = self.provider(id)?;
        let conf = self.config.read().unwrap().providers.get(id).cloned().unwrap_or_default();
        let listed = self.other_catalog(id).ok().and_then(|c| c.get(model).cloned());
        let mut context = conf.context.or(listed.as_ref().and_then(|m| m.context));
        if let Some(room) = self.rooms.lock().unwrap().get(model).filter(|_| id == "ollama") {
            // The user's own number can only make it less: what does not fit is cut off.
            context = match (room.real, room.most) {
                (Some(real), _) => Some(context.map_or(real, |c| c.min(real))),
                (_, Some(most)) => Some(context.unwrap_or(USUAL).min(most)),
                _ => context,
            };
        }
        let info = ModelInfo {
            id: model.into(),
            kind: Kind::Language,
            available: true,
            tools: true,
            sees_images: listed.as_ref().is_none_or(|m| m.sees_images),
            context: context.or((id == "anthropic").then_some(200_000)),
            // A plan is paid by the month, so one more request costs nothing.
            token_price: if id == "chatgpt" {
                Some((0.0, 0.0))
            } else {
                conf.input_price.zip(conf.output_price)
            },
            price_text: String::new(),
            raw: Default::default(),
        };
        Ok(Target { provider, info })
    }

    /// The service for web searches, if one is set up: name, address and key.
    pub fn search_service(&self) -> Option<(String, String, Option<Secret>)> {
        let web = self.config.read().unwrap().web.clone();
        let key = |s: &str| self.home.key(s, None);
        let name = match web.search.as_str() {
            "off" => return None,
            "" if !web.url.is_empty() => "searxng".into(),
            "" => ["brave", "tavily", "exa"].into_iter().find(|s| key(s).is_some())?.to_string(),
            s => s.to_string(),
        };
        let found = key(&name);
        (name == "searxng" || found.is_some()).then_some((name, web.url, found))
    }

    /// The model for one kind of media: the user's choice, or the first that works.
    pub fn media_model(&self, kind: Kind, choice: Option<&str>, from_image: bool) -> Result<ModelInfo> {
        let p = self.config.read().unwrap().presets.clone();
        let catalog = self.catalog().map_err(|e| e.to_string())?;
        if let Some(c) = choice {
            let m = catalog.find(c)?;
            return if m.kind == kind {
                Ok(m.clone())
            } else {
                Err(format!("{} is for {}", m.id, m.kind.title().to_lowercase()))
            };
        }
        let preset = match (kind, from_image) {
            (Kind::Image, false) => p.image,
            (Kind::Image, true) => p.image_edit,
            (Kind::Video, false) => p.video,
            (Kind::Video, true) => p.video_from_image,
            (Kind::Tts, _) => p.speech,
            (Kind::Music, _) => p.music,
            (Kind::Speech, _) => p.transcribe,
            _ => String::new(),
        };
        catalog
            .get(&preset)
            .filter(|m| m.available)
            .or_else(|| catalog.of(kind).find(|m| m.available && !from_image))
            .cloned()
            .ok_or_else(|| format!("no model for {} is available right now", kind.title().to_lowercase()))
    }

    pub fn complete(
        &self,
        t: &Target,
        req: &Request,
        cancel: &Cancel,
        on: &mut dyn FnMut(Delta),
    ) -> Result<Reply, Error> {
        self.may_get_pages(&t.provider)?;
        // A provider refuses the whole request when its model cannot see, so pictures from earlier stay here.
        let seen = if t.info.sees_images { None } else { without_pictures(req.messages) };
        let req = &Request { messages: seen.as_deref().unwrap_or(req.messages), ..*req };
        let reply = t.provider.complete(req, cancel, on).map_err(|e| self.at_ollama(t, e))?;
        self.charge(t.info.cost(&reply.usage));
        // Now it is loaded. Asked each time, because the user may have given it more room.
        self.measure(t, true);
        Ok(reply)
    }

    /// Ollama asks nobody for a key. A refusal means that the user is not signed in to its cloud, or that
    /// something stands in front of it.
    fn at_ollama(&self, t: &Target, e: Error) -> Error {
        let p = &t.provider;
        let ollama = p.id == "ollama";
        if e.kind != ErrorKind::Auth || !ollama && !crate::connect::is_local(&p.base_url) {
            return e;
        }
        let model = &t.info.id;
        let message = match self.runs(t) {
            Runs::Cloud => format!(
                "Ollama runs {model} on its own servers and needs you to sign in. Run `ollama signin` in a terminal, then try again."
            ),
            // The key of the user can only be at fault if the model is not in the cloud.
            r if ollama && (p.key.is_none() || r == Runs::Unknown) => format!(
                "Ollama refused this request. If {model} runs on Ollama's servers, sign in with `ollama signin` in a terminal. If not, something at {} asks for a key.",
                p.base_url
            ),
            _ => return e,
        };
        Error { message, code: "ollama_signin".into(), ..e }
    }

    /// Asks Ollama how much room the model has. No other provider is asked, and one that does not know
    /// changes nothing.
    pub(crate) fn measure(&self, t: &Target, again: bool) {
        if t.provider.id != "ollama" {
            return;
        }
        let model = &t.info.id;
        let mut room = self.rooms.lock().unwrap().get(model).copied().unwrap_or_default();
        if room.misses >= 3 || room.real.is_some() && !again {
            return;
        }
        let (began, mut silent) = (Instant::now(), false);
        match ollama::room(&t.provider, model) {
            Ok(Some(n)) => room.real = Some(n),
            Ok(None) => {}
            Err(ollama::No::Unknown) => room.misses = 3,
            // Refused at once is a server that is off, and may be on later.
            Err(ollama::No::Silent) => {
                silent = true;
                room.misses += u8::from(began.elapsed() > Duration::from_millis(500));
            }
        }
        if !room.asked && !silent {
            let l = ollama::limits(&t.provider, model);
            room.asked = l != Err(ollama::No::Silent);
            let l = l.unwrap_or_default();
            room.most = l.most;
            if l.cloud {
                (room.real, room.misses) = (l.most, 3);
            }
            room.real = room.real.or(l.set);
        }
        self.rooms.lock().unwrap().insert(model.clone(), room);
    }

    /// What to tell the user, once, when Ollama gives the model little room.
    pub(crate) fn little_room(&self, t: &Target) -> Option<String> {
        let room =
            self.rooms.lock().unwrap().get(&t.info.id).copied().filter(|_| t.provider.id == "ollama")?;
        let real = room.real.filter(|n| *n < LITTLE)?;
        if self.told.swap(true, Ordering::Relaxed) {
            return None;
        }
        let most = room.most.unwrap_or(64_000).min(64_000);
        let has = format!("{} has room for {real} tokens, which is little for coding.", t.info.id);
        Some(match most > real {
            true => format!(
                "{has} Raise the context length in Ollama's settings, or start it with `OLLAMA_CONTEXT_LENGTH={most} ollama serve`."
            ),
            false => format!("{has} It cannot have more; another model may."),
        })
    }

    pub fn charge(&self, dollars: f64) {
        *self.spent.lock().unwrap() += dollars;
    }

    pub fn spent(&self) -> f64 {
        *self.spent.lock().unwrap()
    }
}

/// The same messages with a note where a picture was. None when there are no pictures.
fn without_pictures(all: &[Message]) -> Option<Vec<Message>> {
    all.iter().any(|m| m.pictures() > 0).then(|| {
        let mut all = all.to_vec();
        for m in &mut all {
            if let Message::User { text, images } = m
                && !images.is_empty()
            {
                images.clear();
                *text += "\n\n(A picture belongs here. It was left out, because you cannot see pictures. Ask the user if you need to know what it shows.)";
            }
        }
        all
    })
}

pub fn builtin(id: &str) -> Option<ProviderConfig> {
    let (url, format) = match id {
        "openai" => ("https://api.openai.com/v1", ""),
        "anthropic" => ("https://api.anthropic.com/v1", "anthropic"),
        "google" => ("https://generativelanguage.googleapis.com/v1beta/openai", ""),
        "openrouter" => ("https://openrouter.ai/api/v1", ""),
        "deepseek" => ("https://api.deepseek.com/v1", ""),
        "groq" => ("https://api.groq.com/openai/v1", ""),
        "mistral" => ("https://api.mistral.ai/v1", ""),
        "xai" => ("https://api.x.ai/v1", ""),
        "ollama" => ("http://localhost:11434/v1", ""),
        "lmstudio" => ("http://localhost:1234/v1", ""),
        _ => return None,
    };
    Some(ProviderConfig { base_url: url.into(), format: format.into(), ..Default::default() })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whose_models_need_a_yes() {
        let at = |id: &str, url: &str| Provider {
            id: id.into(),
            base_url: url.into(),
            ..Provider::tensorfactory(None)
        };
        for p in [
            at("tensorfactory", "http://127.0.0.1:9/v1"),
            at("mine", "https://api.tensorfactory.ai/v1"),
            at("mine", "https://API.TensorFactory.ai:443/v1"),
        ] {
            assert_eq!(needs_yes(&p), Some("TensorFactory"), "{}", p.base_url);
        }
        for url in
            ["http://localhost:11434/v1", "https://nottensorfactory.ai", "https://tensorfactory.ai.test"]
        {
            assert_eq!(needs_yes(&at("mine", url)), None, "{url}");
        }
    }

    #[test]
    fn every_profile_whose_pages_are_there_must_have_agreed() {
        let dir = std::env::temp_dir().join(format!("td-pages-{}", std::process::id()));
        let tf = Provider::tensorfactory(None);
        let r = Router::for_test(Home(dir), Config::default(), tf.clone());
        let (yes, no): (Agreed, Agreed) = (Agreed::default(), Agreed::default());
        yes.write().unwrap().push("TensorFactory".into());
        assert!(r.closed_to(&tf).is_none(), "no pages");
        r.goes_on_in(&no);
        assert!(r.closed_to(&tf).is_none(), "a browser alone is no page");
        r.holds_pages(None);
        assert!(r.closed_to(&tf).is_some(), "nobody knows whose");
        r.goes_on_in(&yes);
        assert!(r.closed_to(&tf).is_none());
        r.holds_pages(Some(&no));
        r.holds_pages(Some(&yes));
        assert!(r.closed_to(&tf).is_some(), "the pages of the first profile are still there");
        r.forget_pages();
        assert!(r.closed_to(&tf).is_none());
    }
}
