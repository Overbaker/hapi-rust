use crate::flavors::prompt::{job, peers, title, SUMMARY};
use hapi_wrapper_core::{
    mcp::{stdio_bridge, tools},
    session::client::SessionClient,
};
use serde_json::{json, Value};
use std::{path::Path, sync::Arc};

pub fn instructions(hub_summary: bool) -> String {
    let disabled = matches!(
        std::env::var("HAPI_DISABLE_PEER_TOOLS")
            .unwrap_or_default()
            .to_lowercase()
            .as_str(),
        "true" | "yes" | "1"
    );
    let summary = std::env::var("HAPI_SESSION_SUMMARY_CONTRACT")
        .ok()
        .filter(|s| !s.is_empty())
        .map_or(hub_summary, |s| {
            !matches!(
                s.trim().to_lowercase().as_str(),
                "0" | "false" | "off" | "no"
            )
        });
    build_prompt(
        disabled,
        summary,
        hapi_wrapper_core::title_policy::name_once(),
    )
}
const TITLE_ALIASES: &str = "Prefer calling functions.hapi__change_title. If that exact tool name is unavailable, call an equivalent alias such as hapi__change_title, mcp__hapi__change_title, or hapi_change_title.";
fn build_prompt(disabled: bool, summary: bool, name_once: bool) -> String {
    let title = if name_once {
        format!(
            "{}\n{TITLE_ALIASES}",
            title("functions.hapi__change_title", true)
        )
    } else {
        title(
            "functions.hapi__change_title (or its available alias)",
            false,
        )
    };
    let mut prompt = format!(
        "{title}\n{}\n\n{}",
        peers("functions.hapi__inspect_peer", disabled),
        job()
    );
    if summary {
        prompt.push_str("\n\n");
        prompt.push_str(SUMMARY);
    }
    prompt
}
pub async fn start(
    session: Arc<SessionClient>,
    cwd: &Path,
    generated_images: hapi_wrapper_core::rpc::handlers::GeneratedImages,
) -> Result<(tools::Listener, Value), String> {
    let cmd = std::env::current_exe().map_err(|e| e.to_string())?;
    let sid = session.id.clone();
    let listener = tools::start(
        session,
        tools::Options {
            generated_images,
            emit_title_summary: false,
            working_directory: Some(cwd.into()),
            skill_lookup: Some((cwd.into(), "codex".into())),
            ..Default::default()
        },
    )
    .await
    .map_err(|e| e.to_string())?;
    let list = stdio_bridge::catalog(None);
    let supported = list["tools"].as_array().unwrap();
    let names = [
        "change_title",
        "link_pr",
        "display_image",
        "display_video",
        "display_media",
        "list_peers",
        "ping_peer",
        "inspect_peer",
        "spawn_peer",
        "session_job",
        "session_waiting",
        "skill_lookup",
    ]
    .into_iter()
    .filter(|name| supported.iter().any(|t| t["name"] == *name))
    .collect::<Vec<_>>();
    let mut approval = json!({});
    for (name, mode) in [
        ("display_image", "prompt"),
        ("display_video", "prompt"),
        ("display_media", "prompt"),
        ("change_title", "approve"),
        ("link_pr", "prompt"),
        ("list_peers", "approve"),
        ("session_job", "approve"),
        ("session_waiting", "approve"),
        ("skill_lookup", "approve"),
    ] {
        if names.contains(&name) {
            approval[name] = json!({"approval_mode":mode});
        }
    }
    let config = json!({"command":cmd,"args":["mcp","--url",format!("http://127.0.0.1:{}/",listener.port),"--tools",names.join(","),"--hapi-session-id",sid],"tools":approval});
    Ok((listener, config))
}

#[cfg(test)]
#[test]
fn instructions_match_typescript() {
    for name_once in [false, true] {
        for disabled in [false, true] {
            for summary in [false, true] {
                let out=std::process::Command::new("bun").current_dir(concat!(env!("CARGO_MANIFEST_DIR"),"/../../cli"))
                .args(["-e","import {getCodexSystemPrompt} from './src/codex/utils/systemPrompt';process.stdout.write(getCodexSystemPrompt())"])
                .env("HAPI_DISABLE_PEER_TOOLS",disabled.to_string()).env("HAPI_SESSION_SUMMARY_CONTRACT",summary.to_string())
                .env("HAPI_AGENT_TITLE_POLICY", if name_once { "name_once" } else { "allow_rename" }).output().unwrap();
                assert!(out.status.success());
                assert_eq!(
                    build_prompt(disabled, summary, name_once),
                    String::from_utf8(out.stdout).unwrap(),
                    "name_once={name_once} disabled={disabled} summary={summary}"
                );
            }
        }
    }
}
