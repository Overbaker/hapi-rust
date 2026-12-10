//! Hub agent-title policy (`agentTitlePolicy`, TS `modules/common/agentTitlePolicy`).
//!
//! The hub sends `name_once` or `allow_rename` with session create / get /
//! refresh responses; it is kept process-wide like the TS CLI does.
//! `HAPI_AGENT_TITLE_POLICY` overrides the hub for the prompt steer only: lock
//! enforcement follows the hub, so an env override cannot ignore a live lock.

use serde_json::Value;
use std::sync::atomic::{AtomicU8, Ordering};

const UNSET: u8 = 0;
const ALLOW_RENAME: u8 = 1;
const NAME_ONCE: u8 = 2;

static HUB: AtomicU8 = AtomicU8::new(UNSET);

/// Record the hub preference when a response carries a valid policy.
pub fn apply_hub(body: &Value) {
    match body["agentTitlePolicy"].as_str() {
        Some("name_once") => HUB.store(NAME_ONCE, Ordering::Relaxed),
        Some("allow_rename") => HUB.store(ALLOW_RENAME, Ordering::Relaxed),
        _ => {}
    }
}

/// Prompt steer: env override first, then the hub preference.
pub fn name_once() -> bool {
    match std::env::var("HAPI_AGENT_TITLE_POLICY") {
        Ok(raw) if !raw.is_empty() => matches!(
            raw.trim().to_lowercase().as_str(),
            "name_once" | "name-once" | "once"
        ),
        _ => HUB.load(Ordering::Relaxed) == NAME_ONCE,
    }
}

/// Lock enforcement for `change_title`: the hub preference only.
pub fn lock_enforced() -> bool {
    HUB.load(Ordering::Relaxed) == NAME_ONCE
}

/// Shared title steer (TS `buildAgentTitleSteer`).
pub fn steer(tool: &str, name_once: bool) -> String {
    if name_once {
        format!(
            "Call \"{tool}\" once after the user's initial request is clear to set a concise task title from the session content. A spawn label or hub summary does not count as that naming shot — you still get one change_title. After that first naming (or if the title is locked), do not call the tool again for progress, substeps, wording polish, or objective drift; the hub locks the first agent title. Unlock in the rename dialog restores another shot."
        )
    } else {
        format!(
            "Use the title tool sparingly. For a new chat, call the tool \"{tool}\" once after the user's initial request is clear, and set a concise task title. Do not rename the chat for routine progress, substeps, implementation details, or a slightly better wording. Rename only when the user's primary objective changes substantially and the existing title would be misleading."
        )
    }
}

/// Always-on title pointer (TS `buildTitleInstruction`).
pub fn instruction(tool: &str) -> String {
    format!("Set the chat title once with {tool} when the task is clear; rename only if the goal changes substantially.")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn hub_preference_drives_lock_enforcement() {
        apply_hub(&json!({"agentTitlePolicy":"name_once"}));
        assert!(lock_enforced());
        // Absent or unknown values keep the last valid preference.
        apply_hub(&json!({"agentTitlePolicy":"bogus"}));
        assert!(lock_enforced());
        apply_hub(&json!({"agentTitlePolicy":"allow_rename"}));
        assert!(!lock_enforced());
        HUB.store(UNSET, Ordering::Relaxed);
    }
}
