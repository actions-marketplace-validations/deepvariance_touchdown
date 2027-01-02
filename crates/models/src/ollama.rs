//! What Ollama says in its own format and not in OpenAI's: how much text a model really gets, and where it
//! runs. Ollama cuts a longer conversation without a word, and passes some models on to its own servers, so
//! both are worth knowing.

use crate::Provider;
use crate::http::agent;
use serde_json::{Value, json};
use std::io::Read;
use std::time::Duration;

/// Why there is no answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum No {
    /// An older version, or another program. It will not know later either.
    Unknown,
    /// Nobody is there, or it is busy.
    Silent,
}

/// What is known about a model without loading it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Limits {
    /// What the model was made for.
    pub most: Option<u64>,
    /// What it will get, if the user's settings leave no doubt.
    pub set: Option<u64>,
    /// It runs on Ollama's own computers, always with all it can take.
    pub cloud: bool,
}

/// The tokens that a loaded model has room for, since Ollama 0.10. `None` while it is not loaded.
pub fn room(p: &Provider, model: &str) -> Result<Option<u64>, No> {
    let v = ask(p, "ps", None)?;
    let list = v["models"].as_array().ok_or(No::Unknown)?;
    let same = |m: &&Value| ["name", "model"].iter().any(|k| m[*k].as_str().map(full) == Some(full(model)));
    match list.iter().find(same) {
        Some(m) => m["context_length"].as_u64().filter(|n| *n > 0).map(Some).ok_or(No::Unknown),
        None => Ok(None),
    }
}

pub fn limits(p: &Provider, model: &str) -> Result<Limits, No> {
    let v = ask(p, "show", Some(json!({"model": model})))?;
    let info = &v["model_info"];
    let kind = info["general.architecture"].as_str().unwrap_or("");
    Ok(Limits {
        most: info[format!("{kind}.context_length")].as_u64().filter(|n| *n > 0),
        // Since Ollama 0.40.20.
        set: v["serving_context_length"].as_u64().filter(|n| *n > 0),
        cloud: v["remote_host"].as_str().is_some_and(|h| !h.is_empty()),
    })
}

/// Where a model runs. That its server has an address on this computer does not say it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Runs {
    /// On the computer of the server that was asked.
    There,
    /// On Ollama's own servers.
    Cloud,
    /// On another server, which has this name.
    Far(String),
    Unknown,
}

/// The models of a server, and where each one runs.
#[derive(Clone, Debug)]
pub struct Places(Result<Vec<(String, Runs)>, No>);

/// Asks for all models at once. Only Ollama answers this.
pub fn places(p: &Provider) -> Places {
    let list = ask(p, "tags", None).and_then(|v| {
        let all = v["models"].as_array().ok_or(No::Unknown)?;
        let full = all.iter().filter_map(|m| Some((full(m["name"].as_str()?), runs(m))));
        Ok(full.collect())
    });
    Places(list)
}

fn runs(m: &Value) -> Runs {
    let said = |k: &str| m[k].as_str().filter(|x| !x.is_empty());
    match (said("remote_host"), said("remote_model")) {
        (None, None) => Runs::There,
        (None, _) => Runs::Cloud,
        (Some(url), _) => match crate::web::host(url) {
            Some(h) if h != "ollama.com" && !h.ends_with(".ollama.com") => Runs::Far(h),
            _ => Runs::Cloud,
        },
    }
}

/// Ollama itself sends every model with such a name to its servers, also if a model here has that name.
fn named_cloud(model: &str) -> bool {
    let tag = model.rsplit_once(':').map(|x| x.1.trim().to_lowercase());
    tag.is_some_and(|t| t == "cloud" || t.ends_with("-cloud") && !t.contains('/'))
}

impl Places {
    /// `ollama`: the server is known to be Ollama, even if it does not answer.
    pub fn of(&self, model: &str, ollama: bool) -> Runs {
        let listed = |l: &Vec<(String, Runs)>| l.iter().find(|m| m.0 == full(model)).map(|m| m.1.clone());
        match self.0.as_ref().ok().and_then(listed) {
            Some(r) if r != Runs::There => r,
            _ if (ollama || self.0.is_ok()) && named_cloud(model) => Runs::Cloud,
            r => r.unwrap_or(Runs::Unknown),
        }
    }
}

