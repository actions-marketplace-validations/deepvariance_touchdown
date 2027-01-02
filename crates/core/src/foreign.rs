//! What came into a conversation from outside. It counts as long as the conversation lasts: an answer, a
//! summary or a helper's task can repeat what was read many messages ago.

use std::collections::{BTreeSet, HashMap};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

/// Stands for pages whose site nobody knows any more. It is foreign to every site.
pub const UNKNOWN: &str = "unknown";
/// Of more sites than this only the number would grow.
const MOST: usize = 200;

/// Shared by an agent and its helpers, so what one of them read counts for all.
#[derive(Default)]
pub struct Foreign {
    /// Text from web pages or tool servers.
    text: AtomicBool,
    /// Text or pictures from pages in the user's browser, where they are signed in.
    pages: AtomicBool,
    pub(crate) read: Mutex<Read>,
}

/// The limits on what may be told to one site after others were read.
#[derive(Default)]
pub(crate) struct Read {
    /// Sites whose text or pictures the model got.
    pub sites: BTreeSet<String>,
    /// Characters typed per site after another one was read.
    pub typed: HashMap<String, usize>,
    /// Characters in addresses that the model made up, per host.
    pub made_up: HashMap<String, usize>,
}

impl Foreign {
    pub fn has_text(&self) -> bool {
        self.text.load(Ordering::SeqCst)
    }

    pub fn has_pages(&self) -> bool {
        self.pages.load(Ordering::SeqCst)
    }

    pub(crate) fn got_text(&self) {
        self.text.store(true, Ordering::SeqCst);
    }

    /// The conversation got something from pages of these sites.
    pub(crate) fn got_pages(&self, sites: impl IntoIterator<Item = String>) {
        self.got_text();
        self.pages.store(true, Ordering::SeqCst);
        let all = &mut self.read.lock().unwrap().sites;
        for s in sites {
            let s = if s.is_empty() { UNKNOWN.into() } else { s };
            if all.len() < MOST || all.contains(&s) {
                all.insert(s);
            } else {
                all.insert(UNKNOWN.into());
            }
        }
    }

    pub(crate) fn sites(&self) -> Vec<String> {
        self.read.lock().unwrap().sites.iter().cloned().collect()
    }

    /// The conversation is empty again.
    pub(crate) fn forget(&self) {
        self.text.store(false, Ordering::SeqCst);
        self.pages.store(false, Ordering::SeqCst);
        *self.read.lock().unwrap() = Read::default();
    }
}
