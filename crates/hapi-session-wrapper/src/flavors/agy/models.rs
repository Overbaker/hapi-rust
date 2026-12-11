//! The agy model catalogue from `agy models`, with the hardcoded mirror as a
//! fallback (TS `modules/common/agyModels.ts` + `handlers/agyModels.ts`).
use super::version::capture;
use hapi_wrapper_core::{
    jsjson::parse as parse_json, lifecycle::proctree, rpc::manager::RpcHandlerManager,
};
use regex_lite::Regex;
use serde_json::{json, Value};
use std::{
    path::Path,
    process::Stdio,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};
use tokio::{
    io::AsyncReadExt,
    process::Command,
    time::{timeout, timeout_at, Instant as TokioInstant},
};

const PROBE_TIMEOUT: Duration = Duration::from_secs(15);
const PIPE_DRAIN: Duration = Duration::from_millis(500);
const FRESH_TTL: Duration = Duration::from_secs(10 * 60);
const STALE_TTL: Duration = Duration::from_secs(24 * 60 * 60);
const PROBE_BACKOFF: Duration = Duration::from_secs(60);
const AUTH_REQUIRED_PATTERNS: [&str; 5] = [
    "authentication required",
    "authentication failed",
    "please sign in",
    "not logged in",
    "accounts.google.com/o/oauth2/auth",
];
const AUTH_ERROR: &str =
    "Authentication required. Please run `agy` in a terminal to sign in with Google.";

/// `AGY_MODEL_LABELS` (shared/src/models.ts), in agy's listing order.
pub const AGY_MODEL_LABELS: [(&str, &str); 14] = [
    ("gemini-3.7-flash-high", "Gemini 3.7 Flash (High)"),
    ("gemini-3.7-flash-medium", "Gemini 3.7 Flash (Medium)"),
    ("gemini-3.7-flash-low", "Gemini 3.7 Flash (Low)"),
    ("gemini-3.6-flash-high", "Gemini 3.6 Flash (High)"),
    ("gemini-3.6-flash-medium", "Gemini 3.6 Flash (Medium)"),
    ("gemini-3.6-flash-low", "Gemini 3.6 Flash (Low)"),
    ("gemini-3.5-flash-medium", "Gemini 3.5 Flash (Medium)"),
    ("gemini-3.5-flash-high", "Gemini 3.5 Flash (High)"),
    ("gemini-3.5-flash-low", "Gemini 3.5 Flash (Low)"),
    ("gemini-3.1-pro-low", "Gemini 3.1 Pro (Low)"),
    ("gemini-3.1-pro-high", "Gemini 3.1 Pro (High)"),
    ("claude-sonnet-4-6", "Claude Sonnet 4.6 (Thinking)"),
    ("claude-opus-4-6-thinking", "Claude Opus 4.6 (Thinking)"),
    ("gpt-oss-120b-medium", "GPT-OSS 120B (Medium)"),
];

fn label_of(id: &str) -> Option<&'static str> {
    AGY_MODEL_LABELS
        .iter()
        .find(|(k, _)| *k == id)
        .map(|(_, l)| *l)
}
fn id_of(name: &str) -> Option<&'static str> {
    AGY_MODEL_LABELS
        .iter()
        .find(|(_, l)| *l == name)
        .map(|(k, _)| *k)
}
fn entry(id: &str, name: Option<&str>) -> Value {
    match name {
        Some(n) => json!({"modelId":id,"name":n}),
        None => json!({"modelId":id}),
    }
}
fn mirror() -> Vec<Value> {
    AGY_MODEL_LABELS
        .iter()
        .map(|(id, name)| entry(id, Some(name)))
        .collect()
}

/// Best-effort id from a display name: lowercase, spaces→dashes,
/// "(Variant)"→"-variant"; Claude versions use dashes (4.6→4-6).
fn derive_agy_id(name: &str) -> String {
    let id = name.trim().to_lowercase();
    let id = Regex::new(r"\s*\(([^)]+)\)\s*$")
        .unwrap()
        .replace(&id, "-$1")
        .into_owned();
    let mut id = Regex::new(r"\s+")
        .unwrap()
        .replace_all(&id, "-")
        .into_owned();
    if id.starts_with("claude") {
        id = Regex::new(r"(\d)\.(\d)")
            .unwrap()
            .replace_all(&id, "$1-$2")
            .into_owned();
    }
    Regex::new("-+").unwrap().replace_all(&id, "-").into_owned()
}

