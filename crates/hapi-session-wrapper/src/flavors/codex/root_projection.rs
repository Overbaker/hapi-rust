use super::*;
use crate::flavors::codex::permissions;
use projection::{ReplayCursor, Step};
use std::collections::{BTreeSet, VecDeque};
use std::io::Read;
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
use tokio::sync::{oneshot, Notify};
pub(super) struct QueuePort(pub Weak<Root>);
impl queue::Host for QueuePort {
    fn rpc<'a>(&'a self, method: &'a str, p: Value) -> BoxFuture<'a, queue::Result<Value>> {
        async move {
            self.0
                .upgrade()
                .ok_or_else(|| Error::Rejected("Codex execution is stopping".into()))?
                .request(method, p)
                .await
        }
        .boxed()
    }
    fn consumed(&self, ids: &[String], steered: bool) {
        if let Some(r) = self.0.upgrade() {
            r.session.messages_consumed(ids, false, steered);
            let ids = ids.to_vec();
            tokio::spawn(async move {
                {
                    let mut s = r.state.lock().unwrap();
                    for id in ids {
                        s.dequeued.remove(&id);
                    }
                }
                r.publish_compaction();
            });
        }
    }
    fn uncertain(&self, ids: &[String]) {
        if let Some(r) = self.0.upgrade() {
            r.session.steer_indeterminate(ids);
        }
    }
    fn mirror(&self, id: &str, input: Option<&queue::Input>) {
        if let Some(r) = self.0.upgrade() {
            let text = input.map(|v| projection::input_text(&json!(v)));
            r.session.native_queue_message(id, text.as_deref());
        }
    }
    fn requeued(&self, ids: Vec<String>) -> BoxFuture<'_, queue::Result<()>> {
        async move {
            if let Some(r) = self.0.upgrade() {
                r.session.steer_state(&ids, "queued").await;
            }
            Ok(())
        }
        .boxed()
    }
}
#[derive(Default)]
pub(super) struct Clocks {
    pub generation: GenerationLedger,
    duration: RoundDuration,
    waits: HashMap<String, u64>,
}
pub(super) struct Controls<'a>(pub &'a Root);
impl permissions::Host for Controls<'_> {
    fn root_thread(&self) -> &str {
        self.0.thread_id()
    }
    fn send(&mut self, id: &str, m: Value) {
        self.0.session.send_agent_message(m, Some(id));
    }
    fn state(&mut self, f: Box<dyn Fn(&Value) -> Value + Send + Sync>) {
        self.0.session.agent_state.update(f);
    }
    fn wait_started(&mut self, t: &str, key: &str) {
        if t == self.root_thread() {
            let mut c = self.0.clocks.lock().unwrap();
            let id = c.generation.begin_wait(now() as i64);
            c.waits.insert(key.into(), id);
        }
    }
    fn wait_ended(&mut self, _: &str, key: &str) {
        let mut c = self.0.clocks.lock().unwrap();
        if let Some(id) = c.waits.remove(key) {
            c.generation.end_wait(id, now() as i64);
        }
    }
}
fn mime(b: &[u8]) -> Option<&'static str> {
    if b.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some("image/png");
    }
    if b.starts_with(&[255, 216, 255]) {
        return Some("image/jpeg");
    }
    if b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a") {
        return Some("image/gif");
    }
    if b.starts_with(b"RIFF") && b.get(8..12) == Some(b"WEBP") {
        return Some("image/webp");
    }
    if b.get(4..8) == Some(b"ftyp") {
        let brand = std::str::from_utf8(b.get(8..12)?).ok()?;
        if b.starts_with(&[0, 0, 0]) && matches!(brand, "avif" | "avis") {
            return Some("image/avif");
        }
        return "isom iso2 iso3 iso4 iso5 iso6 mp41 mp42 mp71 avc1 avc3 hev1 hvc1 mmp4 dash msnv ndas ndsc ndsh ndsm ndsp ndss ndxc ndxh ndxm ndxp ndxs".split_whitespace().any(|s| s == brand).then_some("video/mp4");
    }
    if b.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) {
        let prefix = &b[..b.len().min(128)];
        for n in 4..prefix.len().saturating_sub(3) {
            if prefix[n..].starts_with(&[0x42, 0x82]) {
                let len = prefix[n + 2];
                if len > 128 {
                    if let Some(t) = prefix.get(n + 3..n + 3 + (len & 127) as usize) {
                        return (t == b"webm").then_some("video/webm");
                    }
                }
            }
        }
    }
    None
}
/// Work for the root notification consumer, in the order TS runs it.
pub(super) enum Work {
    /// The head of the live notification chain.
    Chained(Chained),
    /// A replay continuing after the real I/O it stopped at.
    Replay(Box<Replay>),
}
/// One entry of the TS `notifications` promise chain.
pub(super) enum Chained {
    Live(Box<Live>),
    #[cfg(test)]
    Fence(oneshot::Sender<()>),
}
pub(super) struct Live {
    pub method: String,
    pub p: Value,
    pub model: Option<String>,
    pub at: i64,
    pub generation: u64,
}
/// The TS `notifications` promise chain: one live notification at a time,
/// in arrival order.
#[derive(Default)]
pub(super) struct Chain {
    busy: bool,
    waiting: VecDeque<Chained>,
}
/// A `history()` replay stopped at real I/O.
pub(super) struct Replay {
    thread: String,
    /// The snapshot's id and rollout path, for its compaction lookups.
    source: Value,
    cursor: ReplayCursor,
    alias: Option<AliasTicket>,
    done: Option<oneshot::Sender<Result<()>>>,
}
/// Replayed user-message alias saves whose next replay stretch has not run.
/// TS chains queue ledger saves, so a live save made at such a stop
/// completes after the replay's next stretch.
#[derive(Default)]
pub(super) struct Aliases {
    state: Mutex<(u64, BTreeSet<u64>)>,
    applied: Notify,
}
pub(super) struct AliasTicket(Arc<Aliases>, u64);
impl Drop for AliasTicket {
    fn drop(&mut self) {
        self.0.state.lock().unwrap().1.remove(&self.1);
        self.0.applied.notify_waiters();
    }
}
impl Aliases {
    fn ticket(self: &Arc<Self>) -> AliasTicket {
        let mut state = self.state.lock().unwrap();
        state.0 += 1;
        let ticket = state.0;
        state.1.insert(ticket);
        AliasTicket(self.clone(), ticket)
    }
    /// Waits until every replay stretch after an alias save made before this
    /// call has run.
    pub(super) async fn settled(&self) {
        let horizon = self.state.lock().unwrap().0;
        loop {
            let applied = self.applied.notified();
            tokio::pin!(applied);
            applied.as_mut().enable();
            if self
                .state
                .lock()
                .unwrap()
                .1
                .first()
                .is_none_or(|t| *t > horizon)
            {
                return;
            }
            applied.await;
        }
    }
}
struct Sink<'a> {
    root: &'a Root,
    compact: &'a HashMap<(String, String), Value>,
}
impl projection::Host for Sink<'_> {
    fn current_metadata(&self) -> Value {
        self.root.session.metadata.get().value
    }
    fn agent(&mut self, id: &str, body: Value) {
        self.root.session.send_agent_message(body, Some(id));
    }
    fn user(&mut self, id: &str, s: &str) {
        self.root
            .session
            .send_user_message(s, &Value::Null, Some(id));
    }
    fn status(&mut self, body: Value) {
        self.root.session.send_session_event(body, None, None);
    }
    fn metadata(&mut self, update: Box<dyn Fn(&Value) -> Value + Send + Sync>) {
        self.root.session.metadata.update(update);
    }
    fn committed(&mut self, id: &str, c: &Value) -> Result<Option<Vec<Value>>> {
        self.root.committed(id, c)
    }
    fn observed(&mut self, t: &str, item: &Value) {
        self.root
            .questions
            .lock()
            .unwrap()
            .observe(&mut Controls(self.root), t, item, now());
    }
    fn image(&mut self, path: &str, id: &str, name: Option<&str>) -> Option<Value> {
        image(&self.root.options.images, path, id, name)
    }
    fn compaction(&mut self, _: &str, t: &str, id: &str, _: bool) -> Option<Value> {
        self.compact.get(&(t.into(), id.into())).cloned()
    }
    fn generation_event(&mut self, e: &Value, at: i64) {
        self.root.clocks.lock().unwrap().generation.observe(e, at);
    }
    fn turn_clock(&mut self, turn: &str, at: i64, complete: Option<bool>) -> Option<Value> {
        let mut c = self.root.clocks.lock().unwrap();
        match complete {
            None => {
                c.duration.start(turn, at);
                c.generation.start(turn, at);
                None
            }
            Some(ok) => {
                let extra = c.generation.settle(turn, at, ok);
                c.duration
                    .finish(turn, at, ok)
                    .map(|v| merge(v, &extra.unwrap_or(Value::Null)))
            }
        }
    }
}
/// Whether a `committed` lookup saved the queue ledger: an unproven batch
/// returns no members without a save.
fn saved(aliases: &Result<Option<Vec<Value>>>) -> bool {
    !matches!(aliases, Ok(Some(members)) if members.is_empty())
}
impl Root {
    fn committed(&self, id: &str, content: &Value) -> Result<Option<Vec<Value>>> {
        Ok(self
            .q()?
            .committed(id, content)
            .map_err(|e| e.to_string())?
            .map(|v| v.iter().map(|m| json!(m)).collect()))
    }
    pub(super) fn ensure_projection(&self, id: &str) {
        self.projections
            .lock()
            .unwrap()
            .entry(id.into())
            .or_insert_with(|| {
                Projection::new(
                    id.into(),
                    (id != self.thread_id()).then(|| self.thread_id().into()),
                    &self.session.metadata.get().value,
                )
            });
    }
    pub(super) async fn history(&self, id: &str, thread: Value) -> Result<()> {
        self.history_with(id, thread, true).await
    }
    /// `replay_child_lifecycle` is false for a backfill taken for a live child
    /// turn event: the queued notification owns lifecycle ordering.
    pub(super) async fn history_with(
        &self,
        id: &str,
        mut thread: Value,
        replay_child_lifecycle: bool,
    ) -> Result<()> {
        self.ensure_projection(id);
        let revision = self.projections.lock().unwrap()[id].title_revision();
        self.host.validate_history(id, &thread).await?;
        if id == self.thread_id() {
            let ids = thread["turns"]
                .as_array()
                .into_iter()
                .flatten()
                .flat_map(|turn| turn["items"].as_array().into_iter().flatten())
                .filter(|item| item["type"] == "userMessage")
                .filter_map(|item| super::projection::user_id(id, item, text(item, "id")))
                .collect();
            let queue = self.q()?.clone();
            tokio::task::spawn_blocking(move || queue.commit_history(ids))
                .await
                .map_err(|e| e.to_string())?
                .map_err(|e| e.to_string())?;
        }
        self.questions
            .lock()
            .unwrap()
            .history(&mut Controls(self), id, &thread, now());
        let source = json!({"id":thread["id"],"path":thread["path"]});
        let turns = thread.get_mut("turns").map(Value::take).unwrap_or_default();
        let mut replay = Box::new(Replay {
            thread: id.into(),
            source,
            cursor: ReplayCursor::new(turns, revision, replay_child_lifecycle),
            alias: None,
            done: None,
        });
        if self.replay_stretch(&mut replay)? == Step::Done {
            return Ok(());
        }
        #[cfg(test)]
        self.stopped_at_io();
        let (done, finished) = oneshot::channel();
        replay.done = Some(done);
        self.compaction_lookup(&mut replay).await;
        self.notify
            .send(Work::Replay(replay))
            .map_err(|_| "Codex execution is stopping")?;
        finished
            .await
            .map_err(|_| "Codex execution is stopping".to_string())?
    }
    /// Advances the replay under the projections guard until it stops at
    /// real I/O TS awaits (a saved user-message alias, an image read, a
    /// rollout read for a compaction summary) or is done. Every other TS
    /// await resolves before the next socket message is handled. The ticket
    /// of the previous alias stop is released once the stretch has run.
    fn replay_stretch(&self, replay: &mut Replay) -> Result<Step> {
        let mut projections = self.projections.lock().unwrap();
        let projection = projections.get_mut(&replay.thread).unwrap();
        let none = HashMap::new();
        let mut sink = Sink {
            root: self,
            compact: &none,
        };
        let _previous = replay.alias.take();
        loop {
            if projection.advance(&mut replay.cursor, &mut sink)? == Step::Done {
                return Ok(Step::Done);
            }
            if let Some((id, content)) = replay.cursor.alias_request() {
                let aliases = projection::Host::committed(&mut sink, id, content);
                let saved = saved(&aliases);
                replay.cursor.resolve_alias(aliases);
                if saved {
                    replay.alias = Some(self.aliases.ticket());
                    return Ok(Step::Yield);
                }
            } else if let Some((turn, item)) = replay.cursor.compaction_request() {
                if readable(&replay.source, &replay.thread, turn, item) {
                    return Ok(Step::Yield);
                }
                replay.cursor.resolve_compaction(None);
            } else if replay.cursor.image_read() {
                return Ok(Step::Yield);
            }
        }
    }
    /// Makes the compaction-summary lookup the replay stopped at.
    async fn compaction_lookup(&self, replay: &mut Replay) {
        let Some((turn, item)) = replay.cursor.compaction_request() else {
            return;
        };
        let mut summaries = self.summaries.lock().await;
        let lookup = summaries
            .entry(replay.thread.clone())
            .or_insert_with(|| Lookup::new(replay.thread.clone()));
        let found = lookup.find(&replay.source, turn, item, 1).await;
        drop(summaries);
        replay.cursor.resolve_compaction(found);
    }
    /// Continues a replay after its I/O stop; at its next stop it goes back
    /// behind the live notifications admitted meanwhile, once any rollout
    /// read it awaits has finished.
    pub(super) fn resume_replay(self: &Arc<Self>, mut replay: Box<Replay>) {
        match self.replay_stretch(&mut replay) {
            Ok(Step::Yield) => {
                #[cfg(test)]
                self.stopped_at_io();
                if replay.cursor.compaction_request().is_some() {
                    let root = self.clone();
                    tokio::spawn(async move {
                        root.compaction_lookup(&mut replay).await;
                        let _ = root.notify.send(Work::Replay(replay));
                    });
                } else {
                    let _ = self.notify.send(Work::Replay(replay));
                }
            }
            result => {
                if let Some(done) = replay.done.take() {
                    let _ = done.send(result.map(drop));
                }
            }
        }
    }
    #[cfg(test)]
    fn stopped_at_io(&self) {
        if let Some(stop) = self.stops.lock().unwrap().as_mut() {
            stop();
        }
    }
    /// Admits a live notification to the chain behind its predecessors.
    pub(super) fn admit(&self, work: Chained) {
        let mut chain = self.chain.lock().unwrap();
        if chain.busy {
            chain.waiting.push_back(work);
        } else {
            chain.busy = true;
            let _ = self.notify.send(Work::Chained(work));
        }
    }
    /// The chain's next notification, or `None` once the chain is idle.
    pub(super) fn next_chained(&self) -> Option<Chained> {
        let mut chain = self.chain.lock().unwrap();
        let next = chain.waiting.pop_front();
        chain.busy = next.is_some();
        next
    }
    /// A chained notification that reached the consumer while the chain's
    /// head was running; it runs next.
    pub(super) fn requeue_chained(&self, work: Chained) {
        self.chain.lock().unwrap().waiting.push_front(work);
    }
    pub(super) async fn project_live(
        &self,
        id: &str,
        method: &str,
        p: &Value,
        model: Option<&str>,
        at: i64,
    ) -> Result<()> {
        self.ensure_projection(id);
        let mut compact = HashMap::new();
        if method == "item/completed" && p["item"]["type"] == "contextCompaction" {
            if let (Some(t), Some(i)) = (text(p, "turnId"), text(&p["item"], "id")) {
                if let Ok(resp) = self
                    .rpc("thread/read", json!({"threadId":id,"includeTurns":false}))
                    .await
                {
                    let mut summaries = self.summaries.lock().await;
                    let lookup = summaries
                        .entry(id.into())
                        .or_insert_with(|| Lookup::new(id.into()));
                    if let Some(v) = lookup.find(&resp["thread"], t, i, 10).await {
                        compact.insert((t.into(), i.into()), v);
                    }
                }
            }
        }
        let mut sink = Sink {
            root: self,
            compact: &compact,
        };
        let call = self
            .projections
            .lock()
            .unwrap()
            .get_mut(id)
            .unwrap()
            .live(&mut sink, method, p, model, at)?;
        let Some(mut call) = call else {
            return Ok(());
        };
        if let Some((user, content)) = call.alias_request() {
            let aliases = self.committed(user, content);
            let saved = saved(&aliases);
            call.resolve_alias(aliases);
            // The save is chained behind the replayed ones, each of which
            // completes after its replay's next stretch.
            if saved {
                self.aliases.settled().await;
            }
        }
        self.projections
            .lock()
            .unwrap()
            .get_mut(id)
            .unwrap()
            .resume_live(&mut sink, call)
    }
}

