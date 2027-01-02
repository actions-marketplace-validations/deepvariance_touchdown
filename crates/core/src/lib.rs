//! The agent itself: the loop, tools, safety, sessions and extensions. It never draws on the screen.

pub mod account;
pub mod agent;
pub mod apps;
pub mod bench;
pub mod browser;
mod caches;
mod cargo;
pub mod checkpoint;
pub mod config;
pub mod connect;
pub mod diff;
mod edit;
mod entries;
pub mod fetch;
mod folders;
pub mod foreign;
pub mod git;
pub mod hooks;
#[cfg(test)]
#[path = "../tests/common/host.rs"]
mod host;
pub mod ideas;
pub mod log;
mod look;
pub mod mcp;
pub mod parallel;
pub mod pictures;
pub mod plugins;
pub mod programs;
pub mod prompt;
pub mod redact;
pub mod referee;
pub mod results;
pub mod router;
pub mod rules;
pub mod safety;
pub mod sandbox;
pub mod session;
pub mod shell;
pub mod signin;
pub mod skills;
pub mod text;
pub mod tools;
pub mod trust;
pub mod ui;

pub use agent::{Agent, Options, Outcome};
pub use config::{Config, Home, Mode};
pub use router::Router;
pub use ui::{Answer, Event, Question, Ui};

pub type Result<T, E = String> = std::result::Result<T, E>;
