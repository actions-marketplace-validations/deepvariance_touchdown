//! JSON-RPC in both directions, and how Chrome wants it on stdin and stdout. See extension/chrome/protocol.md.

use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, mpsc};
use std::time::{Duration, Instant};
use touchdown_models::Cancel;

/// No message may be longer, in either direction.
pub const MOST: usize = 64 << 20;
/// Chrome closes the connection at 1 MB. In JSON every character of a part can become two.
const PART: usize = 450_000;

/// Why a request was not done. `code` is a word such as `stale`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Refusal {
    pub code: String,
    pub message: String,
    pub data: Value,
}

impl Refusal {
    pub fn new(code: &str, message: impl Into<String>) -> Refusal {
        Refusal { code: code.into(), message: message.into(), data: json!({}) }
    }

    pub fn json(&self) -> Value {
        let mut data = self.data.clone();
        if !data.is_object() {
            data = json!({});
        }
        data["code"] = self.code.clone().into();
        let number = if self.code == "method" { -32601 } else { -32000 };
        json!({"code": number, "message": self.message, "data": data})
    }

    fn read(e: &Value) -> Refusal {
        Refusal {
            code: e["data"]["code"].as_str().unwrap_or("failed").into(),
            message: e["message"].as_str().unwrap_or("it did not work").into(),
            data: e["data"].clone(),
        }
    }
}

type Send1 = Box<dyn Fn(&Value) -> std::io::Result<()> + Send + Sync>;

/// One end of a connection. Whoever reads the other direction hands every message to `answered` first.
pub struct Wire {
    send: Send1,
    next: AtomicU64,
    waiting: Mutex<HashMap<u64, mpsc::Sender<Result<Value, Refusal>>>>,
    closed: AtomicBool,
}

/// An answer that is still to come.
pub struct Coming {
    pub id: u64,
    from: mpsc::Receiver<Result<Value, Refusal>>,
}

impl Coming {
    /// Waits a moment. `None` if nothing came yet.
    pub fn look(&self, wait: Duration) -> Option<Result<Value, Refusal>> {
        match self.from.recv_timeout(wait) {
            Ok(r) => Some(r),
            Err(mpsc::RecvTimeoutError::Timeout) => None,
            Err(_) => Some(Err(Refusal::new("closed", "The connection to the browser is closed."))),
        }
    }
}

impl Wire {
    pub fn new(send: impl Fn(&Value) -> std::io::Result<()> + Send + Sync + 'static) -> Wire {
        Wire {
            send: Box::new(send),
            next: AtomicU64::new(1),
            waiting: Default::default(),
            closed: AtomicBool::new(false),
        }
    }

    pub fn is_open(&self) -> bool {
        !self.closed.load(Ordering::SeqCst)
    }

    /// Nobody is there any more. Everybody who waits hears it.
    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.waiting.lock().unwrap().clear();
    }

    fn put(&self, v: &Value) {
        if self.is_open() && (self.send)(v).is_err() {
            self.close();
        }
    }

    pub fn notice(&self, method: &str, params: Value) {
        self.put(&json!({"jsonrpc": "2.0", "method": method, "params": params}));
    }

    pub fn answer(&self, id: &Value, r: Result<Value, Refusal>) {
        self.put(&match r {
            Ok(v) => json!({"jsonrpc": "2.0", "id": id, "result": v}),
            Err(e) => json!({"jsonrpc": "2.0", "id": id, "error": e.json()}),
        });
    }

    pub fn ask(&self, method: &str, params: Value) -> Coming {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, from) = mpsc::channel();
        self.waiting.lock().unwrap().insert(id, tx);
        self.put(&json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}));
        if !self.is_open() {
            self.waiting.lock().unwrap().remove(&id);
        }
        Coming { id, from }
    }

    pub fn forget(&self, c: &Coming) {
        self.waiting.lock().unwrap().remove(&c.id);
    }

    /// Asks and waits. `wait` is the longest time, if there is one.
    pub fn request(
        &self,
        method: &str,
        params: Value,
        cancel: &Cancel,
        wait: Option<Duration>,
    ) -> Result<Value, Refusal> {
        let (c, began) = (self.ask(method, params), Instant::now());
        loop {
            if let Some(r) = c.look(Duration::from_millis(50)) {
                return r;
            }
            let why = if cancel.is_stopped() {
                Refusal::new("stopped", "Stopped by the user.")
            } else if wait.is_some_and(|w| began.elapsed() > w) {
                Refusal::new("timeout", "The browser did not answer in time.")
            } else {
                continue;
            };
            self.forget(&c);
            return Err(why);
        }
    }

    /// Takes the answer to a request of ours. False for everything else.
    pub fn answered(&self, v: &Value) -> bool {
        if v["method"].is_string() {
            return false;
        }
        let tx = v["id"].as_u64().and_then(|id| self.waiting.lock().unwrap().remove(&id));
        if let Some(tx) = tx {
            let _ = tx.send(match v.get("error") {
                Some(e) => Err(Refusal::read(e)),
                None => Ok(v["result"].clone()),
            });
        }
        true
    }
}

