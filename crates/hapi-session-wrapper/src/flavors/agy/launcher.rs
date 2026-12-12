//! agy over `agy acp` (TS `agyAcpRemoteLauncher.ts`). One actor owns all
//! turn state; RPCs, agent requests and backend callbacks reach it through
//! channels, so agent output keeps its order.
use super::{
    hapi_mcp::{self, Bridge, NativeNames},
    model_selection::{agy_acp_mode_for_permission, resolve_agy_acp_model_id},
    models::{self, Account},
    prompt_content::{
        agy_image_attachments_for, build_agy_prompt_content, js_trim, AgyImageAttachment,
        SessionUploads, UploadAccess,
    },
    question::{
        agy_question_content, parse_agy_question_form, question_card_input,
        question_card_input_from_tool_call, shown_labels, QUESTION_TOOL_NAME,
    },
    reactive_wakeup::{
        add_agy_usage, advance_agy_turn_transcript_cursor, agy_transcript_paths,
        convert_agy_reactive_steps, extract_agy_background_task_ids, inspect_agy_reactive_steps,
        inspect_synthetic_background_command_match, read_agy_transcript_steps_after,
        read_latest_agy_transcript_step_index, resolve_agy_background_task_ids,
        supports_agy_live_idle_wakeups, AgyLiveBackgroundCompletionLookup,
        AgyOpenBackgroundCommand, AgyReactiveInspection, AgyReactiveTimingConfig,
        AgySyntheticCommandMatch, AgyTranscriptStep, AGY_WAKEUP_CONTINUE_PROMPT,
    },
    run::{start_decision, StartDecision},
    swarm_board::{format_agy_swarm_board, parse_agy_swarm_board_command},
    title::{apply_title_fallback, TitleSync},
    tool_cards::{background_command_result, map_agy_tool_call, map_agy_tool_result},
};
use futures_util::{
    future::{BoxFuture, Shared},
    FutureExt,
};
use hapi_wrapper_core::{
    acp::{
        backend::{image_echo_token, Backend, Sink, SteerResult, Update},
        generation_clock::GenerationClock,
        permission::{AcpPermissionHandler, AcpPermissionOptions},
        tool_lifetimes::parse_lifetime_id,
        transport::AcpError,
        AgentMessage, AvailableCommand, FormElicitationRequest, FormElicitationResponse,
        PermissionRequest, ToolCall, Usage,
    },
    agent::message_converter::{convert_agent_message, num},
    queue::{Batch, MessageQueue2, Reservation},
    session::{client::SessionClient, metadata::now},
    watch::DirWatch,
};
use serde_json::{json, Map, Value};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    future::Future,
    io,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tokio::{
    sync::{mpsc, oneshot, watch, Notify},
    time::Instant,
};

const SIGN_IN_REQUIRED: &str =
    "Antigravity is not signed in. Sign in with the agy CLI, then send a message.";
const STEER_CANCEL_GRACE: Duration = Duration::from_secs(3);
const CANCEL_HARD_STOP: Duration = Duration::from_secs(10);
const PROMPT_SEND_POLL: Duration = Duration::from_millis(50);
const ECHO_BUFFER_LIMIT: usize = 64 * 1024;
const WAKEUP_TICK: Duration = Duration::from_millis(50);
const TIMINGS: AgyReactiveTimingConfig = AgyReactiveTimingConfig {
    settle_ms: 250,
    tool_park_ms: 1_500,
    slow_tool_park_ms: 10_000,
    max_idle_ms: 600_000,
};

/// The batch key: `{permissionMode, model, effort}` plus the ordered
/// `imageAttachments` when a message has any (TS `hashObject` in `runAgy`).
pub fn mode_key(mode: &Value) -> String {
    let mut key = json!({"permissionMode":mode["permissionMode"],"model":mode["model"],"effort":mode["effort"]});
    if mode["imageAttachments"]
        .as_array()
        .is_some_and(|a| !a.is_empty())
    {
        key["imageAttachments"] = mode["imageAttachments"].clone();
    }
    key.to_string()
}

/// Steer compatibility: the turn settings without the message's attachments
/// (TS `agyTurnConfigKey`).
pub fn steer_config_key(mode: &Value) -> String {
    json!({"permissionMode":mode["permissionMode"],"model":mode["model"],"effort":mode["effort"]})
        .to_string()
}

/// A queued message's mode: the session settings snapshot plus its inline
/// images (TS `runAgy` `onUserMessage`).
pub fn queued_mode(mut settings: Value, attachments: &Value) -> Value {
    let images = agy_image_attachments_for(attachments);
    if !images.is_empty() {
        settings["imageAttachments"] = json!(images);
    }
    settings
}

pub enum Command {
    Abort(oneshot::Sender<()>),
    /// A steer and the Stop count when its request arrived.
    Steer(String, u64, oneshot::Sender<Value>),
    Kill(oneshot::Sender<()>),
    ListSlashCommands(oneshot::Sender<Value>),
    Question(
        FormElicitationRequest,
        oneshot::Sender<FormElicitationResponse>,
        Option<ArrivingQuestion>,
    ),
}

/// An agy question from its arrival until the permission handler holds it,
/// so a steer sees it before the launcher takes it (TS registers the question
/// at once).
pub struct ArrivingQuestion(Arc<AtomicUsize>);
impl Drop for ArrivingQuestion {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// State shared with RPC handlers and the run loop.
pub struct Session {
    pub client: Arc<SessionClient>,
    pub queue: Mutex<MessageQueue2<Value>>,
    pub changed: Notify,
    arrivals: watch::Sender<u64>,
    pub mode: Mutex<Value>,
    pub cwd: String,
    thinking: AtomicBool,
    pub tx: mpsc::UnboundedSender<Command>,
    stops: AtomicU64,
    arriving_questions: Arc<AtomicUsize>,
}
impl Session {
    pub fn new(
        client: Arc<SessionClient>,
        mode: Value,
        cwd: String,
    ) -> (Arc<Self>, mpsc::UnboundedReceiver<Command>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let (arrivals, _) = watch::channel(0);
        let count = arrivals.clone();
        let mut queue = MessageQueue2::new(mode_key);
        queue.on_message = Some(Box::new(move |_, _| count.send_modify(|seq| *seq += 1)));
        (
            Arc::new(Self {
                client,
                queue: Mutex::new(queue),
                arrivals,
                changed: Notify::new(),
                mode: Mutex::new(mode),
                cwd,
                thinking: false.into(),
                tx,
                stops: AtomicU64::new(0),
                arriving_questions: Arc::default(),
            }),
            rx,
        )
    }
    /// Counts a Stop or a kill as it arrives, before the launcher takes the
    /// command: TS marks the turn aborted at once, which a steer in flight
    /// re-checks.
    pub fn note_stop(&self) {
        self.stops.fetch_add(1, Ordering::SeqCst);
    }
    pub fn stops(&self) -> u64 {
        self.stops.load(Ordering::SeqCst)
    }
    #[cfg(all(test, unix))]
    pub(super) fn close_queue(&self) {
        self.queue.lock().unwrap().close();
        self.changed.notify_one();
    }
    fn question_arrived(&self) -> ArrivingQuestion {
        self.arriving_questions.fetch_add(1, Ordering::SeqCst);
        ArrivingQuestion(self.arriving_questions.clone())
    }
    fn questions_arriving(&self) -> bool {
        self.arriving_questions.load(Ordering::SeqCst) > 0
    }
    pub fn runtime(&self) -> Value {
        let m = self.mode.lock().unwrap();
        json!({"permissionMode":m["permissionMode"],"model":m["model"],"effort":m["effort"]})
    }
    pub fn keep_alive(&self) {
        self.client.keep_alive(
            self.thinking.load(Ordering::Relaxed),
            Some("remote"),
            &self.runtime(),
        );
    }
    fn thinking(&self, b: bool) {
        self.thinking.store(b, Ordering::Relaxed);
        self.keep_alive();
    }
    pub fn found(&self, id: &str) {
        let id = id.to_owned();
        self.client.metadata.update(move |m| {
            let mut m = m.clone();
            m["agySessionId"] = json!(id);
            m
        });
    }
    fn event(&self, v: Value) {
        self.client.send_session_event(v, None, None);
    }
    fn notice(&self, s: &str) {
        self.event(json!({"type":"message","message":s}));
    }
    fn steering(&self, active: bool) {
        self.client.agent_state.update(move |s| {
            let mut s = s.clone();
            s["steeringActive"] = json!(active);
            s
        });
    }
    fn queue_size(&self) -> usize {
        self.queue.lock().unwrap().size()
    }
}

fn normalize_echo(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}
/// The text agy echoes for a prompt or steer: its text blocks and image
/// tokens (TS `promptTextForEcho`).
fn prompt_text_for_echo(prompt: &[Value]) -> String {
    prompt
        .iter()
        .map(|block| match block["type"].as_str() {
            Some("text") => block["text"].as_str().unwrap_or_default().to_owned(),
            _ => image_echo_token(
                block["mimeType"].as_str().unwrap_or_default(),
                block["data"].as_str().unwrap_or_default(),
            ),
        })
        .filter(|part| !js_trim(part).is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}
fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}
/// The end of `s` within `units` UTF-16 units (TS `slice(-units)`).
fn utf16_tail(s: &str, units: usize) -> &str {
    let mut seen = 0;
    for (i, c) in s.char_indices().rev() {
        seen += c.len_utf16();
        if seen > units {
            return &s[i + c.len_utf8()..];
        }
    }
    s
}
fn next_char(s: &str, at: usize) -> usize {
    at + s[at..].chars().next().map_or(1, char::len_utf8)
}
/// Whether some echoed occurrence of `pending[i]`'s text cannot still be the
/// start of a longer pending steer's text, caption or image token (TS
/// `isAmbiguousWithLongerSteer`).
fn echo_settles(i: usize, pending: &[(&str, &str)]) -> bool {
    let (text, echo) = pending[i];
    let mut from = 0;
    while let Some(found) = echo[from..].find(text) {
        let pos = from + found;
        let tail = echo.len() - pos;
        let ambiguous = pending.iter().enumerate().any(|(j, &(other, other_echo))| {
            if j == i || utf16_len(other) <= utf16_len(text) {
                return false;
            }
            let mut other_from = 0;
            while let Some(found) = other[other_from..].find(text) {
                let other_pos = other_from + found;
                if let Some(prefix) = other.get(..other_pos + tail) {
                    if echo.ends_with(prefix) && other_echo.ends_with(prefix) {
                        return true;
                    }
                }
                other_from = next_char(other, other_pos);
            }
            false
        });
        if !ambiguous {
            return true;
        }
        from = next_char(echo, pos);
    }
    false
}
/// Feeds one echo chunk to the pending steers (`(text, echo so far)`, in
/// steer order) and returns the ones it settles, in order: the longest
/// settled text first, the earliest steer on ties (TS `handleUserEcho`).
fn settle_steer_echoes(pending: &mut [(&str, &mut String)], chunk: &str) -> Vec<usize> {
    let window = pending
        .iter()
        .map(|(text, _)| utf16_len(text))
        .fold(ECHO_BUFFER_LIMIT, usize::max);
    for (_, echo) in pending.iter_mut() {
        let joined = normalize_echo(&format!("{echo} {chunk}"));
        **echo = utf16_tail(&joined, window).to_owned();
    }
    let mut open: Vec<usize> = (0..pending.len()).collect();
    let mut settled = Vec::new();
    loop {
        let view: Vec<(&str, &str)> = open
            .iter()
            .map(|&i| (pending[i].0, pending[i].1.as_str()))
            .collect();
        let mut best: Option<(usize, usize)> = None;
        for (k, &(text, echo)) in view.iter().enumerate() {
            if text.is_empty() || !echo.contains(text) || !echo_settles(k, &view) {
                continue;
            }
            let len = utf16_len(text);
            if best.is_none_or(|(_, longest)| len > longest) {
                best = Some((k, len));
            }
        }
        let Some((k, _)) = best else {
            return settled;
        };
        let i = open.remove(k);
        let matched = pending[i].0;
        for &j in &open {
            let rest = normalize_echo(&pending[j].1.replacen(matched, " ", 1));
            *pending[j].1 = rest;
        }
        settled.push(i);
    }
}
fn mentions_ask_question(s: &str) -> bool {
    let word = |c: char| c.is_alphanumeric() || c == '_';
    s.match_indices("ask_question").any(|(i, m)| {
        !s[..i].chars().next_back().is_some_and(word)
            && !s[i + m.len()..].chars().next().is_some_and(word)
    })
}
/// agy's question tool; its permission request must reach the user.
pub fn is_agy_question_request(r: &PermissionRequest) -> bool {
    r.raw_input
        .as_ref()
        .is_some_and(|i| i["questions"].is_array())
        || r.title.as_deref().is_some_and(mentions_ask_question)
}
fn error_text(e: &AcpError) -> String {
    e.message.clone()
}

/// The turn's response footer; the web reads `provider: 'agy'` summaries.
pub fn agy_round_summary(
    usage: &Usage,
    duration_ms: Option<u64>,
    model: Option<&str>,
    generation_ms: Option<f64>,
    num_turns: Option<f64>,
) -> Value {
    let generated = usage.output_tokens + usage.thought_tokens.unwrap_or(0.0);
    let mut agy =
        json!({"input_tokens":num(usage.input_tokens),"output_tokens":num(usage.output_tokens)});
    if let Some(t) = usage.thought_tokens {
        agy["thinking_tokens"] = num(t);
    }
    if let Some(t) = usage.cache_read_tokens {
        agy["cache_read_tokens"] = num(t);
    }
    if let Some(t) = usage.total_tokens {
        agy["total_tokens"] = num(t);
    }
    let mut summary = json!({"provider":"agy"});
    if let Some(m) = model.filter(|m| !m.is_empty()) {
        summary["model"] = json!(m);
    }
    summary["agy_usage"] = agy;
    if let Some(d) = duration_ms {
        summary["duration_ms"] = json!(d);
    }
    if let Some(n) = num_turns.filter(|n| *n > 0.0) {
        summary["num_turns"] = num(n);
    }
    if let Some(g) = generation_ms.filter(|g| *g > 0.0 && generated > 0.0) {
        summary["generation_ms"] = num(g.round());
        summary["generation_output_tokens"] = num(generated);
    }
    json!({"type":"round-summary","summary":summary})
}

fn background_description(c: &ToolCall) -> String {
    if let Some(cmd) = c
        .native_args
        .as_ref()
        .and_then(|a| a["CommandLine"].as_str())
        .filter(|s| !s.trim().is_empty())
    {
        return cmd.into();
    }
    if let Some(t) = c.title.as_deref().filter(|t| !t.trim().is_empty()) {
        return t.into();
    }
    c.name.clone()
}

struct SteerEntry {
    key: u64,
    id: String,
    reservation: Reservation<Value>,
    text: String,
    echo: String,
    echoed: bool,
    resolved: bool,
    counted: bool,
    answered: bool,
    settled: bool,
    held: bool,
}

struct Turn {
    /// Tells this turn from a later one, for a steer prepared meanwhile.
    serial: u64,
    /// The settings a steer must share (TS `steerConfigKey`).
    steer_config: String,
    internal: bool,
    aborted: bool,
    stop_reason: Option<String>,
    sent_at: Option<u64>,
    answered_at: Option<u64>,
    generation: GenerationClock,
    open_commands: Vec<String>,
    bg_descriptions: HashMap<String, String>,
    command_call_ids: Vec<String>,
    command_arrival: Vec<String>,
    prior_background: HashSet<String>,
    turn_start_step_index: i64,
    streamed_text_counts: HashMap<String, usize>,
    num_turns: Option<f64>,
    transcript_num_turns: Option<f64>,
    usage: Option<Usage>,
    saw_activity: bool,
    acknowledged: bool,
    local_ids: Vec<String>,
    steers: Vec<SteerEntry>,
    steers_taken: i64,
    main_answered: bool,
    prompt_text: String,
    prompt_echo: String,
    prompt_echo_done: bool,
    steer_wait_released: bool,
    cancel_once_sent: bool,
    steer_grace: Option<Instant>,
    hard_stop: Option<Instant>,
}

/// Commands a live idle wakeup announced on the last prompt's handler (TS
/// `handlerOwnerTurn`): settled as background tasks when the wakeup ends,
/// discarded when it is stopped.
#[derive(Default)]
struct WakeupOwner {
    open_commands: Vec<String>,
    command_call_ids: Vec<String>,
    bg_descriptions: HashMap<String, String>,
}

/// The agent id of a tool call id (lifetime ids carry a uuid suffix).
fn agent_id(id: &str) -> &str {
    parse_lifetime_id(id).unwrap_or(id)
}

struct TurnTranscriptState {
    start: i64,
    count_from: Option<i64>,
    counts: HashMap<String, usize>,
}

enum Event {
    SteerAnswered(u64),
    SteerCompleted(u64, SteerResult),
    /// The hub's answer to a steer's `dispatching` state.
    PrepAcked(SteerPrep, bool),
    /// A steer's prompt, its images read.
    PrepBuilt(SteerPrep, Vec<Value>),
}

const NO_STEERABLE_TURN: &str = "No active steerable turn";
const DECISION_PENDING: &str =
    "Antigravity is waiting for your approval or answer; respond to it, then steer";
const TURN_CHANGED: &str = "Active turn changed";

fn steer_error(error: &str) -> Value {
    json!({"steered":false,"error":error})
}

/// A steer from its request to its dispatch (TS `handleSteer` up to
/// `beginSoftSteerPrompt`). The hub's answer and the image read are awaited
/// off the launcher, which serves the turn meanwhile.
struct SteerPrep {
    id: String,
    reservation: Reservation<Value>,
    reply: oneshot::Sender<Value>,
    /// The Stop count when the request arrived.
    stops: u64,
    /// The turn it steers into, and that turn's agy.
    turn: u64,
    backend: Backend,
    acp: String,
}
impl SteerPrep {
    fn answer(self, error: &str) {
        let _ = self.reply.send(steer_error(error));
    }
}

enum Work {
    Batch(Batch<Value>),
    Wakeup,
    Exit,
}

fn batch_local_ids(batch: &Batch<Value>) -> Vec<String> {
    batch
        .items
        .iter()
        .filter_map(|item| item.local_id.as_ref())
        .filter(|id| !id.is_empty())
        .cloned()
        .collect()
}

#[derive(Debug)]
enum StartError {
    Ended,
    Wait,
    Fresh,
    Acp(AcpError),
}

impl From<AcpError> for StartError {
    fn from(error: AcpError) -> Self {
        Self::Acp(error)
    }
}

pub struct Launcher {
    s: Arc<Session>,
    cmd: mpsc::UnboundedReceiver<Command>,
    ev_tx: mpsc::UnboundedSender<Event>,
    ev_rx: mpsc::UnboundedReceiver<Event>,
    up_tx: Sink,
    up_rx: mpsc::UnboundedReceiver<Update>,
    make_backend: Box<dyn Fn() -> Backend + Send>,
    pub(super) probe: Box<dyn Fn() -> BoxFuture<'static, Account> + Send>,
    retiring: Option<Shared<BoxFuture<'static, ()>>>,
    startup_lists: Option<Vec<oneshot::Sender<Value>>>,
    backend: Option<Backend>,
    permissions: Option<Arc<AcpPermissionHandler>>,
    turn_mode: Arc<Mutex<Option<String>>>,
    clock: Arc<Mutex<Option<GenerationClock>>>,
    title: Arc<TitleSync>,
    commands: watch::Sender<Option<Vec<AvailableCommand>>>,
    brain: PathBuf,
    acp_id: Option<String>,
    default_model: Option<String>,
    default_model_known: bool,
    current_model: Option<String>,
    backend_lost: bool,
    /// Shared with the permission resolver, which keys on agy's own tool name.
    native_tool_names: NativeNames,
    aliases: HashMap<String, String>,
    bg: Vec<AgyOpenBackgroundCommand>,
    active_bg: Vec<(String, String)>,
    last_bg: Vec<String>,
    last_step: i64,
    paused_step: Option<i64>,
    last_turn_state: Option<TurnTranscriptState>,
    question_labels: HashMap<String, Vec<Vec<String>>>,
    turn: Option<Turn>,
    orphan_steers: Vec<SteerEntry>,
    last_turn_mode: Option<Value>,
    last_session_mode: Option<Value>,
    exiting: bool,
    cleaned: bool,
    kill_reply: Vec<oneshot::Sender<()>>,
    wakeup_running: bool,
    wakeup_aborted: bool,
    steer_key: u64,
    turn_serial: u64,
    /// Where queued images are read from: the session's own uploads.
    uploads: Arc<dyn UploadAccess>,
    /// Live agy (>= 1.5.10): the wakeup streaming on the last prompt's handler.
    owner: Option<WakeupOwner>,
    /// Stop discards the activity that owns the handler: its later command
    /// starts are dropped until that activity ends.
    discarding_stopped: bool,
    /// Agent ids of stopped wakeup commands; a late start of one is dropped.
    stopped_calls: VecDeque<String>,
    /// Task ids whose card the transcript already ended, so a late ACP
    /// result naming the same task is not a second card. Bounded.
    settled_from_transcript: VecDeque<String>,
    /// The HAPI MCP server exposed to agy (TS `happyServer`).
    bridge: Option<Bridge>,
    /// Hub session-summary preference for the system-prompt append.
    pub hub_summary: bool,
}

impl Launcher {
    pub fn new(
        s: Arc<Session>,
        cmd: mpsc::UnboundedReceiver<Command>,
        initial: Option<Backend>,
        make_backend: Box<dyn Fn() -> Backend + Send>,
        brain: PathBuf,
    ) -> Self {
        let (ev_tx, ev_rx) = mpsc::unbounded_channel();
        let (up_tx, up_rx) = mpsc::unbounded_channel();
        let title = Arc::new(TitleSync::new(&s.client));
        let uploads = Arc::new(SessionUploads(s.client.id.clone()));
        Self {
            s,
            cmd,
            ev_tx,
            ev_rx,
            up_tx,
            up_rx,
            make_backend,
            backend: initial,
            probe: Box::new(|| models::probe_account().boxed()),
            retiring: None,
            startup_lists: None,
            permissions: None,
            turn_mode: Arc::default(),
            clock: Arc::default(),
            title,
            commands: watch::channel(None).0,
            brain,
            acp_id: None,
            default_model: None,
            default_model_known: false,
            current_model: None,
            backend_lost: false,
            native_tool_names: NativeNames::default(),
            aliases: HashMap::new(),
            bg: Vec::new(),
            active_bg: Vec::new(),
            last_bg: Vec::new(),
            last_step: -1,
            paused_step: None,
            last_turn_state: None,
            question_labels: HashMap::new(),
            turn: None,
            orphan_steers: Vec::new(),
            last_turn_mode: None,
            last_session_mode: None,
            exiting: false,
            cleaned: false,
            kill_reply: Vec::new(),
            wakeup_running: false,
            wakeup_aborted: false,
            steer_key: 0,
            turn_serial: 0,
            uploads,
            owner: None,
            discarding_stopped: false,
            stopped_calls: VecDeque::new(),
            settled_from_transcript: VecDeque::new(),
            bridge: None,
            hub_summary: false,
        }
    }

