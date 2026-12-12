//! agy session bootstrap (TS `runAgy.ts`, `loop.ts`, `session.ts`).
//!
//! The version probe, `agy acp` spawn and ACP `initialize` run before the hub
//! session is bootstrapped. A confirmed sign-out is carried into that session.
use super::{
    launcher::{queued_mode, Command, Launcher, Session},
    model_selection::{normalize_agy_model_selection, split_agy_model_selection},
    models,
    reactive_wakeup::default_agy_brain_dir,
    swarm_board::parse_agy_swarm_board_command,
    version,
};
use crate::flavors::common::format_message;
use hapi_wrapper_core::{
    acp::{
        backend::{Backend, BackendOptions},
        message_handler::TextChunkMode,
    },
    config::Config,
    lifecycle::{
        proctree,
        runner_lifecycle::{startup_fallback, RunnerLifecycle},
        shutdown_handlers::register_shutdown_handlers,
    },
    queue::{Internal, Placement},
    rest::Rest,
    rpc::handlers::{GeneratedImages, WorkspaceHandlers},
    session::{
        bootstrap,
        client::{Cancellation, SessionEvent},
        metadata,
    },
    terminal::TerminalExtension,
};
use serde_json::{json, Value};
use std::{collections::HashMap, io, sync::Arc, time::Duration};
use tokio::sync::oneshot;

const AGY: &str = "agy";
const PERMISSION_MODES: [&str; 4] = ["request-review", "always-proceed", "acceptEdits", "plan"];

/// GEMINI_FORCE_FILE_STORAGE reads the saved OAuth token instead of a flaky
/// keyring; SSH markers would switch agy to a degraded auth path.
pub fn agy_env(source: impl Iterator<Item = (String, String)>) -> HashMap<String, String> {
    let mut env: HashMap<String, String> = source.collect();
    env.insert("GEMINI_FORCE_FILE_STORAGE".into(), "true".into());
    for k in ["SSH_CLIENT", "SSH_CONNECTION", "SSH_TTY"] {
        env.remove(k);
    }
    env
}

fn make_backend() -> Backend {
    Backend::new(BackendOptions {
        command: AGY.into(),
        args: vec!["acp".into()],
        env: Some(agy_env(std::env::vars())),
        cwd: None,
        flavor: Some("agy".into()),
        text_chunk_mode: TextChunkMode::Delta,
        elicitation_form: true,
        client_version: std::env::var("HAPI_WRAPPER_CLI_VERSION").unwrap_or_default(),
    })
}

fn nullable(v: &Value, key: &str) -> Result<Option<Option<String>>, String> {
    let Some(v) = v.get(key) else {
        return Ok(None);
    };
    let invalid = || format!("Invalid {key}");
    match v {
        Value::Null => Ok(Some(None)),
        Value::String(s) if !s.trim().is_empty() => Ok(Some(Some(s.trim().into()))),
        Value::Object(o) if key == "model" => o["modelId"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| Some(Some(s.to_owned())))
            .ok_or_else(invalid),
        _ => Err(invalid()),
    }
}

async fn config_rpc(s: &Session, v: Value) -> Result<Value, String> {
    if !v.is_object() {
        return Err("Invalid session config payload".into());
    }
    let mut applied = serde_json::Map::new();
    let permission = match v.get("permissionMode") {
        None => None,
        Some(p) => {
            let p = p
                .as_str()
                .filter(|p| PERMISSION_MODES.contains(p))
                .ok_or("Invalid permission mode")?;
            applied.insert("permissionMode".into(), json!(p));
            Some(p.to_owned())
        }
    };
    let model = nullable(&v, "model")?;
    if v.get("modelReasoningEffort").is_some() {
        return Err("Invalid model reasoning effort".into());
    }
    let effort = nullable(&v, "effort")?;
    if let Some(m) = &model {
        applied.insert("model".into(), json!(m));
    }
    if let Some(e) = &effort {
        applied.insert("effort".into(), json!(e));
    }
    let mut selection = None;
    if model.is_some() || effort.is_some() {
        let catalog = models::list_agy_models(false).await;
        let catalog = catalog["availableModels"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let current = s.mode.lock().unwrap().clone();
        let next_model = match &model {
            Some(m) => m.clone(),
            None => current["model"].as_str().map(str::to_owned),
        };
        let next_effort: Option<Option<String>> = match &effort {
            Some(e) => Some(e.clone()),
            None if model.is_some()
                && split_agy_model_selection(next_model.as_deref()).1.is_some() =>
            {
                None
            }
            None => Some(current["effort"].as_str().map(str::to_owned)),
        };
        selection = Some(normalize_agy_model_selection(
            next_model.as_deref(),
            next_effort.as_ref().map(|e| e.as_deref()),
            &catalog,
        )?);
    }
    {
        let mut mode = s.mode.lock().unwrap();
        if let Some(p) = permission {
            mode["permissionMode"] = json!(p);
        }
        if let Some((m, e)) = selection {
            mode["model"] = json!(m);
            mode["effort"] = json!(e);
            applied.insert("model".into(), json!(m));
            applied.insert("effort".into(), json!(e));
        }
    }
    s.keep_alive();
    Ok(json!({"applied":applied}))
}

fn user_message(s: &Session, v: Value, id: Option<String>) {
    let text = v["content"]["text"].as_str().unwrap_or("");
    let attachments = &v["content"]["attachments"];
    let paths = attachments
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|a| a["path"].as_str().map(str::to_owned))
        .collect::<Vec<_>>();
    let text = format_message(text, &paths);
    // The settings and inline images are snapshotted on arrival, so a later
    // switch cannot change an already queued turn.
    let mode = queued_mode(s.runtime(), attachments);
    let placement = if parse_agy_swarm_board_command(&text).is_some() {
        Placement::Isolated
    } else {
        Placement::Push
    };
    let automatic = v["meta"]["sentFrom"] == "hapi-system"
        || id.as_deref().is_some_and(|id| {
            ["hapi-job-wake:", "ping-peer-", "hapi-receipt:"]
                .iter()
                .any(|prefix| id.starts_with(prefix))
        });
    if s.queue
        .lock()
        .unwrap()
        .enqueue(
            placement,
            text,
            mode,
            id,
            automatic.then_some(Internal::Control),
        )
        .is_ok()
    {
        s.changed.notify_one();
    }
}

