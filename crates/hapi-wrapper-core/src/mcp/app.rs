//! Desktop app bridge tools (`app_list`, `app_tools`, `app_call`).
//!
//! Mirrors `cli/src/modules/appBridge/appTools.ts`: same hub routes, same
//! wording. The hub resolves which app windows this session may reach from the
//! CLI token and the session record; nothing here names a namespace.

use crate::rest::{encode_component, Rest};
use serde_json::{json, Value};

fn text(value: impl Into<String>, error: bool) -> Value {
    let mut result = json!({"content":[{"type":"text","text":value.into()}]});
    if error {
        result["isError"] = json!(true)
    }
    result
}

fn describe(endpoint: &Value) -> String {
    let field = |k: &str| endpoint[k].as_str().unwrap_or("");
    let mut parts = vec![
        field("id").to_owned(),
        format!("{} {}", field("app"), field("appVersion"))
            .trim()
            .to_owned(),
        match endpoint["document"]["name"].as_str() {
            Some(name) => format!("document \"{name}\""),
            None => "no document open".into(),
        },
        format!("on {} ({})", field("machineName"), field("label")),
    ];
    if endpoint["paused"] == true {
        parts.push("paused by user".into())
    }
    if endpoint["target"] == true {
        parts.push("current target".into())
    }
    parts.join(" · ")
}

fn endpoints(list: &Value) -> impl Iterator<Item = String> + '_ {
    list.as_array()
        .into_iter()
        .flatten()
        .map(|e| format!("- {}", describe(e)))
}

fn format_list(response: &Value) -> String {
    let mut lines: Vec<String> = endpoints(&response["endpoints"]).collect();
    if lines.is_empty() {
        return "No desktop app is connected for this account. Ask the user to open Rhino or Revit with the AIR Bridge plugin connected.".into();
    }
    lines.insert(0, "Connected desktop apps:".into());
    lines.join("\n")
}

fn format_tools(response: &Value) -> String {
    let tools: Vec<Value> = response["tools"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|tool| {
            let mut out = json!({"name":tool["name"],"tier":tool["tier"]});
            if tool["enabled"] != true {
                out["disabled"] = json!(match tool["tier"].as_str() {
                    Some("write") => "write tools are turned off by the user for this app",
                    Some("script") => "scripts are turned off by the user for this app",
                    _ => "turned off",
                })
            }
            if tool["confirmInApp"] == true {
                out["confirm"] = json!("the user confirms every call of this tool in the app")
            }
            out["description"] = tool["description"].clone();
            out["inputSchema"] = tool["inputSchema"].clone();
            out
        })
        .collect();
    let mut out = json!({ "endpoint": describe(&response["endpoint"]) });
    if let Some(guidance) = response["guidance"].as_str().filter(|g| !g.is_empty()) {
        out["guidance"] = json!(guidance)
    }
    out["tools"] = json!(tools);
    out.to_string()
}

fn format_call(response: &Value) -> Value {
    if response["ok"] != true {
        let mut lines = vec![format!(
            "{}: {}",
            response["error"]["code"].as_str().unwrap_or("internal"),
            response["error"]["message"]
                .as_str()
                .unwrap_or("The call failed.")
        )];
        let candidates: Vec<String> = endpoints(&response["candidates"]).collect();
        if !candidates.is_empty() {
            lines.push("Connected app windows:".into());
            lines.extend(candidates)
        }
        return text(lines.join("\n"), true);
    }
    let content: Vec<Value> = response["content"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|item| {
            if item["type"] == "image" {
                json!({"type":"image","data":item["data"],"mimeType":item["mimeType"]})
            } else {
                json!({"type":"text","text":item["text"]})
            }
        })
        .collect();
    if content.is_empty() {
        return text("Done.", false);
    }
    json!({ "content": content })
}