    /// Whether the session is ending because it was stopped.
    pub fn killed(&self) -> bool {
        self.exiting
    }

    fn alive(&self) -> bool {
        !self.backend_lost
            && self
                .backend
                .as_ref()
                .is_some_and(Backend::is_transport_alive)
    }

    pub async fn run(&mut self, resume: Option<String>, fresh: bool) -> io::Result<()> {
        self.s.steering(false);
        self.s.client.metadata.update(|m| {
            let mut m = m.clone();
            m["agyProtocol"] = json!("acp");
            m
        });
        let (client, title) = (self.s.client.clone(), self.title.clone());
        let bridge = Bridge::start(
            self.s.client.clone(),
            &self.s.cwd,
            Arc::new(move |_| title.mark_manual(&client)),
        )
        .await
        .map_err(io::Error::other)?;
        self.bridge = Some(bridge);
        if self.exiting {
            self.finish_kill();
            return Ok(());
        }
        let mut waiting = self.backend.is_none();
        let mut since = *self.s.arrivals.borrow();
        let mut fresh = fresh;
        loop {
            if waiting {
                if self
                    .startup_operation(std::future::ready(()))
                    .await
                    .is_none()
                {
                    self.finish_kill();
                    return Ok(());
                }
                self.report_turn_error(SIGN_IN_REQUIRED);
                let mut arrivals = self.s.arrivals.subscribe();
                let next = async { arrivals.wait_for(|n| *n != since).await.map(|n| *n) };
                let Some(Ok(sequence)) = self.startup_operation(next).await else {
                    self.finish_kill();
                    return Ok(());
                };
                since = sequence;
                fresh = false;
            }
            match self.start_backend(resume.as_deref(), fresh).await {
                Ok(()) => break,
                Err(StartError::Wait) => waiting = true,
                Err(StartError::Ended) => {
                    self.finish_kill();
                    return Ok(());
                }
                Err(StartError::Acp(e)) => {
                    let message = format!(
                        "Failed to start agy acp (requires Antigravity CLI 1.5.0 or newer): {}",
                        error_text(&e)
                    );
                    self.report_turn_error(&message);
                    self.restore_queued_prompts()?;
                    return Err(io::Error::other(message));
                }
                Err(StartError::Fresh) => unreachable!(),
            }
        }
        while !self.exiting {
            match self.next_work().await? {
                Work::Exit => break,
                Work::Wakeup => self.run_wakeup().await,
                Work::Batch(b) => {
                    let ids = batch_local_ids(&b);
                    self.run_turn(b.message, b.mode, ids, false, None).await;
                }
            }
        }
        self.finish_kill();
        Ok(())
    }

    fn restore_queued_prompts(&self) -> io::Result<()> {
        let mut queue = self.s.queue.lock().unwrap();
        let mut ids = Vec::new();
        let mut texts = Vec::new();
        while let Some(batch) = queue.collect(false)? {
            for item in batch
                .items
                .into_iter()
                .filter(|item| item.internal.is_none())
            {
                if let Some(id) = item.local_id.filter(|id| !id.is_empty()) {
                    ids.push(id);
                }
                texts.push(item.message);
            }
        }
        if !texts.is_empty() {
            self.s.client.messages_consumed(&ids, false, false);
            self.s
                .event(json!({"type":"abort-restore","text":texts.join("\n")}));
        }
        Ok(())
    }

    fn finish_kill(&mut self) {
        if !self.kill_reply.is_empty() {
            self.final_writes();
        }
        for r in self.kill_reply.drain(..) {
            let _ = r.send(());
        }
    }

    /// TS `cleanup()`: the last state writes before the session is archived.
    fn final_writes(&mut self) {
        if std::mem::replace(&mut self.cleaned, true) {
            return;
        }
        self.s.steering(false);
        if let Some(p) = self.permissions.take() {
            p.cancel_all("Session ended");
        }
    }

    /// Ends the session's agent: late requests are cancelled, not approved.
    pub async fn cleanup(&mut self) {
        self.final_writes();
        if let Some(retiring) = self.retiring.take() {
            retiring.await;
        }
        if let Some(b) = self.backend.take() {
            b.disconnect().await;
        }
        self.finish_startup_lists();
        self.stop_bridge();
    }

    /// The runner archives the session as soon as the kill handler returns,
    /// so the bridge URL is unpublished there and not only in cleanup.
    /// Idempotent: only the first call owns the server.
    fn stop_bridge(&mut self) {
        if let Some(bridge) = self.bridge.take() {
            bridge.stop(&self.s.client);
        }
    }

    // ---- backend lifecycle -------------------------------------------------

    async fn startup_operation<T>(&mut self, operation: impl Future<Output = T>) -> Option<T> {
        tokio::pin!(operation);
        let session = self.s.clone();
        loop {
            let changed = session.changed.notified();
            let closed = self.exiting || session.queue.lock().unwrap().is_closed();
            tokio::select! {
                biased;
                command = self.cmd.recv() => match command {
                    Some(Command::Kill(done)) => {
                        self.exiting = true;
                        self.kill_reply.push(done);
                        self.stop_bridge();
                        self.handle_abort().await;
                        return None;
                    }
                    Some(command) => self.idle_command(command).await,
                    None => return None,
                },
                _ = std::future::ready(()), if closed => return None,
                _ = changed => {},
                result = &mut operation => return Some(result),
            }
        }
    }

    async fn classify_start(&mut self, error: AcpError, fresh: bool) -> StartError {
        let probe = (self.probe)();
        match self
            .startup_operation(probe)
            .await
            .map(|account| start_decision(account, fresh))
        {
            None => StartError::Ended,
            Some(StartDecision::Wait) => StartError::Wait,
            Some(StartDecision::Fresh) => StartError::Fresh,
            Some(StartDecision::Fail) => StartError::Acp(error),
        }
    }

    fn finish_startup_lists(&mut self) {
        if let Some(replies) = self.startup_lists.take().filter(|v| !v.is_empty()) {
            self.answer_slash_commands(replies);
        }
    }

    async fn start_backend(
        &mut self,
        resume: Option<&str>,
        mut fresh: bool,
    ) -> Result<(), StartError> {
        loop {
            self.startup_lists = Some(Vec::new());
            let result = self.start_backend_once(resume, fresh).await;
            self.finish_startup_lists();
            if !matches!(result, Err(StartError::Fresh)) {
                return result;
            }
            fresh = true;
        }
    }

    async fn start_backend_once(
        &mut self,
        resume: Option<&str>,
        fresh: bool,
    ) -> Result<(), StartError> {
        let backend = match self.backend.clone() {
            Some(b) if !self.backend_lost => b,
            _ => {
                self.startup_operation(std::future::ready(()))
                    .await
                    .ok_or(StartError::Ended)?;
                (self.make_backend)()
            }
        };
        self.backend = Some(backend.clone());
        self.backend_lost = false;
        let Err(error) = self.start_backend_inner(&backend, resume, fresh).await else {
            return Ok(());
        };
        self.backend_lost = true;
        self.backend = None;
        self.retire(backend).await;
        if self.exiting || self.s.queue.lock().unwrap().is_closed() {
            return Err(StartError::Ended);
        }
        Err(match error {
            StartError::Acp(error) => self.classify_start(error, fresh).await,
            classified => classified,
        })
    }

    async fn start_backend_inner(
        &mut self,
        backend: &Backend,
        resume: Option<&str>,
        fresh: bool,
    ) -> Result<(), StartError> {
        let (client, title) = (self.s.client.clone(), self.title.clone());
        backend.on_session_title(Some(Arc::new(move |_, t| title.sync(&client, t))));
        let (client, commands) = (self.s.client.clone(), self.commands.clone());
        backend.on_available_commands(Some(Arc::new(move |_, list| {
            record_commands(&client, &commands, list);
        })));
        let s = self.s.clone();
        backend.on_stderr_error(Some(Arc::new(move |e| s.notice(&e.message))));
        self.startup_operation(backend.initialize())
            .await
            .ok_or(StartError::Ended)??;
        let meta = backend.supports_antigravity_system_prompt_append().then(|| {
            let disabled = matches!(
                std::env::var("HAPI_DISABLE_PEER_TOOLS")
                    .unwrap_or_default()
                    .to_lowercase()
                    .as_str(),
                "true" | "1" | "yes"
            );
            let summary = std::env::var("HAPI_SESSION_SUMMARY_CONTRACT")
                .ok()
                .filter(|s| !s.is_empty())
                .map_or(self.hub_summary, |s| {
                    !matches!(
                        s.trim().to_lowercase().as_str(),
                        "0" | "false" | "off" | "no"
                    )
                });
            json!({"antigravity":{"systemPrompt":{"append":hapi_mcp::system_prompt_append(disabled, summary)}}})
        });
        let servers = self
            .bridge
            .as_ref()
            .map_or_else(|| json!([]), |b| b.servers.clone());
        backend.set_session_config(servers, meta);
        let cwd = self.s.cwd.clone();
        let mut id = None;
        if let Some(r) = resume {
            if backend.supports_session_resume() {
                match self
                    .startup_operation(backend.resume_session(r, &cwd))
                    .await
                    .ok_or(StartError::Ended)?
                {
                    Ok(native) if !native.is_empty() => id = Some(native),
                    Ok(_) => {}
                    Err(error) => match self.classify_start(error, fresh).await {
                        StartError::Acp(_) => {}
                        classified => return Err(classified),
                    },
                }
            }
            if id.is_none() {
                self.s
                    .notice("Antigravity could not resume the conversation; starting a new one.");
            }
        }
        let id = match id {
            Some(id) => id,
            None => {
                let id = self
                    .startup_operation(backend.new_session(&cwd))
                    .await
                    .ok_or(StartError::Ended)??;
                if id.is_empty() {
                    return Err(
                        AcpError::other("Invalid session/new response from ACP agent").into(),
                    );
                }
                self.bg.clear();
                self.native_tool_names.lock().unwrap().clear();
                self.aliases.clear();
                self.settled_from_transcript.clear();
                self.stopped_calls.clear();
                id
            }
        };
        if self.acp_id.as_deref() != Some(id.as_str()) {
            self.last_step = -1;
            self.paused_step = None;
            self.last_turn_state = None;
        }
        self.acp_id = Some(id.clone());
        let reported = backend.available_commands(Some(&id));
        if !reported.is_empty() {
            record_commands(&self.s.client, &self.commands, &reported);
        }
        self.sync_transcript_cursor();
        self.s.found(&id);
        self.s.client.session_ready();
        let current = backend.session_models(&id).and_then(|m| m.current_model_id);
        self.current_model = current.clone();
        if !self.default_model_known {
            self.default_model_known = true;
            self.default_model = current;
        }
        let (turn_mode, s) = (self.turn_mode.clone(), self.s.clone());
        let clock = self.clock.clone();
        let names = self.native_tool_names.clone();
        let permissions = AcpPermissionHandler::new(
            self.s.client.clone(),
            Arc::new(backend.clone()),
            Box::new(move || {
                turn_mode.lock().unwrap().clone().or_else(|| {
                    s.mode.lock().unwrap()["permissionMode"]
                        .as_str()
                        .map(str::to_owned)
                })
            }),
            AcpPermissionOptions {
                // agy titles run_command requests with the command line, so
                // generic hints could match command text; only verified safe
                // HAPI MCP tools auto-approve outside always-proceed.
                always_tool_name_hints: vec![],
                always_tool_id_hints: vec![],
                exact_tool_names: Some(vec![]),
                resolve_auto_approval: Some(Box::new(move |request, _| {
                    let native = names.lock().unwrap().get(&request.tool_call_id).cloned();
                    hapi_mcp::auto_approval(request, native.as_deref())
                })),
                auto_approve_once: true,
                requires_user: Some(Box::new(is_agy_question_request)),
                on_user_wait: Some(Box::new(move || match clock.lock().unwrap().as_ref() {
                    Some(c) => c.begin_user_wait(),
                    None => Box::new(|| {}),
                })),
            },
        );
        let p = permissions.clone();
        backend.on_permission_request(Some(Arc::new(move |r| p.handle_request(r))));
        let s = self.s.clone();
        backend.on_form_elicitation(Some(Arc::new(move |r| {
            let (reply, rx) = oneshot::channel();
            let arriving = parse_agy_question_form(&r)
                .is_some()
                .then(|| s.question_arrived());
            let sent = s.tx.send(Command::Question(r, reply, arriving)).is_ok();
            Box::pin(async move {
                if !sent {
                    return FormElicitationResponse::Cancel;
                }
                rx.await.unwrap_or(FormElicitationResponse::Cancel)
            })
        })));
        self.permissions = Some(permissions);
        backend.refresh_session_info(&id, &cwd);
        tokio::task::yield_now().await;
        Ok(())
    }

