//! Where commands in the sandbox keep what they download. Package managers run code from their caches later,
//! also in the user's own terminal. So a sandboxed command gets caches of its own and only reads the user's.

use crate::config::{private_folder, user_home};
use std::path::{Path, PathBuf};
use std::process::Command;

/// The user's folders that stay writable. They hold packages or build results, but no settings, no programs
/// in `PATH` and nothing that a tool runs at every start.
const SHARED: &[&str] = &[
    "go/pkg",
    ".cache/go-build",
    "Library/Caches/go-build",
    OLD_PNPM,
    ".local/share/pnpm/store",
    "Library/pnpm/store",
    ".yarn/berry",
    ".bun/install/cache",
    ".m2/repository",
    ".gradle/.tmp",
    ".gradle/caches",
    ".gradle/daemon",
    ".gradle/jdks",
    ".gradle/kotlin-profile",
    ".gradle/native",
    ".gradle/notifications",
    ".gradle/workers",
    ".gradle/wrapper",
];

/// Where pnpm kept its packages up to version 6.
const OLD_PNPM: &str = ".pnpm-store";

/// The folder around these is closed, so a tool could not make it when it runs for the first time.
const FIRST_USE: &[(&str, &str)] = &[
    ("pom.xml", ".m2/"),
    ("gradlew", ".gradle/"),
    ("build.gradle", ".gradle/"),
    ("build.gradle.kts", ".gradle/"),
    ("yarn.lock", ".yarn/"),
    ("pnpm-lock.yaml", if cfg!(target_os = "macos") { "Library/pnpm/" } else { ".local/share/pnpm/" }),
];

/// Things in the user's cache that are slow to get again, such as browsers, hooks, models and Python
/// environments. A link shows them in our folder too, where they can be read but not changed.
const SHOWN: &[&str] =
    &["Cypress", "cabal", "huggingface", "ms-playwright", "node", "pre-commit", "pypoetry", "torch"];

/// Tools that would not follow `XDG_CACHE_HOME`, or not on every system.
const VARIABLES: &[(&str, &str)] = &[
    ("XDG_CACHE_HOME", ""),
    ("npm_config_cache", "npm"),
    ("UV_CACHE_DIR", "uv"),
    ("PIP_CACHE_DIR", "pip"),
    ("HOMEBREW_CACHE", "Homebrew"),
    ("DENO_DIR", "deno"),
    ("GOLANGCI_LINT_CACHE", "golangci-lint"),
    // Also its browser. It takes `~/.cache/hyperframes` otherwise, whatever `XDG_CACHE_HOME` says.
    ("HYPERFRAMES_CACHE_DIR", "hyperframes"),
    // Its settings. The user's hold their sign-in, which is closed, and it stops at a file that it cannot read.
    ("HYPERFRAMES_CONFIG_DIR", SETTINGS),
];
const SETTINGS: &str = "hyperframes-settings";
/// Where HyperFrames keeps the sign-in to HeyGen, in its settings folder.
const SIGN_IN: &[&str] = &["credentials", "dev/credentials"];

/// The sandbox's own folder. Nothing outside the sandbox looks for programs here.
pub(crate) fn own() -> PathBuf {
    user_home().join(".cache/touchdown/box")
}