/// Returns a complete MCP `tools/call` result (text and image content).
pub(super) async fn call(rest: &Rest, session_id: &str, name: &str, args: &Value) -> Value {
    let base = format!("/cli/sessions/{}/apps", encode_component(session_id));
    match name {
        "app_list" => match rest.app_bridge(&base, None, 30).await {
            Ok(v) => text(format_list(&v), false),
            Err(e) => text(format!("Failed to list desktop apps: {e}"), true),
        },
        "app_tools" => {
            let endpoint = encode_component(args["endpoint"].as_str().unwrap_or(""));
            match rest
                .app_bridge(&format!("{base}/{endpoint}/tools"), None, 30)
                .await
            {
                Ok(v) => text(format_tools(&v), false),
                Err(e) => text(format!("Failed to list app tools: {e}"), true),
            }
        }
        _ => {
            let seconds = args["timeoutSeconds"].as_u64().unwrap_or(120);
            let mut body = json!({});
            if let Some(endpoint) = args["endpoint"].as_str().filter(|s| !s.is_empty()) {
                body["endpoint"] = json!(endpoint)
            }
            body["tool"] = args["tool"].clone();
            body["arguments"] = if args["arguments"].is_object() {
                args["arguments"].clone()
            } else {
                json!({})
            };
            body["timeoutMs"] = json!(seconds * 1000);
            match rest
                .app_bridge(&format!("{base}/call"), Some(body), seconds + 30)
                .await
            {
                Ok(v) => format_call(&v),
                Err(e) => text(format!("Failed to call the app: {e}"), true),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn endpoint() -> Value {
        json!({"id":"abc123","app":"rhino","appVersion":"8.0","machineName":"DESK-1","label":"Desk",
            "document":{"id":"d","name":"tower.3dm"},"paused":false,"target":true})
    }

    #[test]
    fn list_matches_ts_wording() {
        assert_eq!(
            format_list(&json!({"endpoints":[endpoint()]})),
            "Connected desktop apps:\n- abc123 · rhino 8.0 · document \"tower.3dm\" · on DESK-1 (Desk) · current target"
        );
        assert!(format_list(&json!({"endpoints":[]})).starts_with("No desktop app is connected"));
        let mut idle = endpoint();
        idle["document"] = Value::Null;
        idle["paused"] = json!(true);
        idle["target"] = json!(false);
        assert_eq!(
            describe(&idle),
            "abc123 · rhino 8.0 · no document open · on DESK-1 (Desk) · paused by user"
        );
    }

    #[test]
    fn tools_keep_ts_key_order_and_flag_disabled() {
        let out = format_tools(
            &json!({"endpoint":endpoint(),"guidance":"Model in metres.","tools":[
                {"name":"a","title":"A","description":"d","tier":"read","enabled":true,"inputSchema":{"type":"object"}},
                {"name":"b","title":"B","description":"e","tier":"write","enabled":false,"inputSchema":{"type":"object"}},
                {"name":"c","title":"C","description":"f","tier":"script","enabled":false,"confirmInApp":true,"inputSchema":{"type":"object"}}
            ]}),
        );
        assert_eq!(
            out,
            concat!(
                r#"{"endpoint":"abc123 · rhino 8.0 · document \"tower.3dm\" · on DESK-1 (Desk) · current target","guidance":"Model in metres.","tools":["#,
                r#"{"name":"a","tier":"read","description":"d","inputSchema":{"type":"object"}},"#,
                r#"{"name":"b","tier":"write","disabled":"write tools are turned off by the user for this app","description":"e","inputSchema":{"type":"object"}},"#,
                r#"{"name":"c","tier":"script","disabled":"scripts are turned off by the user for this app","confirm":"the user confirms every call of this tool in the app","description":"f","inputSchema":{"type":"object"}}]}"#
            )
        );
        assert_eq!(
            format_tools(&json!({"endpoint":endpoint(),"guidance":"","tools":[]})),
            r#"{"endpoint":"abc123 · rhino 8.0 · document \"tower.3dm\" · on DESK-1 (Desk) · current target","tools":[]}"#
        );
    }

    #[test]
    fn call_results() {
        let failed = format_call(
            &json!({"ok":false,"error":{"code":"ambiguous_endpoint","message":"Pick one."},"candidates":[endpoint()]}),
        );
        assert_eq!(failed["isError"], true);
        assert_eq!(
            failed["content"][0]["text"],
            "ambiguous_endpoint: Pick one.\nConnected app windows:\n- abc123 · rhino 8.0 · document \"tower.3dm\" · on DESK-1 (Desk) · current target"
        );
        let ok = format_call(
            &json!({"ok":true,"content":[{"type":"text","text":"{}"},{"type":"image","mimeType":"image/png","data":"AAAA"}]}),
        );
        assert!(ok.get("isError").is_none());
        assert_eq!(
            ok["content"],
            json!([{"type":"text","text":"{}"},{"type":"image","data":"AAAA","mimeType":"image/png"}])
        );
        assert_eq!(
            format_call(&json!({"ok":true}))["content"][0]["text"],
            "Done."
        );
    }
}