    async fn relaunch(&mut self) -> Result<(), AcpError> {
        self.owner = None;
        self.discarding_stopped = false;
        if let Some(b) = self.backend.take() {
            self.retire(b).await;
        }
        self.backend_lost = true;
        let id = self.acp_id.clone();
        self.start_backend(id.as_deref(), false)
            .await
            .map_err(|error| match error {
                StartError::Acp(error) => error,
                StartError::Wait => AcpError::other(SIGN_IN_REQUIRED),
                StartError::Ended => AcpError::other("ACP start aborted"),
                StartError::Fresh => unreachable!(),
            })
    }

    async fn retire(&mut self, backend: Backend) {
        backend.on_available_commands(None);
        backend.on_permission_request(None);
        backend.on_form_elicitation(Some(Arc::new(|_| {
            Box::pin(async { FormElicitationResponse::Cancel })
        })));
        if let Some(p) = self.permissions.take() {
            p.cancel_all("Antigravity stopped");
        }
        let retiring = tokio::spawn(async move { backend.disconnect().await })
            .map(|_| ())
            .boxed()
            .shared();
        self.retiring = Some(retiring.clone());
        self.startup_operation(retiring.clone()).await;
        retiring.await;
        self.retiring = None;
    }

    async fn apply_turn_config(&mut self, backend: &Backend, id: &str, mode: &Value) -> bool {
        let acp_mode = agy_acp_mode_for_permission(mode["permissionMode"].as_str());
        if let Err(e) = backend.set_mode(id, acp_mode).await {
            self.report_turn_error(&format!(
                "Failed to switch Antigravity mode: {}",
                error_text(&e)
            ));
            return false;
        }
        let model_id = resolve_agy_acp_model_id(
            mode["model"].as_str(),
            mode["effort"].as_str(),
            self.default_model.as_deref(),
        );
        if let Some(m) = model_id.filter(|m| Some(m) != self.current_model.as_ref()) {
            if let Err(e) = backend.set_model(id, &m).await {
                self.report_turn_error(&format!(
                    "Failed to switch Antigravity model to {m}: {}",
                    error_text(&e)
                ));
                return false;
            }
            self.current_model = Some(m);
        }
        true
    }

    // ---- idle wait and reactive wakeup ---------------------------------------

    fn logs_dir(&self) -> Option<PathBuf> {
        let id = self.acp_id.as_deref()?;
        agy_transcript_paths(&self.brain, id).map(|p| p.logs_dir)
    }

    async fn next_work(&mut self) -> io::Result<Work> {
        let mut watch: Option<DirWatch> = None;
        loop {
            if self.exiting {
                return Ok(Work::Exit);
            }
            let shared = self.s.clone();
            let notified = shared.changed.notified();
            {
                let mut q = self.s.queue.lock().unwrap();
                if let Some(b) = q.collect(false)? {
                    return Ok(Work::Batch(b));
                }
                if q.is_closed() {
                    return Ok(Work::Exit);
                }
            }
            if watch.is_none() {
                if let Some(dir) = self.logs_dir() {
                    let mut w = DirWatch::new(dir);
                    w.prime();
                    watch = Some(w);
                }
            }
            if self.has_pending_wakeup() {
                return Ok(Work::Wakeup);
            }
            tokio::select! {
                biased;
                c = self.cmd.recv() => match c {
                    Some(c) => self.idle_command(c).await,
                    None => return Ok(Work::Exit),
                },
                Some(u) = self.up_rx.recv() => self.idle_update(u),
                Some(e) = self.ev_rx.recv() => self.event(e).await,
                _ = notified => {}
                _ = async { watch.as_mut().unwrap().changed().await }, if watch.is_some() => {}
            }
        }
    }

    fn has_pending_wakeup(&mut self) -> bool {
        let Some(id) = self.acp_id.clone() else {
            return false;
        };
        if !self.alive() {
            return false;
        }
        self.advance_cursor_from_last_turn(None);
        let steps = read_agy_transcript_steps_after(&self.brain, &id, self.last_step);
        if steps.is_empty() || !steps.iter().any(AgyTranscriptStep::is_system_message) {
            return false;
        }
        match self.paused_step {
            Some(p) => steps.last().is_some_and(|s| s.step_index > p),
            None => true,
        }
    }

    fn sync_transcript_cursor(&mut self) {
        let Some(id) = self.acp_id.clone() else {
            return;
        };
        self.advance_cursor_from_last_turn(None);
        self.last_turn_state = None;
        let latest = read_latest_agy_transcript_step_index(&self.brain, &id);
        self.last_step = self.last_step.max(latest);
        self.paused_step = None;
    }

    fn advance_cursor_from_last_turn(&mut self, turn: Option<&mut Turn>) -> Option<i64> {
        let id = self.acp_id.clone()?;
        let state = self.last_turn_state.as_ref()?;
        let after = read_agy_transcript_steps_after(&self.brain, &id, state.start);
        let next = advance_agy_turn_transcript_cursor(&after, state.start, &state.counts);
        self.last_step = self.last_step.max(next);
        if let Some(turn) = turn {
            let from = state.count_from.unwrap_or(state.start);
            let steps = if from < state.start {
                read_agy_transcript_steps_after(&self.brain, &id, from)
            } else {
                after
            };
            turn.transcript_num_turns = Some(
                steps
                    .iter()
                    .filter(|s| {
                        s.is_planner()
                            && s.status.as_deref() == Some("DONE")
                            && s.step_index > from
                            && s.step_index <= next
                    })
                    .count() as f64,
            );
        }
        Some(next)
    }

    fn current_wakeup_mode(&self) -> Value {
        let session = self.s.runtime();
        let pick = |k: &str| match &self.last_session_mode {
            Some(snap) if snap[k] != session[k] => session[k].clone(),
            _ => self
                .last_turn_mode
                .as_ref()
                .map_or_else(|| session[k].clone(), |m| m[k].clone()),
        };
        let mut mode = json!({"permissionMode":pick("permissionMode"),"model":pick("model"),"effort":pick("effort")});
        if mode["permissionMode"].is_null() {
            mode["permissionMode"] = json!("request-review");
        }
        mode
    }

    async fn advance_backend_cursor(&mut self) {
        let (Some(b), Some(id)) = (self.backend.clone(), self.acp_id.clone()) else {
            return;
        };
        if !self.alive() || !b.supports_session_resume() {
            return;
        }
        match b.resume_session(&id, &self.s.cwd).await {
            Ok(_) => {
                if let Some(m) = b.session_models(&id).and_then(|m| m.current_model_id) {
                    self.current_model = Some(m);
                }
            }
            Err(e) if e.indeterminate => self.backend_lost = true,
            Err(_) => {}
        }
    }

    /// Wakeup tick: a transcript change, a command, or the poll delay.
    async fn wakeup_tick(&mut self, watch: &mut Option<DirWatch>) {
        let sleep = tokio::time::sleep(WAKEUP_TICK);
        tokio::select! {
            biased;
            Some(c) = self.cmd.recv() => self.idle_command(c).await,
            Some(u) = self.up_rx.recv() => self.idle_update(u),
            Some(e) = self.ev_rx.recv() => self.event(e).await,
            _ = async { watch.as_mut().unwrap().changed().await }, if watch.is_some() => {}
            _ = sleep => {}
        }
    }

    async fn run_wakeup(&mut self) {
        let Some(id) = self.acp_id.clone() else {
            return;
        };
        if self.exiting {
            return;
        }
        self.wakeup_running = true;
        self.wakeup_aborted = false;
        self.s.thinking(true);
        let mut watched = self.paused_step.unwrap_or(self.last_step);
        let mut progress_at = now() as i64;
        let mut watch = self.logs_dir().map(DirWatch::new);
        if let Some(w) = watch.as_mut() {
            w.prime();
        }
        loop {
            if self.exiting || self.s.queue.lock().unwrap().is_closed() {
                self.s.thinking(false);
                break;
            }
            if self.wakeup_aborted {
                // Stop: nothing the wakeup left open may become a background task.
                self.discard_stopped_wakeup(false);
                self.sync_transcript_cursor();
                if !self.live() {
                    self.advance_backend_cursor().await;
                }
                self.s.thinking(false);
                self.ready();
                break;
            }
            if self.s.queue_size() > 0 {
                break;
            }
            let now_ms = now() as i64;
            let steps = read_agy_transcript_steps_after(&self.brain, &id, self.last_step);
            let inspection =
                inspect_agy_reactive_steps(&steps, &self.s.cwd, now_ms, progress_at, &TIMINGS);
            if matches!(inspection, AgyReactiveInspection::None) {
                self.s.thinking(false);
                break;
            }
            if let Some(latest) = inspection.latest_step_index().filter(|l| *l > watched) {
                watched = latest;
                self.paused_step = None;
                progress_at = now_ms;
                self.wakeup_tick(&mut watch).await;
                continue;
            }
            match inspection {
                AgyReactiveInspection::Completed {
                    steps,
                    latest_step_index,
                } => {
                    self.paused_step = None;
                    self.last_step = self.last_step.max(latest_step_index);
                    let first = steps.first().map(|s| s.step_index - 1);
                    let live = self.live();
                    // The live stream already rendered this wakeup: settle it
                    // before the conversion would mirror its commands.
                    if live {
                        self.settle_live_wakeup();
                    }
                    resolve_agy_background_task_ids(&self.brain, &id, &mut self.bg, first);
                    let rendered: HashMap<String, Option<String>> = self
                        .bg
                        .iter()
                        .filter(|e| e.synthetic)
                        .map(|e| (e.call_id.clone(), e.task_id.clone()))
                        .collect();
                    let converted = if live {
                        // The conversion may settle tracked entries but must not
                        // add the wakeup's own commands as synthetic ones.
                        let mut tracked = self.bg.clone();
                        let converted = convert_agy_reactive_steps(&id, &steps, &mut tracked);
                        self.bg = std::mem::take(&mut self.bg)
                            .into_iter()
                            .filter_map(|e| {
                                tracked.iter().find(|t| t.call_id == e.call_id).cloned()
                            })
                            .collect();
                        converted
                    } else {
                        let converted = convert_agy_reactive_steps(&id, &steps, &mut self.bg);
                        self.advance_backend_cursor().await;
                        converted
                    };
                    for m in converted.messages {
                        // Live mode forwards only the end of a card the transcript rendered.
                        if live {
                            let AgentMessage::ToolResult { id, .. } = &m else {
                                continue;
                            };
                            let Some(task) = rendered.get(id) else {
                                continue;
                            };
                            self.note_settled_from_transcript(task.clone());
                        }
                        let m = self.show_question_card(m);
                        self.forward(m);
                    }
                    self.register_transcript_background_tasks();
                    self.retire_settled_background_tasks();
                    if let Some(u) = converted.usage {
                        let turns = steps
                            .iter()
                            .filter(|s| s.is_planner() && s.status.as_deref() == Some("DONE"))
                            .count() as f64;
                        self.s.client.send_agent_message(
                            agy_round_summary(
                                &u,
                                converted.duration_ms.map(|d| d.max(0) as u64),
                                self.current_model.as_deref(),
                                None,
                                Some(turns),
                            ),
                            None,
                        );
                    }
                    self.s.thinking(false);
                    self.ready();
                    break;
                }
                AgyReactiveInspection::TimedOut {
                    latest_step_index, ..
                } => {
                    self.paused_step = Some(latest_step_index);
                    if self.live() {
                        self.flush_live_buffers();
                    }
                    self.s.thinking(false);
                    self.ready();
                    break;
                }
                AgyReactiveInspection::ParkedOnTool { .. } => {
                    self.paused_step = None;
                    self.wakeup_running = false;
                    let replay = self.last_step;
                    let mode = self.current_wakeup_mode();
                    self.run_turn(
                        AGY_WAKEUP_CONTINUE_PROMPT.into(),
                        mode,
                        vec![],
                        true,
                        Some(replay),
                    )
                    .await;
                    break;
                }
                _ => self.wakeup_tick(&mut watch).await,
            }
        }
        // A Stop that landed while the wakeup was already settling ends with it.
        if self.wakeup_aborted {
            self.discarding_stopped = false;
        }
        self.wakeup_running = false;
    }

    fn ready(&self) {
        if self.s.queue_size() == 0 && !self.exiting {
            self.s.event(json!({"type":"ready"}));
        }
    }

    // ---- commands outside a turn ---------------------------------------------

    async fn idle_command(&mut self, c: Command) {
        match c {
            Command::Abort(done) => {
                self.handle_abort().await;
                let _ = done.send(());
            }
            Command::Steer(_, _, reply) => {
                let _ = reply.send(json!({"steered":false,"error":"No active steerable turn"}));
            }
            Command::Kill(done) => {
                self.begin_kill().await;
                self.kill_reply.push(done);
                self.finish_kill();
            }
            Command::ListSlashCommands(reply) => {
                if let Some(replies) = &mut self.startup_lists {
                    replies.push(reply);
                } else {
                    self.answer_slash_commands(vec![reply]);
                }
            }
            Command::Question(_, reply, _) => {
                let _ = reply.send(FormElicitationResponse::Cancel);
            }
        }
    }

    fn idle_update(&mut self, u: Update) {
        let Update::Message(m) = u else { return };
        if matches!(
            m,
            AgentMessage::Usage(_) | AgentMessage::TurnComplete { .. }
        ) {
            return;
        }
        if self.live() {
            if let AgentMessage::ToolCall(c) = &m {
                if c.native_name.as_deref() == Some("run_command") {
                    let agent = agent_id(&c.id).to_owned();
                    // A start while a Stop is being drained is recorded and dropped.
                    if self.discarding_stopped {
                        self.remember_stopped_call(agent.clone());
                    }
                    if self.discarding_stopped || self.stopped_calls.contains(&agent) {
                        return;
                    }
                }
            }
            if self.is_settled_duplicate(&m) {
                return;
            }
            self.track_owner_command(&m);
        }
        let m = self.show_question_card(m);
        self.forward(m);
    }

    // ---- live agy >= 1.5.10 wakeups ---------------------------------------------

    /// From agy 1.5.10 on, once a prompt installed a message handler, the
    /// live ACP stream is the only renderer of idle wakeups.
    fn live(&self) -> bool {
        self.backend.as_ref().is_some_and(|b| {
            supports_agy_live_idle_wakeups(b.agent_version().as_deref()) && b.has_message_handler()
        })
    }

    /// Emit text still buffered on the handler and forward what is queued.
    fn flush_live_buffers(&mut self) {
        if let Some(b) = &self.backend {
            b.flush_pending_message_buffers();
        }
        while let Ok(u) = self.up_rx.try_recv() {
            self.idle_update(u);
        }
    }

    fn track_owner_command(&mut self, m: &AgentMessage) {
        let (Some(id), Some(status)) = (m.tool_id(), m.status()) else {
            return;
        };
        let id = id.to_owned();
        let owner = self.owner.get_or_insert_with(WakeupOwner::default);
        if let AgentMessage::ToolCall(c) = m {
            if c.native_name.as_deref() == Some("run_command") {
                if !owner.command_call_ids.contains(&id) {
                    owner.command_call_ids.push(id.clone());
                }
                if status == "in_progress" {
                    if !owner.open_commands.contains(&id) {
                        owner.open_commands.push(id.clone());
                    }
                    owner.bg_descriptions.insert(id, background_description(c));
                    return;
                }
            }
        }
        if status != "in_progress" {
            owner.open_commands.retain(|x| x != &id);
            self.bg.retain(|e| e.call_id != id);
            self.background_task_settled(&id);
        }
    }

    /// A live wakeup ends: seal its text and close the commands it left
    /// running as background tasks. A stopped wakeup is discarded instead.
    fn settle_live_wakeup(&mut self) {
        if self.discarding_stopped {
            return self.discard_stopped_wakeup(false);
        }
        self.flush_live_buffers();
        let Some(owner) = self.owner.take() else {
            return;
        };
        if self.backend_lost || owner.open_commands.is_empty() {
            return;
        }
        let mut open = owner.open_commands;
        let order = &owner.command_call_ids;
        open.sort_by_key(|id| order.iter().position(|o| o == id).unwrap_or(usize::MAX));
        for id in &open {
            // Live agy completes a wakeup's commands by call id: no task id binding.
            if !self.bg.iter().any(|e| &e.call_id == id) {
                self.bg.push(AgyOpenBackgroundCommand {
                    call_id: id.clone(),
                    ..Default::default()
                });
            }
            self.send_background_placeholder(id);
        }
        for id in &open {
            if let Some(d) = owner.bg_descriptions.get(id) {
                self.set_bg(id, d.clone());
            }
        }
        self.emit_bg_snapshot();
    }