/// The user's cache folder, also where they moved it to.
fn users() -> PathBuf {
    std::env::var_os("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute() && !p.starts_with(own()))
        .unwrap_or_else(|| user_home().join(".cache"))
}

/// HyperFrames' settings folder of the user, also where they moved it to.
fn users_hyperframes() -> PathBuf {
    std::env::var_os("HYPERFRAMES_CONFIG_DIR")
        .filter(|p| !p.is_empty())
        .and_then(|p| std::path::absolute(p).ok())
        .filter(|p| !p.starts_with(own()))
        .unwrap_or_else(|| user_home().join(".hyperframes"))
}

/// The user's sign-in to HeyGen. It can spend money.
pub(crate) fn sign_in() -> Vec<PathBuf> {
    SIGN_IN.iter().map(|f| users_hyperframes().join(f)).collect()
}

/// The same files in our folder stay empty, which counts as not signed in. A sign-in from the sandbox would be
/// open to every command there.
pub(crate) fn no_sign_in() -> Vec<PathBuf> {
    SIGN_IN.iter().map(|f| own().join(SETTINGS).join(f)).collect()
}

/// The folders outside the project that a command may write to.
pub(crate) fn writable() -> Vec<PathBuf> {
    let home = user_home();
    SHARED.iter().map(|s| home.join(s)).chain([own()]).collect()
}

/// Whether pnpm 6 or older made the lock file of this project. pnpm 7 began with 5.4.
fn has_old_pnpm(root: &Path) -> bool {
    let (at, mut start) = (root.join("pnpm-lock.yaml"), String::new());
    // Anything else than a file could keep us waiting.
    if at.is_file()
        && let Ok(f) = std::fs::File::open(at)
    {
        let _ = std::io::Read::read_to_string(&mut std::io::Read::take(f, 21), &mut start);
    }
    start.strip_prefix("lockfileVersion: 5.").is_some_and(|v| v.starts_with(['0', '1', '2', '3']))
}

/// Makes the folders. `bwrap` can only open what is there.
pub(crate) fn prepare(write: &[PathBuf]) {
    let own = own();
    if !write.contains(&own) || private_folder(&own).is_err() {
        return;
    }
    let (home, root) = (user_home(), &write[0]);
    for s in SHARED {
        let at = home.join(s);
        if *s == OLD_PNPM {
            // Right in the home, so nothing else tells whether this user has it.
            if has_old_pnpm(root) {
                let _ = std::fs::create_dir(at);
            }
        } else if FIRST_USE.iter().any(|(sign, f)| s.starts_with(f) && root.join(sign).exists()) {
            let _ = std::fs::create_dir_all(at);
        } else if cfg!(target_os = "linux") && !s.starts_with(".cache") {
            // Only for tools that this user has: without the folder around it, this does nothing.
            let _ = std::fs::create_dir(at);
        }
    }
    #[cfg(unix)]
    for name in SHOWN {
        let (there, here) = (users().join(name), own.join(name));
        if there.is_dir() {
            let _ = std::os::unix::fs::symlink(there, here);
        } else if here.is_symlink() {
            let _ = std::fs::remove_file(here);
        }
    }
    prepare_hyperframes(&own.join(SETTINGS));
}

fn prepare_hyperframes(at: &Path) {
    // A command could have put a link here, which must not make anything where it leads.
    let folder = |p: &Path| {
        let _ = std::fs::create_dir(p);
        p.symlink_metadata().is_ok_and(|m| m.is_dir())
    };
    if !folder(at) || !folder(&at.join("dev")) {
        return;
    }
    for f in SIGN_IN {
        // Follows no link, and changes nothing that is there.
        let _ = std::fs::OpenOptions::new().write(true).create_new(true).open(at.join(f));
    }
    // What the user told it to remember for all videos.
    #[cfg(unix)]
    {
        let (there, here) = (users_hyperframes().join("memory.json"), at.join("memory.json"));
        if there.is_file() {
            let _ = std::os::unix::fs::symlink(there, here);
        } else if here.is_symlink() {
            let _ = std::fs::remove_file(here);
        }
    }
}

/// Points the tools to our folder, whatever the user set for their own terminal.
pub(crate) fn point(c: &mut Command, write: &[PathBuf]) {
    let own = own();
    if !write.contains(&own) {
        return;
    }
    // Npm does not look at the case, and would see both.
    c.env_remove("NPM_CONFIG_CACHE");
    c.envs(VARIABLES.iter().map(|(k, f)| (k, if f.is_empty() { own.clone() } else { own.join(f) })));
    // Go's build cache stays where it is.
    let go = user_home().join(".cache/go-build");
    let moved = ["GOCACHE", "XDG_CACHE_HOME"].iter().any(|k| std::env::var_os(k).is_some());
    if cfg!(target_os = "linux") && !moved && go.is_dir() {
        c.env("GOCACHE", go);
    }
}

/// What to tell the agent when a command failed because it wanted to write in one of the user's caches.
pub(crate) fn refused(text: &str) -> Option<String> {
    const NO: &[&str] =
        &["not permitted", "ead-only file system", "ermission denied", "EPERM", "EROFS", "EACCES"];
    const PLACES: &[&str] = &[
        ".cache/",
        "Library/Caches/",
        "Library/pnpm",
        ".npm/",
        ".gradle",
        ".m2",
        ".yarn",
        ".bun",
        ".local/share/pnpm",
    ];
    let (home, ours) = (format!("{}/", user_home().display()), format!("{}/", own().display()));
    let closed = |l: &str| {
        // Our own folder is open, except for what is only shown there.
        let shown = SHOWN.iter().any(|s| l.contains(&format!("{ours}{s}")));
        let l = l.replace(&ours, "");
        let place = shown || PLACES.iter().any(|p| l.contains(&format!("{home}{p}")));
        place && NO.iter().any(|n| l.contains(n))
    };
    // Some tools name the place in the line after the reason.
    let lines: Vec<&str> = text.lines().collect();
    let near = lines.windows(2).any(|w| closed(&w.join(" ")));
    (near || closed(text.lines().next().unwrap_or(""))).then(|| {
        format!(
            "(In the sandbox, commands can read the user's package caches but not write to them, and have their own in {}. This tool wanted to write in one of the user's. If a setting or an option gives it a cache folder, use one inside the project. If something has to be installed for the user, such as a browser for Playwright or the hooks of pre-commit, ask the user to run that command in a terminal, or here with `!` before it.)",
            show(&own())
        )
    })
}

pub(crate) fn show(p: &Path) -> String {
    p.strip_prefix(user_home()).map_or_else(|_| p.display().to_string(), |p| format!("~/{}", p.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_refused_cache_is_explained_and_other_failures_are_not() {
        let home = user_home().display().to_string();
        for yes in [
            "npm error EPERM: operation not permitted, mkdir 'HOME/.npm/_npx/1'",
            "Error: EROFS: read-only file system, mkdir 'HOME/.cache/touchdown/box/ms-playwright/chromium-2'",
            "error: could not make this folder: HOME/Library/pnpm/bin\nCaused by: Permission denied",
            "mkdir: HOME/.gradle: Operation not permitted",
        ] {
            let said = refused(&yes.replace("HOME", &home)).unwrap_or_else(|| panic!("{yes}"));
            assert!(said.contains("~/.cache/touchdown/box") && said.contains("Playwright"), "{said}");
        }
        for no in [
            "",
            "open .env: Operation not permitted",
            "/srv/app/.yarn/cache: Permission denied",
            "npm error request failed, a log is in HOME/.cache/touchdown/box/npm/_logs\nOperation not permitted",
            "wrote HOME/.cache/thing",
        ] {
            assert_eq!(refused(&no.replace("HOME", &home)), None, "{no}");
        }
    }
}