pub(super) fn kill_session(session: &Session) -> oneshot::Receiver<()> {
    session.note_stop();
    let (done, rx) = oneshot::channel();
    let _ = session.tx.send(Command::Kill(done));
    rx
}

pub(super) fn session_rpcs(s: &Arc<Session>) {
    let session = s.clone();
    s.client.rpc.register("set-session-config", move |v| {
        let session = session.clone();
        async move { config_rpc(&session, v).await.map(Some) }
    });
    // Steer and Stop reach the launcher in frame order, each with the Stop
    // count at its arrival.
    let session = s.clone();
    s.client.rpc.register("steer-queued-message", move |v| {
        let (reply, rx) = oneshot::channel();
        let id = v["localId"].as_str().unwrap_or("").to_owned();
        let sent = session
            .tx
            .send(Command::Steer(id, session.stops(), reply))
            .is_ok();
        async move {
            let ending = || json!({"steered":false,"error":"Session ending"});
            if !sent {
                return Ok(Some(ending()));
            }
            Ok(Some(rx.await.unwrap_or_else(|_| ending())))
        }
    });
    let tx = s.tx.clone();
    s.client.rpc.register("listSlashCommands", move |_| {
        let tx = tx.clone();
        async move {
            let (reply, rx) = oneshot::channel();
            tx.send(Command::ListSlashCommands(reply))
                .map_err(|_| "Session closed")?;
            Ok(Some(rx.await.map_err(|_| "Session closed")?))
        }
    });
    let session = s.clone();
    s.client.rpc.register("abort", move |_| {
        session.note_stop();
        let (done, rx) = oneshot::channel();
        let sent = session.tx.send(Command::Abort(done)).is_ok();
        async move {
            if !sent {
                return Err("Session closed".into());
            }
            rx.await.map_err(|_| "Session closed")?;
            Ok(None)
        }
    });
    s.client.rpc.register("switch", |_| async { Ok(None) });
    let q = s.clone();
    s.client.on_cancel(Arc::new(move |id| {
        let result = q.queue.lock().unwrap().cancel_by_local_id(&id);
        if result == Cancellation::Removed {
            q.client.echoes.lock().unwrap().discard_id(&id);
        }
        Box::pin(async move { Ok(result) })
    }));
    let q = s.clone();
    s.client.on_retry(Arc::new(move |id| {
        let result = q.queue.lock().unwrap().release_indeterminate(&id);
        if result {
            q.changed.notify_one();
        }
        Box::pin(async move { Ok(result) })
    }));
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum StartDecision {
    Wait,
    Fresh,
    Fail,
}

pub(super) fn start_decision(account: models::Account, fresh: bool) -> StartDecision {
    match account {
        models::Account::SignedOut => StartDecision::Wait,
        models::Account::SignedIn if !fresh => StartDecision::Fresh,
        _ => StartDecision::Fail,
    }
}

fn preflight_budget(configured_ms: Option<&str>) -> Duration {
    let webhook_ms = configured_ms
        .and_then(|ms| ms.trim().parse::<f64>().ok())
        .filter(|ms| ms.is_finite() && *ms > 0.)
        .unwrap_or(15_000.);
    Duration::from_millis(webhook_ms as u64) * 2 / 3
}

async fn preflight() -> io::Result<(Option<Backend>, bool)> {
    use tokio::time::{timeout_at, Instant};

    let budget = preflight_budget(
        std::env::var("HAPI_RUNNER_WEBHOOK_TIMEOUT_MS")
            .ok()
            .as_deref(),
    );
    let deadline = Instant::now() + budget;
    let check = async {
        timeout_at(deadline, version::check(AGY))
            .await?
            .map_err(io::Error::other)?;
        let mut fresh = false;
        loop {
            if Instant::now() >= deadline {
                return Err(io::Error::from(io::ErrorKind::TimedOut));
            }
            let backend = make_backend();
            let Err(error) = timeout_at(deadline, backend.initialize()).await? else {
                return Ok((Some(backend), fresh));
            };
            timeout_at(deadline, backend.disconnect()).await?;
            let account = models::probe_account_until(deadline).await;
            match start_decision(account, fresh) {
                StartDecision::Wait => return Ok((None, false)),
                StartDecision::Fresh => fresh = true,
                StartDecision::Fail => {
                    return Err(io::Error::other(format!(
                        "Failed to start agy acp (requires Antigravity CLI 1.5.0 or newer): {error}"
                    )))
                }
            }
        }
    }
    .await;
    if check
        .as_ref()
        .is_err_and(|error| error.kind() == io::ErrorKind::TimedOut)
    {
        let _ = proctree::kill_agent_tree(deadline + Duration::from_secs(1).min(budget / 4)).await;
        return Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "agy startup exceeded the pre-webhook budget",
        ));
    }
    check
}