    /// Stop: drop what the stopped activity left open and remember its
    /// commands so a late start of one is dropped.
    fn discard_stopped_wakeup(&mut self, aborted_turn: bool) {
        self.flush_live_buffers();
        let owner = self.owner.take();
        self.discarding_stopped = false;
        if !self.live() {
            return;
        }
        let mut stopped: Vec<(Vec<String>, Vec<String>)> = Vec::new();
        if let Some(o) = owner {
            stopped.push((o.command_call_ids, o.open_commands));
        }
        if aborted_turn {
            if let Some(t) = self.turn.as_mut() {
                stopped.push((
                    t.command_call_ids.clone(),
                    std::mem::take(&mut t.open_commands),
                ));
            }
        }
        for (calls, open) in stopped {
            for id in calls {
                self.remember_stopped_call(agent_id(&id).to_owned());
                self.bg.retain(|e| e.call_id != id);
                self.background_task_settled(&id);
            }
            for id in open {
                self.remember_stopped_call(agent_id(&id).to_owned());
            }
        }
    }

    fn remember_stopped_call(&mut self, agent: String) {
        if !self.stopped_calls.contains(&agent) {
            self.stopped_calls.push_back(agent);
        }
        while self.stopped_calls.len() > 64 {
            self.stopped_calls.pop_front();
        }
    }

    fn note_settled_from_transcript(&mut self, task: Option<String>) {
        let Some(task) = task else { return };
        if self.settled_from_transcript.contains(&task) {
            return;
        }
        self.settled_from_transcript.push_back(task);
        if self.settled_from_transcript.len() > 8 {
            self.settled_from_transcript.pop_front();
        }
    }

    /// A result-only ACP update naming a task whose card the transcript
    /// already ended. Kept until evicted: a terminal update can repeat.
    fn is_settled_duplicate(&self, m: &AgentMessage) -> bool {
        let AgentMessage::ToolResult { id, .. } = m else {
            return false;
        };
        if self.native_tool_names.lock().unwrap().contains_key(id) {
            return false;
        }
        let agent = agent_id(id);
        self.settled_from_transcript
            .iter()
            .any(|task| agent == task || agent == &task[task.rfind('/').map_or(0, |i| i + 1)..])
    }

    fn send_background_placeholder(&mut self, id: &str) {
        let placeholder = AgentMessage::ToolResult {
            id: id.into(),
            output: background_command_result(),
            status: "completed".into(),
        };
        if let Some(v) = convert_agent_message(&placeholder, self.current_model.as_deref()) {
            self.s.client.send_agent_message(v, None);
        }
    }

    fn answer_slash_commands(&self, replies: Vec<oneshot::Sender<Value>>) {
        let mut commands = self.commands.subscribe();
        let live = self.alive();
        if commands.borrow().is_none() && live {
            if let Some(b) = &self.backend {
                let existing = b.available_commands(self.acp_id.as_deref());
                if !existing.is_empty() {
                    record_commands(&self.s.client, &self.commands, &existing);
                }
            }
        }
        let cwd = self.s.cwd.clone();
        let deadline = Instant::now() + Duration::from_millis(250);
        tokio::spawn(async move {
            if live && commands.borrow().is_none() {
                let _ = tokio::time::timeout_at(deadline, commands.wait_for(Option::is_some)).await;
            }
            let negotiated = commands.borrow().clone().unwrap_or_default();
            let list = super::slash_commands::list(std::path::Path::new(&cwd), &negotiated).await;
            for reply in replies {
                let _ = reply.send(list.clone());
            }
        });
    }

    async fn begin_kill(&mut self) {
        self.clear_background_tasks();
        self.stop_bridge();
        self.exiting = true;
        self.handle_abort().await;
        if let Some(b) = self.backend.clone() {
            b.disconnect().await;
        }
    }

    async fn handle_abort(&mut self) {
        let had_turn = self.turn.is_some() || self.wakeup_running;
        self.cancel_active_turn();
        self.clear_background_tasks();
        if had_turn {
            self.s.notice("Turn aborted");
        }
    }

    fn cancel_active_turn(&mut self) {
        let wakeup = self.wakeup_running && !self.wakeup_aborted;
        if wakeup {
            self.wakeup_aborted = true;
            // The stopped wakeup's text is sealed before the abort notice.
            if self.live() {
                self.flush_live_buffers();
            }
        }
        if (self.turn.is_some() || wakeup) && self.live() {
            self.discarding_stopped = true;
        }
        let alive = self.alive();
        let (backend, id) = (self.backend.clone(), self.acp_id.clone());
        if let Some(turn) = self.turn.as_mut() {
            turn.aborted = true;
            self.s.steering(false);
            if let (true, Some(b), Some(id)) = (alive, &backend, &id) {
                b.cancel_prompt(id);
                if !b.is_prompt_request_in_flight() {
                    turn.cancel_once_sent = true;
                }
                let now = Instant::now();
                if !turn.steers.is_empty() {
                    turn.steer_grace = Some(now + STEER_CANCEL_GRACE);
                }
                turn.hard_stop = Some(now + CANCEL_HARD_STOP);
            }
        } else if wakeup && alive {
            if let (Some(b), Some(id)) = (&backend, &id) {
                b.cancel_prompt(id);
            }
        }
        if let Some(p) = &self.permissions {
            p.cancel_all("User aborted");
        }
    }

    // ---- the turn --------------------------------------------------------------

    fn report_turn_error(&self, message: &str) {
        self.s.event(json!({"type":"error","message":message}));
    }

    fn acknowledge(&mut self) {
        let Some(t) = self.turn.as_mut() else { return };
        if t.acknowledged || t.local_ids.is_empty() {
            return;
        }
        t.acknowledged = true;
        self.s.client.messages_consumed(&t.local_ids, false, false);
    }

    fn restore_prompt(&mut self, text: &str) {
        if self.turn.as_ref().is_some_and(|t| t.internal) {
            return;
        }
        self.acknowledge();
        self.s.event(json!({"type":"abort-restore","text":text}));
    }

    async fn run_turn(
        &mut self,
        message: String,
        mode: Value,
        local_ids: Vec<String>,
        internal: bool,
        replay_after: Option<i64>,
    ) {
        let swarm = (!internal)
            .then(|| parse_agy_swarm_board_command(&message))
            .flatten();
        if !internal {
            if swarm.is_none() {
                apply_title_fallback(&self.s.client, &message);
            }
            self.last_turn_mode = Some(mode.clone());
            self.last_session_mode = Some(self.s.runtime());
        }
        self.s.thinking(true);
        *self.turn_mode.lock().unwrap() = mode["permissionMode"].as_str().map(str::to_owned);
        self.begin_turn(&message, &mode, local_ids, internal);
        self.turn_body(&message, &mode, swarm, internal, replay_after)
            .await;
        self.finish_turn().await;
    }

    fn begin_turn(&mut self, message: &str, mode: &Value, local_ids: Vec<String>, internal: bool) {
        let generation = GenerationClock::new();
        *self.clock.lock().unwrap() = Some(generation.clone());
        self.turn_serial += 1;
        self.turn = Some(Turn {
            serial: self.turn_serial,
            steer_config: steer_config_key(mode),
            internal,
            aborted: false,
            stop_reason: None,
            sent_at: None,
            answered_at: None,
            generation,
            open_commands: vec![],
            bg_descriptions: HashMap::new(),
            command_call_ids: vec![],
            command_arrival: vec![],
            prior_background: self.bg.iter().map(|e| e.call_id.clone()).collect(),
            turn_start_step_index: self.last_step,
            streamed_text_counts: HashMap::new(),
            num_turns: None,
            transcript_num_turns: None,
            usage: None,
            saw_activity: false,
            acknowledged: false,
            local_ids,
            steers: vec![],
            steers_taken: 0,
            main_answered: false,
            prompt_text: normalize_echo(message),
            prompt_echo: String::new(),
            prompt_echo_done: false,
            steer_wait_released: false,
            cancel_once_sent: false,
            steer_grace: None,
            hard_stop: None,
        });
    }

    async fn turn_body(
        &mut self,
        message: &str,
        mode: &Value,
        swarm: Option<super::swarm_board::AgySwarmBoardCommand>,
        internal: bool,
        replay_after: Option<i64>,
    ) {
        if let Some(cmd) = swarm {
            if self.acp_id.is_none() && !self.alive() {
                let _ = self.relaunch().await;
            }
            if self.turn.as_ref().is_some_and(|t| t.aborted) {
                self.restore_prompt(message);
                return;
            }
            self.acknowledge();
            let board = format_agy_swarm_board(&self.brain, self.acp_id.as_deref(), &cmd);
            self.forward(AgentMessage::text(board));
            return;
        }
        let mut relaunched = false;
        if !self.alive() {
            if let Err(e) = self.relaunch().await {
                if !self.exiting && self.turn.as_ref().is_some_and(|t| !t.aborted) {
                    self.report_turn_error(&format!(
                        "Failed to restart Antigravity: {}",
                        error_text(&e)
                    ));
                }
                self.restore_prompt(message);
                return;
            }
            relaunched = true;
        }
        let (Some(backend), Some(id)) = (self.backend.clone(), self.acp_id.clone()) else {
            self.restore_prompt(message);
            return;
        };
        if self.turn.as_ref().is_some_and(|t| t.aborted) {
            self.restore_prompt(message);
            return;
        }
        let applied = self.apply_turn_config(&backend, &id, mode).await;
        // TS marks the turn aborted at once; a Stop that queued during the
        // restart or the mode/model switch restores the prompt unsent.
        while let Ok(c) = self.cmd.try_recv() {
            self.turn_command(c).await;
        }
        if !applied || self.turn.as_ref().is_some_and(|t| t.aborted) {
            self.restore_prompt(message);
            return;
        }
        // Stop and agent requests are served while the images are read; a
        // Stop meanwhile restores the prompt.
        let mut build = Box::pin(self.build_prompt(&backend, message.to_owned(), mode));
        let content = loop {
            tokio::select! {
                biased;
                content = &mut build => break content,
                Some(e) = self.ev_rx.recv() => self.event(e).await,
                Some(c) = self.cmd.recv() => self.turn_command(c).await,
            }
        };
        if let Some(t) = self.turn.as_mut() {
            t.prompt_text = normalize_echo(&prompt_text_for_echo(&content));
        }
        while let Ok(c) = self.cmd.try_recv() {
            self.turn_command(c).await;
        }
        if self.turn.as_ref().is_some_and(|t| t.aborted) {
            self.restore_prompt(message);
            return;
        }
        // Live agy does not replay a preempted wakeup into this prompt: it
        // settles on its own, and this turn's window is taken right before the
        // handler swap, so a command the wakeup starts during the pre-prompt
        // drain is settled too.
        let live = self.live();
        let (mut start, mut window) = (self.last_step, self.last_step);
        if !live {
            (start, window) = self.begin_window(&id, relaunched, internal, replay_after, false);
        }
        self.s.steering(true);
        let (answered_tx, mut answered_rx) = oneshot::channel();
        let (sent_tx, mut sent_rx) = oneshot::channel();
        let (swap_ready_tx, mut swap_ready) = oneshot::channel();
        let (swap_go, swap_go_rx) = oneshot::channel();
        let mut swap_go = Some(swap_go);
        let sink = self.up_tx.clone();
        let b = backend.clone();
        let pid = id.clone();
        let swap = live.then_some((swap_ready_tx, swap_go_rx));
        let mut prompt = Box::pin(async move {
            b.prompt(&pid, content, sink, Some(sent_tx), Some(answered_tx), swap)
                .await
        });
        let mut outcome = None;
        let mut answered_open = true;
        let mut sent_open = true;
        // Until the swap, live output still belongs to the outgoing wakeup.
        let mut swapped = !live;
        loop {
            if outcome.is_some() {
                let t = self.turn.as_ref().unwrap();
                if t.steer_wait_released || t.steers.iter().all(|s| s.settled) {
                    break;
                }
            }
            let deadline = self.turn_deadline();
            tokio::select! {
                biased;
                Some(u) = self.up_rx.recv() => if swapped {
                    self.turn_update(u)
                } else {
                    self.idle_update(u)
                },
                Some(e) = self.ev_rx.recv() => self.event(e).await,
                Some(c) = self.cmd.recv() => self.turn_command(c).await,
                r = &mut swap_ready, if !swapped => {
                    swapped = true;
                    if r.is_ok() {
                        (start, window) = self.begin_window(&id, relaunched, internal, replay_after, true);
                    }
                    if let Some(go) = swap_go.take() {
                        let _ = go.send(());
                    }
                }
                r = &mut sent_rx, if sent_open => {
                    sent_open = false;
                    // agy 1.5.11+ suppresses `user_message_chunk` for the
                    // client's own `session/prompt`; waiting for an echo or
                    // first output leaves the message `Queued` while the
                    // model thinks, so a dispatched prompt counts as taken.
                    if r.is_ok() && !self.turn.as_ref().is_some_and(|t| t.aborted) {
                        self.acknowledge();
                    }
                }
                r = &mut answered_rx, if answered_open => {
                    answered_open = false;
                    if r.is_ok() {
                        if let Some(t) = self.turn.as_mut() {
                            t.main_answered = true;
                        }
                    }
                }
                o = &mut prompt, if outcome.is_none() => {
                    swapped = true;
                    while let Ok(u) = self.up_rx.try_recv() {
                        self.turn_update(u);
                    }
                    if let Some(t) = self.turn.as_mut() {
                        t.sent_at = o.sent_at;
                        t.answered_at = o.answered_at;
                        t.main_answered = true;
                    }
                    self.prompt_finished(message, o.result);
                    outcome = Some(());
                }
                _ = async { tokio::time::sleep_until(deadline.unwrap()).await }, if deadline.is_some() => {
                    self.turn_timers().await;
                }
            }
        }
        while let Ok(u) = self.up_rx.try_recv() {
            self.turn_update(u);
        }
        let (aborted, internal_turn) = {
            let t = self.turn.as_ref().unwrap();
            (t.aborted, t.internal)
        };
        if !aborted && !self.backend_lost {
            let counts = self.turn.as_ref().unwrap().streamed_text_counts.clone();
            self.last_turn_state = Some(TurnTranscriptState {
                start,
                count_from: (internal_turn && window < start).then_some(window),
                counts,
            });
            let mut t = self.turn.take();
            self.advance_cursor_from_last_turn(t.as_mut());
            self.turn = t;
            self.paused_step = None;
        }
        self.close_background_commands(window, internal);
    }

    /// ACP blocks for `text` and the images queued with it (TS
    /// `buildAgyPromptContent`), for a first delivery or a steer; notices go
    /// to the hub as they occur. The read owns its inputs, so the launcher
    /// serves the turn while it runs.
    fn build_prompt(
        &self,
        backend: &Backend,
        text: String,
        mode: &Value,
    ) -> impl Future<Output = Vec<Value>> + Send + 'static {
        let images: Vec<AgyImageAttachment> =
            serde_json::from_value(mode["imageAttachments"].clone()).unwrap_or_default();
        let (s, uploads) = (self.s.clone(), self.uploads.clone());
        let supported = backend.supports_image_prompts();
        async move {
            build_agy_prompt_content(supported, &text, &images, uploads, |notice| {
                s.notice(&notice)
            })
            .await
        }
    }

    /// The transcript boundary of a prompt turn (TS `beginWindow`). Live: run
    /// right before the handler swap, after settling the outgoing wakeup.
    fn begin_window(
        &mut self,
        id: &str,
        relaunched: bool,
        internal: bool,
        replay_after: Option<i64>,
        live: bool,
    ) -> (i64, i64) {
        if live {
            // Output the outgoing handler flushed belongs to the wakeup.
            while let Ok(u) = self.up_rx.try_recv() {
                self.idle_update(u);
            }
        }
        let pre_sync = self.last_step;
        self.sync_transcript_cursor();
        let start = self.last_step;
        let mut window = start;
        let base = replay_after.unwrap_or(pre_sync).min(pre_sync).min(start);
        // Only rows from a pending autonomous SYSTEM_MESSAGE wakeup onward can
        // be replayed into this prompt; live prompts get no replay.
        let first_wakeup = (!relaunched && (!live || internal) && base < start)
            .then(|| {
                read_agy_transcript_steps_after(&self.brain, id, base)
                    .into_iter()
                    .find(AgyTranscriptStep::is_system_message)
            })
            .flatten();
        if live {
            // A reattached wakeup is the same wakeup: its commands count as
            // this turn's, so a Stop retires them too.
            if internal {
                if let (Some(o), Some(t)) = (self.owner.as_ref(), self.turn.as_mut()) {
                    t.command_call_ids
                        .extend(o.command_call_ids.iter().cloned());
                }
            }
            if self.turn.as_ref().is_some_and(|t| t.aborted) {
                self.discard_stopped_wakeup(false);
            } else {
                self.settle_live_wakeup();
            }
        }
        if let Some(first) = first_wakeup {
            window = base.max(first.step_index - 1);
        }
        if let Some(t) = self.turn.as_mut() {
            t.turn_start_step_index = window;
            t.prior_background = self.bg.iter().map(|e| e.call_id.clone()).collect();
        }
        resolve_agy_background_task_ids(&self.brain, id, &mut self.bg, Some(window));
        for e in self.bg.iter_mut() {
            if e.task_id.is_none() && e.max_step_index.is_none() {
                e.max_step_index = Some(window);
            }
        }
        (start, window)
    }

    fn prompt_finished(&mut self, message: &str, result: Result<(), AcpError>) {
        let t = self.turn.as_ref().unwrap();
        let (cancelled, activity) = (
            t.stop_reason.as_deref() == Some("cancelled"),
            t.saw_activity || t.steers_taken > 0,
        );
        let aborted = t.aborted;
        match result {
            Ok(()) => {
                if cancelled && !activity {
                    self.restore_prompt(message);
                } else {
                    self.acknowledge();
                }
            }
            Err(e) => {
                if e.indeterminate {
                    self.backend_lost = true;
                }
                if !aborted {
                    self.report_turn_error(&format!(
                        "Antigravity prompt failed: {}",
                        error_text(&e)
                    ));
                }
                if !activity {
                    self.restore_prompt(message);
                } else {
                    self.acknowledge();
                }
            }
        }
    }