/// agy's structured listing (`--output-format=json`): `command.data.models[{id,label}]`.
pub fn parse_agy_models_json(output: &str) -> Option<Vec<Value>> {
    for line in output.split('\n').map(str::trim) {
        if !line.starts_with('{') {
            continue;
        }
        let Ok(payload) = parse_json::<Value>(line.as_bytes()) else {
            continue;
        };
        let Some(entries) = payload["command"]["data"]["models"].as_array() else {
            continue;
        };
        let mut models: Vec<Value> = Vec::new();
        for e in entries {
            let Some(id) = e["id"].as_str().filter(|s| !s.is_empty()) else {
                continue;
            };
            if models.iter().any(|m| m["modelId"] == id) {
                continue;
            }
            models.push(entry(id, e["label"].as_str().filter(|s| !s.is_empty())));
        }
        if !models.is_empty() {
            return Some(models);
        }
    }
    None
}

/// The printed `agy models` table (TTY columns, piped tab rows, bare ids or
/// legacy display names), in agy's order.
pub fn parse_agy_models_output(output: &str) -> Option<Vec<Value>> {
    let clean = Regex::new(r"\x1b\[[0-9;?]*[a-zA-Z]")
        .unwrap()
        .replace_all(output, "")
        .replace('\r', "\n");
    let columns = Regex::new(r"(?i)^([a-z0-9][a-z0-9._/-]*)(?:\t+| {2,})(.+)$").unwrap();
    let bare_id = Regex::new(r"(?i)^[a-z0-9][a-z0-9._/-]*$").unwrap();
    let model_like = Regex::new(r"^[A-Za-z][\w./ -]*\([^)]+\)$").unwrap();
    let mut models: Vec<Value> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    let mut add = |id: &str, name: Option<&str>| {
        if !seen.iter().any(|s| s == id) {
            seen.push(id.to_owned());
            models.push(entry(id, name));
        }
    };
    for line in clean.split('\n').map(str::trim).filter(|l| !l.is_empty()) {
        if let Some(c) = columns.captures(line) {
            add(&c[1], Some(c[2].trim()));
        } else if bare_id.is_match(line) && line.contains('-') {
            add(line, label_of(line));
        } else if id_of(line).is_some() || model_like.is_match(line) {
            let id = id_of(line).map_or_else(|| derive_agy_id(line), str::to_owned);
            add(&id, Some(line));
        }
    }
    (!models.is_empty()).then_some(models)
}

fn auth_error(output: &str) -> bool {
    let lower = output.to_ascii_lowercase();
    AUTH_REQUIRED_PATTERNS.iter().any(|p| lower.contains(p))
}

