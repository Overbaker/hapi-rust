//! Prompt pieces shared by the Claude and Codex flavors (TS
//! `titleInstruction`, `agentTitlePolicy`, `sessionCitation`,
//! `sessionJobInstruction`). Usage rules live in the MCP tool descriptions.

use hapi_wrapper_core::title_policy;

const CITATION: &str =
    "/sessions/<id> (bare, linked, or in a copied reference) is another HAPI session, not a file";
const PEER_CONTACT: &str = "Message only peers tied to your current task: a session the user cited, your Parent, or peers you spawned or were handed off to.";
/// Session status summary contract (TS `buildSessionSummaryInstruction`).
pub const SUMMARY: &str = r##"Session status summary:
At the end of each turn, append exactly one machine-readable status line
(no backticks) to the final answer only, so this workspace's session tracking
can record progress. Do not emit this line in commentary, progress updates, or before tool calls.
Put it on its own final line after all other content:
AGENT_NOTIFY_SUMMARY {"version":1,"agent":"<agent-id>","project":"<project>","status":"done|blocked|needs_review|needs_decision|failed|stalled","action":"<=12 words","summary":"one-line triage"}
Use the language used by the user in the current conversation for the
human-readable "action" and "summary" values.
Use status "blocked" if unsure. Keep action to 12 words or fewer when status
is "done" and follow-up remains.
After status "done", do not emit further user-visible replies for redundant
background task-complete notifications until the user sends new intent."##;
const JOB: &str = "Session jobs (`hapi job run`): default is NOT to use them; only for a process that must outlive your turn, never tests or builds. See `hapi job --help`.";

/// Title line: the short pointer, or the name-once steer.
pub fn title(tool: &str, name_once: bool) -> String {
    if name_once {
        title_policy::steer(tool, true)
    } else {
        title_policy::instruction(tool)
    }
}

/// Session-citation pointer for a runtime without peer tools (TS agy
/// `SESSION_CITATION_UNEXPOSED_STEER`).
pub const CITATION_UNEXPOSED: &str = "When the user cites another HAPI session as [title](/sessions/<id>), Copy-reference prose See session \"…\" (/sessions/<id>) for context, or a bare /sessions/<id>, extract that <id>. /sessions/<id> is a HAPI hub path, not a local filesystem path - do not Grep, Glob, or Read it as a file. Peer session MCP tools are not exposed in this Antigravity session; ask the user to paste the relevant context from that session instead.";
/// TS `SKILL_LOOKUP_INSTRUCTION`.
pub const SKILL_LOOKUP: &str = "When a user message starts with \"$name\", call HAPI's skill_lookup tool with \"name\" (without \"$\") before acting.";

/// Session-citation pointer (TS `buildSessionCitationSteerInstruction` /
/// `SESSION_CITATION_DISABLED_STEER`).
pub fn peers(inspect_tool: &str, disabled: bool) -> String {
    if disabled {
        format!("{CITATION}. Peer session tools (inspect_peer / ping_peer / list_peers) are disabled on this machine; ask the user to paste the relevant context from that session instead.")
    } else {
        format!("{CITATION}: read it with {inspect_tool}. {PEER_CONTACT}")
    }
}

/// Session-attached job pointer (TS `SESSION_JOB_INSTRUCTION`).
pub fn job() -> &'static str {
    JOB
}