    fn turn_deadline(&self) -> Option<Instant> {
        let t = self.turn.as_ref()?;
        [
            t.cancel_once_sent
                .then(|| Instant::now() + PROMPT_SEND_POLL),
            t.steer_grace,
            t.hard_stop,
        ]
        .into_iter()
        .flatten()
        .min()
    }

    async fn turn_timers(&mut self) {
        let now = Instant::now();
        let (Some(b), Some(id)) = (self.backend.clone(), self.acp_id.clone()) else {
            return;
        };
        let Some(t) = self.turn.as_mut() else { return };
        if t.cancel_once_sent && b.is_prompt_request_in_flight() {
            t.cancel_once_sent = false;
            b.cancel_prompt(&id);
        }
        let mut retire = false;
        if t.steer_grace.is_some_and(|d| d <= now) {
            t.steer_grace = None;
            if !t.steers.iter().all(|s| s.answered) {
                retire = true;
            }
        }
        if t.hard_stop.is_some_and(|d| d <= now) {
            t.hard_stop = None;
            if !(t.main_answered && t.steers.iter().all(|s| s.answered)) {
                self.s.notice("Antigravity did not stop; restarting it.");
                retire = true;
            }
        }
        if retire {
            let keys: Vec<u64> = t.steers.iter().map(|s| s.key).collect();
            t.steer_wait_released = true;
            self.backend_lost = true;
            for k in keys {
                self.steer_indeterminate(k);
            }
            if let Some(b) = self.backend.take() {
                self.retire(b).await;
            }
        }
    }

    async fn turn_command(&mut self, c: Command) {
        match c {
            Command::Abort(done) => {
                self.handle_abort().await;
                let _ = done.send(());
            }
            Command::Steer(id, stops, reply) => self.handle_steer(id, stops, reply),
            Command::Kill(done) => {
                self.kill_reply.push(done);
                self.clear_background_tasks();
                self.exiting = true;
                self.handle_abort().await;
                if let Some(b) = self.backend.clone() {
                    b.disconnect().await;
                }
            }
            Command::ListSlashCommands(reply) => {
                self.answer_slash_commands(vec![reply]);
            }
            Command::Question(r, reply, arriving) => self.handle_question(r, reply, arriving),
        }
    }

    async fn finish_turn(&mut self) {
        let aborted = self.turn.as_ref().is_some_and(|t| t.aborted);
        if aborted {
            // The stopped activity ends here: discard its late starts before ready.
            self.discard_stopped_wakeup(true);
            self.sync_transcript_cursor();
        }
        self.question_labels.clear();
        let clean = !aborted && !self.backend_lost;
        let keys: Vec<(u64, bool)> = self
            .turn
            .as_ref()
            .map(|t| {
                t.steers
                    .iter()
                    .filter(|s| s.held)
                    .map(|s| (s.key, true))
                    .collect()
            })
            .unwrap_or_default();
        for (k, _) in keys {
            if clean {
                self.steer_accept(k);
            } else {
                self.steer_indeterminate(k);
            }
        }
        let Some(mut turn) = self.turn.take() else {
            return;
        };
        self.orphan_steers
            .extend(turn.steers.drain(..).filter(|s| !s.settled));
        *self.clock.lock().unwrap() = None;
        self.s.steering(false);
        *self.turn_mode.lock().unwrap() = None;
        if let Some(u) = &turn.usage {
            let duration = match (turn.sent_at, turn.answered_at) {
                (Some(s), Some(a)) => Some(a.saturating_sub(s)),
                _ => None,
            };
            let generation = turn
                .generation
                .generation_ms(turn.sent_at, turn.answered_at);
            self.s.client.send_agent_message(
                agy_round_summary(
                    u,
                    duration,
                    self.current_model.as_deref(),
                    generation,
                    turn.num_turns.or(turn.transcript_num_turns),
                ),
                None,
            );
        }
        self.s.thinking(false);
        if let Some(p) = &self.permissions {
            p.cancel_all("Prompt finished");
        }
        self.ready();
        if self.exiting {
            self.finish_kill();
        }
    }

    // ---- agent output ----------------------------------------------------------

    fn turn_update(&mut self, u: Update) {
        match u {
            Update::Echo(text) => self.handle_user_echo(&text),
            Update::Message(m) => self.handle_turn_message(m),
        }
    }

    fn handle_turn_message(&mut self, m: AgentMessage) {
        let Some(turn) = self.turn.as_mut() else {
            return self.idle_update(Update::Message(m));
        };
        match m {
            AgentMessage::Usage(u) => {
                turn.usage = Some(add_agy_usage(turn.usage.take(), u));
            }
            AgentMessage::TurnComplete {
                stop_reason,
                num_turns,
            } => {
                turn.stop_reason = Some(stop_reason);
                if let Some(n) = num_turns.filter(|n| n.is_finite() && *n > 0.0) {
                    turn.num_turns = Some(n);
                }
            }
            m => {
                let aborted = turn.aborted;
                if self.live() {
                    if let AgentMessage::ToolCall(c) = &m {
                        if c.native_name.as_deref() == Some("run_command") {
                            let agent = agent_id(&c.id).to_owned();
                            // A start while the aborted turn drains is recorded and dropped.
                            if aborted {
                                self.remember_stopped_call(agent.clone());
                            }
                            if aborted || self.stopped_calls.contains(&agent) {
                                return;
                            }
                        }
                    }
                }
                // A result naming a task the transcript already settled is a duplicate.
                if self.is_settled_duplicate(&m) {
                    return;
                }
                let turn = self.turn.as_mut().unwrap();
                turn.saw_activity = true;
                self.acknowledge();
                let (m, suppress) = self.reconcile_synthetic(m);
                let turn = self.turn.as_mut().unwrap();
                turn.generation.observe(&m);
                if let AgentMessage::Text { text, live, .. } = &m {
                    let t = text.trim();
                    if !*live && !t.is_empty() {
                        *turn.streamed_text_counts.entry(t.to_owned()).or_default() += 1;
                    }
                }
                self.track_open_command(&m, !suppress);
                if !suppress {
                    let m = self.show_question_card(m);
                    self.forward(m);
                }
            }
        }
    }

    fn reconcile_synthetic(&mut self, m: AgentMessage) -> (AgentMessage, bool) {
        let alias = m.tool_id().and_then(|id| self.aliases.get(id).cloned());
        if let Some(synthetic) = alias {
            return match m {
                AgentMessage::ToolCall(mut c) => {
                    c.id = synthetic;
                    (AgentMessage::ToolCall(c), true)
                }
                AgentMessage::ToolResult { id, output, status } => {
                    self.aliases.remove(&id);
                    (
                        AgentMessage::ToolResult {
                            id: synthetic,
                            output,
                            status,
                        },
                        false,
                    )
                }
                m => (m, false),
            };
        }
        let Some(sid) = self.acp_id.clone() else {
            return (m, false);
        };
        let turn = self.turn.as_mut().unwrap();
        match m {
            AgentMessage::ToolCall(mut c)
                if c.native_name.as_deref() == Some("run_command")
                    && c.status != "pending"
                    && !turn.command_call_ids.contains(&c.id)
                    && !turn.prior_background.contains(&c.id) =>
            {
                if !turn.command_arrival.contains(&c.id) {
                    turn.command_arrival.push(c.id.clone());
                }
                let lookup = AgyLiveBackgroundCompletionLookup {
                    live_call_id: Some(c.id.clone()),
                    native_args: c.native_args.as_ref().and_then(|a| a.as_object().cloned()),
                    call_status: Some(c.status.clone()),
                    ..Default::default()
                };
                let start = turn.turn_start_step_index;
                if let AgySyntheticCommandMatch::Matched { entry, .. } =
                    inspect_synthetic_background_command_match(
                        &self.brain,
                        &sid,
                        &mut self.bg,
                        start,
                        &lookup,
                    )
                {
                    let turn = self.turn.as_mut().unwrap();
                    turn.command_arrival.retain(|i| i != &c.id);
                    self.aliases.insert(c.id.clone(), entry.call_id.clone());
                    c.id = entry.call_id;
                    return (AgentMessage::ToolCall(c), true);
                }
                (AgentMessage::ToolCall(c), false)
            }
            AgentMessage::ToolResult { id, output, status }
                if !self.native_tool_names.lock().unwrap().contains_key(&id) =>
            {
                let lookup = AgyLiveBackgroundCompletionLookup {
                    live_call_id: Some(id.clone()),
                    result_output: Some(output.clone()),
                    result_status: Some(status.clone()),
                    ..Default::default()
                };
                let start = turn.turn_start_step_index;
                if let AgySyntheticCommandMatch::Matched { entry, .. } =
                    inspect_synthetic_background_command_match(
                        &self.brain,
                        &sid,
                        &mut self.bg,
                        start,
                        &lookup,
                    )
                {
                    self.native_tool_names
                        .lock()
                        .unwrap()
                        .insert(entry.call_id.clone(), "run_command".into());
                    return (
                        AgentMessage::ToolResult {
                            id: entry.call_id,
                            output,
                            status,
                        },
                        false,
                    );
                }
                (AgentMessage::ToolResult { id, output, status }, false)
            }
            m => (m, false),
        }
    }

    fn track_open_command(&mut self, m: &AgentMessage, record: bool) {
        let (Some(id), Some(status)) = (m.tool_id(), m.status()) else {
            return;
        };
        let id = id.to_owned();
        let in_bg = self.bg.iter().any(|e| e.call_id == id);
        let Some(turn) = self.turn.as_mut() else {
            return;
        };
        let prior = turn.prior_background.contains(&id) || in_bg;
        if prior {
            turn.prior_background.insert(id.clone());
        }
        if let AgentMessage::ToolCall(c) = m {
            if record && !prior && c.native_name.as_deref() == Some("run_command") {
                if !turn.command_arrival.contains(&id) {
                    turn.command_arrival.push(id.clone());
                }
                if !turn.command_call_ids.contains(&id) {
                    turn.command_call_ids.push(id.clone());
                    let order = turn.command_arrival.clone();
                    turn.command_call_ids
                        .sort_by_key(|x| order.iter().position(|o| o == x));
                }
            }
            if c.native_name.as_deref() == Some("run_command") && status == "in_progress" {
                if !turn.open_commands.contains(&id) {
                    turn.open_commands.push(id.clone());
                }
                turn.bg_descriptions.insert(id, background_description(c));
                return;
            }
        }
        if status != "in_progress" {
            turn.open_commands.retain(|x| x != &id);
            self.bg.retain(|e| e.call_id != id);
            self.background_task_settled(&id);
        }
    }

    fn close_background_commands(&mut self, window: i64, internal: bool) {
        let live = self.live();
        let Some(turn) = self.turn.as_mut() else {
            return;
        };
        if turn.aborted || self.backend_lost || turn.stop_reason.as_deref() != Some("end_turn") {
            return;
        }
        let mut open = turn.open_commands.clone();
        let order = turn.command_call_ids.clone();
        open.sort_by_key(|id| order.iter().position(|o| o == id).unwrap_or(usize::MAX));
        // Live agy completes a wakeup's commands by call id, so only a prompt
        // turn's own commands are matched to task ids, and only to rows after
        // its USER_INPUT (not yet flushed: left unmatched).
        let mut bind_from = (!(live && internal)).then_some(window);
        let mut steps = match (&self.acp_id, open.is_empty(), bind_from) {
            (Some(sid), false, Some(_)) => {
                read_agy_transcript_steps_after(&self.brain, sid, window)
            }
            _ => vec![],
        };
        if live && bind_from.is_some() {
            match steps
                .iter()
                .position(|s| s.is("USER_EXPLICIT", "USER_INPUT"))
            {
                Some(own) => {
                    steps.drain(..own);
                    bind_from = Some(steps[0].step_index);
                }
                None => {
                    steps.clear();
                    bind_from = None;
                }
            }
        }
        let task_ids = extract_agy_background_task_ids(&steps);
        let descriptions = turn.bg_descriptions.clone();
        turn.open_commands.clear();
        for (idx, id) in open.iter().enumerate() {
            let ordinal = order.iter().position(|o| o == id).unwrap_or(idx);
            let task = task_ids.get(ordinal).cloned().flatten();
            match self.bg.iter_mut().find(|e| &e.call_id == id) {
                None => self.bg.push(match bind_from {
                    None => AgyOpenBackgroundCommand {
                        call_id: id.clone(),
                        ..Default::default()
                    },
                    Some(from) => AgyOpenBackgroundCommand {
                        call_id: id.clone(),
                        after_step_index: Some(from),
                        ordinal_in_turn: Some(ordinal),
                        task_id: task,
                        ..Default::default()
                    },
                }),
                Some(e) => {
                    if e.task_id.is_none() {
                        e.task_id = task;
                    }
                }
            }
            self.send_background_placeholder(id);
        }
        for id in &open {
            if let Some(d) = descriptions.get(id) {
                self.set_bg(id, d.clone());
            }
        }
        if !open.is_empty() {
            self.emit_bg_snapshot();
        }
    }

    fn set_bg(&mut self, id: &str, d: String) {
        if let Some(e) = self.active_bg.iter_mut().find(|(i, _)| i == id) {
            e.1 = d;
        } else {
            self.active_bg.push((id.into(), d));
        }
    }
    fn emit_bg_snapshot(&mut self) {
        let ids: Vec<String> = self.active_bg.iter().map(|(i, _)| i.clone()).collect();
        if ids == self.last_bg {
            return;
        }
        self.last_bg = ids;
        let tasks: Vec<Value> = self
            .active_bg
            .iter()
            .map(|(id, d)| json!({"task_id":id,"task_type":"local_bash","description":d}))
            .collect();
        self.s.client.send_claude_session_message(&json!({
            "type":"system","uuid":uuid::Uuid::new_v4().to_string(),
            "subtype":"background_tasks_changed","tasks":tasks
        }));
    }
    fn background_task_settled(&mut self, id: &str) {
        let before = self.active_bg.len();
        self.active_bg.retain(|(i, _)| i != id);
        if self.active_bg.len() != before {
            self.emit_bg_snapshot();
        }
    }
    fn retire_settled_background_tasks(&mut self) {
        let before = self.active_bg.len();
        let bg = &self.bg;
        self.active_bg
            .retain(|(i, _)| bg.iter().any(|e| &e.call_id == i));
        if self.active_bg.len() != before {
            self.emit_bg_snapshot();
        }
    }
    fn register_transcript_background_tasks(&mut self) {
        let mut changed = false;
        for e in self.bg.clone() {
            if self.active_bg.iter().any(|(i, _)| i == &e.call_id) {
                continue;
            }
            let d = e
                .command_line
                .clone()
                .filter(|c| !c.trim().is_empty())
                .unwrap_or_else(|| e.call_id.clone());
            self.active_bg.push((e.call_id.clone(), d));
            changed = true;
        }
        if changed {
            self.emit_bg_snapshot();
        }
    }
    fn clear_background_tasks(&mut self) {
        if self.active_bg.is_empty() && self.last_bg.is_empty() {
            return;
        }
        self.active_bg.clear();
        self.emit_bg_snapshot();
    }

    fn show_question_card(&mut self, m: AgentMessage) -> AgentMessage {
        let AgentMessage::ToolCall(mut c) = m else {
            return m;
        };
        if !mentions_ask_question(&c.name) {
            return AgentMessage::ToolCall(c);
        }
        let Some(input) = question_card_input_from_tool_call(&c.input) else {
            return AgentMessage::ToolCall(c);
        };
        self.question_labels
            .insert(c.id.clone(), shown_labels(&input));
        c.name = QUESTION_TOOL_NAME.into();
        c.input = input;
        AgentMessage::ToolCall(c)
    }

    fn canonical(&mut self, m: AgentMessage) -> AgentMessage {
        match m {
            AgentMessage::ToolCall(c) => {
                if let Some(n) = &c.native_name {
                    self.native_tool_names
                        .lock()
                        .unwrap()
                        .insert(c.id.clone(), n.clone());
                }
                AgentMessage::ToolCall(map_agy_tool_call(&c))
            }
            m @ AgentMessage::ToolResult { .. } => {
                let id = m.tool_id().unwrap_or("").to_owned();
                let mut names = self.native_tool_names.lock().unwrap();
                let native = names.get(&id).cloned();
                if !self.bg.iter().any(|e| e.call_id == id) {
                    names.remove(&id);
                }
                drop(names);
                map_agy_tool_result(&m, native.as_deref())
            }
            m => m,
        }
    }

    fn forward(&mut self, m: AgentMessage) {
        let m = self.canonical(m);
        if let Some(v) = convert_agent_message(&m, self.current_model.as_deref()) {
            self.s.client.send_agent_message(v, None);
        }
    }

    // ---- questions ---------------------------------------------------------------

