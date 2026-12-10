//! HAPI MCP bridge for agy ACP sessions (TS `agy/utils/systemPrompt.ts`,
//! `resolveAgyHapiMcpAutoApproval` and the bridge setup in
//! `agyAcpRemoteLauncher.ts`).

use crate::flavors::prompt::{peers, CITATION_UNEXPOSED, SKILL_LOOKUP, SUMMARY};
use hapi_wrapper_core::{
    acp::PermissionRequest,
    mcp::tools::{self, Listener},
    session::client::SessionClient,
};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

/// Self-session HAPI MCP tools safe on Antigravity runtimes that can invoke
/// ACP-supplied MCP tools in default mode without asking. Excludes peer
/// tools, `link_pr` and the local media readers.
pub const SAFE_TOOLS: [&str; 3] = ["change_title", "session_job", "skill_lookup"];

/// Durable guidance for `_meta.antigravity.systemPrompt.append`, scoped to
/// [`SAFE_TOOLS`] (TS `getAgySystemPromptAppend`).
pub fn system_prompt_append(peer_disabled: bool, summary: bool) -> String {
    let citation = if peer_disabled {
        peers("", true)
    } else {
        CITATION_UNEXPOSED.into()
    };
    let mut text = [
        "## HAPI Session Tools",
        "For a new chat, call the \"change_title\" tool (on the \"hapi\" MCP server) once after the user's initial request is clear to set a concise task title. Do not rename for routine progress or substeps.",
        &citation,
        SKILL_LOOKUP,
    ]
    .join("\n");
    text.push_str("\n\n");
    text.push_str(crate::flavors::prompt::job());
    if summary {
        text.push_str("\n\n");
        text.push_str(SUMMARY);
    }
    text
}

/// Auto-approves only [`SAFE_TOOLS`] on the `hapi` server, never a
/// `run_command` (whose title is free command text) or a mutating/peer tool.
pub fn auto_approval(request: &PermissionRequest, native: Option<&str>) -> Option<&'static str> {
    if request.kind.as_deref() == Some("execute") {
        return None;
    }
    let raw = request.raw_input.as_ref().filter(|v| v.is_object());
    if raw.is_some_and(|r| r["CommandLine"].is_string()) {
        return None;
    }
    let direct = |name: &str| {
        SAFE_TOOLS
            .iter()
            .any(|tool| name == format!("mcp__hapi__{tool}"))
    };
    let native = native.map(|n| n.trim().to_lowercase());
    if let Some(n) = native.as_deref() {
        if n != "call_mcp_tool" && !direct(n) {
            return None;
        }
    }
    if let Some((server, tool)) =
        raw.and_then(|r| Some((r["ServerName"].as_str()?, r["ToolName"].as_str()?)))
    {
        let tool = tool.trim().to_lowercase();
        return (server.trim().eq_ignore_ascii_case("hapi") && SAFE_TOOLS.contains(&tool.as_str()))
            .then_some("approved");
    }
    match native.as_deref() {
        Some(n) => direct(n).then_some("approved"),
        None => request
            .title
            .as_deref()
            .is_some_and(|t| direct(&t.trim().to_lowercase()))
            .then_some("approved"),
    }
}

/// A running HAPI MCP server and its ACP `McpServer` entry.
pub struct Bridge {
    listener: Listener,
    url: String,
    pub servers: Value,
}

impl Bridge {
    pub async fn start(
        client: Arc<SessionClient>,
        cwd: &str,
        on_change_title: Arc<dyn Fn(String) + Send + Sync>,
    ) -> Result<Self, String> {
        let command = std::env::current_exe().map_err(|e| e.to_string())?;
        let sid = client.id.clone();
        let listener = tools::start(
            client,
            tools::Options {
                on_change_title: Some(on_change_title),
                working_directory: Some(cwd.into()),
                skill_lookup: Some((cwd.into(), "agy".into())),
                enabled_tools: Some(SAFE_TOOLS.map(str::to_owned).to_vec()),
                ..Default::default()
            },
        )
        .await
        .map_err(|e| e.to_string())?;
        let url = format!("http://127.0.0.1:{}/", listener.port);
        let servers = json!([{
            "name": "hapi",
            "command": command,
            "args": ["mcp", "--url", url, "--tools", SAFE_TOOLS.join(","), "--hapi-session-id", sid],
            "env": [],
        }]);
        Ok(Self {
            listener,
            url,
            servers,
        })
    }