async fn start(
    opts: Value,
    known: &mut Option<String>,
    process_handlers_ready: oneshot::Sender<()>,
) -> io::Result<i32> {
    let runner = opts["startedBy"] == "runner";
    if opts["startingMode"] == "local" {
        return Err(io::Error::other("Antigravity runs in remote mode only"));
    }
    for key in ["HAPI_WRAPPER_CLI_VERSION", "HAPI_WRAPPER_RUNTIME_PATH"] {
        if std::env::var_os(key).is_none_or(|v| v.is_empty()) {
            return Err(io::Error::other(format!("{key} is required")));
        }
    }
    proctree::establish_wrapper_group()?;
    let reserved = opts["reservedSessionId"].as_str().map(str::to_owned);
    let existing = opts["existingSessionId"].as_str().map(str::to_owned);
    // agy and its tools see the hub session id, as with the TS wrapper.
    if let Some(id) = existing.clone().or(reserved.clone()) {
        std::env::set_var("HAPI_SESSION_ID", id);
    }
    let (backend, fresh) = preflight().await?;
    let config = Config::load().await?;
    let cwd = metadata::invoked_cwd()?;
    let rest = Rest::new(&config).await?;
    let images = GeneratedImages::default();
    let model = opts["model"].as_str().map(str::to_owned);
    let effort = opts["effort"].as_str().map(str::to_owned);
    let options = bootstrap::Options {
        flavor: "agy".into(),
        runner,
        working_directory: Some(cwd.clone()),
        tag: Some(format!("__hapi_agy_{}", uuid::Uuid::new_v4())),
        agent_state: Some(json!({"controlledByUser":false,"startingMode":"remote"})),
        model: model.clone(),
        effort: effort.clone(),
        reserved_id: reserved,
        existing_id: existing,
        extensions: vec![
            Arc::new(WorkspaceHandlers {
                root: cwd.clone(),
                images: images.clone(),
            }),
            TerminalExtension::new(),
        ],
        ..Default::default()
    };
    let prepared = match bootstrap::bootstrap(&config, &options, true, false, |_| false).await {
        Ok(p) => p,
        Err(e) => {
            if let Some(backend) = backend {
                backend.disconnect().await;
            }
            return Err(e);
        }
    };
    let hub_summary = prepared.session_summary_contract.unwrap_or(false);
    let client = prepared.client;
    let mut events = prepared.events;
    *known = Some(client.id.clone());
    for (key, value) in prepared.child_env {
        std::env::set_var(key, value);
    }
    let permission = opts["permissionMode"]
        .as_str()
        .unwrap_or("request-review")
        .to_owned();
    let (s, cmd) = Session::new(
        client.clone(),
        json!({"permissionMode":permission,"model":null,"effort":null}),
        cwd.to_string_lossy().into_owned(),
    );
    let lifecycle = RunnerLifecycle::new(client.clone(), Box::new(|_| Box::pin(async {})));
    let session = s.clone();
    let (closing, mut shutdown) = tokio::sync::watch::channel(false);
    // TS `onBeforeClose`: the launcher aborts the turn, stops agy and writes
    // its final state before the session is archived.
    lifecycle.set_before_close(Box::new(move |_| {
        let rx = kill_session(&session);
        closing.send_replace(true);
        Box::pin(async move {
            let _ = rx.await;
        })
    }));
    lifecycle.register_process_handlers()?;
    let _ = process_handlers_ready.send(());
    register_shutdown_handlers(
        &client.rpc,
        &lifecycle,
        config.machine_id.clone(),
        None,
        client.archive_notifications(),
    );
    session_rpcs(&s);
    models::register(&client.rpc);
    tokio::select! {
        biased;
        _ = shutdown.wait_for(|closing| *closing) => {},
        _ = async {
            let _ = rest
                .report_started(&config.home, &client.id, &prepared.metadata)
                .await;
            s.keep_alive();
            // The launch model must match the catalog before queued turns snapshot it.
            let (m, e) = if split_agy_model_selection(model.as_deref()).0.is_some() {
                let catalog = models::list_agy_models(false).await;
                let catalog = catalog["availableModels"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default();
                normalize_agy_model_selection(model.as_deref(), Some(effort.as_deref()), &catalog)
                    .unwrap_or((model.clone(), effort.clone()))
            } else {
                normalize_agy_model_selection(model.as_deref(), Some(effort.as_deref()), &[])
                    .unwrap_or((None, effort.clone()))
            };
            {
                let mut mode = s.mode.lock().unwrap();
                mode["model"] = json!(m);
                mode["effort"] = json!(e);
            }
        } => {},
    }
    drop(rest);
    s.keep_alive();
    let session = s.clone();
    client.on_user_message(Arc::new(move |v, id| user_message(&session, v, id)));
    let resume = opts["resumeSessionId"].as_str().map(str::to_owned);
    if let Some(id) = &resume {
        s.found(id);
    }
    let mut launcher = Launcher::new(
        s.clone(),
        cmd,
        backend,
        Box::new(make_backend),
        default_agy_brain_dir(),
    );
    launcher.hub_summary = hub_summary;
    let outcome = tokio::select! {
        result = launcher.run(resume, fresh) => Some(result),
        _ = async { while let Some(e) = events.recv().await { if matches!(e, SessionEvent::ConnectError { fatal: true, .. }) { break; } } } => None,
    };
    match outcome {
        // A stop (SIGTERM, killSession) keeps the lifecycle's own end reason.
        Some(Ok(())) if !launcher.killed() => lifecycle.set_session_end_reason("completed"),
        Some(Ok(())) => {}
        Some(Err(error)) => {
            eprintln!("{error}");
            lifecycle.mark_crash();
        }
        None => lifecycle.mark_crash(),
    }
    let _ = tokio::time::timeout(Duration::from_secs(1), launcher.cleanup()).await;
    drop(launcher);
    Ok(lifecycle.cleanup().await)
}

async fn early_terminal_exit() -> io::Result<()> {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut term = signal(SignalKind::terminate())?;
        let mut int = signal(SignalKind::interrupt())?;
        tokio::select! { _ = term.recv() => {}, _ = int.recv() => {} }
    }
    #[cfg(windows)]
    {
        use tokio::signal::windows;
        let mut term = windows::ctrl_break()?;
        let mut int = windows::ctrl_c()?;
        let mut close = windows::ctrl_close()?;
        tokio::select! { _ = term.recv() => {}, _ = int.recv() => {}, _ = close.recv() => {} }
    }
    Ok(())
}