/// Without a tag, Ollama means this one.
fn full(name: &str) -> String {
    if name.contains(':') { name.into() } else { format!("{name}:latest") }
}

/// How many models for code a server on this computer has. `None` when nobody answers at once.
pub fn models_here(url: &str) -> Option<usize> {
    let limit = Some(Duration::from_millis(300));
    let r = agent().get(format!("{url}/models")).config().timeout_global(limit).build().call().ok()?;
    let mut bytes = vec![];
    r.into_body().into_reader().take(8 << 20).read_to_end(&mut bytes).ok()?;
    let c = crate::Catalog::parse(&serde_json::from_slice(&bytes).ok()?);
    Some(c.of(crate::Kind::Language).count())
}

/// One short question. Nobody waits long for something that is only good to know.
fn ask(p: &Provider, what: &str, body: Option<Value>) -> Result<Value, No> {
    let root = p.base_url.trim_end_matches('/').strip_suffix("/v1").ok_or(No::Unknown)?;
    let url = format!("{root}/api/{what}");
    let limit = Some(Duration::from_secs(1));
    let sent = match body {
        None => {
            let r = p.headers().into_iter().fold(agent().get(&url), |r, (k, v)| r.header(k, v));
            r.config().timeout_global(limit).build().call()
        }
        Some(b) => {
            let r = p.headers().into_iter().fold(agent().post(&url), |r, (k, v)| r.header(k, v));
            let r = r.header("content-type", "application/json");
            r.config().timeout_global(limit).build().send(b.to_string().as_bytes())
        }
    };
    let r = sent.map_err(|_| No::Silent)?;
    match r.status().as_u16() {
        200 => {}
        500.. => return Err(No::Silent),
        _ => return Err(No::Unknown),
    }
    let mut bytes = vec![];
    // A model's licence and template come along, but never this much.
    r.into_body().into_reader().take(8 << 20).read_to_end(&mut bytes).map_err(|_| No::Silent)?;
    serde_json::from_slice(&bytes).map_err(|_| No::Unknown)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fake::Fake;

    #[test]
    fn reads_how_much_room_a_model_has() {
        let f = Fake::new(vec![]);
        let p = Provider { id: "ollama".into(), ..f.provider() };
        // Another program, or a version without this.
        assert_eq!(room(&p, "qwen3"), Err(No::Unknown));
        let say = |path: &str, v: Value| drop(f.native.lock().unwrap().insert(path.into(), v));
        say("ps", json!({"models": [{"name": "qwen3:latest", "model": "qwen3:latest"}]}));
        assert_eq!(room(&p, "qwen3"), Err(No::Unknown));
        say(
            "ps",
            json!({"models": [{"name": "qwen3:latest", "context_length": 4096},
                                    {"name": "qwen3:30b", "context_length": 65536}]}),
        );
        assert_eq!(room(&p, "qwen3"), Ok(Some(4096)));
        assert_eq!(room(&p, "qwen3:30b"), Ok(Some(65536)));
        assert_eq!(room(&p, "llama3.2"), Ok(None));
        let info =
            json!({"general.architecture": "qwen3", "qwen3.context_length": 40960, "clip.context_length": 7});
        say("show", json!({"model_info": info, "serving_context_length": 8192}));
        let all = Limits { most: Some(40960), set: Some(8192), cloud: false };
        assert_eq!(limits(&p, "qwen3"), Ok(all));
        say("show", json!({"model_info": info, "remote_host": "https://example.com"}));
        assert_eq!(limits(&p, "qwen3"), Ok(Limits { set: None, cloud: true, ..all }));
        assert_eq!(models_here(&f.url), Some(3));
        assert_eq!(models_here("http://127.0.0.1:1/v1"), None);
        // One that takes the call and then says nothing holds nobody up.
        let deaf = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let began = std::time::Instant::now();
        assert_eq!(models_here(&format!("http://{}/v1", deaf.local_addr().unwrap())), None);
        assert!(began.elapsed() < Duration::from_secs(5));
        // Nobody is there.
        let off = Provider { base_url: "http://127.0.0.1:1/v1".into(), ..p };
        assert_eq!(room(&off, "qwen3"), Err(No::Silent));
    }
}
