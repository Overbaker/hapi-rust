//! Antigravity (`agy acp`) flavor, release M5 (TS `cli/src/agy`).
pub mod cli;
pub mod hapi_mcp;
pub mod launcher;
pub mod model_selection;
pub mod models;
pub mod prompt_content;
pub mod question;
pub mod reactive_wakeup;
pub mod run;
pub mod slash_commands;
pub mod swarm_board;
pub mod title;
pub mod tool_cards;
pub mod version;

pub use cli::parse;
