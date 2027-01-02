//! Just enough Markdown for a terminal, one line at a time so it can be shown while it streams.

use crate::style::{accent, bold, code, dim, italic};

#[derive(Clone, Default)]
pub struct Markdown {
    fence: Option<String>,
}

impl Markdown {
    pub fn line(&mut self, l: &str) -> String {
        let t = l.trim_start();
        let indent = &l[..l.len() - t.len()];
        if let Some(mark) = &self.fence {
            if t.trim_end() == mark {
                self.fence = None;
                return String::new();
            }
            return format!("  {}", code(l));
        }
        if t.starts_with("```") || t.starts_with("~~~") {
            let n = t.chars().take_while(|c| *c == t.chars().next().unwrap()).count();
            self.fence = Some(t[..n].to_string());
            return dim(t[n..].trim());
        }
        let hashes = t.chars().take_while(|c| *c == '#').count();
        if (1..=6).contains(&hashes) && t[hashes..].starts_with(' ') {
            return bold(&inline(t[hashes..].trim()).replace("\x1b[0m", "\x1b[0;1m"));
        }
        if t.len() >= 3 && t.chars().all(|c| c == '-' || c == '*' || c == ' ') && !t.contains("- ") {
            return dim("────────");
        }
        if let Some(rest) =
            t.strip_prefix("- ").or_else(|| t.strip_prefix("* ")).or_else(|| t.strip_prefix("+ "))
        {
            return format!("{indent}{} {}", accent("-"), inline(rest));
        }
        if let Some(rest) = t.strip_prefix("> ") {
            return format!("{indent}{} {}", dim("│"), italic(rest));
        }
        format!("{indent}{}", inline(t))
    }
}

/// The words between a pair of single stars, and what follows them. Most stars in answers about code
/// are no italics (`2 * 3 * 4`, `src/*.rs`), so the first needs a non-word character before it and a
/// word character after it, and the second a word character or `.!?` before it and no letter or digit after.
fn italic_span<'a>(before: &str, rest: &'a str) -> Option<(&'a str, &'a str)> {
    let body = rest.strip_prefix('*')?;
    let first = body.chars().next()?;
    if first == '*'
        || first.is_whitespace()
        || before.chars().next_back().is_some_and(|c| c.is_alphanumeric() || c == '/')
    {
        return None;
    }
    let mut from = 0;
    while let Some(i) = body[from..].find('*').map(|i| i + from) {
        let (inner, after) = (&body[..i], &body[i + 1..]);
        let closes =
            inner.chars().next_back().is_some_and(|c| c.is_alphanumeric() || matches!(c, '.' | '!' | '?'))
                && !after.starts_with(|c: char| c.is_alphanumeric() || c == '*');
        // A star inside of code is no closing star. Any other star in between belongs to bold words, which
        // keep their own style, or to italics that start later, as in `*.rs and *only* those`.
        if closes && inner.matches('`').count() % 2 == 0 {
            let has_star = inner.split('`').step_by(2).any(|words| words.contains('*'));
            return (!has_star).then_some((inner, after));
        }
        from = i + 1;
    }
    None
}

fn inline(s: &str) -> String {
    let mut out = String::new();
    let mut rest = s;
    while let Some(i) = rest.find(['`', '*', '[']) {
        out += &rest[..i];
        rest = &rest[i..];
        if let Some((inner, after)) = rest.strip_prefix('`').and_then(|r| r.split_once('`')) {
            out += &code(inner);
            rest = after;
        } else if let Some((inner, after)) = rest
            .strip_prefix("***")
            .and_then(|r| r.split_once("***"))
            .filter(|(i, _)| !i.is_empty() && !i.starts_with(' '))
        {
            out += &bold(&italic(&inner.replace('`', "")));
            rest = after;
        } else if let Some((inner, after)) = rest
            .strip_prefix("**")
            .and_then(|r| r.split_once("**"))
            .filter(|(i, _)| !i.is_empty() && !i.starts_with(' '))
        {
            out += &bold(&inner.replace('`', ""));
            rest = after;
        } else if let Some((inner, after)) = italic_span(&s[..s.len() - rest.len()], rest) {
            out += &italic(&inner.replace('`', ""));
            rest = after;
        } else if let Some((text, after)) = rest.strip_prefix('[').and_then(|r| r.split_once("](")) {
            match after.split_once(')') {
                Some((url, after)) if !text.contains('[') => {
                    out += text;
                    if url != text {
                        out += &dim(&format!(" ({url})"));
                    }
                    rest = after;
                }
                _ => {
                    out.push('[');
                    rest = &rest[1..];
                }
            }
        } else {
            let c = rest.chars().next().unwrap();
            out.push(c);
            rest = &rest[c.len_utf8()..];
        }
    }
    out + rest
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seen(s: &str) -> String {
        let mut out = String::new();
        let mut skip = false;
        for c in s.chars() {
            match c {
                '\x1b' => skip = true,
                'm' if skip => skip = false,
                c if !skip => out.push(c),
                _ => {}
            }
        }
        out
    }

    #[test]
    fn plain_reading_of_marks() {
        let mut m = Markdown::default();
        assert_eq!(seen(&m.line("## Hi `x`")), "Hi x");
        assert_eq!(seen(&m.line("- **bold** and 2 * 3 * 4")), "- bold and 2 * 3 * 4");
        assert_eq!(seen(&m.line("see [docs](https://a.b) or a[0]")), "see docs (https://a.b) or a[0]");
        m.line("```rust");
        assert_eq!(seen(&m.line("# not a heading")), "  # not a heading");
        assert_eq!(m.line("```"), "");
        assert_eq!(seen(&m.line("`open")), "`open");
    }

    #[test]
    fn italic_words() {
        let mut m = Markdown::default();
        let text = "This is *important*, and **bold** too.";
        assert_eq!(seen(&m.line(text)), "This is important, and bold too.");
        assert!(m.line(text).contains("\x1b[3mimportant"));
        assert_eq!(seen(&m.line("- the *first* point")), "- the first point");
        assert_eq!(seen(&m.line("- ***both***")), "- both");
        let both = m.line("***both***");
        assert!(both.contains("\x1b[3m") && both.contains("\x1b[1m"), "{both:?}");
        for plain in [
            "2 * 3 * 4",
            "2*3*4",
            "*.rs and *.toml",
            "src/*.rs, test/*.rs",
            "a * b",
            "*open",
            "`a * b * c`",
            "Delete *.o and `build*` now",
            "pass *args or `x*`",
        ] {
            let out = m.line(plain);
            assert!(!out.contains("\x1b[3m"), "{plain}: {out:?}");
            assert_eq!(seen(&out), plain.replace('`', ""), "{plain}");
        }
        let later = m.line("Use *.rs and *only* those");
        assert_eq!(seen(&later), "Use *.rs and only those");
        assert!(later.contains("\x1b[3monly"), "{later:?}");
        assert_eq!(seen(&m.line("*the `a*b` one*")), "the a*b one");
        let mixed = m.line("*a **b** c*");
        assert_eq!(seen(&mixed), "*a b c*");
        assert!(mixed.contains("\x1b[1mb"), "{mixed:?}");
    }
}
