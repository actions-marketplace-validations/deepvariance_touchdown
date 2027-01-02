//! Keeps known secrets out of prompts, sessions and notes.

use regex::Regex;
use std::fs;
use std::path::Path;
use std::sync::{OnceLock, RwLock};

#[derive(Default)]
pub struct Redactor {
    known: Vec<String>,
}

/// Secrets that arrive while the program runs, such as renewed tokens. They count for every `Redactor`.
static LEARNED: RwLock<Vec<String>> = RwLock::new(Vec::new());

pub fn learn(secret: &str) {
    if secret.len() >= 8 && !LEARNED.read().unwrap().iter().any(|s| s == secret) {
        LEARNED.write().unwrap().push(secret.into());
    }
}

/// For texts from a tool server, before anything cuts them.
pub(crate) fn hide_learned(text: &str) -> String {
    let all = LEARNED.read().unwrap();
    all.iter().fold(text.to_string(), |t, s| if t.contains(s) { t.replace(s, "[hidden secret]") } else { t })
}

fn secret_name(name: &str) -> bool {
    let n = name.to_uppercase();
    ["KEY", "TOKEN", "SECRET", "PASS", "PRIVATE", "CREDENTIAL", "API", "AUTH", "DSN"]
        .iter()
        .any(|w| n.contains(w))
}

/// Environment variables that commands should not inherit.
pub fn secret_env(name: &str) -> bool {
    let n = name.to_uppercase();
    ["KEY", "TOKEN", "SECRET", "PASSWORD", "PASSWD", "CREDENTIAL"].iter().any(|w| n.contains(w))
        && n != "SSH_AUTH_SOCK"
}

/// Some keys hold signs that paths and addresses have too, so those count only in a value whose name
/// already says that it is a secret.
fn looks_secret(v: &str) -> bool {
    looks_random(v)
        || v.len() >= 20
            && !v.contains(' ')
            && !v.contains("://")
            && !v.starts_with(['/', '~', '.'])
            && v.chars().any(|c| c.is_ascii_digit())
            && v.chars().any(|c| c.is_ascii_lowercase())
            && v.chars().any(|c| c.is_ascii_uppercase())
}

/// The value in a line of a `.env` file, with and without what may be a comment after it.
fn values(v: &str) -> Vec<&str> {
    let v = v.trim();
    if let Some(q) = v.chars().next().filter(|c| matches!(c, '"' | '\''))
        && let Some((inside, _)) = v[1..].split_once(q)
    {
        return vec![inside];
    }
    let short = v.split_once(" #").map(|x| x.0.trim_end());
    [Some(v), short].into_iter().flatten().collect()
}

fn looks_random(v: &str) -> bool {
    v.len() >= 20
        && !v.contains([' ', '/', '.'])
        && v.chars().any(|c| c.is_ascii_digit())
        && v.chars().any(|c| c.is_ascii_alphabetic())
}

impl Redactor {
    pub fn new(root: &Path, keys: impl IntoIterator<Item = String>) -> Self {
        let mut r = Redactor::default();
        keys.into_iter().for_each(|k| r.add(k));
        for (name, value) in std::env::vars() {
            if secret_env(&name) && looks_secret(&value) {
                r.add(value);
            }
        }
        for dir in [Some(root), root.parent()].into_iter().flatten() {
            for e in fs::read_dir(dir).into_iter().flatten().flatten() {
                let name = e.file_name().to_string_lossy().into_owned();
                if name.starts_with(".env") && !is_example(&name) {
                    let text = fs::read_to_string(e.path()).unwrap_or_default();
                    for line in text.lines().filter(|l| !l.trim_start().starts_with('#')) {
                        let Some((k, v)) = line.split_once('=') else { continue };
                        for v in values(v) {
                            if (secret_name(k) && v.len() >= 8 && v.chars().any(|c| c.is_ascii_digit()))
                                || looks_random(v)
                            {
                                r.add(v.to_string());
                            }
                        }
                    }
                }
            }
        }
        r
    }

    pub fn add(&mut self, secret: String) {
        if secret.len() >= 8 && !self.known.contains(&secret) {
            self.known.push(secret);
            // Longest first, so one secret inside another cannot leave a piece behind.
            self.known.sort_by_key(|s| std::cmp::Reverse(s.len()));
        }
    }

    pub fn clean(&self, text: &str) -> String {
        self.hide(text, false)
    }

    /// The same, but every line keeps its number, also after a key of many lines.
    pub fn clean_lines(&self, text: &str) -> String {
        self.hide(text, true)
    }

