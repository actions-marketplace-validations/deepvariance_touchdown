//! The private socket between `touchdown` in a terminal and the process that Chrome started. The sandbox
//! closes the folder and the socket to commands. The key is there in case one of them still gets through.

use super::wire::MOST;
use crate::Result;
use crate::config::{Home, private_folder};
use ring::hmac;
use ring::rand::{SecureRandom, SystemRandom};
use serde_json::Value;
use std::io::{Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Everything about the browser lies here, in the settings folder. Commands cannot open it.
pub const FOLDER: &str = "chrome";
/// Counts up when the two ends cannot talk to each other any more.
const VERSION: u8 = 1;
const HELLO: Duration = Duration::from_secs(5);

pub(crate) fn folder(home: &Home) -> PathBuf {
    home.path(FOLDER)
}

/// Where the sockets are. Nothing else is in there.
pub(crate) fn doors(home: &Home) -> PathBuf {
    folder(home).join("doors")
}

pub(super) fn random() -> [u8; 32] {
    let mut b = [0; 32];
    SystemRandom::new().fill(&mut b).expect("the system gives random numbers");
    b
}

/// The secret that both ends know. Made at the first use.
fn key(home: &Home) -> Result<Vec<u8>> {
    let _one = home.lock("chrome.lock")?;
    let file = folder(home).join("key");
    private_folder(&folder(home)).map_err(|e| format!("could not create {}: {e}", folder(home).display()))?;
    match std::fs::read(&file) {
        Ok(k) if k.len() == 64 => return Ok(k),
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
            return Err(format!("could not read {}: {e}", file.display()));
        }
        _ => {}
    }
    let new: String = random().iter().map(|b| format!("{b:02x}")).collect();
    home.write_private(&format!("{FOLDER}/key"), &new)?;
    Ok(new.into_bytes())
}

/// The user on the other end.
fn user_of(s: &UnixStream) -> Option<u32> {
    #[cfg(target_os = "linux")]
    {
        let mut c = libc::ucred { pid: 0, uid: 0, gid: 0 };
        let mut len = size_of::<libc::ucred>() as libc::socklen_t;
        let to = (&raw mut c).cast();
        let r = unsafe { libc::getsockopt(s.as_raw_fd(), libc::SOL_SOCKET, libc::SO_PEERCRED, to, &mut len) };
        (r == 0).then_some(c.uid)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let (mut uid, mut gid) = (0, 0);
        (unsafe { libc::getpeereid(s.as_raw_fd(), &mut uid, &mut gid) } == 0).then_some(uid)
    }
}

/// One direction of a connection. Every message has its number in the signature, so none can be left out,
/// sent again or put in another place.
struct Seal {
    key: hmac::Key,
    from: u8,
    count: u64,
}

impl Seal {
    fn sum(&mut self, body: &[u8]) -> Vec<u8> {
        let mut all = vec![self.from];
        all.extend(self.count.to_be_bytes());
        all.extend(body);
        self.count += 1;
        all
    }
}

pub struct Sender {
    s: UnixStream,
    seal: Seal,
}

pub struct Receiver {
    s: UnixStream,
    seal: Seal,
}

impl Sender {
    pub fn send(&mut self, v: &Value) -> std::io::Result<()> {
        let body = v.to_string().into_bytes();
        if body.len() > MOST {
            return Err(std::io::Error::other("the message is too long"));
        }
        let mac = hmac::sign(&self.seal.key.clone(), &self.seal.sum(&body));
        self.s.write_all(&(body.len() as u32).to_be_bytes())?;
        self.s.write_all(mac.as_ref())?;
        self.s.write_all(&body)
    }

    pub fn close(&self) {
        let _ = self.s.shutdown(std::net::Shutdown::Both);
    }
}

impl Receiver {
    /// How long `read` waits from now on.
    pub fn at_most(&self, wait: Option<Duration>) -> std::io::Result<()> {
        self.s.set_read_timeout(wait)
    }

