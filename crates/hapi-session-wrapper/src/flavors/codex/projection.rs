use super::{async_questions, event_converter::Converter, plan, value::*};
use hapi_wrapper_core::jsjson::stringify;
use indexmap::IndexMap;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
};

pub(super) fn hash(bytes: &str) -> String {
    Sha256::digest(bytes.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
pub(super) fn user_id(thread: &str, item: &Value, item_id: Option<&str>) -> Option<String> {
    text(item, "clientId clientUserMessageId")
        .map(str::to_string)
        .or_else(|| item_id.map(|id| format!("codex:{thread}:user:{id}")))
}
pub fn input_text(input: &Value) -> String {
    input
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|p| {
            if let Some(s) = text(p, "text") {
                return Some(s.to_owned());
            }
            Some(match p["type"].as_str()? {
                "mention" => format!("@\"{}\"", p["path"].as_str().unwrap_or("undefined")),
                "skill" => format!("${}", p["name"].as_str().unwrap_or("undefined")),
                "localImage" => format!("[Image: {}]", p["path"].as_str().unwrap_or("undefined")),
                "image" => "[Image]".into(),
                _ => return None,
            })
        })
        .collect::<Vec<_>>()
        .join("\n")
}
fn requested_title(item: &Value) -> Option<String> {
    if item["type"] != "mcpToolCall" || item["server"] != "hapi" || item["tool"] != "change_title" {
        return None;
    }
    let title = text(&item["arguments"], "title")?
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    (!title.is_empty()).then_some(title)
}
fn successful_title(item: &Value, pending: Option<String>) -> Option<String> {
    let res = &item["result"];
    if item["type"] != "mcpToolCall"
        || item.get("status").is_some_and(|s| s != "completed")
        || !item["error"].is_null()
        || res.is_null()
        || res.get("Err").is_some()
        || res["isError"] == true
        || res["Ok"]["isError"] == true
    {
        return None;
    }
    requested_title(item).or(pending)
}
pub trait Host {
    fn current_metadata(&self) -> Value;
    fn agent(&mut self, id: &str, body: Value);
    fn user(&mut self, id: &str, body: &str);
    fn status(&mut self, body: Value);
    fn metadata(&mut self, update: Box<dyn Fn(&Value) -> Value + Send + Sync>);
    fn committed(&mut self, id: &str, content: &Value) -> Result<Option<Vec<Value>>, String>;
    fn observed(&mut self, thread: &str, item: &Value);
    fn image(&mut self, path: &str, id: &str, name: Option<&str>) -> Option<Value>;
    fn compaction(&mut self, thread: &str, turn: &str, item: &str, history: bool) -> Option<Value>;
    fn generation_event(&mut self, event: &Value, at: i64);
    fn turn_clock(&mut self, turn: &str, at: i64, completion: Option<bool>) -> Option<Value>;
}
pub struct Projection {
    pub thread: String,
    parent: Option<String>,
    converter: Converter,
    emitted: HashSet<String>,
    turns: IndexMap<String, String>,
    models: HashMap<String, String>,
    pending: HashMap<String, String>,
    titles: HashSet<String>,
    revision: Arc<AtomicU64>,
    /// Child lifecycle ordering survives `reset`: queued native events can
    /// drain before the replacement snapshot arrives.
    latest_child_turn: Option<String>,
    superseded_child_turns: HashSet<String>,
    terminal_child_turns: HashMap<String, &'static str>,
}
/// Outcome of one replay segment.
#[derive(Debug, PartialEq, Eq)]
pub enum Step {
    /// Stopped where `SharedCodexProjection.history()` awaits; the segment's
    /// effects have been emitted and live work may run before resuming.
    Yield,
    Done,
}
/// Where a suspended `project()` call resumes: the awaits inside TS
/// `project()` and, for a cursor that yields at sends, each point after a send.
enum Resume {
    Start,
    /// Async-question rows of an item completion still to send.
    Questions(VecDeque<(String, Value)>),
    /// The committed-alias lookup for a root user message.
    Alias {
        id: String,
        result: Option<Result<Option<Vec<Value>>, String>>,
    },
    /// Queue members still to project; `boundary` is set once the front
    /// member's row is out and its metadata update is next.
    Members {
        members: VecDeque<Value>,
        boundary: Option<bool>,
    },
    Lifecycle,
    Convert,
    /// Converter output, the next event, its awaited lookup, and the rows it
    /// still has to send.
    Events {
        events: Vec<Value>,
        next: usize,
        lookup: Lookup,
        sends: Option<VecDeque<Out>>,
    },
    Agents(usize),
}
enum Lookup {
    None,
    /// A history compaction-summary lookup the driver has not resolved yet.
    Compaction(String, String),
    /// A history image read, which TS awaits as file I/O.
    Image(Option<Value>),
    Found(Option<Value>),
}
/// A row of one converted event, checked against `emitted` when it is sent.
enum Out {
    Agent(String, Value),
    Status(String, Value),
}
#[derive(Clone, Copy)]
enum Mode<'a> {
    Live(Option<&'a str>, i64),
    Replay { sends: bool },
}
#[derive(PartialEq, Eq)]
enum Flow {
    Done,
    Await,
    Sent,
}
impl Resume {
    fn members(id: &str, item: &Value, members: Option<Vec<Value>>) -> Self {
        Self::Members {
            members: members
                .unwrap_or_else(|| vec![json!({"id":id,"input":item["content"]})])
                .into(),
            boundary: None,
        }
    }
    /// The `committed(id, content)` lookup this point awaits, if unresolved.
    fn alias_request<'a>(&'a self, p: &'a Value) -> Option<(&'a str, &'a Value)> {
        match self {
            Self::Alias { id, result: None } => Some((id, &p["item"]["content"])),
            _ => None,
        }
    }
    fn resolve_alias(&mut self, aliases: Result<Option<Vec<Value>>, String>) {
        if let Self::Alias { result, .. } = self {
            *result = Some(aliases);
        }
    }
}
struct Call {
    method: &'static str,
    p: Value,
    resume: Resume,
}
enum Stage {
    Begin,
    Start(usize, usize),
    Complete(usize, usize),
    Lifecycle,
    Title,
    Done,
}
/// One `history()` invocation. Everything later steps depend on (child
/// terminal state, supersession, title eligibility) is read from the
/// projection when the cursor reaches that step.
pub struct ReplayCursor {
    turns: Value,
    revision: u64,
    replay_child_lifecycle: bool,
    sends: bool,
    sent: bool,
    stage: Stage,
    stored: Vec<String>,
    latest: Option<String>,
    call: Option<Call>,
}
impl ReplayCursor {
    /// `turns` is the snapshot's `turns` value. `replay_child_lifecycle` is
    /// false when queued notifications own the child's lifecycle ordering (a
    /// backfill taken for a live turn event).
    pub fn new(turns: Value, revision: u64, replay_child_lifecycle: bool) -> Self {
        Self {
            turns,
            revision,
            replay_child_lifecycle,
            sends: false,
            sent: false,
            stage: Stage::Begin,
            stored: Vec::new(),
            latest: None,
            call: None,
        }
    }
    /// Also yields after every row a segment sends, so a driver whose send
    /// callbacks can apply other work sees it before the rest of the segment
    /// is computed. TS has no await there; production never uses this.
    pub fn yield_at_sends(mut self) -> Self {
        self.sends = true;
        self
    }
    /// Whether the last yield followed a send rather than a TS await.
    pub fn sent(&self) -> bool {
        self.sent
    }
    /// The `committed(id, content)` lookup this yield awaits, if unresolved.
    pub fn alias_request(&self) -> Option<(&str, &Value)> {
        let call = self.call.as_ref()?;
        call.resume.alias_request(&call.p)
    }
    pub fn resolve_alias(&mut self, aliases: Result<Option<Vec<Value>>, String>) {
        if let Some(call) = &mut self.call {
            call.resume.resolve_alias(aliases);
        }
    }
    /// The compaction-summary lookup `(turn, item)` this yield awaits, if
    /// unresolved; TS starts it when the replay reaches the item.
    pub fn compaction_request(&self) -> Option<(&str, &str)> {
        match &self.call {
            Some(Call {
                resume:
                    Resume::Events {
                        lookup: Lookup::Compaction(turn, item),
                        ..
                    },
                ..
            }) => Some((turn, item)),
            _ => None,
        }
    }
    /// Whether this yield follows a replayed image read.
    pub fn image_read(&self) -> bool {
        matches!(
            &self.call,
            Some(Call {
                resume: Resume::Events {
                    lookup: Lookup::Image(_),
                    ..
                },
                ..
            })
        )
    }
    pub fn resolve_compaction(&mut self, found: Option<Value>) {
        if let Some(Call {
            resume: Resume::Events { lookup, .. },
            ..
        }) = &mut self.call
        {
            if matches!(lookup, Lookup::Compaction(..)) {
                *lookup = Lookup::Found(found);
            }
        }
    }
    fn is_stored(&self, id: &str) -> bool {
        self.stored.iter().any(|s| s == id)
    }
}
/// A live notification stopped at a root user message's committed-alias
/// lookup, which TS awaits as a queue ledger save.
pub struct LiveCall {
    method: String,
    p: Value,
    model: Option<String>,
    at: i64,
    resume: Resume,
}
impl LiveCall {
    /// The `committed(id, content)` lookup this call awaits, if unresolved.
    pub fn alias_request(&self) -> Option<(&str, &Value)> {
        self.resume.alias_request(&self.p)
    }
    pub fn resolve_alias(&mut self, aliases: Result<Option<Vec<Value>>, String>) {
        self.resume.resolve_alias(aliases);
    }
}
/// Native turn timestamps are Unix seconds; agent-run events use milliseconds.
fn turn_timestamp(v: &Value) -> Option<Value> {
    let ms = v.as_f64().filter(|x| *x > 0.0)? * 1000.0;
    (ms.fract() == 0.0 && ms <= 9_007_199_254_740_991.0).then(|| json!(ms as i64))
}
fn falsy(v: &Value) -> bool {
    match v {
        Value::Null => true,
        Value::Bool(b) => !b,
        Value::String(s) => s.is_empty(),
        Value::Number(n) => n.as_f64().is_none_or(|x| x == 0.0 || x.is_nan()),
        _ => false,
    }
}
impl Projection {
    pub fn new(thread: String, parent: Option<String>, metadata: &Value) -> Self {
        let turns = if parent.is_none() {
            serde_json::from_value(metadata["conversationHistoryTurns"].clone()).unwrap_or_default()
        } else {
            IndexMap::new()
        };
        Self {
            thread,
            parent,
            turns,
            converter: Converter::default(),
            emitted: HashSet::new(),
            models: HashMap::new(),
            pending: HashMap::new(),
            titles: HashSet::new(),
            revision: Arc::new(AtomicU64::new(0)),
            latest_child_turn: None,
            superseded_child_turns: HashSet::new(),
            terminal_child_turns: HashMap::new(),
        }
    }
    pub fn reset(&mut self) {
        self.converter.reset();
        self.emitted.clear();
    }
    pub fn turn_for(&self, id: &str) -> Option<&str> {
        self.turns.get(id).map(String::as_str)
    }
    fn send(
        &mut self,
        host: &mut impl Host,
        key: &str,
        mut body: Value,
        turn: Option<&str>,
    ) -> bool {
        if !self.emitted.insert(key.into()) {
            return false;
        }
        let id = format!("codex:{}:{key}", self.thread);
        if let Some(t) = turn {
            body["turn_id"] = json!(t);
        }
        body["id"] = json!(id);
        if let Some(parent) = self
            .parent
            .as_ref()
            .filter(|_| !text(&body, "type").unwrap_or("").starts_with("agent-run-"))
        {
            body = json!({"type":"agent-run-trace","agentId":self.thread,"cardId":format!("codex-agent:{}",self.thread),"message":body,"id":id,"scope":{"role":"child","threadId":self.thread,"parentThreadId":parent},"scope_role":"child"});
        }
        host.agent(&id, body);
        true
    }
    fn child_lifecycle(
        &mut self,
        host: &mut impl Host,
        method: &str,
        turn: &Value,
        turn_id: Option<&str>,
        history: bool,
    ) -> bool {
        // Recovery is a watermark: queued older turns cannot replace it, and a
        // terminal snapshot cannot be reopened by its delayed start. Native
        // completion remains eligible to enrich the recovered turn.
        if turn_id.is_some_and(|t| self.superseded_child_turns.contains(t)) {
            return false;
        }
        let started = turn_timestamp(&turn["startedAt"]);
        let completed = turn_timestamp(&turn["completedAt"]);
        let terminal = turn_id.and_then(|t| self.terminal_child_turns.get(t).copied());
        let delayed_start = method == "turn/started" && terminal.is_some();
        if delayed_start && !history && started.is_none() && completed.is_none() {
            return false;
        }
        if let Some(t) = turn_id {
            self.latest_child_turn = Some(t.to_owned());
        }
        let status = if method == "turn/started" {
            terminal.unwrap_or("running")
        } else if turn["status"] == "completed" {
            "completed"
        } else {
            "failed"
        };
        if let (Some(t), "turn/completed") = (turn_id, method) {
            self.terminal_child_turns.insert(t.to_owned(), status);
        }
        // Snapshot recovery must not consume a queued native completion's ID;
        // newly available native timing appends a correction.
        let revision = if history {
            format!(
                ":{}",
                stringify(&json!([
                    status,
                    started.clone().unwrap_or(Value::Null),
                    completed.clone().unwrap_or(Value::Null)
                ]))
            )
        } else {
            String::new()
        };
        let key = format!(
            "{}lifecycle:{}:{method}{revision}",
            if history { "history:" } else { "" },
            turn_id.unwrap_or("undefined")
        );
        let mut body = json!({"type":"agent-run-update","agentId":self.thread,"cardId":format!("codex-agent:{}",self.thread),"status":status});
        if let Some(t) = turn_id {
            body["agentTurnId"] = json!(t);
        }
        match started {
            Some(v) => body["startedAt"] = v,
            None if history => body["startedAt"] = Value::Null,
            None => {}
        }
        // Older snapshots may lack timing. Explicit null restores status
        // without substituting the time of history import.
        match completed {
            Some(v) => body["completedAt"] = v,
            None if history && !delayed_start => body["completedAt"] = Value::Null,
            None => {}
        }
        self.send(host, &key, body, turn_id)
    }
    fn rename(&self, host: &mut impl Host, title: String, revision: u64, history: bool) {
        let current = self.revision.clone();
        host.metadata(Box::new(move |m| {
            if current.load(Ordering::Relaxed) != revision
                || m["titleLocked"] == true
                || (history
                    && [m["name"].as_str(), m["summary"]["text"].as_str()]
                        .into_iter()
                        .flatten()
                        .any(|s| !s.trim().is_empty()))
            {
                return m.clone();
            }
            merge(m.clone(), &json!({"name":title}))
        }));
    }
    pub fn notification(
        &mut self,
        host: &mut impl Host,
        method: &str,
        p: &Value,
        model: Option<&str>,
        at: i64,
    ) -> Result<(), String> {
        if let Some(mut call) = self.live(host, method, p, model, at)? {
            if let Some((id, content)) = call.alias_request() {
                let aliases = host.committed(id, content);
                call.resolve_alias(aliases);
            }
            self.resume_live(host, call)?;
        }
        Ok(())
    }
    /// Applies a live notification up to a root user message's
    /// committed-alias lookup; a call stopped there finishes with
    /// `resume_live` once the lookup is resolved.
    pub fn live(
        &mut self,
        host: &mut impl Host,
        method: &str,
        p: &Value,
        model: Option<&str>,
        at: i64,
    ) -> Result<Option<LiveCall>, String> {
        let item = &p["item"];
        if self.parent.is_none() && p["threadId"] == self.thread {
            if let Some(id) = text(item, "id") {
                let key = format!("{}:{id}", text(p, "turnId").unwrap_or("thread"));
                if !self.titles.contains(&key) {
                    if method == "item/started" {
                        if let Some(t) = requested_title(item) {
                            self.pending.insert(key, t);
                        }
                    } else if method == "item/completed" {
                        if let Some(t) = successful_title(item, self.pending.remove(&key)) {
                            self.titles.insert(key);
                            let r = self.revision.fetch_add(1, Ordering::Relaxed) + 1;
                            self.rename(host, t, r, false);
                        }
                    }
                }
            }
        }
        let mut resume = Resume::Start;
        if self.project(host, method, p, Mode::Live(model, at), &mut resume)? != Flow::Done {
            return Ok(Some(LiveCall {
                method: method.into(),
                p: p.clone(),
                model: model.map(str::to_owned),
                at,
                resume,
            }));
        }
        self.live_turn(host, method, p, at);
        Ok(None)
    }
    pub fn resume_live(&mut self, host: &mut impl Host, mut call: LiveCall) -> Result<(), String> {
        let mode = Mode::Live(call.model.as_deref(), call.at);
        self.project(host, &call.method, &call.p, mode, &mut call.resume)?;
        self.live_turn(host, &call.method, &call.p, call.at);
        Ok(())
    }
    /// Runs a live root turn's clocks; its completion sends the duration row.
    fn live_turn(&mut self, host: &mut impl Host, method: &str, p: &Value, at: i64) {
        if self.parent.is_none()
            && p["threadId"] == self.thread
            && matches!(method, "turn/started" | "turn/completed")
        {
            if let Some(turn) = text(&p["turn"], "id") {
                let complete =
                    (method == "turn/completed").then_some(p["turn"]["status"] == "completed");
                if let Some(body) = host.turn_clock(turn, at, complete) {
                    self.send(host, &format!("duration:{turn}"), body, None);
                }
            }
        }
    }
    pub fn title_revision(&self) -> u64 {
        self.revision.load(Ordering::Relaxed)
    }
    /// Sequential replay: each awaited lookup resolves through `host`.
    pub fn history(&mut self, host: &mut impl Host, thread: &Value) -> Result<(), String> {
        let mut cursor = ReplayCursor::new(thread["turns"].clone(), self.title_revision(), true);
        while self.advance(&mut cursor, host)? == Step::Yield {
            if let Some((id, content)) = cursor.alias_request() {
                let aliases = host.committed(id, content);
                cursor.resolve_alias(aliases);
            }
            if let Some((turn, item)) = cursor.compaction_request() {
                let found = host.compaction(&self.thread, turn, item, true);
                cursor.resolve_compaction(found);
            }
        }
        Ok(())
    }
    /// Runs `cursor` up to the next point where TS `history()` awaits: each
    /// item start, each eligible item completion, the final child lifecycle
    /// and the alias/image/compaction lookups inside `project()`, including
    /// steps that emit nothing. Effects TS sends without an await between
    /// them stay in one segment. A pending alias or compaction lookup must
    /// be resolved (`ReplayCursor::resolve_alias`,
    /// `ReplayCursor::resolve_compaction`) before the next call.
    pub fn advance(
        &mut self,
        cursor: &mut ReplayCursor,
        host: &mut impl Host,
    ) -> Result<Step, String> {
        if let Some(mut call) = cursor.call.take() {
            let mode = Mode::Replay {
                sends: cursor.sends,
            };
            let flow = self.project(host, call.method, &call.p, mode, &mut call.resume)?;
            cursor.sent = flow == Flow::Sent;
            if flow != Flow::Done {
                cursor.call = Some(call);
            }
            return Ok(Step::Yield);
        }
        loop {
            match cursor.stage {
                Stage::Begin => {
                    if !cursor.turns.is_array() {
                        cursor.stage = Stage::Done;
                        return Ok(Step::Done);
                    }
                    let legacy = host.current_metadata()["codexLegacyTurns"].clone();
                    // Until bind captures the legacy turns, any replay (e.g. a
                    // hub reconnect) would re-insert them.
                    if !falsy(&legacy)
                        && falsy(&legacy[self.parent.as_deref().unwrap_or(&self.thread)])
                    {
                        cursor.stage = Stage::Done;
                        return Ok(Step::Done);
                    }
                    cursor.stored = legacy[&self.thread]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|v| v.as_str().map(str::to_owned))
                        .collect();
                    cursor.stage = Stage::Start(0, 0);
                }
                Stage::Start(t, i) => {
                    let Some(turn) = cursor.turns.get(t) else {
                        cursor.stage = Stage::Lifecycle;
                        continue;
                    };
                    // The legacy launcher already stored this turn without stable ids.
                    let stored = i == 0 && cursor.is_stored(text(turn, "id").unwrap_or(""));
                    let item = turn["items"].as_array().and_then(|items| items.get(i));
                    let Some(item) = item.filter(|_| !stored) else {
                        cursor.stage = Stage::Start(t + 1, 0);
                        continue;
                    };
                    let key = format!(
                        "{}:{}",
                        text(turn, "id").unwrap_or("thread"),
                        text(item, "id").unwrap_or("undefined")
                    );
                    if self.parent.is_none()
                        && item["id"].is_string()
                        && !self.titles.contains(&key)
                    {
                        if let Some(title) = requested_title(item) {
                            self.pending.insert(key, title);
                        }
                    }
                    let p = json!({"threadId":self.thread,"turnId":turn["id"],"item":item});
                    cursor.stage = Stage::Complete(t, i);
                    return self.start(host, cursor, "item/started", p);
                }
                Stage::Complete(t, i) => {
                    cursor.stage = Stage::Start(t, i + 1);
                    let turn = &cursor.turns[t];
                    let item = &turn["items"][i];
                    // Active snapshots can contain partial assistant text. Do not
                    // settle it under the final stable id and suppress completion.
                    if turn["status"] != "inProgress"
                        || item["status"] == "completed"
                        || item["type"] == "userMessage"
                        || !async_questions::questions(&self.thread, item).is_empty()
                    {
                        if self.parent.is_none() {
                            let key = format!(
                                "{}:{}",
                                text(turn, "id").unwrap_or("thread"),
                                text(item, "id").unwrap_or("undefined")
                            );
                            if let Some(title) =
                                successful_title(item, None).filter(|_| item["id"].is_string())
                            {
                                cursor.latest = Some(title);
                                self.titles.insert(key.clone());
                            }
                            self.pending.remove(&key);
                        }
                        let p = json!({"threadId":self.thread,"turnId":turn["id"],"item":item});
                        return self.start(host, cursor, "item/completed", p);
                    }
                }
                Stage::Lifecycle => {
                    cursor.stage = Stage::Title;
                    // Trace replay creates an agent card even when its engine is
                    // unloaded. Restore the latest active/terminal state without
                    // overriding newer live events.
                    if !cursor.replay_child_lifecycle || self.parent.is_none() {
                        continue;
                    }
                    let turns = cursor
                        .turns
                        .as_array()
                        .map(Vec::as_slice)
                        .unwrap_or_default();
                    let Some((last, previous)) = turns.split_last() else {
                        continue;
                    };
                    // A snapshot containing the observed turn is at least as recent
                    // as that turn's start; an absent ID means newer work already
                    // arrived.
                    let includes_current = self
                        .latest_child_turn
                        .as_ref()
                        .is_none_or(|current| turns.iter().any(|t| t["id"] == current.as_str()));
                    if includes_current
                        && text(last, "id").is_some_and(|id| !cursor.is_stored(id))
                        && matches!(
                            last["status"].as_str(),
                            Some("inProgress" | "completed" | "failed" | "interrupted")
                        )
                    {
                        for turn in previous {
                            if let Some(id) = text(turn, "id") {
                                self.superseded_child_turns.insert(id.to_owned());
                            }
                        }
                        let method = if last["status"] == "inProgress" {
                            "turn/started"
                        } else {
                            "turn/completed"
                        };
                        let p = json!({"threadId":self.thread,"turn":last});
                        return self.start(host, cursor, method, p);
                    }
                }
                Stage::Title => {
                    cursor.stage = Stage::Done;
                    // Repair sessions created while remote title projection was
                    // missing, never replacing an existing or newer display title.
                    let metadata = host.current_metadata();
                    let has_title = [&metadata["name"], &metadata["summary"]["text"]]
                        .iter()
                        .any(|s| s.as_str().is_some_and(|s| !s.trim().is_empty()));
                    if let Some(title) = cursor
                        .latest
                        .take()
                        .filter(|_| self.title_revision() == cursor.revision && !has_title)
                    {
                        self.rename(host, title, cursor.revision, true);
                    }
                    return Ok(Step::Done);
                }
                Stage::Done => return Ok(Step::Done),
            }
        }
    }
    /// Starts a replayed `project()` call; TS awaits it even when it emits nothing.
    fn start(
        &mut self,
        host: &mut impl Host,
        cursor: &mut ReplayCursor,
        method: &'static str,
        p: Value,
    ) -> Result<Step, String> {
        let mut resume = Resume::Start;
        let mode = Mode::Replay {
            sends: cursor.sends,
        };
        let flow = self.project(host, method, &p, mode, &mut resume)?;
        cursor.sent = flow == Flow::Sent;
        if flow != Flow::Done {
            cursor.call = Some(Call { method, p, resume });
        }
        Ok(Step::Yield)
    }
    /// One TS `project()` call. A replay returns `Flow::Await` where TS awaits
    /// a lookup and, when yielding at sends, `Flow::Sent` after each row,
    /// leaving `resume` at that point; a live call runs its image and
    /// compaction lookups inline and stops only at a root user message's
    /// alias lookup.
    fn project(
        &mut self,
        host: &mut impl Host,
        method: &str,
        p: &Value,
        mode: Mode,
        resume: &mut Resume,
    ) -> Result<Flow, String> {
        if method.starts_with("codex/event/") {
            return Ok(Flow::Done);
        }
        let (model, at, history, split) = match mode {
            Mode::Live(model, at) => (model, at, false, false),
            Mode::Replay { sends } => (None, 0, true, sends),
        };
        let item = &p["item"];
        let turn = text(p, "turnId").or_else(|| text(&p["turn"], "id"));
        let item_id = text(item, "id").or_else(|| text(p, "itemId"));
        loop {
            match resume {
                Resume::Start => {
                    let questions = async_questions::questions(&self.thread, item);
                    if !questions.is_empty() {
                        if method != "item/completed" {
                            return Ok(Flow::Done);
                        }
                        *resume = Resume::Questions(questions.iter().map(|q| (q["id"].as_str().unwrap().to_owned(), json!({"type":"tool-call","name":"request_user_input","callId":q["id"],"input":q["input"]}))).collect());
                        continue;
                    }
                    if method == "item/completed" {
                        host.observed(&self.thread, item);
                    }
                    if let Some(t) = turn {
                        if let Some(m) = model.filter(|_| method == "turn/started") {
                            self.models.entry(t.into()).or_insert(m.into());
                        }
                        if let Some(m) = text(p, "toModel").filter(|_| method == "model/rerouted") {
                            self.models.insert(t.into(), m.into());
                        }
                    }
                    *resume = Resume::Lifecycle;
                    if self.parent.is_none()
                        && matches!(method, "item/started" | "item/completed")
                        && item["type"] == "userMessage"
                    {
                        if let Some(id) = user_id(&self.thread, item, item_id) {
                            *resume = Resume::Alias { id, result: None };
                            return Ok(Flow::Await);
                        }
                    }
                }
                Resume::Questions(sends) => {
                    while let Some((key, body)) = sends.pop_front() {
                        if self.send(host, &key, body, turn) && split {
                            return Ok(Flow::Sent);
                        }
                    }
                    host.observed(&self.thread, item);
                    return Ok(Flow::Done);
                }
                Resume::Alias { id, result } => {
                    let members = result
                        .take()
                        .ok_or("Codex alias lookup was not resolved")??;
                    *resume = Resume::members(id, item, members);
                }
                Resume::Members { members, boundary } => {
                    while let Some(member) = members.front() {
                        let id = member["id"]
                            .as_str()
                            .ok_or("Invalid queue member")?
                            .to_owned();
                        if let Some(boundary) = boundary.take() {
                            let turns = json!(self.turns);
                            host.metadata(Box::new(move |m| {
                                let mut m = m.clone();
                                m["conversationHistoryTurns"] = turns.clone();
                                if boundary {
                                    m["conversationHistoryPoints"][&id] = json!(true);
                                }
                                m
                            }));
                            members.pop_front();
                            continue;
                        }
                        *boundary = Some(turn.is_some_and(|t| {
                            self.turns
                                .iter()
                                .find(|(_, v)| *v == t)
                                .is_none_or(|(first, _)| *first == id)
                        }));
                        if let Some(t) = turn {
                            self.turns.insert(id.clone(), t.into());
                        }
                        let mut s = input_text(&member["input"]);
                        let replies = async_questions::replies(&s);
                        if !replies.is_empty() {
                            s = replies
                                .iter()
                                .map(|r| {
                                    [text(r, "question"), text(r, "answer")]
                                        .into_iter()
                                        .flatten()
                                        .collect::<Vec<_>>()
                                        .join("\n")
                                })
                                .collect::<Vec<_>>()
                                .join("\n\n");
                        }
                        if !s.is_empty() {
                            host.user(&id, &s);
                            if split {
                                return Ok(Flow::Sent);
                            }
                        }
                    }
                    *resume = Resume::Lifecycle;
                }
                Resume::Lifecycle => {
                    *resume = Resume::Convert;
                    if self.parent.is_some()
                        && matches!(method, "turn/started" | "turn/completed")
                        && self.child_lifecycle(host, method, &p["turn"], turn, history)
                        && split
                    {
                        return Ok(Flow::Sent);
                    }
                }
                Resume::Convert => {
                    *resume = Resume::Events {
                        events: self.converter.notification(method, p),
                        next: 0,
                        lookup: Lookup::None,
                        sends: None,
                    };
                }
                Resume::Events {
                    events,
                    next,
                    lookup,
                    sends,
                } => {
                    while let Some(e) = events.get(*next) {
                        if sends.is_none() {
                            let ty = text(e, "type").unwrap_or("");
                            let part = item_id
                                .or(text(e, "call_id"))
                                .map(str::to_owned)
                                .unwrap_or_else(|| hash(&stringify(e)));
                            let key = format!("{}:{part}:{ty}", turn.unwrap_or("thread"));
                            if matches!(lookup, Lookup::None) {
                                if !history && self.parent.is_none() {
                                    host.generation_event(e, at);
                                }
                                // TS awaits these lookups whatever they find.
                                match (ty, turn.zip(item_id), text(e, "saved_path path")) {
                                    ("context_compacted", Some((t, i)), _) if history => {
                                        *lookup = Lookup::Compaction(t.into(), i.into());
                                        return Ok(Flow::Await);
                                    }
                                    ("context_compacted", Some((t, i)), _) => {
                                        *lookup = Lookup::Found(host.compaction(
                                            &self.thread,
                                            t,
                                            i,
                                            false,
                                        ));
                                    }
                                    ("generated_image" | "viewed_image", _, Some(path)) => {
                                        let id = hash(&format!("{}:{key}", self.thread));
                                        let found = host.image(path, &id, text(e, "file_name"));
                                        if history {
                                            *lookup = Lookup::Image(found);
                                            return Ok(Flow::Await);
                                        }
                                        *lookup = Lookup::Found(found);
                                    }
                                    _ => {}
                                }
                            }
                            let found = match std::mem::replace(lookup, Lookup::None) {
                                Lookup::Compaction(..) => {
                                    return Err(
                                        "Codex history compaction lookup was not resolved".into()
                                    )
                                }
                                Lookup::Image(found) | Lookup::Found(found) => found,
                                Lookup::None => None,
                            };
                            *sends = Some(self.event(e, key, turn, item_id, history, found).into());
                        }
                        while let Some(out) = sends.as_mut().and_then(VecDeque::pop_front) {
                            if self.perform(host, out, turn) && split {
                                return Ok(Flow::Sent);
                            }
                        }
                        *sends = None;
                        *next += 1;
                    }
                    *resume = Resume::Agents(0);
                }
                Resume::Agents(next) => {
                    let agents: Vec<_> = item["agentsStates"]
                        .as_object()
                        .filter(|_| item["type"] == "collabAgentToolCall")
                        .into_iter()
                        .flatten()
                        .collect();
                    while let Some((agent, state)) = agents.get(*next) {
                        *next += 1;
                        let mut b = json!({"type":"agent-run-update","agentId":agent,"cardId":format!("codex-agent:{agent}"),"status":match text(state,"status"){Some("completed")=>"completed",Some("errored")=>"failed",_=>"running"},"input":item,"scope":{"role":"child","threadId":agent,"parentThreadId":self.thread},"scope_role":"child","thread_id":agent});
                        copy_fields(&mut b, state, &[("summary", "message")]);
                        let key = format!(
                            "agent:{agent}:{}:{method}:{}",
                            item_id.unwrap_or("undefined"),
                            stringify(state)
                        );
                        if self.send(host, &key, b, turn) && split {
                            return Ok(Flow::Sent);
                        }
                    }
                    return Ok(Flow::Done);
                }
            }
        }
    }
    fn perform(&mut self, host: &mut impl Host, out: Out, turn: Option<&str>) -> bool {
        match out {
            Out::Agent(key, body) => self.send(host, &key, body, turn),
            Out::Status(key, body) => {
                let new = self.emitted.insert(key);
                if new {
                    host.status(body);
                }
                new
            }
        }
    }
    /// The rows of one converted event; `found` is its awaited lookup result.
    fn event(
        &self,
        e: &Value,
        mut key: String,
        turn: Option<&str>,
        item_id: Option<&str>,
        history: bool,
        found: Option<Value>,
    ) -> Vec<Out> {
        let call = text(e, "call_id");
        let ty = text(e, "type").unwrap_or("");
        let mut body = match ty {
            "agent_message" => json!({"type":"message","message":e["message"]}),
            "agent_reasoning" => json!({"type":"reasoning","message":e["text"]}),
            "exec_command_begin" => {
                json!({"type":"tool-call","name":"CodexBash","callId":call,"input":e})
            }
            "exec_command_end" => {
                let failed = matches!(
                    text(e, "status"),
                    Some("failed" | "cancelled" | "canceled" | "declined" | "interrupted")
                ) || e["exit_code"].as_f64().is_some_and(|n| n != 0.)
                    || text(e, "error").is_some();
                let mut output = e.clone();
                copy_fields(&mut output, e, &[("stdout", "output")]);
                json!({"type":"tool-call-result","callId":call,"output":output,"is_error":failed})
            }
            "patch_apply_begin" => {
                let mut input = json!({});
                copy_fields(
                    &mut input,
                    e,
                    &[("changes", "changes"), ("auto_approved", "auto_approved")],
                );
                json!({"type":"tool-call","name":"CodexPatch","callId":call,"input":input})
            }
            "patch_apply_end" => {
                let mut out = json!({});
                copy_fields(
                    &mut out,
                    e,
                    &[
                        ("stdout", "stdout"),
                        ("stderr", "stderr"),
                        ("success", "success"),
                    ],
                );
                json!({"type":"tool-call-result","callId":call,"output":out})
            }
            "mcp_tool_call_begin" => {
                let i = &e["invocation"];
                json!({"type":"tool-call","name":format!("mcp__{}__{}",text(i,"server").unwrap_or("null"),text(i,"tool").unwrap_or("null")),"callId":call,"input":i["arguments"]})
            }
            "mcp_tool_call_end" => {
                let r = &e["result"];
                let out = field_or(r, "Ok Err", r);
                let mut b = json!({"type":"tool-call-result","callId":call,"is_error":r.get("Err").is_some()});
                if e.get("result").is_some() {
                    b["output"] = out.clone();
                }
                b
            }
            "codex_tool_call_begin" => {
                json!({"type":"tool-call","name":e["name"],"callId":call,"input":field(e,"input arguments")})
            }
            "codex_tool_call_end" => {
                json!({"type":"tool-call-result","callId":call,"output":e["output"],"is_error":e["is_error"]})
            }
            "compaction_started" => {
                if history {
                    return vec![];
                }
                if self.parent.is_none() {
                    return vec![Out::Status(
                        key,
                        json!({"type":"message","message":"📦 Compaction started"}),
                    )];
                }
                json!({"type":"compaction_started","statusText":"📦 Compaction started"})
            }
            "context_compacted" | "token_count" | "thread_goal_updated" | "thread_goal_cleared" => {
                if let Some(info) = found.filter(|_| ty == "context_compacted") {
                    let mut b = merge(json!({"type":"compact-summary"}), &info);
                    b["summary"] = json!(text(&info, "summary").unwrap_or(""));
                    b["compactionId"] = json!(format!("codex:{}:{key}", self.thread));
                    return vec![Out::Agent(format!("{key}:summary"), b)];
                }
                let mut b = e.clone();
                if ty == "token_count" {
                    if let Some(m) = turn.and_then(|t| self.models.get(t)) {
                        b["model"] = json!(m);
                    }
                }
                merge(
                    b,
                    &json!({"flavor":"codex","scope":{"role":"parent","threadId":self.thread},"scope_role":"parent","thread_id":self.thread}),
                )
            }
            "proposed_plan" => {
                let (Some(t), Some(i)) = (turn, item_id) else {
                    return vec![];
                };
                let id = plan::proposal_id(&self.thread, t, i);
                return vec![
                    Out::Agent(
                        key.clone(),
                        json!({"type":"tool-call","name":"ExitPlanMode","callId":id,"input":{"plan":e["plan"]}}),
                    ),
                    Out::Agent(
                        format!("{key}:result"),
                        json!({"type":"tool-call-result","callId":id,"output":null}),
                    ),
                ];
            }
            "plan_update" => {
                let id = turn.map_or_else(
                    || "codex-plan-state".to_string(),
                    |t| format!("codex-plan-state:{t}"),
                );
                let input = json!({"plan":e["plan"],"source":"codex"});
                return vec![
                    Out::Agent(
                        key.clone(),
                        json!({"type":"tool-call","name":"update_plan","callId":id,"input":input}),
                    ),
                    Out::Agent(
                        format!("{key}:result"),
                        json!({"type":"tool-call-result","callId":id,"output":merge(input,&json!({"status":"updated"}))}),
                    ),
                ];
            }
            "generated_image" | "viewed_image" => {
                let Some(i) = found else {
                    return vec![];
                };
                let mut b = json!({"type":"generated-image","imageId":i["id"],"fileName":i["fileName"],"mimeType":i["mimeType"]});
                if ty == "viewed_image" {
                    b["source"] = json!({"ingress":"tool_result","flavor":"codex","toolName":"view_image","toolCallId":call});
                }
                b
            }
            "task_failed" => {
                // A status-only snapshot should not add a generic error before
                // the queued native completion supplies the actual failure.
                if history && falsy(&e["error"]) && falsy(&e["message"]) {
                    return vec![];
                }
                let message = format!(
                    "Codex error: {}",
                    text(e, "error message").unwrap_or("Turn failed")
                );
                // Identical rendered child failures are one transcript row.
                if self.parent.is_some() {
                    key = format!("error:{}:{}", turn.unwrap_or("thread"), hash(&message));
                }
                json!({"type":"message","message":message})
            }
            _ => return vec![],
        };
        if body["type"] == "tool-call-result"
            && ty == "codex_tool_call_end"
            && e.get("output").is_none()
        {
            body.as_object_mut().unwrap().remove("output");
        }
        vec![Out::Agent(key, body)]
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[derive(Default)]
    struct Sink {
        events: Vec<Value>,
        metadata: Value,
    }
    impl Host for Sink {
        fn current_metadata(&self) -> Value {
            self.metadata.clone()
        }
        fn agent(&mut self, id: &str, body: Value) {
            self.events.push(json!({"body":body,"id":id}));
        }
        fn user(&mut self, id: &str, message: &str) {
            self.events.push(json!({"message":message,"id":id}));
        }
        fn status(&mut self, body: Value) {
            self.events.push(json!({"body":body}));
        }
        fn metadata(&mut self, f: Box<dyn Fn(&Value) -> Value + Send + Sync>) {
            self.metadata = f(&self.metadata);
        }
        fn committed(&mut self, id: &str, _: &Value) -> Result<Option<Vec<Value>>, String> {
            Ok((id == "batch")
                .then(|| vec![json!({"id":"orig","input":[{"type":"text","text":"accepted"}]})]))
        }
        fn observed(&mut self, _: &str, _: &Value) {}
        fn image(&mut self, _: &str, id: &str, name: Option<&str>) -> Option<Value> {
            Some(json!({"id":id,"fileName":name,"mimeType":"image/png"}))
        }
        fn compaction(&mut self, _: &str, _: &str, id: &str, _: bool) -> Option<Value> {
            (id == "compact").then(|| json!({"summary":"native summary"}))
        }
        fn generation_event(&mut self, _: &Value, _: i64) {}
        fn turn_clock(&mut self, _: &str, _: i64, _: Option<bool>) -> Option<Value> {
            None
        }
    }
    #[test]
    fn typescript_projection_ids_and_replay() {
        let out = std::process::Command::new("bun")
            .arg("src/flavors/codex/projection_vectors.ts")
            .current_dir(env!("CARGO_MANIFEST_DIR"))
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        let cases: Vec<Value> = serde_json::from_slice(&out.stdout).unwrap();
        for case in cases {
            let mut sink = Sink {
                metadata: json!({}),
                ..Default::default()
            };
            let mut projection = Projection::new(
                "🧪".into(),
                text(&case, "parent").map(String::from),
                &sink.metadata,
            );
            for op in case["operations"].as_array().unwrap() {
                match op[0].as_str().unwrap() {
                    "history" => projection.history(&mut sink, &op[1]).unwrap(),
                    "reset" => projection.reset(),
                    method => projection
                        .notification(&mut sink, method, &op[1], None, 0)
                        .unwrap(),
                }
            }
            assert_eq!(sink.events.len(), case["events"].as_array().unwrap().len());
            for (actual, expected) in sink.events.iter().zip(case["events"].as_array().unwrap()) {
                assert_eq!(actual, expected);
            }
            assert_eq!(sink.metadata, case["metadata"]);
        }
    }
}