    fn handle_question(
        &mut self,
        request: FormElicitationRequest,
        reply: oneshot::Sender<FormElicitationResponse>,
        arriving: Option<ArrivingQuestion>,
    ) {
        let form = parse_agy_question_form(&request);
        let (Some(form), Some(perms)) = (form, self.permissions.clone()) else {
            let _ = reply.send(FormElicitationResponse::Cancel);
            return;
        };
        if self.turn.as_ref().is_none_or(|t| t.aborted) || self.exiting {
            let _ = reply.send(FormElicitationResponse::Cancel);
            return;
        }
        let preferred = request.request_id.clone().or(form.tool_call_id.clone());
        let id = match preferred {
            Some(p) if !perms.is_used(&p) => p,
            _ => format!("agy-question-{}", uuid::Uuid::new_v4()),
        };
        let shown = form
            .tool_call_id
            .as_ref()
            .and_then(|t| self.question_labels.get(t).cloned());
        let (input, call) = (
            question_card_input(&form.questions),
            form.tool_call_id.clone(),
        );
        let mut asked = Box::pin(async move {
            perms
                .ask_user(&id, QUESTION_TOOL_NAME, input, call.as_deref())
                .await
        });
        // The first poll hands the question to the permission handler, which
        // reports it pending from then on.
        let answered = asked.as_mut().now_or_never();
        drop(arriving);
        tokio::spawn(async move {
            let answer = match answered {
                Some(answer) => answer,
                None => asked.await,
            };
            let response = match answer.decision.as_str() {
                "abort" => FormElicitationResponse::Cancel,
                "denied" => FormElicitationResponse::Decline,
                _ => {
                    let content: Map<String, Value> = agy_question_content(
                        &form.questions,
                        answer.answers.as_ref(),
                        shown.as_deref(),
                    );
                    if content.is_empty() {
                        FormElicitationResponse::Decline
                    } else {
                        FormElicitationResponse::Accept(content)
                    }
                }
            };
            let _ = reply.send(response);
        });
    }

    // ---- steer ---------------------------------------------------------------------

    fn find_steer(&mut self, key: u64) -> Option<(&mut SteerEntry, bool)> {
        if let Some(t) = self.turn.as_mut() {
            if let Some(e) = t.steers.iter_mut().find(|s| s.key == key) {
                return Some((e, true));
            }
        }
        self.orphan_steers
            .iter_mut()
            .find(|s| s.key == key)
            .map(|e| (e, false))
    }

    fn steer_accept(&mut self, key: u64) {
        let s = self.s.clone();
        let Some((e, _)) = self.find_steer(key) else {
            return;
        };
        if e.resolved {
            return;
        }
        e.resolved = true;
        s.queue.lock().unwrap().commit(&e.reservation);
        s.client
            .messages_consumed(std::slice::from_ref(&e.id), false, true);
    }

    fn steer_indeterminate(&mut self, key: u64) {
        let s = self.s.clone();
        let Some((e, _)) = self.find_steer(key) else {
            return;
        };
        if e.resolved {
            return;
        }
        e.resolved = true;
        if s.queue.lock().unwrap().mark_indeterminate(&e.reservation) {
            s.client.steer_indeterminate(std::slice::from_ref(&e.id));
        }
    }

    async fn steer_restore(&mut self, key: u64) {
        let s = self.s.clone();
        let (r, id, counted) = {
            let Some((e, _)) = self.find_steer(key) else {
                return;
            };
            if e.resolved {
                return;
            }
            e.resolved = true;
            let counted = std::mem::replace(&mut e.counted, false);
            (e.reservation.clone(), e.id.clone(), counted)
        };
        if counted {
            if let Some(t) = self.turn.as_mut() {
                t.steers_taken -= 1;
            }
        }
        restore_reservation(&s, &r, &id).await;
    }

    fn handle_user_echo(&mut self, text: &str) {
        if self.turn.is_none() {
            return;
        }
        self.acknowledge();
        let turn = self.turn.as_mut().unwrap();
        if !turn.prompt_echo_done {
            let echoed = normalize_echo(&format!("{} {text}", turn.prompt_echo));
            if !echoed.is_empty() && turn.prompt_text.starts_with(&echoed) {
                turn.prompt_echo_done = echoed == turn.prompt_text;
                turn.prompt_echo = echoed;
                return;
            }
        }
        let mut keys = Vec::new();
        let mut pending: Vec<(&str, &mut String)> = Vec::new();
        for SteerEntry {
            key,
            text: steer_text,
            echo,
            ..
        } in turn.steers.iter_mut().filter(|e| !e.echoed && !e.resolved)
        {
            keys.push(*key);
            pending.push((steer_text.as_str(), echo));
        }
        let settled: Vec<u64> = settle_steer_echoes(&mut pending, text)
            .into_iter()
            .map(|i| keys[i])
            .collect();
        for key in settled {
            if let Some(e) = self
                .turn
                .as_mut()
                .and_then(|t| t.steers.iter_mut().find(|e| e.key == key))
            {
                e.echoed = true;
            }
            self.steer_accept(key);
        }
    }

    fn decision_pending(&self) -> bool {
        self.s.questions_arriving()
            || self
                .permissions
                .as_ref()
                .is_some_and(|p| p.has_pending_requests())
    }

    /// TS `handleSteer` up to the hub's answer: the checks and the
    /// reservation happen at once. `stops` is the Stop count when the request
    /// arrived.
    fn handle_steer(&mut self, id: String, stops: u64, reply: oneshot::Sender<Value>) {
        let (reservation, turn, backend, acp) = match self.reserve_steer(&id) {
            Ok(reserved) => reserved,
            Err(error) => {
                let _ = reply.send(steer_error(error));
                return;
            }
        };
        let prep = SteerPrep {
            id,
            reservation,
            reply,
            stops,
            turn,
            backend,
            acp,
        };
        let (s, tx) = (self.s.clone(), self.ev_tx.clone());
        tokio::spawn(async move {
            let ids = std::slice::from_ref(&prep.id);
            let acked = s.client.steer_state(ids, "dispatching").await;
            let _ = tx.send(Event::PrepAcked(prep, acked));
        });
    }

    fn reserve_steer(
        &self,
        id: &str,
    ) -> Result<(Reservation<Value>, u64, Backend, String), &'static str> {
        if id.is_empty() {
            return Err("Missing localId");
        }
        let (Some(backend), Some(acp)) = (self.backend.clone(), self.acp_id.clone()) else {
            return Err(NO_STEERABLE_TURN);
        };
        let Some(turn) = self.turn.as_ref().filter(|t| !t.aborted && !self.exiting) else {
            return Err(NO_STEERABLE_TURN);
        };
        if self.decision_pending() {
            return Err(DECISION_PENDING);
        }
        let mut q = self.s.queue.lock().unwrap();
        let Some(r) = q.take_by_local_id(id) else {
            return Err("Message not in queue");
        };
        if r.item().isolated {
            q.restore(&r);
            return Err("Control commands cannot be steered");
        }
        if steer_config_key(&r.item().mode) != turn.steer_config {
            q.restore(&r);
            return Err("Queued message mode differs from the active turn");
        }
        if !q.begin_dispatch(&r) {
            return Err("Steer cancelled");
        }
        Ok((r, turn.serial, backend, acp))
    }

    /// Why a prepared steer can no longer go into its turn: TS re-checks
    /// `this.turn !== turn || this.backend !== backend || turn.aborted`, then
    /// open requests, after each wait. A Stop counts from its arrival, before
    /// the launcher takes it.
    fn steer_blocked(&self, prep: &SteerPrep) -> Option<&'static str> {
        let same_turn = self
            .turn
            .as_ref()
            .is_some_and(|t| t.serial == prep.turn && !t.aborted);
        let same_agy = self.backend.as_ref().is_some_and(|b| b.same(&prep.backend));
        if !same_turn || !same_agy || self.s.stops() != prep.stops {
            return Some(TURN_CHANGED);
        }
        self.decision_pending().then_some(DECISION_PENDING)
    }

    /// Puts a reserved steer back in the queue, then answers (TS
    /// `restoreQueued`), without holding the launcher.
    fn restore_steer(&self, prep: SteerPrep, error: &'static str) {
        let s = self.s.clone();
        tokio::spawn(async move {
            restore_reservation(&s, &prep.reservation, &prep.id).await;
            prep.answer(error);
        });
    }

    /// TS `handleSteer` once the hub answered: the turn is re-checked before
    /// the images are read.
    async fn steer_acked(&mut self, prep: SteerPrep, acked: bool) {
        let ids = std::slice::from_ref(&prep.id);
        if !acked {
            if self
                .s
                .queue
                .lock()
                .unwrap()
                .mark_indeterminate(&prep.reservation)
            {
                self.s.client.steer_indeterminate(ids);
            }
            return prep.answer("Steer state is indeterminate");
        }
        if !self
            .s
            .queue
            .lock()
            .unwrap()
            .is_dispatching(&prep.reservation)
        {
            self.s.client.steer_indeterminate(ids);
            return prep.answer("Steer cancelled");
        }
        if let Some(error) = self.steer_blocked(&prep) {
            return self.restore_steer(prep, error);
        }
        let item = prep.reservation.item();
        let mut build =
            Box::pin(self.build_prompt(&prep.backend, item.message.clone(), &item.mode));
        // A steer without images goes out at once, as in TS.
        if let Some(content) = build.as_mut().now_or_never() {
            return self.steer_built(prep, content).await;
        }
        let tx = self.ev_tx.clone();
        tokio::spawn(async move {
            let content = build.await;
            let _ = tx.send(Event::PrepBuilt(prep, content));
        });
    }

    /// TS `handleSteer` once the images are read: the turn is re-checked,
    /// then the steer goes to agy.
    async fn steer_built(&mut self, prep: SteerPrep, content: Vec<Value>) {
        if let Some(error) = self.steer_blocked(&prep) {
            return self.restore_steer(prep, error);
        }
        let echo_text = normalize_echo(&prompt_text_for_echo(&content));
        let steer = match prep.backend.begin_soft_steer(&prep.acp, content) {
            Ok(s) => s,
            Err(e) if e.indeterminate => {
                if self
                    .s
                    .queue
                    .lock()
                    .unwrap()
                    .mark_indeterminate(&prep.reservation)
                {
                    self.s
                        .client
                        .steer_indeterminate(std::slice::from_ref(&prep.id));
                }
                return prep.answer("Steer outcome is being reconciled");
            }
            Err(_) => return self.restore_steer(prep, "Failed to steer into the active turn"),
        };
        let SteerPrep {
            id,
            reservation,
            reply,
            ..
        } = prep;
        self.steer_key += 1;
        let key = self.steer_key;
        let turn = self.turn.as_mut().unwrap();
        turn.steers_taken += 1;
        turn.steers.push(SteerEntry {
            key,
            id,
            reservation,
            text: echo_text,
            echo: String::new(),
            echoed: false,
            resolved: false,
            counted: true,
            answered: false,
            settled: false,
            held: false,
        });
        let (answered, completed) = (steer.answered, steer.completed);
        let dispatched = steer.dispatched.await;
        let tx = self.ev_tx.clone();
        tokio::spawn(async move {
            let _ = answered.await;
            let _ = tx.send(Event::SteerAnswered(key));
            let r = completed
                .await
                .unwrap_or_else(|_| Err(AcpError::closed("ACP transport closed")));
            let _ = tx.send(Event::SteerCompleted(key, r));
        });
        let v = match dispatched {
            Ok(()) => json!({"steered":true}),
            Err(e) if e.indeterminate => {
                self.steer_indeterminate(key);
                steer_error("Steer outcome is being reconciled")
            }
            Err(_) => {
                self.steer_restore(key).await;
                steer_error("Failed to steer into the active turn")
            }
        };
        let _ = reply.send(v);
    }

    async fn event(&mut self, e: Event) {
        match e {
            Event::PrepAcked(prep, acked) => self.steer_acked(prep, acked).await,
            Event::PrepBuilt(prep, content) => self.steer_built(prep, content).await,
            Event::SteerAnswered(key) => {
                let in_turn = match self.find_steer(key) {
                    Some((e, in_turn)) => {
                        e.answered = true;
                        in_turn
                    }
                    None => return,
                };
                if in_turn {
                    if let Some(t) = self.turn.as_mut() {
                        t.answered_at = Some(now());
                    }
                }
            }
            Event::SteerCompleted(key, result) => {
                let Some((e, in_turn)) = self.find_steer(key) else {
                    return;
                };
                e.settled = true;
                e.answered = true;
                match result {
                    Ok((stop, usage)) => {
                        if let (Some(u), true) = (usage, in_turn) {
                            let t = self.turn.as_mut().unwrap();
                            t.usage = Some(add_agy_usage(t.usage.take(), u));
                        }
                        if stop.as_deref() == Some("cancelled") {
                            self.steer_indeterminate(key);
                        } else if in_turn {
                            if let Some((e, _)) = self.find_steer(key) {
                                e.held = true;
                            }
                        } else {
                            self.steer_accept(key);
                        }
                    }
                    Err(err) if err.indeterminate => {
                        if in_turn {
                            self.backend_lost = true;
                        }
                        self.steer_indeterminate(key);
                    }
                    Err(_) => self.steer_restore(key).await,
                }
                self.orphan_steers.retain(|s| !(s.settled && s.resolved));
            }
        }
    }
}

async fn restore_reservation(s: &Session, r: &Reservation<Value>, id: &str) {
    let ids = [id.to_owned()];
    let ambiguous = s.queue.lock().unwrap().is_ambiguous(r);
    if !ambiguous && !s.client.steer_state(&ids, "queued").await {
        if s.queue.lock().unwrap().mark_indeterminate(r) {
            s.client.steer_indeterminate(&ids);
        }
        return;
    }
    let mut q = s.queue.lock().unwrap();
    if q.is_dispatching(r) && q.restore(r) {
        s.changed.notify_one();
    } else {
        s.client.steer_indeterminate(&ids);
    }
}