    /// The next message. An error ends the connection, also a wrong signature.
    pub fn read(&mut self) -> std::io::Result<Value> {
        let (mut len, mut mac) = ([0; 4], [0; 32]);
        self.s.read_exact(&mut len)?;
        self.s.read_exact(&mut mac)?;
        let len = u32::from_be_bytes(len) as usize;
        if len > MOST {
            return Err(std::io::Error::other("the message is too long"));
        }
        let mut body = vec![0; len];
        self.s.read_exact(&mut body)?;
        hmac::verify(&self.seal.key.clone(), &self.seal.sum(&body), &mac)
            .map_err(|_| std::io::Error::other("the message is not from Touchdown"))?;
        serde_json::from_slice(&body).map_err(std::io::Error::other)
    }
}

/// Both sides send a random number. Only who knows the key can make the key for this connection from them.
fn shake(mut s: UnixStream, key: &[u8], host: bool) -> Result<(Sender, Receiver)> {
    let fail = |e: std::io::Error| format!("The browser connection did not start: {e}");
    if user_of(&s) != Some(unsafe { libc::geteuid() }) {
        return Err("The other end belongs to another user.".into());
    }
    s.set_read_timeout(Some(HELLO)).map_err(fail)?;
    s.set_write_timeout(Some(HELLO)).map_err(fail)?;
    let mine = random();
    s.write_all(&[&[VERSION], &mine[..]].concat()).map_err(fail)?;
    let mut theirs = [0; 33];
    s.read_exact(&mut theirs).map_err(fail)?;
    if theirs[0] != VERSION {
        return Err("Touchdown was updated. Restart Chrome, so that it uses the new version too.".into());
    }
    let (app, chrome) = if host { (&theirs[1..], &mine[..]) } else { (&mine[..], &theirs[1..]) };
    let secret = hmac::Key::new(hmac::HMAC_SHA256, key);
    let once = hmac::sign(&secret, &[b"touchdown browser", app, chrome].concat());
    let seal = |from| Seal { key: hmac::Key::new(hmac::HMAC_SHA256, once.as_ref()), from, count: 0 };
    let (own, other) = if host { (b'h', b'a') } else { (b'a', b'h') };
    let mut out = Sender { s: s.try_clone().map_err(fail)?, seal: seal(own) };
    let mut from = Receiver { s: s.try_clone().map_err(fail)?, seal: seal(other) };
    out.send(&Value::Null).map_err(fail)?;
    from.read().map_err(fail)?;
    s.set_read_timeout(None).map_err(fail)?;
    // Someone who does not read must not hold up the browser for ever.
    s.set_write_timeout(Some(Duration::from_secs(30))).map_err(fail)?;
    Ok((out, from))
}

/// Somebody at the door who has not shown yet that they know the key. One who says nothing must not keep the
/// others waiting, so this is for a thread of its own.
pub struct Knock {
    s: UnixStream,
    key: Vec<u8>,
}

impl Knock {
    pub fn enter(self) -> Result<(Sender, Receiver)> {
        shake(self.s, &self.key, true)
    }
}

pub struct Door {
    listener: UnixListener,
    path: PathBuf,
    key: Vec<u8>,
}