    /// Stops the server and unpublishes its URL; a bridge that replaced this
    /// one keeps its own.
    pub fn stop(self, client: &SessionClient) {
        let url = self.url;
        drop(self.listener);
        client.metadata.update(move |m| {
            let mut m = m.clone();
            if m["hapiMcpUrl"] == url.as_str() {
                if let Some(o) = m.as_object_mut() {
                    o.shift_remove("hapiMcpUrl");
                }
            }
            m
        });
    }
}

/// Native tool names shared with the permission resolver.
pub type NativeNames = Arc<Mutex<std::collections::HashMap<String, String>>>;

#[cfg(test)]
mod tests {
    use super::*;

    fn request(kind: Option<&str>, title: Option<&str>, raw: Option<Value>) -> PermissionRequest {
        PermissionRequest {
            id: "r".into(),
            session_id: "s".into(),
            tool_call_id: "c".into(),
            title: title.map(Into::into),
            kind: kind.map(Into::into),
            raw_input: raw,
            raw_output: None,
            options: vec![],
        }
    }

    #[test]
    fn approves_only_safe_hapi_tools() {
        let mcp = |server: &str, tool: &str| {
            request(
                None,
                None,
                Some(json!({"ServerName":server,"ToolName":tool})),
            )
        };
        assert_eq!(
            auto_approval(&mcp("hapi", "change_title"), Some("call_mcp_tool")),
            Some("approved")
        );
        assert_eq!(
            auto_approval(&mcp("HAPI", " Session_Job "), None),
            Some("approved")
        );
        assert_eq!(auto_approval(&mcp("hapi", "ping_peer"), None), None);
        assert_eq!(auto_approval(&mcp("other", "change_title"), None), None);
        assert_eq!(
            auto_approval(&mcp("hapi", "change_title"), Some("run_command")),
            None
        );
        assert_eq!(
            auto_approval(
                &request(Some("execute"), Some("mcp__hapi__change_title"), None),
                None
            ),
            None
        );
        assert_eq!(
            auto_approval(
                &request(
                    None,
                    None,
                    Some(json!({"CommandLine":"mcp__hapi__change_title"}))
                ),
                None
            ),
            None
        );
        assert_eq!(
            auto_approval(&request(None, Some("mcp__hapi__skill_lookup"), None), None),
            Some("approved")
        );
        assert_eq!(
            auto_approval(&request(None, Some("mcp__hapi__link_pr"), None), None),
            None
        );
        assert_eq!(
            auto_approval(
                &request(None, Some("anything"), None),
                Some("mcp__hapi__session_job")
            ),
            Some("approved")
        );
    }

    #[test]
    fn prompt_append_matches_typescript() {
        for disabled in [false, true] {
            for summary in [false, true] {
                let out = std::process::Command::new("bun")
                    .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../../cli"))
                    .args(["-e", "import {getAgySystemPromptAppend} from './src/agy/utils/systemPrompt';process.stdout.write(getAgySystemPromptAppend())"])
                    .env("HAPI_DISABLE_PEER_TOOLS", disabled.to_string())
                    .env("HAPI_SESSION_SUMMARY_CONTRACT", summary.to_string())
                    .output()
                    .unwrap();
                assert!(
                    out.status.success(),
                    "{}",
                    String::from_utf8_lossy(&out.stderr)
                );
                assert_eq!(
                    system_prompt_append(disabled, summary),
                    String::from_utf8(out.stdout).unwrap(),
                    "disabled={disabled} summary={summary}"
                );
            }
        }
    }
}