#[derive(Clone, Debug, PartialEq)]
enum Fetch {
    Live(Vec<Value>),
    AuthError,
    Unavailable,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Account {
    SignedIn,
    SignedOut,
    Inconclusive,
}

struct ProbeGroup(Option<u32>);

impl Drop for ProbeGroup {
    fn drop(&mut self) {
        if let Some(pid) = self.0 {
            #[cfg(unix)]
            unsafe {
                libc::kill(-(pid as i32), libc::SIGKILL);
            }
            #[cfg(windows)]
            tokio::task::spawn_blocking(move || proctree::terminate_child_tree(pid));
            #[cfg(not(any(unix, windows)))]
            let _ = pid;
        }
    }
}

#[derive(Clone, Copy)]
enum ProbeTiming {
    Catalog,
    Account,
    Preflight(TokioInstant),
}

async fn account_output(mut cmd: Command, deadline: TokioInstant) -> Option<(String, bool)> {
    if TokioInstant::now() >= deadline {
        return None;
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    let mut child = {
        proctree::configure_child_group(&mut cmd);
        cmd.spawn().ok()?
    };
    #[cfg(not(unix))]
    let mut child = proctree::spawn_child(&mut cmd).ok()?;
    let mut group = ProbeGroup(child.id());
    let mut stdout = child.stdout.take()?;
    let mut stderr = child.stderr.take()?;
    let (mut out, mut err) = (Vec::new(), Vec::new());
    let finished = timeout_at(deadline, async {
        let reads = async {
            tokio::try_join!(stdout.read_to_end(&mut out), stderr.read_to_end(&mut err))
        };
        tokio::pin!(reads);
        tokio::select! {
            status = child.wait() => {
                status?;
                Ok::<_, std::io::Error>(timeout(PIPE_DRAIN, reads).await.ok().transpose()?.is_some())
            }
            result = &mut reads => {
                result?;
                child.wait().await?;
                Ok(true)
            }
        }
    }).await;
    let timed_out = match finished {
        Ok(Ok(drained)) => {
            if drained {
                group.0 = None;
            }
            false
        }
        Ok(Err(_)) => return None,
        Err(_) => true,
    };
    Some((
        String::from_utf8_lossy(&out).into_owned() + &String::from_utf8_lossy(&err),
        timed_out,
    ))
}

async fn probe(program: &Path, args: &[&str], timing: ProbeTiming) -> Option<(String, bool)> {
    let mut cmd = Command::new(program);
    cmd.args(args).env("GEMINI_FORCE_FILE_STORAGE", "true");
    for (key, _) in std::env::vars_os() {
        if key.to_string_lossy().starts_with("SSH_") {
            cmd.env_remove(key);
        }
    }
    let deadline = match timing {
        ProbeTiming::Account => TokioInstant::now() + PROBE_TIMEOUT,
        ProbeTiming::Preflight(deadline) => deadline,
        ProbeTiming::Catalog => {
            let c = capture(cmd, PROBE_TIMEOUT, PIPE_DRAIN).await.ok()??;
            return Some((c.stdout + &c.stderr, false));
        }
    };
    account_output(cmd, deadline).await
}

async fn fetch(program: &Path, timing: ProbeTiming) -> Fetch {
    for args in [&["--output-format=json", "models"][..], &["models"]] {
        let Some((output, timed_out)) = probe(program, args, timing).await else {
            return Fetch::Unavailable;
        };
        if auth_error(&output) {
            return Fetch::AuthError;
        }
        if timed_out {
            return Fetch::Unavailable;
        }
        if args.len() == 2 {
            if let Some(models) = parse_agy_models_json(&output) {
                return Fetch::Live(models);
            }
        }
        if let Some(models) = parse_agy_models_output(&output) {
            return Fetch::Live(models);
        }
    }
    Fetch::Unavailable
}

async fn probe_account_with(program: &Path, timing: ProbeTiming) -> Account {
    match fetch(program, timing).await {
        Fetch::Live(_) => Account::SignedIn,
        Fetch::AuthError => Account::SignedOut,
        Fetch::Unavailable => Account::Inconclusive,
    }
}

pub async fn probe_account() -> Account {
    probe_account_with(Path::new("agy"), ProbeTiming::Account).await
}

pub(super) async fn probe_account_until(deadline: TokioInstant) -> Account {
    probe_account_with(Path::new("agy"), ProbeTiming::Preflight(deadline)).await
}

#[derive(Default)]
struct State {
    cached: Option<(Vec<Value>, Instant)>,
    failed: Option<(Instant, Fetch)>,
    generation: u64,
    last: Option<Fetch>,
}
static STATE: LazyLock<Mutex<State>> = LazyLock::new(Mutex::default);
static PROBE: LazyLock<tokio::sync::Mutex<()>> = LazyLock::new(|| tokio::sync::Mutex::new(()));

impl State {
    fn servable(&self) -> Option<Value> {
        let (models, _) = self
            .cached
            .as_ref()
            .filter(|(_, at)| at.elapsed() < STALE_TTL)?;
        let mut reply = json!({"success":true,"availableModels":models});
        if matches!(self.failed, Some((_, Fetch::AuthError))) {
            reply["error"] = json!(AUTH_ERROR);
        }
        Some(reply)
    }
    fn response(&self, fetched: &Fetch) -> Value {
        if let Fetch::Live(models) = fetched {
            return json!({"success":true,"availableModels":models});
        }
        // A failed probe is not evidence that the catalog changed.
        if let Some(cached) = self.servable() {
            return cached;
        }
        match fetched {
            Fetch::AuthError => json!({"success":false,"error":AUTH_ERROR}),
            _ => json!({"success":true,"availableModels":mirror()}),
        }
    }
}

async fn refresh(force: bool) -> Fetch {
    let seen = STATE.lock().unwrap().generation;
    let _probe = PROBE.lock().await;
    {
        let s = STATE.lock().unwrap();
        // A probe finished while this call waited: answer from it, unless the
        // user asked for a new one (it predates what they just fixed).
        if !force && s.generation != seen {
            if let Some(last) = &s.last {
                return last.clone();
            }
        }
        if let Some((at, result)) = &s.failed {
            if !force && at.elapsed() < PROBE_BACKOFF {
                return result.clone();
            }
        }
    }
    let fetched = fetch(Path::new("agy"), ProbeTiming::Catalog).await;
    let mut s = STATE.lock().unwrap();
    if let Fetch::Live(models) = &fetched {
        s.cached = Some((models.clone(), Instant::now()));
        s.failed = None;
    } else {
        s.failed = Some((Instant::now(), fetched.clone()));
    }
    s.generation += 1;
    s.last = Some(fetched.clone());
    fetched
}

/// The `ListAgyModelsResponse` JSON. `refresh` (the picker's Retry) always
/// costs a probe; otherwise a servable listing is answered at once and
/// revalidated in the background when stale or after a failure.
pub async fn list_agy_models(refresh_requested: bool) -> Value {
    if refresh_requested {
        let fetched = refresh(true).await;
        return STATE.lock().unwrap().response(&fetched);
    }
    let cached = {
        let s = STATE.lock().unwrap();
        s.servable().map(|reply| {
            let fresh = s
                .cached
                .as_ref()
                .is_some_and(|(_, at)| at.elapsed() < FRESH_TTL);
            (reply, !fresh || s.failed.is_some())
        })
    };
    if let Some((reply, revalidate)) = cached {
        if revalidate {
            tokio::spawn(refresh(false));
        }
        return reply;
    }
    let fetched = refresh(false).await;
    STATE.lock().unwrap().response(&fetched)
}

/// Registers `listAgyModels` (`{refresh?: boolean}`).
pub fn register(rpc: &RpcHandlerManager) {
    rpc.register("listAgyModels", |v| async move {
        Ok(Some(list_agy_models(v["refresh"] == true).await))
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn listing() -> String {
        json!({"conversation_id":"","status":"SUCCESS","command":{"name":"models","data":{"models":[
            {"id":"gemini-3.7-flash-high","label":"Gemini 3.7 Flash (High)"},
            {"id":"gemini-3.7-flash-medium","label":"Gemini 3.7 Flash (Medium)"},
            {"id":"gemini-3.6-flash-low","label":"Gemini 3.6 Flash (Low)"},
            {"id":"gpt-oss-120b-medium","label":"GPT-OSS 120B (Medium)"}]}}})
        .to_string()
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn probe_account_classification() {
        use futures_util::FutureExt;
        use std::{
            fs,
            io::{BufRead, BufReader, Read, Write},
            os::unix::fs::PermissionsExt,
        };
        let dir = tempfile::tempdir().unwrap();
        let program = dir.path().join("agy");
        let limit = Duration::from_secs(2);
        assert_eq!(
            probe_account_with(&program, ProbeTiming::Account).await,
            Account::Inconclusive
        );
        let args_log = program.with_extension("args");
        let script = |body: &str| {
            fs::write(&args_log, "").unwrap();
            fs::write(
                &program,
                format!("#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$0.args\"\n{body}\n"),
            )
            .unwrap();
            fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
        };
        let first = "--output-format=json models\n";
        let both = "--output-format=json models\nmodels\n";
        for (body, expected, args) in [
            ("echo 'NOT LOGGED IN' >&2", Account::SignedOut, first),
            ("echo 'AuthentiCation ReQuired'", Account::SignedOut, first),
            (
                "printf 'Authentication '; printf failed >&2",
                Account::SignedOut,
                first,
            ),
            (
                "echo 'ACCOUNTS.GOOGLE.COM/o/oauth2/auth'",
                Account::SignedOut,
                first,
            ),
            (
                "echo 'gemini-sample'; echo 'PLEASE SIGN IN' >&2",
                Account::SignedOut,
                first,
            ),
            ("echo 'gemini-sample'; exit 1", Account::SignedIn, first),
            (
                r#"echo '{"command":{"data":{"models":[{"id":"new"}]}}}'"#,
                Account::SignedIn,
                first,
            ),
            (
                "[ \"$1\" = models ] && echo 'gemini-sample' >&2",
                Account::SignedIn,
                both,
            ),
            (
                "[ \"$1\" = models ] && echo 'authentication failed (expired)'",
                Account::SignedOut,
                both,
            ),
            ("echo 'no response'", Account::Inconclusive, both),
        ] {
            script(body);
            assert_eq!(
                probe_account_with(&program, ProbeTiming::Account).await,
                expected,
                "{body}"
            );
            assert_eq!(fs::read_to_string(&args_log).unwrap(), args, "{body}");
        }
        for (text, expected) in [
            ("Please sign in", Fetch::AuthError),
            ("gemini-sample", Fetch::Unavailable),
        ] {
            script(&format!("echo '{text}' >&2; exec sleep 60"));
            assert_eq!(
                fetch(
                    &program,
                    ProbeTiming::Preflight(TokioInstant::now() + Duration::from_millis(500))
                )
                .await,
                expected
            );
            assert_eq!(fs::read_to_string(&args_log).unwrap(), first);
        }

        let fifo = program.with_extension("fifo");
        assert!(std::process::Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .unwrap()
            .success());
        script(r#"read -r release <"$0.fifo"; echo 'Please sign in' >&2"#);
        let mut release = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&fifo)
            .unwrap();
        tokio::time::pause();
        let mut late_auth = Box::pin(probe_account_with(&program, ProbeTiming::Account));
        assert!(late_auth.as_mut().now_or_never().is_none());
        tokio::time::advance(Duration::from_secs(11)).await;
        assert!(late_auth.as_mut().now_or_never().is_none());
        tokio::time::resume();
        writeln!(release, "release").unwrap();
        assert_eq!(late_auth.await, Account::SignedOut);

        script(
            r#"
            if [ "$1" != models ]; then
                read -r release <"$0.fifo"
            else
                echo 'Authentication required' >&2
                : > "$0.printed"
                exec sleep 60
            fi
        "#,
        );
        tokio::time::pause();
        let deadline = TokioInstant::now() + Duration::from_secs(20);
        let mut preflight = Box::pin(probe_account_with(
            &program,
            ProbeTiming::Preflight(deadline),
        ));
        assert!(preflight.as_mut().now_or_never().is_none());
        tokio::time::advance(Duration::from_secs(17)).await;
        assert!(preflight.as_mut().now_or_never().is_none());
        writeln!(release, "release").unwrap();
        let printed = program.with_extension("printed");
        let watchdog = Instant::now() + limit;
        while !printed.exists() {
            assert!(
                Instant::now() < watchdog,
                "legacy probe did not print its evidence"
            );
            assert!(preflight.as_mut().now_or_never().is_none());
            tokio::task::yield_now().await;
        }
        tokio::time::advance(Duration::from_millis(3010)).await;
        assert_eq!(preflight.as_mut().now_or_never(), Some(Account::SignedOut));
        tokio::time::resume();
        assert_eq!(fs::read_to_string(&args_log).unwrap(), both);
        drop(release);

        script(r#"exec 3>"$0.fifo"; sleep 60 & echo ready >&3; wait"#);
        let (ready, observed) = tokio::sync::oneshot::channel();
        let closed = tokio::task::spawn_blocking(move || {
            let mut reader = BufReader::new(fs::File::open(fifo).unwrap());
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            ready.send(line).unwrap();
            reader.read_to_end(&mut Vec::new()).unwrap()
        });
        let mut pending = Box::pin(probe_account_with(&program, ProbeTiming::Account));
        tokio::select! {
            result = &mut pending => panic!("probe finished before cancellation: {result:?}"),
            line = observed => assert_eq!(line.unwrap(), "ready\n"),
        }
        drop(pending);
        assert_eq!(timeout(limit, closed).await.unwrap().unwrap(), 0);
    }

    #[test]
    fn parses_structured_listing() {
        let expected = json!([
            {"modelId":"gemini-3.7-flash-high","name":"Gemini 3.7 Flash (High)"},
            {"modelId":"gemini-3.7-flash-medium","name":"Gemini 3.7 Flash (Medium)"},
            {"modelId":"gemini-3.6-flash-low","name":"Gemini 3.6 Flash (Low)"},
            {"modelId":"gpt-oss-120b-medium","name":"GPT-OSS 120B (Medium)"}
        ]);
        assert_eq!(json!(parse_agy_models_json(&listing())), expected);
        let with_progress = format!("Fetching available models...\n{}\n", listing());
        assert_eq!(json!(parse_agy_models_json(&with_progress)), expected);
        for other in [
            "gemini-3.6-flash-high\tGemini 3.6 Flash (High)\n",
            r#"{"command":{"data":{"models":[]}}}"#,
            r#"{"command":{"name":"models"}}"#,
            "{ truncated",
        ] {
            assert_eq!(parse_agy_models_json(other), None);
        }
        assert_eq!(
            json!(parse_agy_models_json(
                r#"{"command":{"data":{"models":[{"id":"gemini-9-future"}]}}}"#
            )),
            json!([{"modelId":"gemini-9-future"}])
        );
    }

    #[test]
    fn parses_printed_table() {
        assert_eq!(
            json!(parse_agy_models_output("gemini-3.6-flash-high     Gemini 3.6 Flash (High)\r\nclaude-sonnet-4-6         Claude Sonnet 4.6 (Thinking)")),
            json!([{"modelId":"gemini-3.6-flash-high","name":"Gemini 3.6 Flash (High)"},{"modelId":"claude-sonnet-4-6","name":"Claude Sonnet 4.6 (Thinking)"}])
        );
        assert_eq!(
            json!(parse_agy_models_output("Gemini 3.5 Flash (High)\n")),
            json!([{"modelId":"gemini-3.5-flash-high","name":"Gemini 3.5 Flash (High)"}])
        );
        assert_eq!(
            json!(parse_agy_models_output(
                "gemini-3.6-flash-high\ngemini-3.6-flash-low\n"
            )),
            json!([{"modelId":"gemini-3.6-flash-high","name":"Gemini 3.6 Flash (High)"},{"modelId":"gemini-3.6-flash-low","name":"Gemini 3.6 Flash (Low)"}])
        );
        assert_eq!(
            json!(parse_agy_models_output("gemini-9.9-experimental\n")),
            json!([{"modelId":"gemini-9.9-experimental"}])
        );
        assert_eq!(
            json!(parse_agy_models_output(
                "Fetching available models...\ngemini-3.7-flash-low\tGemini 3.7 Flash (Low)\n"
            )),
            json!([{"modelId":"gemini-3.7-flash-low","name":"Gemini 3.7 Flash (Low)"}])
        );
        assert_eq!(
            json!(parse_agy_models_output(
                "\x1b[1mClaude Opus 5.1 (Thinking)\x1b[0m\n"
            )),
            json!([{"modelId":"claude-opus-5-1-thinking","name":"Claude Opus 5.1 (Thinking)"}])
        );
        assert_eq!(
            parse_agy_models_output("Fetching available models...\n"),
            None
        );
    }

    #[test]
    fn responses() {
        let s = State::default();
        assert_eq!(
            s.response(&Fetch::AuthError),
            json!({"success":false,"error":AUTH_ERROR})
        );
        assert_eq!(
            s.response(&Fetch::Unavailable)["availableModels"]
                .as_array()
                .unwrap()
                .len(),
            14
        );
        let s = State {
            cached: Some((vec![json!({"modelId":"m"})], Instant::now())),
            failed: Some((Instant::now(), Fetch::AuthError)),
            ..Default::default()
        };
        assert_eq!(
            s.response(&Fetch::Unavailable),
            json!({"success":true,"availableModels":[{"modelId":"m"}],"error":AUTH_ERROR})
        );
        assert!(auth_error("x Please sign in y"));
    }
}