/// Whether TS reads the rollout for this compaction summary (its
/// `findNow` guard); otherwise the lookup resolves without I/O.
fn readable(source: &Value, thread: &str, turn: &str, item: &str) -> bool {
    source["id"] == thread
        && text(source, "path").is_some_and(|p| Path::new(p).is_absolute())
        && !turn.is_empty()
        && !item.is_empty()
}
pub(crate) fn image(
    images: &hapi_wrapper_core::rpc::handlers::GeneratedImages,
    path: &str,
    id: &str,
    name: Option<&str>,
) -> Option<Value> {
    let path = Path::new(path);
    let mut options = std::fs::OpenOptions::new();
    #[cfg(unix)]
    options.custom_flags(libc::O_NONBLOCK);
    let mut f = options.read(true).open(path).ok()?;
    let stat = f.metadata().ok()?;
    if !stat.is_file() || stat.len() > 25 << 20 {
        return None;
    }
    let mut b = vec![0; stat.len() as usize];
    f.read_exact(&mut b).ok()?;
    let mime = mime(&b)?;
    let mut name = name
        .or_else(|| path.file_name()?.to_str())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("{id}.png"));
    if Path::new(&name).extension().is_none() {
        if let Some(ext) = path.extension().and_then(|s| s.to_str()) {
            name.push('.');
            name.push_str(ext);
        }
    }
    images
        .insert(id.into(), b, mime.into(), name.clone())
        .ok()?;
    Some(json!({"id":id,"fileName":name,"mimeType":mime}))
}