fn frame(w: &mut dyn Write, text: &[u8]) -> std::io::Result<()> {
    w.write_all(&(text.len() as u32).to_ne_bytes())?;
    w.write_all(text)
}

/// One message to the extension, in parts if it is long. `id` names the parts of one message.
pub fn write(w: &mut dyn Write, v: &Value, id: u64) -> std::io::Result<()> {
    let text = v.to_string();
    if text.len() <= PART {
        frame(w, text.as_bytes())?;
        return w.flush();
    }
    let (mut parts, mut rest) = (vec![], text.as_str());
    while !rest.is_empty() {
        let part = crate::text::head(rest, PART);
        parts.push(part);
        rest = &rest[part.len()..];
    }
    for (at, text) in parts.iter().enumerate() {
        let part = json!({"part": {"id": id, "at": at, "of": parts.len(), "text": text}});
        frame(w, part.to_string().as_bytes())?;
    }
    w.flush()
}

/// The next message from the extension. `None` when Chrome closed the connection.
pub fn read(r: &mut dyn Read) -> Option<Result<Value, String>> {
    let mut len = [0; 4];
    r.read_exact(&mut len).ok()?;
    let len = u32::from_ne_bytes(len) as usize;
    if len > MOST {
        // What follows cannot be told apart from the next message.
        return None;
    }
    let mut text = vec![0; len];
    r.read_exact(&mut text).ok()?;
    Some(serde_json::from_slice(&text).map_err(|_| "not valid JSON".into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn long_messages_go_in_parts_that_chrome_takes() {
        // Quotes and backslashes take the most room.
        let v = json!({"text": "\"\\ä\n".repeat(400_000)});
        let mut out = vec![];
        write(&mut out, &v, 7).unwrap();
        let (mut r, mut whole, mut n) = (&out[..], String::new(), 0);
        while !r.is_empty() {
            let len = u32::from_ne_bytes(r[..4].try_into().unwrap()) as usize;
            assert!(len < 1_000_000, "{len}");
            let p = read(&mut r).unwrap().unwrap();
            assert_eq!((&p["part"]["id"], &p["part"]["at"]), (&json!(7), &json!(n)));
            whole += p["part"]["text"].as_str().unwrap();
            n += 1;
            if n == p["part"]["of"].as_u64().unwrap() {
                break;
            }
        }
        assert!(n > 1 && r.is_empty());
        assert_eq!(serde_json::from_str::<Value>(&whole).unwrap(), v);
        out.clear();
        write(&mut out, &json!({"a": 1}), 8).unwrap();
        assert_eq!(read(&mut &out[..]).unwrap().unwrap(), json!({"a": 1}));
        assert!(read(&mut &[0xff; 9][..]).is_none(), "an impossible length");
    }

    #[test]
    fn answers_find_their_questions() {
        let sent: Arc<Mutex<Vec<Value>>> = Default::default();
        let s = sent.clone();
        let w = Wire::new(move |v| {
            s.lock().unwrap().push(v.clone());
            Ok(())
        });
        let (a, b) = (w.ask("x", json!({})), w.ask("y", json!({})));
        assert!(w.answered(
            &json!({"id": b.id, "error": {"code": -32000, "message": "m", "data": {"code": "stale"}}})
        ));
        assert!(w.answered(&json!({"id": a.id, "result": 5})) && w.answered(&json!({"id": 99, "result": 5})));
        assert!(!w.answered(&json!({"id": 1, "method": "z"})));
        assert_eq!(a.look(Duration::ZERO), Some(Ok(json!(5))));
        assert_eq!(b.look(Duration::ZERO).unwrap().unwrap_err().code, "stale");
        let late = w.request("z", json!({}), &Cancel::default(), Some(Duration::ZERO));
        assert_eq!(late.unwrap_err().code, "timeout");
        let c = w.ask("q", json!({}));
        w.close();
        assert_eq!(c.look(Duration::ZERO).unwrap().unwrap_err().code, "closed");
        let n = sent.lock().unwrap().len();
        assert_eq!(w.ask("r", json!({})).look(Duration::ZERO).unwrap().unwrap_err().code, "closed");
        assert_eq!(sent.lock().unwrap().len(), n, "nothing goes out after the end");
    }
}