    fn hide(&self, text: &str, lines: bool) -> String {
        static SHAPES: OnceLock<Regex> = OnceLock::new();
        let shapes = SHAPES.get_or_init(|| {
            Regex::new(concat!(
                r"(?-u:\b)(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|A[KS]IA[0-9A-Z]{16}|",
                r"xox[abprs]-[A-Za-z0-9-]{20,}|AIza[0-9A-Za-z_-]{35}|tf_[A-Za-z0-9]{24,}|",
                r"npm_[A-Za-z0-9]{36}|gl(?:pat|ptt|dt|rt|cbt|soat)-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{30,}|[sr]k_(?:live|test)_[A-Za-z0-9]{16,}|",
                r"whsec_[A-Za-z0-9+/]{24,}|pypi-[A-Za-z0-9_-]{50,}|SG\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{30,})|",
                r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)|",
                // The end of a key whose start was cut off.
                r"(?:[A-Za-z0-9+/=]{16,}\s+)+-----END [A-Z ]*PRIVATE KEY-----"
            ))
            .expect("built-in pattern")
        });
        let mut out = hide_learned(text);
        for k in &self.known {
            if out.contains(k.as_str()) {
                out = out.replace(k.as_str(), "[hidden secret]");
            }
        }
        let put = |c: &regex::Captures| {
            let kept = if lines { c[0].matches('\n').count() } else { 0 };
            format!("[hidden secret]{}", "\n".repeat(kept))
        };
        shapes.replace_all(&out, put).into_owned()
    }
}

pub fn is_example(name: &str) -> bool {
    [".example", ".sample", ".template", ".dist"].iter().any(|e| name.ends_with(e))
}

/// Files the read and search tools refuse to open.
pub fn is_secret_file(path: &Path) -> bool {
    let name = path.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
    (name == ".env" || name.starts_with(".env.")) && !is_example(&name)
        || matches!(
            name.as_str(),
            ".netrc"
                | ".npmrc"
                | ".pypirc"
                | "id_rsa"
                | "id_ed25519"
                | "id_ecdsa"
                | "keys.toml"
                | "mcp-tokens.json"
                | "chatgpt.json"
        )
        || [".pem", ".p12", ".pfx", ".keystore"].iter().any(|e| name.ends_with(e))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_the_values_of_secrets() {
        for v in ["wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "eyJhbGciOi1.eyJzdWIiOiIx.c2lnbmF0dXJl"] {
            assert!(looks_secret(v), "{v}");
        }
        for v in [
            "/Users/me/Keys/dev1/service-key.json",
            "https://Example.com/a1/b2/c3",
            "~/Keys/dev1/service.pem",
        ] {
            assert!(!looks_secret(v), "{v}");
        }
        assert_eq!(values(" 'a #b1' # note"), ["a #b1"]);
        assert_eq!(values("abcd1234efgh # note"), ["abcd1234efgh # note", "abcd1234efgh"]);
    }

    #[test]
    fn hides_known_and_shaped_secrets_only() {
        let d = std::env::temp_dir().join(format!("td-redact-{}", std::process::id()));
        fs::create_dir_all(&d).unwrap();
        fs::write(d.join(".env"), "NODE_ENV=production\nmyapi=abcd1234efgh\nPORT=3000\n").unwrap();
        let r = Redactor::new(&d, ["my-own-key-99".to_string()]);
        let t = r.clean("production abcd1234efgh my-own-key-99 sk-aaaaaaaaaaaaaaaaaaaaaaaa risk-free");
        assert_eq!(t, "production [hidden secret] [hidden secret] [hidden secret] risk-free");
        for shape in [
            format!("npm_{}", "a1".repeat(18)),
            format!("glpat-{}", "a1".repeat(10)),
            format!("hf_{}", "aB".repeat(17)),
            format!("sk_live_{}", "a1".repeat(12)),
        ] {
            assert_eq!(r.clean(&format!("x {shape} y")), "x [hidden secret] y");
        }
        for (name, value) in [
            ("aws", "ASIAABCDEFGHIJKLMNOP"),
            ("the end of a key", "MIIEvQIBADANBgkqhkiG9w0B\nAQEFAASCBKcwggSj\n-----END PRIVATE KEY-----"),
        ] {
            assert_eq!(r.clean(&format!("x {value} y")), "x [hidden secret] y", "{name}");
        }
        let key = "a\n-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\nb";
        assert_eq!(r.clean_lines(key).lines().count(), key.lines().count());
        for word in
            ["npm_config_cache", "hf_hub_download", "sk_test_helper", "global-variables-and-functions"]
        {
            assert_eq!(r.clean(word), word);
        }
        assert!(is_secret_file(Path::new("x/chatgpt.json")));
        assert!(is_secret_file(Path::new("a/.env.local")) && !is_secret_file(Path::new(".env.example")));
        fs::remove_dir_all(&d).unwrap();
    }
}