impl Door {
    /// Opens the socket for this Chrome profile. `name` is safe for a file name.
    pub fn open(home: &Home, name: &str) -> Result<Door> {
        let key = key(home)?;
        let dir = doors(home);
        private_folder(&dir).map_err(|e| format!("could not create {}: {e}", dir.display()))?;
        let path = dir.join(name);
        // Left over from a Chrome that crashed. One that answers belongs to another Chrome with this profile.
        if UnixStream::connect(&path).is_ok() {
            return Err("Another Chrome with this profile is connected already.".into());
        }
        let _ = std::fs::remove_file(&path);
        let listener =
            UnixListener::bind(&path).map_err(|e| format!("could not open {}: {e}", path.display()))?;
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).map_err(|e| e.to_string())?;
        Ok(Door { listener, path, key })
    }

    /// Waits for the next terminal. An error is about that one only.
    pub fn wait(&self) -> Result<(Sender, Receiver)> {
        let (s, _) = self.listener.accept().map_err(|e| e.to_string())?;
        shake(s, &self.key, true)
    }

    /// Somebody who wants in, as long as `on` holds. `None` when it does not any more.
    pub fn wait_while(&self, on: impl Fn() -> bool) -> Option<Result<Knock>> {
        while on() {
            let mut p = libc::pollfd { fd: self.listener.as_raw_fd(), events: libc::POLLIN, revents: 0 };
            // SAFETY: one entry, and it lives as long as the call.
            if unsafe { libc::poll(&mut p, 1, 100) } > 0 {
                let come = || self.listener.accept().map_err(|e| e.to_string());
                return on().then(|| come().map(|(s, _)| Knock { s, key: self.key.clone() }));
            }
        }
        None
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for Door {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// The names of the profiles that may be there. A socket can be left over from a crash.
pub fn open_doors(home: &Home) -> Vec<String> {
    let all = std::fs::read_dir(doors(home)).into_iter().flatten().flatten();
    let mut names: Vec<String> = all.filter_map(|e| e.file_name().into_string().ok()).collect();
    names.sort();
    names
}

pub fn connect(home: &Home, name: &str) -> Result<(Sender, Receiver)> {
    let s = UnixStream::connect(doors(home).join(name))
        .map_err(|_| "Chrome is not connected. Open it, and look at Touchdown's panel there.".to_string())?;
    shake(s, &key(home)?, false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn home(name: &str) -> Home {
        // A socket's whole path has room for about 100 characters.
        let dir = PathBuf::from(format!("/tmp/td-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Home(dir)
    }

    #[test]
    fn both_ends_know_each_other() {
        let h = home("door");
        let door = Door::open(&h, "p1").unwrap();
        assert!(Door::open(&h, "p1").is_err(), "one Chrome per profile");
        assert_eq!(open_doors(&h), ["p1"]);
        let t = std::thread::spawn(move || {
            // The two tries of `open` and the wrong key come first. They end here, not the door.
            loop {
                if let Ok((mut out, mut from)) = door.wait() {
                    let v = from.read().unwrap();
                    out.send(&json!({"got": v})).unwrap();
                    return door.path().to_path_buf();
                }
            }
        });
        let s = UnixStream::connect(doors(&h).join("p1")).unwrap();
        assert!(shake(s, b"another key", false).is_err());
        let (mut out, mut from) = connect(&h, "p1").unwrap();
        out.send(&json!("hi")).unwrap();
        assert_eq!(from.read().unwrap(), json!({"got": "hi"}));
        let path = t.join().unwrap();
        assert!(!path.exists(), "the socket goes away with the door");
        use std::os::unix::fs::PermissionsExt;
        let mode = |p: PathBuf| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!((mode(folder(&h).join("key")), mode(doors(&h))), (0o600, 0o700));
        std::fs::remove_dir_all(&h.0).unwrap();
    }

    #[test]
    fn messages_cannot_be_changed_repeated_or_left_out() {
        let ends = || {
            let (a, b) = UnixStream::pair().unwrap();
            let (raw, to) = (a.try_clone().unwrap(), b);
            let t = std::thread::spawn(move || shake(to, b"k", true).unwrap().1);
            let (out, _) = shake(a, b"k", false).unwrap();
            (raw, out, t.join().unwrap())
        };
        // What a message looks like on its way.
        let packed = |out: &mut Sender, v: &Value| {
            let body = v.to_string().into_bytes();
            let mac = hmac::sign(&out.seal.key.clone(), &out.seal.sum(&body));
            [&(body.len() as u32).to_be_bytes()[..], mac.as_ref(), &body].concat()
        };
        let (mut raw, mut out, mut from) = ends();
        let one = packed(&mut out, &json!("one"));
        raw.write_all(&one).unwrap();
        raw.write_all(&one).unwrap();
        assert_eq!(from.read().unwrap(), json!("one"));
        assert!(from.read().is_err(), "the same once more");

        let (mut raw, mut out, mut from) = ends();
        packed(&mut out, &json!("lost"));
        raw.write_all(&packed(&mut out, &json!("two"))).unwrap();
        assert!(from.read().is_err(), "one is missing");

        let (mut raw, mut out, mut from) = ends();
        let mut one = packed(&mut out, &json!("one"));
        *one.last_mut().unwrap() ^= 1;
        raw.write_all(&one).unwrap();
        assert!(from.read().is_err(), "changed");

        let (mut raw, _out, mut from) = ends();
        raw.write_all(&[0xff; 40]).unwrap();
        assert!(from.read().is_err(), "too long");
    }
}
