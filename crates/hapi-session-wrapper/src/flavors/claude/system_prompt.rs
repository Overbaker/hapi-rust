const CREDIT: &str = r##"When making commit messages, you SHOULD also give credit to HAPI like so:

<main commit message>

via [HAPI](https://hapi.run)

Co-Authored-By: HAPI <noreply@hapi.run>"##;
use crate::flavors::prompt::{job, peers, title, SUMMARY};
pub fn build(peer_disabled: bool, credits: bool, summary: bool, name_once: bool) -> String {
    let mut text = format!(
        "{}\n{}",
        title("mcp__hapi__change_title", name_once),
        peers("mcp__hapi__inspect_peer", peer_disabled)
    );
    if credits {
        text.push_str("\n\n");
        text.push_str(CREDIT);
    }
    text.push_str("\n\n");
    text.push_str(job());
    if summary {
        text.push_str("\n\n");
        text.push_str(SUMMARY);
    }
    text
}
pub fn system_prompt(hub_summary: bool) -> String {
    let env = |key| std::env::var(key).unwrap_or_default();
    let dir = std::env::var_os("CLAUDE_CONFIG_DIR")
        .filter(|s| !s.is_empty())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from(env("HOME")).join(".claude"));
    let credits = std::fs::read(dir.join("settings.json"))
        .ok()
        .and_then(|data| hapi_wrapper_core::jsjson::parse::<serde_json::Value>(&data).ok())
        .and_then(|s| s["includeCoAuthoredBy"].as_bool())
        .unwrap_or(true);
    let pref = env("HAPI_SESSION_SUMMARY_CONTRACT");
    let summary = if pref.is_empty() {
        hub_summary
    } else {
        !matches!(
            pref.trim().to_ascii_lowercase().as_str(),
            "0" | "false" | "off" | "no"
        )
    };
    build(
        matches!(
            env("HAPI_DISABLE_PEER_TOOLS").to_ascii_lowercase().as_str(),
            "true" | "1" | "yes"
        ),
        credits,
        summary,
        hapi_wrapper_core::title_policy::name_once(),
    )
}
#[test]
fn prompt_sections() {
    assert!(build(true, false, false, false).contains("are disabled on this machine"));
    assert!(!build(true, false, false, false).contains("Co-Authored-By:"));
    assert!(build(false, true, true, false).contains("AGENT_NOTIFY_SUMMARY"));
    assert!(build(false, false, false, false).contains("read it with mcp__hapi__inspect_peer"));
    assert!(build(false, false, false, true).contains("the hub locks the first agent title"));
}
#[test]
fn prompt_matches_typescript() {
    let dir = std::env::temp_dir().join(format!("hapi-prompt-parity-{}", std::process::id()));
    for name_once in [false, true] {
        for disabled in [false, true] {
            for credits in [false, true] {
                for summary in [false, true] {
                    let config = dir.join(format!("{credits}"));
                    std::fs::create_dir_all(&config).unwrap();
                    std::fs::write(
                        config.join("settings.json"),
                        format!(r#"{{"includeCoAuthoredBy":{credits}}}"#),
                    )
                    .unwrap();
                    let output = std::process::Command::new("bun")
                        .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../../cli"))
                        .args(["-e", "import {getSystemPrompt} from './src/claude/utils/systemPrompt.ts'; process.stdout.write(getSystemPrompt())"])
                        .env("HAPI_DISABLE_PEER_TOOLS", if disabled { "1" } else { "" })
                        .env("CLAUDE_CONFIG_DIR", &config)
                        .env("HAPI_SESSION_SUMMARY_CONTRACT", if summary { "1" } else { "0" })
                        .env(
                            "HAPI_AGENT_TITLE_POLICY",
                            if name_once { "name_once" } else { "allow_rename" },
                        )
                        .output()
                        .unwrap();
                    assert!(
                        output.status.success(),
                        "{}",
                        String::from_utf8_lossy(&output.stderr)
                    );
                    assert_eq!(
                        build(disabled, credits, summary, name_once),
                        String::from_utf8(output.stdout).unwrap(),
                        "name_once={name_once} disabled={disabled} credits={credits} summary={summary}"
                    );
                }
            }
        }
    }
    let _ = std::fs::remove_dir_all(dir);
}