pub async fn run(opts: Value) -> i32 {
    let mut known = None;
    let (installed, ready) = oneshot::channel();
    let early_exit = async {
        tokio::select! {
            biased;
            _ = ready => std::future::pending().await,
            signal = early_terminal_exit() => signal,
        }
    };
    let result = tokio::select! {
        biased;
        signal = early_exit => signal.map(|()| None),
        result = start(opts, &mut known, installed) => result.map(Some),
    };
    match result {
        Ok(None) => {
            let _ = proctree::kill_agent_tree(tokio::time::Instant::now() + Duration::from_secs(1))
                .await;
            0
        }
        Ok(Some(code)) => code,
        Err(e) => {
            eprintln!("{e}");
            startup_fallback(known.as_deref())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hapi_wrapper_core::session::client::SessionClient;
    use models::Account;
    use std::{fs, process::Stdio, sync::Mutex};
    use tokio::{
        io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
        process::{Child, ChildStdout, Command as Process},
        sync::mpsc,
    };

    #[test]
    fn preflight_budget_honors_runner_timeout() {
        for setting in [
            None,
            Some("invalid"),
            Some("0"),
            Some("-1"),
            Some("NaN"),
            Some("inf"),
        ] {
            assert_eq!(preflight_budget(setting), Duration::from_secs(10));
        }
        for (setting, expected) in [("6000", 4), ("30000", 20), ("60000", 40)] {
            assert_eq!(
                preflight_budget(Some(setting)),
                Duration::from_secs(expected)
            );
        }
    }

    struct StartupFixture {
        session: Arc<Session>,
        dir: tempfile::TempDir,
        hub: Child,
        output: Lines<BufReader<ChildStdout>>,
        attempts: Arc<Mutex<Vec<Backend>>>,
        probes: mpsc::UnboundedReceiver<oneshot::Sender<Account>>,
        owner: tokio::task::JoinHandle<io::Result<()>>,
    }

    #[cfg_attr(not(unix), allow(dead_code))]
    impl StartupFixture {
        async fn start(script: Vec<Value>, carried_sign_out: bool, resume: Option<&str>) -> Self {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().to_path_buf();
            fs::write(
                path.join("agent.jsonl"),
                script
                    .iter()
                    .map(Value::to_string)
                    .collect::<Vec<_>>()
                    .join("\n"),
            )
            .unwrap();
            let mut hub = Process::new("bun")
                .arg(concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/../hapi-wrapper-core/tests/session_hub.cjs"
                ))
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .kill_on_drop(true)
                .spawn()
                .unwrap();
            let mut output = BufReader::new(hub.stdout.take().unwrap()).lines();
            let port = output.next_line().await.unwrap().unwrap();
            let config = Config {
                home: path.clone(),
                api_url: format!("http://127.0.0.1:{port}"),
                cli_api_token: "token".into(),
                extra_headers: vec![("x-fixture".into(), "extra".into())],
                machine_id: None,
            };
            let (client, _) = SessionClient::start(
                &config,
                Rest::new(&config).await.unwrap(),
                &json!({"id":"s","metadata":{"host":"test","path":"/tmp"},"agentState":{},
                    "metadataVersion":1,"agentStateVersion":1}),
            )
            .unwrap();
            assert!(client.flush(Duration::from_secs(5)).await);
            let (session, commands) = Session::new(
                client,
                json!({"permissionMode":"request-review","model":null,"effort":null}),
                path.to_string_lossy().into_owned(),
            );
            session_rpcs(&session);
            let attempts = Arc::new(Mutex::new(Vec::new()));
            let started = attempts.clone();
            let brain = path.join("brain");
            let backend = move || {
                let backend = Backend::new(BackendOptions {
                    command: "bun".into(),
                    args: vec![
                        concat!(
                            env!("CARGO_MANIFEST_DIR"),
                            "/../../cli/src/parity/fakes/agy.ts"
                        )
                        .into(),
                        "acp".into(),
                    ],
                    env: Some(HashMap::from([
                        ("PATH".into(), std::env::var("PATH").unwrap()),
                        ("HOME".into(), path.to_string_lossy().into_owned()),
                        (
                            "PARITY_AGENT_SCRIPT".into(),
                            path.join("agent.jsonl").to_string_lossy().into_owned(),
                        ),
                        ("PARITY_OUT".into(), path.to_string_lossy().into_owned()),
                    ])),
                    cwd: None,
                    flavor: Some("agy".into()),
                    text_chunk_mode: TextChunkMode::Delta,
                    elicitation_form: true,
                    client_version: "test".into(),
                });
                started.lock().unwrap().push(backend.clone());
                backend
            };
            let initial = (!carried_sign_out).then(&backend);
            let mut launcher =
                Launcher::new(session.clone(), commands, initial, Box::new(backend), brain);
            let (probe, probes) = mpsc::unbounded_channel();
            launcher.probe = Box::new(move || {
                let (send, receive) = oneshot::channel();
                probe.send(send).unwrap();
                Box::pin(async move { receive.await.unwrap() })
            });
            let resume = resume.map(str::to_owned);
            let owner = tokio::task::spawn_local(async move {
                let result = launcher.run(resume, false).await;
                launcher.cleanup().await;
                result
            });
            Self {
                session,
                dir,
                hub,
                output,
                attempts,
                probes,
                owner,
            }
        }

        fn enqueue(&self, id: &str) {
            user_message(
                &self.session,
                json!({"content":{"text":id}}),
                Some(id.into()),
            );
        }

        async fn stop(&self) {
            assert!(self
                .session
                .client
                .rpc
                .handle_request(&json!({"method":"s:abort","params":"{}"}))
                .await
                .is_none());
        }

        async fn kill(&self) {
            kill_session(&self.session).await.unwrap();
        }

        fn list_commands(&self) -> oneshot::Receiver<Value> {
            let (send, receive) = oneshot::channel();
            self.session
                .tx
                .send(Command::ListSlashCommands(send))
                .unwrap();
            receive
        }

        async fn events(&mut self) -> Vec<Value> {
            self.hub
                .stdin
                .as_mut()
                .unwrap()
                .write_all(b"{\"op\":\"snapshot\"}\n")
                .await
                .unwrap();
            let snapshot: Value =
                serde_json::from_str(&self.output.next_line().await.unwrap().unwrap()).unwrap();
            snapshot["emitted"].as_array().unwrap().clone()
        }

        async fn wait_guidance(&mut self, count: usize) {
            loop {
                let events = self.events().await;
                assert!(!events.iter().any(|e| e["event"] == "session-ready"));
                if events
                    .iter()
                    .filter(|e| {
                        e["event"] == "message" && e.to_string().contains(
                    "Antigravity is not signed in. Sign in with the agy CLI, then send a message."
                )
                    })
                    .count()
                    == count
                {
                    return;
                }
            }
        }

        async fn request(&self, attempt: usize, method: &str) -> Value {
            let log = self.dir.path().join(format!("agent-{attempt}.log.json"));
            loop {
                if let Ok(bytes) = fs::read(&log) {
                    let log: Value = serde_json::from_slice(&bytes).unwrap();
                    if let Some(frame) = log["stdin"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .find(|f| f["method"] == method)
                    {
                        return frame["params"].clone();
                    }
                }
                tokio::task::yield_now().await;
            }
        }

        async fn finish(mut self, attempts: usize, ready: usize) {
            (&mut self.owner).await.unwrap().unwrap();
            assert!(self.session.client.flush(Duration::from_secs(5)).await);
            let events = self.events().await;
            assert_eq!(
                events
                    .iter()
                    .filter(|e| e["event"] == "session-ready")
                    .count(),
                ready
            );
            let started = self.attempts.lock().unwrap();
            assert_eq!(started.len(), attempts);
            assert!(started.iter().all(|b| !b.is_transport_alive()));
            self.session.client.close();
        }
    }

    async fn run_fixture(case: impl std::future::Future<Output = ()>) {
        tokio::task::LocalSet::new()
            .run_until(tokio::time::timeout(Duration::from_secs(15), case))
            .await
            .expect("startup fixture did not reach its fence");
    }

    // Windows always runs the TypeScript agy wrapper.
    #[cfg(unix)]
    #[tokio::test]
    async fn carried_sign_in_wait_keeps_preexisting_rows_until_a_new_arrival() {
        run_fixture(async {
            let mut f = StartupFixture::start(
                vec![json!({"await":"session/prompt","reply":{"stopReason":"end_turn"}})],
                true,
                None,
            )
            .await;
            f.enqueue("already queued");
            f.wait_guidance(1).await;
            assert_eq!(f.list_commands().await.unwrap()["success"], true);
            assert_eq!(f.attempts.lock().unwrap().len(), 0);
            f.enqueue("retry");
            assert_eq!(
                f.request(1, "session/prompt").await["prompt"],
                json!([{"type":"text","text":"already queued\nretry"}])
            );
            f.session.close_queue();
            f.finish(1, 1).await;
        })
        .await;
    }

    #[tokio::test]
    async fn inconclusive_retry_restores_each_queued_batch() {
        run_fixture(async {
            let mut f =
                StartupFixture::start(vec![json!({"await":"initialize","reply":{}})], true, None)
                    .await;
            f.wait_guidance(1).await;
            let mut rows = Vec::new();
            let wake = "hapi-job-wake:job:claim";
            for (id, text, sender) in [
                (Some("first"), "first", "webapp"),
                (Some(wake), "wake the agent", "hapi-system"),
                (Some("second"), "second", "telegram-bot"),
                (Some("ping-peer-ctl"), "peer reminder", "webapp"),
                (Some("third"), "third", "webapp"),
                (Some("hapi-receipt:ctl"), "receipt", "hapi-system"),
                (None, "system continuation", "hapi-system"),
                (None, "human without local ID", "webapp"),
            ] {
                if id == Some("third") {
                    f.session.mode.lock().unwrap()["permissionMode"] = json!("plan");
                }
                let message = json!({"role":"user", "content":{"type":"text","text":text}, "meta":{"sentFrom":sender}});
                user_message(&f.session, message.clone(), id.map(str::to_owned));
                rows.push(json!({"localId":id, "message":message}));
            }
            f.probes
                .recv()
                .await
                .unwrap()
                .send(Account::Inconclusive)
                .unwrap();
            assert!((&mut f.owner).await.unwrap().is_err());
            assert!(f.session.client.flush(Duration::from_secs(5)).await);
            let events = f.events().await;
            let mut restored = Vec::new();
            for event in &events {
                if event["event"] == "messages-consumed" {
                    restored.push(event["payload"]["localIds"].clone());
                }
                let data = &event["payload"]["message"]["content"]["data"];
                if data["type"] == "abort-restore" {
                    restored.push(data["text"].clone());
                }
                assert_ne!(event["event"], "session-ready");
            }
            let draft = "first\nsecond\nthird\nhuman without local ID";
            let reopen = Process::new("bun")
                .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../../hub"))
                .args(["-e", r#"
                    import { Store } from './src/store'
                    import { MessageService } from './src/sync/messageService'
                    const {rows, events, file} = JSON.parse(process.env.HAPI_TEST_REOPEN)
                    const store = new Store(file)
                    const {id, namespace} = store.sessions.getOrCreateSession('agy', {path:'/agy'}, null, 'default')
                    for (const row of rows) store.messages.addMessage(id, row.message, row.localId)
                    for (const {event, payload} of events) {
                        if (event === 'messages-consumed') store.recordMessagesConsumed(id, payload.localIds, Date.now(), namespace)
                        if (event === 'message') store.messages.addMessage(id, payload.message)
                    }
                    const publisher = {emit() {}}
                    new MessageService(store, {}, publisher).sweepImmediateQueuedOnSessionEnd(id, Date.now())
                    store.close()
                    const reopened = new Store(file)
                    const replayed = []
                    const io = { of: () => ({to: () => ({emit: (_, update) => replayed.push(update.body.message.localId)})}) }
                    new MessageService(reopened, io, publisher).replayImmediateQueuedMessages(id)
                    const drafts = reopened.messages.getMessages(id).map(m => m.content.content?.data)
                        .filter(d => d?.type === 'abort-restore').map(d => d.text)
                    console.log(JSON.stringify({drafts, replayed}))
                    reopened.close()
                "#])
                .env("HAPI_TEST_REOPEN", json!({
                    "rows":rows,"events":events,"file":f.dir.path().join("reopened.sqlite")
                }).to_string())
                .output().await.unwrap();
            assert!(reopen.status.success(), "{}", String::from_utf8_lossy(&reopen.stderr));
            let reopened: Value = serde_json::from_slice(&reopen.stdout).unwrap();
            assert_eq!(
                reopened["replayed"],
                json!([wake, "ping-peer-ctl", "hapi-receipt:ctl"])
            );
            assert_eq!(reopened["drafts"], json!([draft]));
            assert_eq!(restored, [json!(["first", "second", "third"]), json!(draft)]);
            f.session.client.close();
        })
        .await;
    }

    // Windows always runs the TypeScript agy wrapper.
    #[cfg(unix)]
    #[tokio::test]
    async fn slash_commands_wait_for_the_first_post_start_update() {
        async fn without_advancing<T>(operation: impl std::future::Future<Output = T>) -> T {
            tokio::pin!(operation);
            let bound = std::time::Instant::now() + Duration::from_secs(3);
            loop {
                tokio::select! {
                    biased;
                    value = &mut operation => return value,
                    _ = tokio::task::yield_now() => assert!(std::time::Instant::now() < bound, "operation still pending with virtual time held"),
                }
            }
        }
        run_fixture(async {
            for case in ["late command", "empty update", "timeout", "kill"] {
                let announced = if case == "late command" { json!([{"name":"negotiated"}]) } else { json!([]) };
                let f = StartupFixture::start(vec![
                    json!({"config":{"sessionId":"native"}}),
                    json!({"await":"session/new"}), json!({"awaitMarker":"open"}),
                    json!({"reply":{"sessionId":"native"}}),
                    json!({"awaitMarker":"announce"}),
                    json!({"notify":{"sessionUpdate":"available_commands_update","availableCommands":announced}}),
                ], false, None).await;
                f.request(1, "session/new").await;
                let mut listed = f.list_commands();
                f.stop().await;
                tokio::time::pause();
                fs::write(f.dir.path().join("open"), "").unwrap();
                without_advancing(f.request(1, "session/list")).await;
                without_advancing(f.stop()).await;
                tokio::time::advance(Duration::from_millis(75)).await;
                without_advancing(f.stop()).await;
                assert_eq!(listed.try_recv(), Err(oneshot::error::TryRecvError::Empty), "{case}");
                if case == "kill" {
                    without_advancing(f.kill()).await;
                } else {
                    if case == "timeout" {
                        tokio::time::advance(Duration::from_millis(174)).await;
                        without_advancing(f.stop()).await;
                        assert_eq!(listed.try_recv(), Err(oneshot::error::TryRecvError::Empty));
                        tokio::time::advance(Duration::from_millis(2)).await;
                    } else {
                        fs::write(f.dir.path().join("announce"), "").unwrap();
                    }
                    let reply = without_advancing(listed).await.unwrap();
                    assert_eq!(reply["success"], true);
                    assert_eq!(reply["commands"].as_array().unwrap().iter().any(|c| c["name"] == "negotiated"), case == "late command");
                    if case != "timeout" {
                        assert_eq!(without_advancing(f.list_commands()).await.unwrap(), reply);
                    }
                }
                tokio::time::resume();
                f.session.close_queue();
                f.finish(1, 1).await;
            }
        }).await;
    }

    // Windows always runs the TypeScript agy wrapper.
    #[cfg(unix)]
    #[tokio::test]
    async fn slash_commands_wait_for_startup_negotiation_but_stop_is_served() {
        run_fixture(async {
            for method in ["initialize", "session/new", "session/resume"] {
                let result = if method == "initialize" {
                    json!({"protocolVersion":1,"agentCapabilities":{},"authMethods":[]})
                } else {
                    json!({"sessionId":"existing","availableCommands":[{"name":"negotiated"}]})
                };
                let f = StartupFixture::start(
                    vec![
                        json!({"config":{"session":{"availableCommands":[{"name":"negotiated"}]}}}),
                        json!({"await":method}),
                        json!({"awaitMarker":"release"}),
                        json!({"reply":result}),
                    ],
                    false,
                    (method == "session/resume").then_some("existing"),
                )
                .await;
                f.request(1, method).await;
                let mut listed = f.list_commands();
                f.stop().await;
                assert_eq!(listed.try_recv(), Err(oneshot::error::TryRecvError::Empty));
                fs::write(f.dir.path().join("release"), "").unwrap();
                let reply = listed.await.unwrap();
                assert!(reply["commands"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|c| c["name"] == "negotiated"));
                f.session.close_queue();
                f.finish(1, 1).await;
            }
            let mut f =
                StartupFixture::start(vec![json!({"await":"initialize","reply":{}})], false, None)
                    .await;
            let probe = f.probes.recv().await.unwrap();
            let mut listed = f.list_commands();
            f.stop().await;
            assert_eq!(listed.try_recv(), Err(oneshot::error::TryRecvError::Empty));
            probe.send(Account::SignedOut).unwrap();
            f.wait_guidance(1).await;
            assert_eq!(listed.await.unwrap()["success"], true);
            assert_eq!(f.list_commands().await.unwrap()["success"], true);
            f.kill().await;
            f.finish(1, 0).await;

            let mut f = StartupFixture::start(
                vec![
                    json!({"invocation":1,"await":"initialize","reply":{}}),
                    json!({"invocation":2,"await":"initialize"}),
                ],
                false,
                None,
            )
            .await;
            let probe = f.probes.recv().await.unwrap();
            let mut listed = f.list_commands();
            f.stop().await;
            assert_eq!(listed.try_recv(), Err(oneshot::error::TryRecvError::Empty));
            probe.send(Account::SignedIn).unwrap();
            f.request(2, "initialize").await;
            assert_eq!(listed.try_recv().unwrap()["success"], true);
            f.kill().await;
            f.finish(2, 0).await;
        })
        .await;
    }

    // Windows always runs the TypeScript agy wrapper.
    #[cfg(unix)]
    #[tokio::test]
    async fn interrupted_turn_restart_restores_without_a_start_failure_notice() {
        run_fixture(async {
            for action in ["stop", "kill", "failure"] {
                let mut f = StartupFixture::start(
                    vec![
                        json!({"invocation":2,"await":"initialize"}),
                        json!({"invocation":2,"awaitMarker":"fail"}),
                        json!({"invocation":2,"reply":{}}),
                    ],
                    false,
                    None,
                )
                .await;
                f.request(1, "session/list").await;
                let backend = f.attempts.lock().unwrap()[0].clone();
                backend.disconnect().await;
                f.enqueue("recover this");
                f.request(2, "initialize").await;
                if action == "kill" {
                    f.kill().await;
                } else {
                    if action == "stop" {
                        f.stop().await;
                    }
                    fs::write(f.dir.path().join("fail"), "").unwrap();
                    f.probes
                        .recv()
                        .await
                        .unwrap()
                        .send(Account::Inconclusive)
                        .unwrap();
                }
                loop {
                    let events = f.events().await;
                    if events.iter().any(|e| {
                        e["payload"]["message"]["content"]["data"]
                            == json!({"type":"abort-restore","text":"recover this"})
                    }) {
                        assert_eq!(
                            events
                                .iter()
                                .any(|e| e.to_string().contains("Failed to restart Antigravity:")),
                            action == "failure"
                        );
                        break;
                    }
                }
                f.session.close_queue();
                f.finish(2, 1).await;
            }
        })
        .await;
    }

    #[cfg(unix)]
    async fn exercise_startup_burst(edits: Vec<bool>) {
        let mut script = (1..=3).map(|attempt| json!({
                "invocation":attempt, "await":"session/resume","error":{"code":-32603,"message":"resume failed"}
            })).collect::<Vec<_>>();
        script.push(
            json!({"invocation":4,"await":"session/prompt","reply":{"stopReason":"end_turn"}}),
        );
        let mut f = StartupFixture::start(script, false, Some("previous")).await;
        let first_probe = f.probes.recv().await.unwrap();
        let rows: Vec<_> = [("keep".to_owned(), false), ("cancel".to_owned(), true)]
            .into_iter()
            .chain(
                edits
                    .iter()
                    .enumerate()
                    .map(|(i, &cancel)| (format!("row-{i}"), cancel)),
            )
            .collect();
        for (id, _) in &rows {
            f.enqueue(id);
        }
        f.stop().await;
        first_probe.send(Account::SignedOut).unwrap();
        f.probes
            .recv()
            .await
            .unwrap()
            .send(Account::SignedOut)
            .unwrap();
        f.wait_guidance(2).await;
        f.stop().await;
        assert_eq!(f.attempts.lock().unwrap().len(), 2);
        assert_eq!(
            f.session.queue.lock().unwrap().pending_local_ids(),
            rows.iter().map(|(id, _)| id.as_str()).collect::<Vec<_>>()
        );
        let mut expected = Vec::new();
        for (id, cancel) in rows {
            if cancel {
                assert!(
                    f.session.queue.lock().unwrap().cancel_by_local_id(&id)
                        == Cancellation::Removed
                );
            } else {
                expected.push(id);
            }
        }
        assert_eq!(
            f.session.queue.lock().unwrap().pending_local_ids(),
            expected
        );
        expected.push("retry".to_owned());
        f.enqueue("retry");
        f.probes
            .recv()
            .await
            .unwrap()
            .send(Account::SignedIn)
            .unwrap();
        let prompt = f.request(4, "session/prompt").await;
        assert_eq!(
            prompt["prompt"],
            json!([{"type":"text","text":expected.join("\n")}])
        );
        for attempt in 1..=4 {
            assert_eq!(
                f.request(attempt, "session/resume").await["sessionId"],
                "previous"
            );
        }
        loop {
            if f.events().await.iter().any(|e| {
                e["event"] == "messages-consumed" && e["payload"]["localIds"] == json!(expected)
            }) {
                break;
            }
        }
        f.session.close_queue();
        f.finish(4, 1).await;
    }

    // Windows always runs the TypeScript agy wrapper.
    #[cfg(unix)]
    #[test]
    fn signin_wait_transitions() {
        use proptest::{
            prelude::*,
            test_runner::{RngSeed, TestRunner},
        };

        fn run(runtime: &tokio::runtime::Runtime, case: impl std::future::Future<Output = ()>) {
            tokio::task::LocalSet::new().block_on(runtime, async {
                tokio::time::timeout(Duration::from_secs(20), case)
                    .await
                    .expect("startup transition did not reach its fence");
            });
        }
        for (account, first, fresh) in [
            (Account::SignedOut, StartDecision::Wait, StartDecision::Wait),
            (Account::SignedIn, StartDecision::Fresh, StartDecision::Fail),
            (
                Account::Inconclusive,
                StartDecision::Fail,
                StartDecision::Fail,
            ),
        ] {
            assert_eq!(start_decision(account, false), first);
            assert_eq!(start_decision(account, true), fresh);
        }
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        TestRunner::new(ProptestConfig {
            cases: 4,
            rng_seed: RngSeed::Fixed(521),
            max_shrink_iters: 4,
            failure_persistence: None,
            ..Default::default()
        })
        .run(&prop::collection::vec(any::<bool>(), 0..=6), |edits| {
            run(&runtime, exercise_startup_burst(edits));
            Ok(())
        })
        .unwrap();
        run(&runtime, async {
            for method in ["initialize", "session/new", "session/resume", "probe"] {
                let step = if method == "probe" {
                    json!({"await":"initialize","reply":{}})
                } else {
                    json!({"await":method})
                };
                let mut f = StartupFixture::start(
                    vec![step],
                    false,
                    (method == "session/resume").then_some("previous"),
                )
                .await;
                let probe = if method == "probe" {
                    Some(f.probes.recv().await.unwrap())
                } else {
                    f.request(1, method).await;
                    None
                };
                f.enqueue("during-start");
                f.kill().await;
                if let Some(probe) = probe {
                    assert!(probe.send(Account::SignedIn).is_err());
                }
                f.finish(1, 0).await;
            }

            let mut f = StartupFixture::start(vec![], true, None).await;
            f.wait_guidance(1).await;
            f.session.close_queue();
            f.finish(0, 0).await;
        });
    }

    #[test]
    fn agy_env_forces_file_storage_and_drops_ssh_markers() {
        let env = agy_env(
            [
                ("SSH_TTY", "/dev/pts/1"),
                ("SSH_AUTH_SOCK", "/tmp/a"),
                ("PATH", "/bin"),
            ]
            .into_iter()
            .map(|(k, v)| (k.to_owned(), v.to_owned())),
        );
        assert_eq!(env["GEMINI_FORCE_FILE_STORAGE"], "true");
        assert!(!env.contains_key("SSH_TTY"));
        assert_eq!(env["SSH_AUTH_SOCK"], "/tmp/a");
    }

    #[test]
    fn config_values_are_nullable_strings() {
        assert_eq!(nullable(&json!({"model":null}), "model"), Ok(Some(None)));
        assert_eq!(
            nullable(&json!({"model":{"modelId":" m "}}), "model"),
            Ok(Some(Some("m".into())))
        );
        assert!(nullable(&json!({"effort":""}), "effort").is_err());
        assert_eq!(nullable(&json!({}), "effort"), Ok(None));
    }
}