fn record_commands(
    client: &SessionClient,
    store: &watch::Sender<Option<Vec<AvailableCommand>>>,
    list: &[AvailableCommand],
) {
    store.send_replace(Some(list.to_vec()));
    let names: Vec<String> = list.iter().map(|c| c.name.clone()).collect();
    client.metadata.update(move |m| {
        let mut m = m.clone();
        m["slashCommands"] = json!(names);
        m
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{engine::general_purpose::STANDARD, Engine};
    use hapi_wrapper_core::queue::Placement;

    #[test]
    fn round_summary_shape() {
        let u = Usage {
            input_tokens: 10.0,
            output_tokens: 5.0,
            thought_tokens: Some(2.0),
            total_tokens: Some(17.0),
            ..Default::default()
        };
        assert_eq!(
            agy_round_summary(&u, Some(1500), Some("m"), Some(1000.4), Some(2.0)),
            json!({"type":"round-summary","summary":{"provider":"agy","model":"m","agy_usage":{"input_tokens":10,"output_tokens":5,"thinking_tokens":2,"total_tokens":17},"duration_ms":1500,"num_turns":2,"generation_ms":1000,"generation_output_tokens":7}})
        );
        assert_eq!(
            agy_round_summary(&Usage::default(), None, None, Some(5.0), None),
            json!({"type":"round-summary","summary":{"provider":"agy","agy_usage":{"input_tokens":0,"output_tokens":0}}})
        );
    }

    #[test]
    fn image_batching_and_steer_keys() {
        let settings = json!({"permissionMode":"request-review","model":"m","effort":null});
        let attachment = |path: &str, mime: &str| {
            let name = path.rsplit('/').next().unwrap();
            json!({"id":name,"filename":name,"size":1,"path":path,"mimeType":mime})
        };
        let png = attachment("/u/a.png", "image/png");
        let jpg = attachment("/u/b.jpg", "image/jpg");
        let pdf = attachment("/u/c.pdf", "application/pdf");
        let text = queued_mode(settings.clone(), &Value::Null);
        let docs = queued_mode(settings.clone(), &json!([pdf]));
        let a = queued_mode(settings.clone(), &json!([pdf, png]));
        let ab = queued_mode(settings.clone(), &json!([png, jpg]));
        let ba = queued_mode(settings.clone(), &json!([jpg, png]));
        assert_eq!(text, settings);
        assert_eq!(docs, settings);
        assert_eq!(
            a["imageAttachments"],
            json!([{"path":"/u/a.png","mimeType":"image/png","filename":"a.png"}])
        );
        assert_eq!(
            ab["imageAttachments"],
            json!([
                {"path":"/u/a.png","mimeType":"image/png","filename":"a.png"},
                {"path":"/u/b.jpg","mimeType":"image/jpg","filename":"b.jpg"}
            ])
        );

        // The batch key adds the ordered images; without images it is unchanged.
        assert_eq!(
            mode_key(&text),
            r#"{"permissionMode":"request-review","model":"m","effort":null}"#
        );
        assert_eq!(mode_key(&docs), mode_key(&text));
        let mut empty = settings.clone();
        empty["imageAttachments"] = json!([]);
        assert_eq!(mode_key(&empty), mode_key(&text));
        for (x, y) in [(&a, &text), (&ab, &a), (&ab, &ba)] {
            assert_ne!(mode_key(x), mode_key(y));
        }
        let mut renamed = a.clone();
        renamed["imageAttachments"][0]["filename"] = json!("other.png");
        assert_ne!(mode_key(&renamed), mode_key(&a));

        // The steer key is the settings alone: an image steer fits a text
        // turn and a text steer an image turn, other settings never do.
        for mode in [&docs, &a, &ab, &ba, &empty] {
            assert_eq!(steer_config_key(mode), steer_config_key(&text));
        }
        for (key, value) in [
            ("permissionMode", json!("plan")),
            ("model", json!("other")),
            ("effort", json!("high")),
        ] {
            let mut changed = a.clone();
            changed[key] = value;
            assert_ne!(steer_config_key(&changed), steer_config_key(&text), "{key}");
        }

        // Batches only join equal keys, in queue order.
        let mut q = MessageQueue2::new(mode_key);
        for (id, mode) in [
            ("t1", &text),
            ("t2", &docs),
            ("a1", &a),
            ("a2", &a),
            ("ab", &ab),
            ("ba", &ba),
            ("t3", &text),
        ] {
            q.enqueue(
                Placement::Push,
                id.into(),
                mode.clone(),
                Some(id.into()),
                None,
            )
            .unwrap();
        }
        let mut batches = Vec::new();
        while let Some(batch) = q.collect(false).unwrap() {
            assert_eq!(batch.mode, batch.items[0].mode);
            batches.push(batch.message);
        }
        assert_eq!(batches, ["t1\nt2", "a1\na2", "ab", "ba", "t3"]);
    }

    #[test]
    fn steer_echoes_settle_like_typescript() {
        let token = |data: &str| image_echo_token("image/png", data);
        let image = |data: &str| json!({"type":"image","data":data,"mimeType":"image/png"});
        let text = |t: &str| json!({"type":"text","text":t});
        assert_eq!(
            prompt_text_for_echo(&[text(" \n"), image("AAAA")]),
            token("AAAA")
        );
        assert_eq!(
            prompt_text_for_echo(&[text("look"), image("AAAA"), image("BBBB")]),
            format!("look {} {}", token("AAAA"), token("BBBB"))
        );

        /// The launcher's pending steers: settled ones leave, as TS drops
        /// them from `unechoedSteers`.
        struct Steers {
            texts: Vec<String>,
            echoes: Vec<String>,
            open: Vec<usize>,
        }
        impl Steers {
            fn new(prompts: &[Vec<Value>]) -> Self {
                let texts: Vec<String> = prompts
                    .iter()
                    .map(|p| normalize_echo(&prompt_text_for_echo(p)))
                    .collect();
                Self {
                    echoes: vec![String::new(); texts.len()],
                    open: (0..texts.len()).collect(),
                    texts,
                }
            }
            fn echo(&mut self, chunk: &str) -> Vec<usize> {
                let open = self.open.clone();
                let mut pending: Vec<(&str, &mut String)> = self
                    .texts
                    .iter()
                    .zip(self.echoes.iter_mut())
                    .enumerate()
                    .filter(|(i, _)| open.contains(i))
                    .map(|(_, (t, e))| (t.as_str(), e))
                    .collect();
                let settled: Vec<usize> = settle_steer_echoes(&mut pending, chunk)
                    .into_iter()
                    .map(|k| open[k])
                    .collect();
                self.open.retain(|i| !settled.contains(i));
                settled
            }
        }

        // TS: "distinguishes two identically captioned image steers that
        // differ only in the middle of the payload and does not prematurely
        // consume a text-only steer with the same caption".
        let payload = |middle: &str| {
            let mut bytes = vec![0x41; 96];
            bytes.extend_from_slice(middle.as_bytes());
            bytes.extend([0x5a; 96]);
            STANDARD.encode(bytes)
        };
        let one = payload("MIDDLE_PAYLOAD_ONE_1111");
        let two = payload("MIDDLE_PAYLOAD_TWO_2222");
        let caption = format!("{} same caption", "x".repeat(64 * 1024 - 12));
        let mut steers = Steers::new(&[
            vec![text("caption")],
            vec![text(&caption), image(&one)],
            vec![text(&caption), image(&two)],
        ]);
        assert_eq!(steers.echo(&caption), Vec::<usize>::new());
        assert_eq!(steers.echo(&token(&two)), [2]);
        assert_eq!(steers.open, [0, 1]);

        // TS: "does not misattribute a coalesced image caption suffix to a
        // shorter text steer".
        let chart = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
        let mut steers = Steers::new(&[
            vec![text("ok")],
            vec![text("show chart")],
            vec![text("please show chart"), image(chart)],
        ]);
        assert_eq!(steers.echo("ok\nplease show chart"), [0]);
        assert_eq!(steers.echo(&token(chart)), [2]);
        assert_eq!(steers.open, [1]);

        // An image-only steer settles on its token alone.
        let mut steers = Steers::new(&[vec![image("AAAA")]]);
        assert_eq!(steers.echo(&token("AAAA")), [0]);

        // Equal lengths settle in steer order (TS stable sort).
        let mut steers = Steers::new(&[vec![text("xyz")], vec![text("abc")]]);
        assert_eq!(steers.echo("abc xyz"), [0, 1]);

        // A text longer than the echo buffer still settles, split or whole.
        let long = "y".repeat(ECHO_BUFFER_LIMIT + 10);
        let mut steers = Steers::new(&[vec![text(&long)]]);
        assert_eq!(steers.echo(&long), [0]);
        let spaced = format!("{} {}", "y".repeat(ECHO_BUFFER_LIMIT), "z".repeat(10));
        let mut steers = Steers::new(&[vec![text(&spaced)]]);
        assert_eq!(
            steers.echo(&"y".repeat(ECHO_BUFFER_LIMIT)),
            Vec::<usize>::new()
        );
        assert_eq!(steers.echo(&"z".repeat(10)), [0]);
        assert_eq!(utf16_tail("a\u{1F600}b", 3), "\u{1F600}b");
        assert_eq!(utf16_tail("a\u{1F600}b", 2), "b");
        assert_eq!(utf16_tail("ab", 5), "ab");
    }

    #[test]
    fn echo_and_question_helpers() {
        assert_eq!(normalize_echo("  a\n b\t c "), "a b c");
        assert!(mentions_ask_question("Run ask_question"));
        assert!(!mentions_ask_question("ask_questions"));
        let r = PermissionRequest {
            id: "1".into(),
            session_id: "s".into(),
            tool_call_id: "t".into(),
            title: Some("echo".into()),
            kind: None,
            raw_input: Some(json!({"questions":[]})),
            raw_output: None,
            options: vec![],
        };
        assert!(is_agy_question_request(&r));
        assert_eq!(
            mode_key(&json!({"effort":null,"permissionMode":"plan","model":"m"})),
            r#"{"permissionMode":"plan","model":"m","effort":null}"#
        );
    }

    /// The launcher on the fake hub and the parity fake agy; queued images
    /// are read through a gate the test opens, so each check runs while an
    /// image is being read.
    #[cfg(target_os = "linux")]
    mod while_images_are_read {
        use super::*;
        use crate::flavors::agy::{prompt_content::UploadAccess, run::session_rpcs};
        use hapi_wrapper_core::{
            acp::{backend::BackendOptions, message_handler::TextChunkMode},
            config::Config,
            rest::Rest,
        };
        use std::{
            fs::{self, File, Metadata},
            path::Path,
            sync::mpsc as sync_mpsc,
        };
        use tokio::{
            io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
            process::{Child, ChildStdout, Command as Process},
            time::timeout,
        };

        const LIMIT: Duration = Duration::from_secs(10);
        const CAPTION: &str = "What does this chart show?";

        /// Upload access that holds each read until the test releases it.
        struct Gate {
            entered: mpsc::UnboundedSender<()>,
            release: Mutex<sync_mpsc::Receiver<()>>,
        }
        impl UploadAccess for Gate {
            fn within(&self, _: &Path) -> bool {
                true
            }
            fn authorized(&self, _: &Path, _: &File, _: &Metadata) -> bool {
                let _ = self.entered.send(());
                self.release.lock().unwrap().recv_timeout(LIMIT).is_ok()
            }
        }

        struct Fixture {
            dir: tempfile::TempDir,
            hub: Child,
            hub_out: Lines<BufReader<ChildStdout>>,
            client: Arc<SessionClient>,
            s: Arc<Session>,
            backend: Backend,
            image: String,
            entered: mpsc::UnboundedReceiver<()>,
            release: sync_mpsc::Sender<()>,
        }

        impl Fixture {
            async fn start(script: &[Value]) -> (Self, Launcher) {
                let dir = tempfile::tempdir().unwrap();
                let lines: Vec<String> = std::iter::once(json!({"config":{"imagePrompts":true}}))
                    .chain(script.iter().cloned())
                    .map(|step| step.to_string())
                    .collect();
                let agent = dir.path().join("agent.jsonl");
                fs::write(&agent, lines.join("\n")).unwrap();
                let image = dir.path().join("chart.png");
                fs::write(&image, b"\x89PNG").unwrap();
                let mut hub = Process::new("bun")
                    .arg(concat!(
                        env!("CARGO_MANIFEST_DIR"),
                        "/../hapi-wrapper-core/tests/session_hub.cjs"
                    ))
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::piped())
                    .kill_on_drop(true)
                    .spawn()
                    .unwrap();
                let mut hub_out = BufReader::new(hub.stdout.take().unwrap()).lines();
                let port = hub_out.next_line().await.unwrap().unwrap();
                let config = Config {
                    home: dir.path().into(),
                    api_url: format!("http://127.0.0.1:{port}"),
                    cli_api_token: "token".into(),
                    extra_headers: vec![("x-fixture".into(), "extra".into())],
                    machine_id: None,
                };
                let (client, _events) = SessionClient::start(
                    &config,
                    Rest::new(&config).await.unwrap(),
                    &json!({"id":"s","metadata":{"host":"test","path":"/tmp"},"agentState":{},
                        "metadataVersion":1,"agentStateVersion":1}),
                )
                .unwrap();
                let cwd = dir.path().to_string_lossy().into_owned();
                let (s, cmd) = Session::new(client.clone(), settings(), cwd);
                session_rpcs(&s);
                let out = dir.path().to_string_lossy().into_owned();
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
                        ("PATH".into(), std::env::var("PATH").unwrap_or_default()),
                        ("HOME".into(), out.clone()),
                        ("PARITY_OUT".into(), out),
                        (
                            "PARITY_AGENT_SCRIPT".into(),
                            agent.to_string_lossy().into_owned(),
                        ),
                    ])),
                    cwd: None,
                    flavor: Some("agy".into()),
                    text_chunk_mode: TextChunkMode::Delta,
                    elicitation_form: true,
                    client_version: "test".into(),
                });
                backend.initialize().await.unwrap();
                let mut launcher = Launcher::new(
                    s.clone(),
                    cmd,
                    Some(backend.clone()),
                    Box::new(|| unreachable!("the fixture keeps its agy")),
                    dir.path().join("brain"),
                );
                let (entered_tx, entered) = mpsc::unbounded_channel();
                let (release, released) = sync_mpsc::channel();
                launcher.uploads = Arc::new(Gate {
                    entered: entered_tx,
                    release: Mutex::new(released),
                });
                launcher.start_backend(None, false).await.unwrap();
                assert!(client.metadata.drain().await, "hub connected");
                let image = image.to_string_lossy().into_owned();
                let fixture = Self {
                    dir,
                    hub,
                    hub_out,
                    client,
                    s,
                    backend,
                    image,
                    entered,
                    release,
                };
                (fixture, launcher)
            }

            fn message(&self) -> String {
                format!("@{}\n\n{CAPTION}", self.image)
            }

            fn image_mode(&self) -> Value {
                let attachments = json!([{"id":"chart","filename":"chart.png",
                    "mimeType":"image/png","size":4,"path":self.image}]);
                queued_mode(self.s.runtime(), &attachments)
            }

            /// A main prompt sent outside the launcher, for tests that drive
            /// the launcher step by step; in flight once this returns.
            async fn main_prompt(&self, launcher: &mut Launcher) -> tokio::task::JoinHandle<()> {
                let (sent, dispatched) = oneshot::channel();
                let (sink, updates) = mpsc::unbounded_channel();
                let (backend, acp) = (self.backend.clone(), launcher.acp_id.clone().unwrap());
                let main = tokio::spawn(async move {
                    let prompt = vec![json!({"type":"text","text":"hello"})];
                    backend
                        .prompt(&acp, prompt, sink, Some(sent), None, None)
                        .await;
                    drop(updates);
                });
                dispatched.await.unwrap();
                launcher.begin_turn("hello", &self.s.runtime(), vec!["local-1".into()], false);
                main
            }

            /// Queues an image message and asks to steer it into the turn; the
            /// request reaches the launcher's commands at once.
            fn steer(&self, id: &str) -> impl Future<Output = Option<String>> {
                self.s
                    .queue
                    .lock()
                    .unwrap()
                    .enqueue(
                        Placement::Push,
                        self.message(),
                        self.image_mode(),
                        Some(id.into()),
                        None,
                    )
                    .unwrap();
                self.client.rpc.start_request(&json!({
                    "method":"s:steer-queued-message","params":json!({"localId":id}).to_string()
                }))
            }

            fn stop(&self) -> impl Future<Output = Option<String>> {
                self.client
                    .rpc
                    .start_request(&json!({"method":"s:abort","params":"{}"}))
            }

            fn mark(&self, name: &str) {
                fs::write(self.dir.path().join(name), "").unwrap();
            }

            async fn hub(&mut self, op: &str, value: Value) -> Value {
                let line = json!({"op":op,"value":value}).to_string() + "\n";
                let input = self.hub.stdin.as_mut().unwrap();
                input.write_all(line.as_bytes()).await.unwrap();
                serde_json::from_str(&self.hub_out.next_line().await.unwrap().unwrap()).unwrap()
            }

            /// `messages-steer-state` as the hub received them.
            async fn steer_states(&mut self) -> Vec<Value> {
                let snapshot = self.hub("snapshot", Value::Null).await;
                snapshot["emitted"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|e| e["event"] == "messages-steer-state")
                    .map(|e| json!([e["payload"]["localIds"], e["payload"]["state"]]))
                    .collect()
            }

            async fn until_steer_state(&mut self, state: Value) {
                timeout(LIMIT, async {
                    while !self.steer_states().await.contains(&state) {
                        tokio::task::yield_now().await;
                    }
                })
                .await
                .unwrap();
            }

            /// The id of the request card the hub shows.
            async fn card(&mut self) -> String {
                timeout(LIMIT, async {
                    loop {
                        let snapshot = self.hub("snapshot", Value::Null).await;
                        let requests = &snapshot["row"]["agentState"]["requests"];
                        if let Some(id) = requests.as_object().and_then(|r| r.keys().next()) {
                            return id.clone();
                        }
                        tokio::task::yield_now().await;
                    }
                })
                .await
                .unwrap()
            }

            /// The frames agy read, once it read every earlier one.
            async fn agent_frames(&self) -> Vec<Value> {
                // agy answers in order, so it has read every earlier frame.
                self.backend.new_session(&self.s.cwd).await.unwrap();
                let log = fs::read_to_string(self.dir.path().join("agent-1.log.json")).unwrap();
                let log: Value = serde_json::from_str(&log).unwrap();
                log["stdin"].as_array().unwrap().clone()
            }

            /// The `session/prompt` requests agy read.
            async fn prompts(&self) -> Vec<Value> {
                self.agent_frames()
                    .await
                    .into_iter()
                    .filter(|f| f["method"] == "session/prompt")
                    .map(|f| f["params"]["prompt"].clone())
                    .collect()
            }

            fn pending(&self) -> Vec<String> {
                self.s.queue.lock().unwrap().pending_local_ids()
            }
        }

        fn settings() -> Value {
            json!({"permissionMode":"request-review","model":null,"effort":null})
        }

        async fn until(check: impl Fn() -> bool) {
            timeout(LIMIT, async {
                while !check() {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
        }

        async fn answer(reply: impl Future<Output = Option<String>>) -> Value {
            serde_json::from_str(&timeout(LIMIT, reply).await.unwrap().unwrap()).unwrap()
        }

        /// Hands the launcher its next command, as its loop would.
        async fn take_command(launcher: &mut Launcher) {
            let c = launcher.cmd.try_recv().unwrap();
            launcher.turn_command(c).await;
        }

        /// Hands the launcher its next event, as its loop would.
        async fn take_event(launcher: &mut Launcher) {
            let e = timeout(LIMIT, launcher.ev_rx.recv())
                .await
                .unwrap()
                .unwrap();
            launcher.event(e).await;
        }

        fn hello() -> Value {
            json!([{"type":"text","text":"hello"}])
        }

        fn chart() -> Value {
            json!([{"type":"text","text":CAPTION},
                {"type":"image","data":"iVBORw==","mimeType":"image/png"}])
        }

        fn states(id: &str) -> [Value; 2] {
            [json!([[id], "dispatching"]), json!([[id], "queued"])]
        }

        fn changed() -> Value {
            steer_error(TURN_CHANGED)
        }

        #[tokio::test]
        async fn kill_session_preserves_preparing_and_dispatched_steers() {
            use crate::flavors::agy::run::kill_session;
            for dispatched in [false, true] {
                let (mut f, mut launcher) = Fixture::start(&[
                    json!({"await":"session/prompt","as":"main"}),
                    json!({"await":"session/prompt","as":"steer"}),
                ])
                .await;
                let main = f.main_prompt(&mut launcher).await;
                let steer = f.steer("local-2");
                take_command(&mut launcher).await;
                take_event(&mut launcher).await;
                f.entered.recv().await.unwrap();
                let done = if dispatched {
                    f.release.send(()).unwrap();
                    take_event(&mut launcher).await;
                    assert_eq!(answer(steer).await, json!({"steered":true}));
                    let done = kill_session(&f.s);
                    take_command(&mut launcher).await;
                    while !launcher.turn.as_ref().unwrap().steers[0].settled {
                        take_event(&mut launcher).await;
                    }
                    done
                } else {
                    let done = kill_session(&f.s);
                    f.release.send(()).unwrap();
                    take_event(&mut launcher).await;
                    assert_eq!(answer(steer).await, changed());
                    assert_eq!(f.pending(), ["local-2"]);
                    assert_eq!(f.steer_states().await, states("local-2"));
                    take_command(&mut launcher).await;
                    done
                };
                launcher.finish_turn().await;
                done.await.unwrap();
                main.await.unwrap();
                assert!(f.client.flush(LIMIT).await);
                let snapshot = f.hub("snapshot", Value::Null).await;
                assert_eq!(
                    snapshot["emitted"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|e| e["event"] == "messages-indeterminate"
                            && e["payload"]["localIds"] == json!(["local-2"])),
                    dispatched
                );
            }
        }

        #[tokio::test]
        async fn retired_backend_releases_its_listeners() {
            let (f, mut launcher) = Fixture::start(&[]).await;
            let witness = Arc::new(());
            let released = Arc::downgrade(&witness);
            let backend = launcher.backend.take().unwrap();
            backend.on_session_title(Some(Arc::new(move |_, _| {
                std::hint::black_box(&witness);
            })));
            launcher.retire(backend).await;
            drop(f);
            drop(launcher);
            until(|| released.upgrade().is_none()).await;
        }

        #[tokio::test]
        async fn stop_while_first_prompt_images_are_read_restores_the_prompt() {
            let (mut f, mut launcher) = Fixture::start(&[]).await;
            let (message, mode) = (f.message(), f.image_mode());
            let turn =
                launcher.run_turn(message.clone(), mode, vec!["local-1".into()], false, None);
            let script = async {
                f.entered.recv().await.unwrap();
                // The Stop is served while the image is read.
                assert_eq!(timeout(LIMIT, f.stop()).await.unwrap(), None);
                f.release.send(()).unwrap();
            };
            timeout(LIMIT, async { tokio::join!(turn, script) })
                .await
                .unwrap();
            assert_eq!(f.prompts().await, Vec::<Value>::new());
            assert!(f.client.agent_state.drain().await);
            let snapshot = f.hub("snapshot", Value::Null).await;
            let restored: Vec<&Value> = snapshot["emitted"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|e| e["event"] == "message")
                .map(|e| &e["payload"]["message"]["content"]["data"])
                .filter(|data| data["type"] == "abort-restore")
                .collect();
            assert_eq!(restored, [&json!({"type":"abort-restore","text":message})]);
        }

        #[tokio::test]
        async fn turn_ending_while_steer_images_are_read_requeues_the_steer() {
            let (mut f, mut launcher) = Fixture::start(&[
                json!({"await":"session/prompt","as":"main"}),
                json!({"awaitMarker":"end"}),
                json!({"reply":{"stopReason":"end_turn"},"to":"main"}),
                json!({"await":"session/prompt","as":"next"}),
                json!({"reply":{"stopReason":"end_turn"},"to":"next"}),
            ])
            .await;
            let mut steer = None;
            let script = async {
                until(|| f.backend.is_prompt_request_in_flight()).await;
                steer = Some(f.steer("local-2"));
                f.entered.recv().await.unwrap();
                // agy ends the turn while the image is still being read.
                f.mark("end");
            };
            let turn = launcher.run_turn("hello".into(), settings(), vec![], false, None);
            timeout(LIMIT, async { tokio::join!(turn, script) })
                .await
                .unwrap();
            let steer = steer.unwrap();
            assert!(launcher.turn.is_none());
            f.release.send(()).unwrap();
            let work = timeout(LIMIT, launcher.next_work()).await.unwrap().unwrap();
            assert_eq!(answer(steer).await, changed());
            assert_eq!(f.steer_states().await, states("local-2"));
            assert_eq!(f.prompts().await, [hello()]);
            // The steer comes back as the next turn.
            let Work::Batch(batch) = work else {
                panic!("the steer is not queued");
            };
            let ids: Vec<String> = batch
                .items
                .iter()
                .filter_map(|i| i.local_id.clone())
                .collect();
            assert_eq!(ids, ["local-2"]);
            f.release.send(()).unwrap();
            let next = launcher.run_turn(batch.message, batch.mode, ids, false, None);
            timeout(LIMIT, next).await.unwrap();
            assert_eq!(f.prompts().await, [hello(), chart()]);
        }

        #[tokio::test]
        async fn steer_read_for_an_ended_turn_stays_out_of_the_next() {
            let (mut f, mut launcher) = Fixture::start(&[
                json!({"await":"session/prompt","as":"main"}),
                json!({"awaitMarker":"end"}),
                json!({"reply":{"stopReason":"end_turn"},"to":"main"}),
                json!({"await":"session/prompt","as":"next"}),
                json!({"awaitMarker":"next-end"}),
                json!({"reply":{"stopReason":"end_turn"},"to":"next"}),
            ])
            .await;
            let turn = launcher.run_turn("hello".into(), settings(), vec![], false, None);
            let mut steer = None;
            let script = async {
                until(|| f.backend.is_prompt_request_in_flight()).await;
                steer = Some(f.steer("local-2"));
                f.entered.recv().await.unwrap();
                f.mark("end");
            };
            timeout(LIMIT, async { tokio::join!(turn, script) })
                .await
                .unwrap();
            let steer = steer.unwrap();
            // The next turn starts while the image is still being read.
            let turn = launcher.run_turn("next".into(), settings(), vec![], false, None);
            let script = async {
                until(|| f.backend.is_prompt_request_in_flight()).await;
                f.release.send(()).unwrap();
                let reply = answer(steer).await;
                f.mark("next-end");
                reply
            };
            let ((), reply) = timeout(LIMIT, async { tokio::join!(turn, script) })
                .await
                .unwrap();
            assert_eq!(reply, changed());
            assert_eq!(f.pending(), ["local-2"]);
            assert_eq!(f.steer_states().await, states("local-2"));
            assert_eq!(
                f.prompts().await,
                [hello(), json!([{"type":"text","text":"next"}])]
            );
        }

        #[tokio::test]
        async fn stop_while_steer_images_are_read_keeps_the_row_queued() {
            let (mut f, mut launcher) = Fixture::start(&[
                json!({"await":"session/prompt","as":"main"}),
                json!({"await":"session/cancel"}),
                json!({"reply":{"stopReason":"cancelled"},"to":"main"}),
            ])
            .await;
            let mut steer = None;
            let script = async {
                until(|| f.backend.is_prompt_request_in_flight()).await;
                steer = Some(f.steer("local-2"));
                f.entered.recv().await.unwrap();
                // Acknowledged while the image is read; agy ends the turn on
                // its cancel.
                assert_eq!(timeout(LIMIT, f.stop()).await.unwrap(), None);
            };
            let turn = launcher.run_turn("hello".into(), settings(), vec![], false, None);
            timeout(LIMIT, async { tokio::join!(turn, script) })
                .await
                .unwrap();
            let steer = steer.unwrap();
            assert!(launcher.turn.is_none());
            f.release.send(()).unwrap();
            take_event(&mut launcher).await;
            assert_eq!(answer(steer).await, changed());
            assert_eq!(f.pending(), ["local-2"]);
            assert_eq!(f.steer_states().await, states("local-2"));
            assert_eq!(f.prompts().await, [hello()]);
        }

        #[tokio::test]
        async fn question_answered_while_steer_images_are_read_lets_the_steer_in() {
            let (mut f, mut launcher) = Fixture::start(&[
                json!({"await":"session/prompt","as":"main"}),
                json!({"awaitMarker":"ask"}),
                json!({"request":"elicitation/create","params":{"mode":"form","message":"Pick one",
                    "requestedSchema":{"type":"object","properties":{"q1":{"type":"string",
                        "title":"Which chart?","oneOf":[{"const":"a","title":"Bar"}]}}}}}),
                json!({"await":"session/prompt","as":"steer"}),
                json!({"reply":{"stopReason":"end_turn"},"to":"main"}),
                json!({"reply":{"stopReason":"end_turn"},"to":"steer"}),
            ])
            .await;
            let permissions = launcher.permissions.clone().unwrap();
            let script = async {
                until(|| f.backend.is_prompt_request_in_flight()).await;
                let steer = f.steer("local-2");
                f.entered.recv().await.unwrap();
                f.mark("ask");
                // The question shows while the image is read, and is answered.
                let id = f.card().await;
                let params = json!({"id":id,"approved":true,"answers":{"0":["Bar"]}});
                f.hub(
                    "rpc",
                    json!({"method":"s:permission","params":params.to_string()}),
                )
                .await;
                assert!(!permissions.has_pending_requests());
                f.release.send(()).unwrap();
                answer(steer).await
            };
            let turn = launcher.run_turn("hello".into(), settings(), vec![], false, None);
            let ((), steered) = timeout(LIMIT, async { tokio::join!(turn, script) })
                .await
                .unwrap();
            assert_eq!(steered, json!({"steered":true}));
            let frames = f.agent_frames().await;
            let answered: Vec<&Value> = frames
                .iter()
                .filter(|f| f["id"] == "agent-1" && f.get("method").is_none())
                .map(|f| &f["result"])
                .collect();
            assert_eq!(answered, [&json!({"action":"accept","content":{"q1":"a"}})]);
            assert_eq!(f.prompts().await, [hello(), chart()]);
        }

        #[tokio::test]
        async fn permission_request_while_steer_images_are_read_keeps_the_row_queued() {
            let (mut f, mut launcher) = Fixture::start(&[
                json!({"await":"session/prompt","as":"main"}),
                json!({"awaitMarker":"ask"}),
                json!({"request":"session/request_permission","params":{
                    "toolCall":{"toolCallId":"call-run","title":"make test","kind":"execute",
                        "rawInput":{"CommandLine":"make test"}},
                    "options":[{"optionId":"allow","name":"Allow","kind":"allow_once"},
                        {"optionId":"reject","name":"Reject","kind":"reject_once"}]}}),
                json!({"reply":{"stopReason":"end_turn"},"to":"main"}),
            ])
            .await;
            let permissions = launcher.permissions.clone().unwrap();
            let script = async {
                until(|| f.backend.is_prompt_request_in_flight()).await;
                let steer = f.steer("local-2");
                f.entered.recv().await.unwrap();
                f.mark("ask");
                until(|| permissions.has_pending_requests()).await;
                f.release.send(()).unwrap();
                let reply = answer(steer).await;
                permissions.cancel_all("Test finished");
                reply
            };
            let turn = launcher.run_turn("hello".into(), settings(), vec![], false, None);
            let ((), reply) = timeout(LIMIT, async { tokio::join!(turn, script) })
                .await
                .unwrap();
            assert_eq!(reply, steer_error(DECISION_PENDING));
            assert_eq!(f.pending(), ["local-2"]);
            assert_eq!(f.steer_states().await, states("local-2"));
            assert_eq!(f.prompts().await, [hello()]);
        }

        #[tokio::test]
        async fn question_arriving_as_the_steer_is_sent_keeps_the_row_queued() {
            let (mut f, mut launcher) = Fixture::start(&[
                json!({"await":"session/prompt","as":"main"}),
                json!({"awaitMarker":"ask"}),
                json!({"request":"elicitation/create","params":{"mode":"form","message":"Pick one",
                    "requestedSchema":{"type":"object","properties":{"q1":{"type":"string",
                        "title":"Which chart?","oneOf":[{"const":"a","title":"Bar"}]}}}}}),
                json!({"reply":{"stopReason":"end_turn"},"to":"main"}),
            ])
            .await;
            let main = f.main_prompt(&mut launcher).await;
            let steer = f.steer("local-2");
            take_command(&mut launcher).await;
            take_event(&mut launcher).await;
            f.entered.recv().await.unwrap();
            f.mark("ask");
            let s = f.s.clone();
            until(|| s.questions_arriving()).await;
            f.release.send(()).unwrap();
            // The read ends before the launcher took the question.
            take_event(&mut launcher).await;
            assert_eq!(answer(steer).await, steer_error(DECISION_PENDING));
            assert_eq!(f.pending(), ["local-2"]);
            assert_eq!(f.steer_states().await, states("local-2"));
            take_command(&mut launcher).await;
            assert!(!s.questions_arriving());
            assert!(launcher.decision_pending());
            launcher
                .permissions
                .clone()
                .unwrap()
                .cancel_all("Test finished");
            main.await.unwrap();
            assert_eq!(f.prompts().await, [hello()]);
        }

        #[tokio::test]
        async fn steer_requested_before_a_stop_is_restored_after_it() {
            let (mut f, mut launcher) = Fixture::start(&[
                json!({"await":"session/prompt","as":"main"}),
                json!({"await":"session/cancel"}),
                json!({"reply":{"stopReason":"cancelled"},"to":"main"}),
            ])
            .await;
            let main = f.main_prompt(&mut launcher).await;
            let first = f.steer("local-2");
            take_command(&mut launcher).await;
            take_event(&mut launcher).await;
            f.entered.recv().await.unwrap();
            // A second steer arrives behind the held read, then a Stop.
            let second = f.steer("local-3");
            let stop = f.stop();
            take_command(&mut launcher).await;
            // The hub answers the second steer before the launcher takes the Stop.
            take_event(&mut launcher).await;
            assert_eq!(answer(second).await, changed());
            assert!(f.entered.try_recv().is_err());
            assert_eq!(f.pending(), ["local-3"]);
            take_command(&mut launcher).await;
            assert_eq!(timeout(LIMIT, stop).await.unwrap(), None);
            f.release.send(()).unwrap();
            take_event(&mut launcher).await;
            assert_eq!(answer(first).await, changed());
            assert_eq!(f.pending(), ["local-2", "local-3"]);
            main.await.unwrap();
            assert_eq!(f.prompts().await, [hello()]);
        }

        #[tokio::test]
        async fn steer_on_the_turn_after_a_stop_reaches_agy() {
            let (mut f, mut launcher) = Fixture::start(&[
                json!({"await":"session/prompt","as":"first"}),
                json!({"await":"session/cancel"}),
                json!({"reply":{"stopReason":"cancelled"},"to":"first"}),
                json!({"await":"session/prompt","as":"main"}),
                json!({"await":"session/prompt","as":"steer"}),
                json!({"reply":{"stopReason":"end_turn"},"to":"main"}),
                json!({"reply":{"stopReason":"end_turn"},"to":"steer"}),
            ])
            .await;
            let script = async {
                until(|| f.backend.is_prompt_request_in_flight()).await;
                assert_eq!(timeout(LIMIT, f.stop()).await.unwrap(), None);
            };
            let turn = launcher.run_turn("hello".into(), settings(), vec![], false, None);
            timeout(LIMIT, async { tokio::join!(turn, script) })
                .await
                .unwrap();
            let script = async {
                until(|| f.backend.is_prompt_request_in_flight()).await;
                let steer = f.steer("local-2");
                f.entered.recv().await.unwrap();
                f.release.send(()).unwrap();
                answer(steer).await
            };
            let turn = launcher.run_turn("again".into(), settings(), vec![], false, None);
            let ((), steered) = timeout(LIMIT, async { tokio::join!(turn, script) })
                .await
                .unwrap();
            assert_eq!(steered, json!({"steered":true}));
            assert_eq!(
                f.prompts().await,
                [hello(), json!([{"type":"text","text":"again"}]), chart()]
            );
        }

        #[tokio::test]
        async fn stop_while_the_hub_holds_the_steer_ack_keeps_the_row_queued() {
            let (mut f, mut launcher) = Fixture::start(&[
                json!({"await":"session/prompt","as":"main"}),
                json!({"await":"session/cancel"}),
                json!({"awaitMarker":"end"}),
                json!({"reply":{"stopReason":"cancelled"},"to":"main"}),
            ])
            .await;
            f.hub("holdSteer", Value::Null).await;
            let script = async {
                until(|| f.backend.is_prompt_request_in_flight()).await;
                let steer = f.steer("local-2");
                f.until_steer_state(json!([["local-2"], "dispatching"]))
                    .await;
                assert_eq!(timeout(LIMIT, f.stop()).await.unwrap(), None);
                f.hub("releaseSteer", Value::Null).await;
                let reply = answer(steer).await;
                f.mark("end");
                reply
            };
            let turn = launcher.run_turn("hello".into(), settings(), vec![], false, None);
            let ((), reply) = timeout(LIMIT, async { tokio::join!(turn, script) })
                .await
                .unwrap();
            assert_eq!(reply, changed());
            assert_eq!(f.pending(), ["local-2"]);
            assert_eq!(f.steer_states().await, states("local-2"));
            assert!(f.entered.try_recv().is_err());
            assert_eq!(f.prompts().await, [hello()]);
        }

        #[tokio::test]
        async fn permission_request_while_the_hub_holds_the_steer_ack_keeps_the_row_queued() {
            let (mut f, mut launcher) = Fixture::start(&[
                json!({"await":"session/prompt","as":"main"}),
                json!({"awaitMarker":"ask"}),
                json!({"request":"session/request_permission","params":{
                    "toolCall":{"toolCallId":"call-run","title":"make test","kind":"execute",
                        "rawInput":{"CommandLine":"make test"}},
                    "options":[{"optionId":"allow","name":"Allow","kind":"allow_once"},
                        {"optionId":"reject","name":"Reject","kind":"reject_once"}]}}),
                json!({"reply":{"stopReason":"end_turn"},"to":"main"}),
            ])
            .await;
            let permissions = launcher.permissions.clone().unwrap();
            f.hub("holdSteer", Value::Null).await;
            let script = async {
                until(|| f.backend.is_prompt_request_in_flight()).await;
                let steer = f.steer("local-2");
                f.until_steer_state(json!([["local-2"], "dispatching"]))
                    .await;
                f.mark("ask");
                until(|| permissions.has_pending_requests()).await;
                f.hub("releaseSteer", Value::Null).await;
                let reply = answer(steer).await;
                permissions.cancel_all("Test finished");
                reply
            };
            let turn = launcher.run_turn("hello".into(), settings(), vec![], false, None);
            let ((), reply) = timeout(LIMIT, async { tokio::join!(turn, script) })
                .await
                .unwrap();
            assert_eq!(reply, steer_error(DECISION_PENDING));
            assert_eq!(f.pending(), ["local-2"]);
            assert_eq!(f.steer_states().await, states("local-2"));
            assert!(f.entered.try_recv().is_err());
            assert_eq!(f.prompts().await, [hello()]);
        }
    }
}
