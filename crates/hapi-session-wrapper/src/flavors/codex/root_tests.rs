use super::*;
use futures_util::{SinkExt, StreamExt};
use hapi_wrapper_core::{config::Config, rest::Rest};
use std::{collections::VecDeque, process::Stdio};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::UnixListener,
    process::{Child, Command},
    sync::broadcast,
    time::{sleep, timeout},
};
use tokio_tungstenite::{accept_async, tungstenite::Message};
struct Engine {
    state: Mutex<Value>,
    packets: broadcast::Sender<Value>,
    calls: Mutex<Vec<Value>>,
    connections: AtomicU64,
    deferred: tokio::sync::Notify,
}
impl Engine {
    fn start(path: &Path) -> Arc<Self> {
        let listener = UnixListener::bind(path).unwrap();
        let engine = Arc::new(Self {
            state: Mutex::new(
                json!({"settings":{"model":"mock","collaborationMode":{"mode":"default"}},"queue":[],"turns":[]}),
            ),
            packets: broadcast::channel(32).0,
            calls: Mutex::new(vec![]),
            connections: 0.into(),
            deferred: Default::default(),
        });
        let weak = Arc::downgrade(&engine);
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let Some(e) = weak.upgrade() else {
                    break;
                };
                tokio::spawn(async move {
                    let mut ws = accept_async(stream).await.unwrap();
                    let mut broadcasts = e.packets.subscribe();
                    e.connections.fetch_add(1, Ordering::Relaxed);
                    loop {
                        let response = tokio::select! {
                            notice=broadcasts.recv()=>{let Ok(v)=notice else{break};if v.is_null(){break}v},
                            packet = ws.next() => {
                                let Some(Ok(Message::Text(raw))) = packet else { break };
                                let req: Value = serde_json::from_str(raw.as_str()).unwrap();
                                e.calls.lock().unwrap().push(req.clone());
                                if req.get("id").is_none() || req.get("method").is_none() { continue; }
                                let opening={
                                    let mut s=e.state.lock().unwrap();
                                    if s["dropMethod"]==req["method"] && (s["dropThread"].is_null()||s["dropThread"]==req["params"]["threadId"]){
                                        s["dropMethod"]=Value::Null;break
                                    }
                                    if req["method"]=="initialize"{s.as_object_mut().unwrap().remove("opening")}else{None}
                                };
                                for packet in opening.as_ref().and_then(Value::as_array).into_iter().flatten(){
                                    ws.send(Message::text(packet.to_string())).await.unwrap();
                                }
                                let reply = e.reply(&req);
                                let defer = {
                                    let mut s = e.state.lock().unwrap();
                                    if s["defer"] == req["method"] {
                                        s["defer"] = Value::Null;
                                        s["heldReply"] = reply.clone();
                                        true
                                    } else {false}
                                };
                                if defer { e.deferred.notify_one(); continue; }
                                reply
                            }
                        };
                        if ws.send(Message::text(response.to_string())).await.is_err() {
                            break;
                        }
                    }
                });
            }
        });
        engine
    }
    fn reply(&self, req: &Value) -> Value {
        let p = &req["params"];
        let id = &p["threadId"];
        let mut s = self.state.lock().unwrap();
        let method = req["method"].as_str().unwrap();
        if s["reject"] == method {
            return json!({"id":req["id"],"error":{"message":"scripted rejection"}});
        }
        let result = match method {
            "initialize"
            | "turn/interrupt"
            | "turn/steer"
            | "turn/start"
            | "thread/compact/start" => json!({}),
            "thread/read" | "thread/resume" => {
                let mut t = json!({"id":id,"turns":s["turns"],"historyMode":s["historyMode"]});
                if let Some(v) = s["children"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .find(|t| t["id"] == *id)
                {
                    t = merge(t, v);
                }
                merge(s["settings"].clone(), &json!({"thread":t}))
            }
            "thread/turns/list" => json!({"data":s["turns"]}),
            "thread/list" => json!({"data":s["children"].as_array().cloned().unwrap_or_default()}),
            "thread/loaded/list" => {
                json!({"data":s["loaded"].as_array().cloned().unwrap_or_default()})
            }
            "thread/queue/list" => json!({"data":s["queue"]}),
            "thread/queue/add" => {
                let sub = json!({"id":"native","input":p["input"],"clientUserMessageId":p["clientUserMessageId"]});
                s["queue"].as_array_mut().unwrap().push(sub.clone());
                if s["lostAdd"] == true {
                    json!({})
                } else {
                    json!({"queuedSubmission":sub})
                }
            }
            "thread/queue/update" => {
                let sub = s["queue"]
                    .as_array_mut()
                    .unwrap()
                    .iter_mut()
                    .find(|v| v["id"] == p["queuedSubmissionId"])
                    .unwrap();
                sub["input"] = p["input"].clone();
                json!({"queuedSubmission":sub})
            }
            "thread/queue/delete" => {
                s["queue"] = json!([]);
                json!({"deleted":true})
            }
            "thread/settings/update" => {
                s["settings"] = merge(s["settings"].clone(), p);
                if s["holdSettings"] != true {
                    let _ = self.packets.send(json!({"method":"thread/settings/updated","params":{"threadId":id,"threadSettings":s["settings"]}}));
                }
                json!({})
            }
            "model/list" => {
                json!({"data":[{"model":"mock","defaultReasoningEffort":"high","serviceTiers":[{"id":"priority","name":"Fast"}]}]})
            }
            m => panic!("unexpected RPC {m}"),
        };
        json!({"id":req["id"],"result":result})
    }
    fn emit(&self, method: &str, p: Value) {
        self.packets
            .send(json!({"method":method,"params":p}))
            .unwrap();
    }
}
#[derive(Default)]
struct Host {
    ended: AtomicU64,
    bridge: AtomicU64,
    created: Mutex<Vec<Value>>,
    child: Mutex<Option<Arc<Root>>>,
}
impl RootHost for Host {
    fn create<'a>(
        &'a self,
        m: &'a str,
        p: Value,
        _: Option<&'a Root>,
    ) -> BoxFuture<'a, Result<Arc<Root>>> {
        self.created.lock().unwrap().push(json!([m, p]));
        async {
            self.child
                .lock()
                .unwrap()
                .clone()
                .ok_or_else(|| "No prepared child".into())
        }
        .boxed()
    }
    fn end<'a>(&'a self, _: &'a Root, _: bool, _: Option<&'a str>) -> BoxFuture<'a, Result<()>> {
        async {
            self.ended.fetch_add(1, Ordering::Relaxed);
            Ok(())
        }
        .boxed()
    }
    fn settings_for(&self, _: &str) -> Value {
        json!({})
    }
    fn instructions(&self) -> String {
        "instructions".into()
    }
    fn prepare_bridge<'a>(
        &'a self,
        _: &'a SessionClient,
        _: &'a Path,
    ) -> BoxFuture<'a, Result<Value>> {
        async {
            self.bridge.fetch_add(1, Ordering::Relaxed);
            Ok(json!({"command":"wrapper","args":["mcp"]}))
        }
        .boxed()
    }
    fn stop_bridge(&self, _: &str) {}
}
struct Fixture {
    _dir: tempfile::TempDir,
    hub: Child,
    lines: tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
    root: Arc<Root>,
    host: Arc<Host>,
    engine: Arc<Engine>,
}
impl Fixture {
    async fn new(id: &str, attached: bool) -> Self {
        Self::start(id, attached, json!({}), json!({})).await
    }
    async fn start(id: &str, attached: bool, resume: Value, activate: Value) -> Self {
        Self::start_with(id, attached, resume, activate, |_| {}).await
    }
    /// `setup` prepares the working directory before the root is bound.
    async fn start_with(
        id: &str,
        attached: bool,
        resume: Value,
        activate: Value,
        setup: impl FnOnce(&Path),
    ) -> Self {
        let dir = tempfile::tempdir().unwrap();
        setup(dir.path());
        let endpoint = dir.path().join("engine.sock");
        let engine = Engine::start(&endpoint);
        let mut hub = Command::new("bun")
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../hapi-wrapper-core/tests/session_hub.cjs"
            ))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut lines = BufReader::new(hub.stdout.take().unwrap()).lines();
        let port = lines.next_line().await.unwrap().unwrap();
        let config = Config {
            home: dir.path().into(),
            api_url: format!("http://127.0.0.1:{port}"),
            cli_api_token: "token".into(),
            extra_headers: vec![("x-fixture".into(), "extra".into())],
            machine_id: None,
        };
        let (session, events) = SessionClient::start(&config, Rest::new(&config).await.unwrap(), &json!({"id":"s","metadata":{"host":"test","path":"/tmp"},"agentState":{},"metadataVersion":1,"agentStateVersion":1})).unwrap();
        let options = Options {
            images: Default::default(),
            directory: dir.path().into(),
            cwd: dir.path().into(),
            endpoint,
            token: None,
            generation: "gen".into(),
            attached,
        };
        let host = Arc::new(Host::default());
        let root = Root::prepare(session, events, options, host.clone())
            .await
            .unwrap();
        root.bind(
            id,
            merge(json!({"model":"mock","thread":{"turns":[]}}), &resume),
            attached,
        )
        .await
        .unwrap();
        root.activate(&activate).await.unwrap();
        let mut fixture = Self {
            _dir: dir,
            hub,
            lines,
            root,
            host,
            engine,
        };
        timeout(Duration::from_secs(4), async {
            loop {
                if fixture.op("snapshot", Value::Null).await["connections"]
                    .as_u64()
                    .unwrap()
                    > 0
                {
                    break;
                }
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        fixture
    }
    async fn op(&mut self, op: &str, value: Value) -> Value {
        self.hub
            .stdin
            .as_mut()
            .unwrap()
            .write_all(format!("{}\n", json!({"op":op,"value":value})).as_bytes())
            .await
            .unwrap();
        serde_json::from_str(&self.lines.next_line().await.unwrap().unwrap()).unwrap()
    }
}
async fn until(mut check: impl FnMut() -> bool) {
    timeout(Duration::from_secs(4), async {
        while !check() {
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
}
#[tokio::test]
async fn binding_settings_new_fork_and_archive() {
    let mut f = Fixture::new("main", false).await;
    let root = f.root.clone();
    let child = Fixture::new("fork", false).await;
    *f.host.child.lock().unwrap() = Some(child.root.clone());
    assert_eq!(f.host.bridge.load(Ordering::Relaxed), 1);
    assert_eq!(
        root.config(json!({})).unwrap()["config"]["shell_environment_policy.set.HAPI_SESSION_ID"],
        "s"
    );
    let applied = root.apply_settings(&json!({"permissionMode":"autoReview","modelReasoningEffort":null,"collaborationMode":"plan"})).await.unwrap();
    assert_eq!(applied["applied"]["permissionMode"], "autoReview");
    assert_eq!(
        root.replay_settings()[0]["params"]["threadSettings"]["effort"],
        "high"
    );
    assert!(root.bind("other", json!({}), false).await.is_err());
    let turns = json!([{"id":"one","status":"completed","items":[{"type":"userMessage","id":"u","content":[{"type":"text","text":"hello"}]}]}]);
    f.engine.state.lock().unwrap()["turns"] = turns.clone();
    child.engine.state.lock().unwrap()["turns"] = turns;
    root.refresh().await.unwrap();
    let result = root
        .control("fork-conversation", json!({"latestCompleted":true}))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(result["completedTurnId"], "one");
    assert_eq!(f.host.created.lock().unwrap()[0][1]["lastTurnId"], "one");
    root.control(
        "fork-conversation",
        json!({"messageLocalId":"codex:main:user:u"}),
    )
    .await
    .unwrap();
    assert_eq!(f.host.created.lock().unwrap()[1][1]["beforeTurnId"], "one");
    root.control("clear-conversation", json!({})).await.unwrap();
    assert_eq!(f.host.created.lock().unwrap()[2][0], "thread/start");
    let result = f
        .op("rpc", json!({"method":"s:listCodexModels","params":"{}"}))
        .await;
    assert!(result.as_str().unwrap().contains("priority"));
    f.engine.emit(
        "turn/started",
        json!({"threadId":"main","turn":{"id":"live"}}),
    );
    until(|| root.state.lock().unwrap().turn.is_some()).await;
    root.control("abort", json!({})).await.unwrap();
    assert!(f
        .engine
        .calls
        .lock()
        .unwrap()
        .iter()
        .any(|c| c["method"] == "turn/interrupt" && c["params"]["turnId"] == "live"));
    root.close(true).await;
    assert_eq!(
        f.op("snapshot", Value::Null).await["row"]["metadata"]["lifecycleState"],
        "archived"
    );
    child.root.close(false).await;
}
#[tokio::test]
async fn permission_switch_keeps_workspace_write_sandbox_fields() {
    let policy = json!({"type":"workspaceWrite","networkAccess":true,"writableRoots":["D:\\Work"],"excludeTmpdirEnvVar":false,"excludeSlashTmp":false});
    let f = Fixture::start(
        "main",
        false,
        json!({"sandbox":policy.clone(),"approvalsReviewer":"auto_review"}),
        json!({}),
    )
    .await;
    let applied = f
        .root
        .apply_settings(&json!({"permissionMode":"default"}))
        .await
        .unwrap();
    assert_eq!(applied["applied"]["permissionMode"], "default");
    let sent = |f: &Fixture| {
        f.engine
            .calls
            .lock()
            .unwrap()
            .iter()
            .rev()
            .find(|c| c["method"] == "thread/settings/update")
            .unwrap()["params"]["sandboxPolicy"]
            .clone()
    };
    assert_eq!(sent(&f), policy);
    f.root
        .apply_settings(&json!({"permissionMode":"read-only"}))
        .await
        .unwrap();
    assert_eq!(sent(&f), json!({"type":"readOnly"}));
}
#[tokio::test]
async fn startup_collaboration_mode_skips_redundant_update() {
    let updates = |f: &Fixture| {
        f.engine
            .calls
            .lock()
            .unwrap()
            .iter()
            .filter(|c| c["method"] == "thread/settings/update")
            .count()
    };
    for mode in ["default", "plan"] {
        let f = Fixture::start(
            "main",
            false,
            json!({"collaborationMode":{"mode":mode}}),
            json!({"collaborationMode":mode}),
        )
        .await;
        assert_eq!(updates(&f), 0, "{mode}");
    }
    for resumed in [json!({"mode":"plan"}), Value::Null] {
        let f = Fixture::start(
            "main",
            false,
            json!({"collaborationMode":resumed}),
            json!({"collaborationMode":"default"}),
        )
        .await;
        let calls = f.engine.calls.lock().unwrap().clone();
        assert!(
            calls.iter().any(|c| c["method"] == "thread/settings/update"
                && c["params"]["collaborationMode"]["mode"] == "default"),
            "{resumed}"
        );
    }
}
#[tokio::test]
async fn live_permissions_reconnect_suspension() {
    let mut f = Fixture::new("thread", false).await;
    let r = f.root.clone();
    f.engine.packets.send(json!({"id":"approval","method":"item/tool/requestUserInput","params":{"threadId":"thread","turnId":"turn","itemId":"item","questions":[{"id":"q"}]}})).unwrap();
    let key = "gen:thread:string:approval";
    until(|| {
        r.session.agent_state.get().value["requests"]
            .get(key)
            .is_some()
    })
    .await;
    r.control(
        "permission",
        json!({"id":key,"approved":true,"answers":{"q":["A"]}}),
    )
    .await
    .unwrap();
    until(|| {
        f.engine.calls.lock().unwrap().iter().any(|v| {
            v["id"] == "approval" && v["result"]["answers"]["q"]["answers"] == json!(["A"])
        })
    })
    .await;
    f.engine.emit(
        "serverRequest/resolved",
        json!({"threadId":"thread","requestId":"approval"}),
    );
    until(|| r.session.agent_state.get().value["completedRequests"][key]["status"] == "resolved")
        .await;
    let _ = f.engine.packets.send(Value::Null);
    until(|| {
        f.engine.connections.load(Ordering::Acquire) > 1 && !r.state.lock().unwrap().reconnecting
    })
    .await;
    assert!(f
        .engine
        .calls
        .lock()
        .unwrap()
        .iter()
        .any(|c| c["method"] == "thread/resume" && c["params"]["excludeTurns"] == true));
    let ready = |v: &Value| {
        v["emitted"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|e| e["event"] == "session-ready")
            .count()
    };
    let before = ready(&f.op("snapshot", Value::Null).await);
    f.op("drop", Value::Null).await;
    timeout(Duration::from_secs(8), async {
        loop {
            if ready(&f.op("snapshot", Value::Null).await) > before {
                break;
            }
            sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap();
    r.q()
        .unwrap()
        .enqueue(
            "row",
            vec![json!({"type":"text","text":"save"})],
            false,
            None,
        )
        .await
        .unwrap();
    r.suspend().await.unwrap();
    assert_eq!(r.q().unwrap().state("row"), Some(queue::State::Released));
    r.close(false).await;
    assert_ne!(
        f.op("snapshot", Value::Null).await["row"]["metadata"]["lifecycleState"],
        "archived"
    );
}
#[tokio::test]
async fn attached_root_controls() {
    let f = Fixture::new("external", true).await;
    assert_eq!(f.host.bridge.load(Ordering::Relaxed), 0);
    assert!(f.root.config(json!({})).is_err());
    for method in [
        "clear-conversation",
        "rewind-conversation",
        "fork-conversation",
    ] {
        assert!(f
            .root
            .control(method, json!({}))
            .await
            .unwrap_err()
            .contains("owning desktop"))
    }
    f.engine
        .emit("thread/reverted", json!({"threadId":"external"}));
    until(|| f.host.ended.load(Ordering::Relaxed) == 1).await;
    assert!(f.root.stopped());
    f.root.close(false).await;
}
#[test]
fn immutable_cutoff_and_mentions() {
    for turns in [
        json!([]),
        json!([{"id":"a","status":"unknown"}]),
        json!([{"id":"a","status":"completed"},{"id":"a","status":"completed"}]),
    ] {
        assert!(latest_completed_cutoff(turns.as_array().unwrap()).is_err());
    }
    assert_eq!(latest_completed_cutoff(json!([{"id":"a","status":"completed"},{"id":"b","status":"failed"},{"id":"live","status":"inProgress"}]).as_array().unwrap()).unwrap(), "a");
}

#[tokio::test]
async fn plan_requires_fresh_evidence_and_is_submitted_once() {
    let f = Fixture::new("root", false).await;
    let r = &f.root;
    let item = json!({"id":"p","type":"plan","text":"the plan"});
    let turn = json!({"id":"t","status":"completed","items":[item]});
    let plan_id = plan::proposal_id("root", "t", "p");
    r.apply_settings(&json!({"collaborationMode":"plan"}))
        .await
        .unwrap();
    let implement = || r.control("implement-codex-plan", json!({"planId":plan_id}));
    assert_eq!(implement().await.unwrap().unwrap()["code"], "stale_plan");
    f.engine.state.lock().unwrap()["turns"] = json!([turn]);
    r.refresh().await.unwrap();
    until(|| r.session.agent_state.get().value["codexPlanProposalId"] == plan_id).await;
    f.engine.state.lock().unwrap()["holdSettings"] = json!(true);
    let mut pending = Box::pin(implement());
    tokio::select! {result=&mut pending=>panic!("early response {result:?}"),_=until(||f.engine.state.lock().unwrap()["settings"]["collaborationMode"]["mode"]=="default")=>{}}
    f.engine.emit(
        "turn/started",
        json!({"threadId":"root","turn":{"id":"competing"}}),
    );
    let settings = f.engine.state.lock().unwrap()["settings"].clone();
    f.engine.emit(
        "thread/settings/updated",
        json!({"threadId":"root","threadSettings":settings}),
    );
    assert_eq!(pending.await.unwrap().unwrap()["code"], "stale_plan");
    assert!(f.engine.state.lock().unwrap()["queue"]
        .as_array()
        .unwrap()
        .is_empty());
    f.engine.state.lock().unwrap()["holdSettings"] = json!(false);
    r.apply_settings(&json!({"collaborationMode":"plan"}))
        .await
        .unwrap();
    assert_eq!(implement().await.unwrap().unwrap(), json!({"ok":true}));
    assert_eq!(implement().await.unwrap().unwrap(), json!({"ok":true}));
    assert_eq!(
        f.engine.state.lock().unwrap()["queue"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        f.engine.state.lock().unwrap()["queue"][0]["clientUserMessageId"],
        plan::implementation_id(&plan_id)
    );
    r.close(false).await;
}
#[tokio::test]
async fn compaction_only_marks_recently_dequeued_members() {
    let f = Fixture::new("root", false).await;
    let root = &f.root;
    let q = root.q().unwrap();
    let a = vec![json!({"type":"text","text":"A"})];
    let b = vec![json!({"type":"text","text":"B"})];
    q.enqueue("a", a, false, Some("mode")).await.unwrap();
    q.enqueue("b", b, false, Some("mode")).await.unwrap();
    let batch = f.engine.state.lock().unwrap()["queue"][0].clone();
    f.engine.state.lock().unwrap()["queue"] = json!([]);
    f.engine
        .emit("thread/queue/changed", json!({"threadId":"root"}));
    f.engine
        .emit("turn/started", json!({"threadId":"root","turn":{"id":"t"}}));
    f.engine.emit(
        "item/started",
        json!({"threadId":"root","turnId":"t","item":{"id":"c","type":"contextCompaction"}}),
    );
    until(|| {
        root.session.agent_state.get().value["codexCompactionPendingMessageIds"]
            == json!(["a", "b"])
    })
    .await;
    f.engine.emit(
        "item/completed",
        json!({"threadId":"root","turnId":"old","item":{"id":"c","type":"contextCompaction"}}),
    );
    f.engine.emit("item/started", json!({"threadId":"root","turnId":"t","item":{"id":"user","type":"userMessage","clientId":batch["clientUserMessageId"],"content":batch["input"]}}));
    until(|| {
        q.state("a") == Some(queue::State::Consumed)
            && q.state("b") == Some(queue::State::Consumed)
            && root.session.agent_state.get().value["codexCompactionPendingMessageIds"] == json!([])
    })
    .await;
    root.close(false).await;
}
#[tokio::test]
async fn delayed_history_and_settings_acknowledgements() {
    let f = Fixture::new("t", false).await;
    let r = &f.root;
    f.engine.state.lock().unwrap()["defer"] = json!("thread/read");
    let mut pending = Box::pin(r.refresh());
    tokio::select! {result=&mut pending=>panic!("refresh returned early {result:?}"),_=until(||!f.engine.state.lock().unwrap()["heldReply"].is_null())=>{}}
    f.engine.emit(
        "turn/completed",
        json!({"threadId":"t","turn":{"id":"first","status":"completed"}}),
    );
    f.engine
        .emit("turn/started", json!({"threadId":"t","turn":{"id":"next"}}));
    until(|| r.state.lock().unwrap().turn.as_deref() == Some("next")).await;
    let reply = f.engine.state.lock().unwrap()["heldReply"].clone();
    f.engine.packets.send(reply).unwrap();
    pending.await.unwrap();
    assert_eq!(r.state.lock().unwrap().turn.as_deref(), Some("next"));
    until(|| {
        r.session.metadata.get().value["capabilities"]["conversationHistory"]["forkLatestCompleted"]
            == true
    })
    .await;
    f.engine.state.lock().unwrap()["holdSettings"] = json!(true);
    let config = json!({"model":"new-model"});
    let mut change = Box::pin(r.apply_settings(&config));
    tokio::select! {_= &mut change=>panic!("settings require a native update"),_=until(||f.engine.state.lock().unwrap()["settings"]["model"]=="new-model")=>{}}
    f.engine.emit(
        "thread/settings/updated",
        json!({"threadId":"t","threadSettings":{"model":"other"}}),
    );
    assert!(timeout(Duration::from_millis(20), &mut change)
        .await
        .is_err());
    f.engine.emit(
        "thread/settings/updated",
        json!({"threadId":"t","threadSettings":{"model":"new-model"}}),
    );
    assert_eq!(change.await.unwrap()["applied"]["model"], "new-model");
    r.close(false).await;
}
#[tokio::test]
async fn child_discovery_paginated_history_and_optional_question() {
    let f = Fixture::new("r", false).await;
    let r = &f.root;
    let item =
        json!({"id":"qi","type":"agentMessage","delivery":"async","questions":[{"title":"what?"}]});
    {
        let mut s = f.engine.state.lock().unwrap();
        s["children"] = json!([{"id":"child","parentThreadId":"r","historyMode":"full","turns":[{"id":"c","status":"inProgress","items":[item]}]}]);
        s["loaded"] = json!(["child"]);
        s["historyMode"] = json!("paginated");
    }
    r.children(true).await.unwrap();
    let questions = crate::flavors::codex::async_questions::questions("child", &item);
    let key = questions[0]["id"].as_str().unwrap();
    let qi = questions[0]["questionItemId"].as_str().unwrap();
    until(|| {
        r.session.agent_state.get().value["requests"]
            .get(key)
            .is_some()
    })
    .await;
    r.control(
        "permission",
        json!({"id":key,"approved":true,"answers":{qi:["user_note: answer"]}}),
    )
    .await
    .unwrap();
    assert!(f
        .engine
        .calls
        .lock()
        .unwrap()
        .iter()
        .any(|v| v["method"] == "turn/steer"
            && v["params"]["threadId"] == "child"
            && v["params"]["expectedTurnId"] == "c"));
    assert!(r.session.agent_state.get().value["requests"]
        .get(key)
        .is_some());
    r.refresh().await.unwrap();
    assert!(f
        .engine
        .calls
        .lock()
        .unwrap()
        .iter()
        .any(|v| v["method"] == "thread/turns/list" && v["params"]["sortDirection"] == "asc"));
    let _ = f.engine.packets.send(Value::Null);
    until(|| {
        f.engine.connections.load(Ordering::Relaxed) > 1 && !r.state.lock().unwrap().reconnecting
    })
    .await;
    assert!(
        f.engine
            .calls
            .lock()
            .unwrap()
            .iter()
            .filter(|v| v["method"] == "thread/resume" && v["params"]["threadId"] == "child")
            .count()
            >= 2
    );
    r.close(false).await;
}

#[tokio::test]
async fn hub_user_delivery_serializes_settings_and_queueing() {
    let mut f = Fixture::new("t", false).await;
    for (seq, id, msg) in [(1, "m1", "hello"), (2, "cmd", "/plan"), (3, "m2", "done")] {
        f.op("update", json!({"t":"new-message","message":{"id":id,"localId":id,"seq":seq,"createdAt":seq,"content":{"role":"user","content":{"type":"text","text":msg},"meta":{"sentFrom":"web"}}}})).await;
    }
    until(|| {
        f.engine.state.lock().unwrap()["queue"]
            .as_array()
            .unwrap()
            .len()
            == 2
    })
    .await;
    let rows = f.engine.state.lock().unwrap()["queue"].clone();
    assert_eq!(rows[0]["input"][0]["text"], "hello");
    assert_eq!(rows[1]["input"][0]["text"], "done");
    assert_eq!(
        f.root.q().unwrap().state("cmd"),
        Some(queue::State::Consumed)
    );
    f.root.control("abort", json!({})).await.unwrap();
    assert!(!f
        .engine
        .calls
        .lock()
        .unwrap()
        .iter()
        .any(|c| c["method"] == "turn/interrupt"));
    let combined = json!([{"type":"text","text":"hello"}]);
    let first = rows[0]["clientUserMessageId"].as_str().unwrap();
    assert_eq!(
        f.root
            .q()
            .unwrap()
            .original_boundary_id(first, &combined)
            .as_deref(),
        Some("m1")
    );
    f.root.close(false).await;
}
#[tokio::test]
async fn archived_latch_and_attached_validation() {
    for method in [
        "thread/reverted",
        "thread/rolledBack",
        "thread/closed",
        "thread/deleted",
    ] {
        let f = Fixture::new("external", true).await;
        f.engine.emit(method, json!({"threadId":"external"}));
        until(|| f.host.ended.load(Ordering::Relaxed) == 1).await;
        assert!(f.root.stopped());
        assert!(!f
            .engine
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|r| r["method"] == "thread/archive"));
        f.root.close(false).await;
    }
    let mut f = Fixture::new("owned", false).await;
    f.op("update", json!({"t":"update-session","id":"s","metadata":{"version":100,"value":{"path":"/tmp","host":"test","lifecycleState":"archived","archivedBy":"hub"}}})).await;
    until(|| f.host.ended.load(Ordering::Relaxed) > 0).await;
    assert!(f.root.stopped());
    f.root.close(true).await;
}
#[tokio::test]
async fn lost_plan_dispatch_and_failed_turns() {
    let f = Fixture::new("t", false).await;
    let r = &f.root;
    r.apply_settings(&json!({"collaborationMode":"plan"}))
        .await
        .unwrap();
    let id = plan::proposal_id("t", "one", "p");
    let item = json!({"id":"p","type":"plan","text":"do it"});
    for status in ["failed", "interrupted", "inProgress", "completed"] {
        f.engine.state.lock().unwrap()["turns"] =
            json!([{"id":"one","status":status,"items":[item]}]);
        r.refresh().await.unwrap();
        let allowed = r.available(&r.state.lock().unwrap());
        assert_eq!(
            allowed.as_deref(),
            (status == "completed").then_some(id.as_str())
        );
    }
    f.engine.state.lock().unwrap()["lostAdd"] = json!(true);
    for _ in 0..2 {
        let res = r
            .control("implement-codex-plan", json!({"planId":id}))
            .await
            .unwrap()
            .unwrap();
        if r.q().unwrap().state(&plan::implementation_id(&id)) == Some(queue::State::Unknown) {
            assert_eq!(res["code"], "indeterminate");
        } else {
            assert_eq!(res["ok"], true);
        }
    }
    assert_eq!(
        f.engine
            .calls
            .lock()
            .unwrap()
            .iter()
            .filter(|v| v["method"] == "thread/queue/add")
            .count(),
        1
    );
    r.close(false).await;
}

#[tokio::test]
async fn reconnect_installs_permission_generation_before_initial_packets() {
    let f = Fixture::new("root", false).await;
    f.root.withdraw();
    let request = |id| json!({"method":"item/tool/requestUserInput","id":id,"params":{"threadId":"root","turnId":"t","itemId":"q","questions":[]}});
    f.engine.state.lock().unwrap()["opening"] = json!([
        {"method":"serverRequest/resolved","params":{"threadId":"root","requestId":1}}, request(1),request(2)
    ]);
    f.root.connect().await.unwrap();
    until(|| {
        f.root.session.agent_state.get().value["requests"]
            .as_object()
            .is_some_and(|m| !m.is_empty())
    })
    .await;
    until(|| f.root.session.agent_state.get().value["requests"].is_object()).await;
    let state = f.root.session.agent_state.get().value;
    let keys = state["requests"]
        .as_object()
        .unwrap()
        .keys()
        .collect::<Vec<_>>();
    assert_eq!(keys.len(), 1);
    assert!(keys[0].ends_with(":root:number:2") && keys[0].split(':').count() == 5);
    f.root.close(false).await;
}
#[tokio::test]
async fn retries_disconnect_during_child_recovery() {
    let f = Fixture::new("root", false).await;
    {
        let mut s = f.engine.state.lock().unwrap();
        s["children"] = json!([{"id":"child","parentThreadId":"root"}]);
        s["loaded"] = json!(["child"]);
        s["dropMethod"] = json!("thread/resume");
        s["dropThread"] = json!("child");
    }
    f.engine.packets.send(Value::Null).unwrap();
    until(|| {
        f.engine.connections.load(Ordering::Relaxed) >= 3
            && !f.root.state.lock().unwrap().reconnecting
            && f.root.connected()
    })
    .await;
    f.root.close(false).await;
}
#[tokio::test]
async fn hub_resync_child_failure_ends_attached_view() {
    let mut f = Fixture::new("root", true).await;
    f.engine.state.lock().unwrap()["reject"] = json!("thread/list");
    f.op("drop", Value::Null).await;
    until(|| f.host.ended.load(Ordering::Relaxed) > 0).await;
    assert!(f.root.stopped());
    f.root.close(false).await;
}
#[tokio::test]
async fn archive_closes_admission_before_host_end() {
    let f = Fixture::new("root", false).await;
    f.root
        .receive("thread/archived".into(), json!({"threadId":"root"}));
    assert!(f.root.stopped());
    assert!(f
        .root
        .control("clear-conversation", json!({}))
        .await
        .is_err());
    assert!(f.host.created.lock().unwrap().is_empty());
    until(|| f.host.ended.load(Ordering::Relaxed) > 0).await;
    assert!(f.root.stopped());
    f.root.close(true).await;
}
#[tokio::test]
async fn sibling_traffic_cannot_project_or_answer() {
    let mut f = Fixture::new("root", false).await;
    until(|| f.root.session.agent_state.get().value["requests"].is_object()).await;
    let state = f.root.session.agent_state.get().value;
    f.engine.emit("item/completed",json!({"threadId":"sibling","turnId":"turn","item":{"type":"agentMessage","id":"sibling-item","text":"sibling-only"}}));
    f.engine.packets.send(json!({"id":"sibling-call","method":"item/tool/requestUserInput","params":{"threadId":"sibling","questions":[]}})).unwrap();
    f.engine.emit("item/completed",json!({"threadId":"root","item":{"type":"agentMessage","id":"parent-item","text":"parent-seen"}}));
    timeout(Duration::from_secs(4), async {
        loop {
            let snapshot = f.op("snapshot", Value::Null).await;
            let messages = snapshot["emitted"].to_string();
            if messages.contains("parent-seen") {
                assert!(!messages.contains("sibling-only"));
                break;
            }
            sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        state["requests"],
        f.root.session.agent_state.get().value["requests"]
    );
    assert!(f.root.responses.lock().unwrap().is_empty());
    assert!(!f
        .engine
        .calls
        .lock()
        .unwrap()
        .iter()
        .any(|p| p["id"] == "sibling-call"));
    f.root.close(false).await;
}
#[tokio::test]
async fn overlapping_refreshes_share_one_pass_and_result() {
    let f = Fixture::new("root", false).await;
    f.engine.calls.lock().unwrap().clear();
    f.engine.state.lock().unwrap()["defer"] = json!("thread/read");
    let calls = (0..5).map(|_| f.root.refresh()).collect::<Vec<_>>();
    let all = futures_util::future::join_all(calls);
    tokio::pin!(all);
    tokio::select! {_= &mut all=>panic!("unexpected completion"),_=until(||!f.engine.state.lock().unwrap()["heldReply"].is_null())=>{}}
    let reply = f.engine.state.lock().unwrap()["heldReply"].clone();
    f.engine.packets.send(reply).unwrap();
    assert!(all.await.iter().all(|r| r.is_ok()));
    assert_eq!(
        f.engine
            .calls
            .lock()
            .unwrap()
            .iter()
            .filter(|p| p["method"] == "thread/queue/list")
            .count(),
        1
    );
    f.root.close(false).await;
}
#[tokio::test]
async fn plan_reports_indeterminate_refresh_and_settings_dispatch() {
    for method in ["thread/read", "thread/queue/list", "thread/settings/update"] {
        let f = Fixture::new("root", false).await;
        f.engine.state.lock().unwrap()["turns"] = json!([{"id":"T","status":"completed","items":[{"id":"p","type":"plan","text":"plan"}]}]);
        f.root
            .apply_settings(&json!({"collaborationMode":"plan"}))
            .await
            .unwrap();
        f.engine.state.lock().unwrap()["dropMethod"] = json!(method);
        let result = f
            .root
            .control(
                "implement-codex-plan",
                json!({"planId":plan::proposal_id("root","T","p")}),
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result["code"], "indeterminate", "{method}: {result}");
        f.root.close(false).await;
    }
}
/// Message rows the hub received, in arrival order and in the shape
/// root_oracle.test.ts records: `["user", localId, text]`,
/// `["agent", localId, body]` and `["event", body]`.
fn oracle_rows(snapshot: &Value) -> Vec<Value> {
    snapshot["emitted"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["event"] == "message")
        .map(|e| {
            let (id, message) = (&e["payload"]["localId"], &e["payload"]["message"]);
            if message["role"] == "user" {
                json!(["user", id, message["content"]["text"]])
            } else if message["content"]["type"] == "event" {
                json!(["event", message["content"]["data"]])
            } else {
                json!(["agent", id, message["content"]["data"]])
            }
        })
        .collect()
}
/// Waits until every live notification admitted so far has finished.
async fn settle(root: &Root) {
    timeout(Duration::from_secs(5), root.settled())
        .await
        .unwrap();
    assert!(root.session.flush(Duration::from_secs(5)).await);
}
fn substitute(value: &Value, dir: &str) -> Value {
    serde_json::from_str(&value.to_string().replace("$DIR", dir)).unwrap()
}
/// Runs `scenario` through this root as root_oracle.test.ts runs it through
/// the TypeScript one; each replay stop admits its live notifications before
/// the replay is requeued.
async fn run_scenario(scenario: &Value) -> Value {
    let (files, ledger) = (scenario["files"].clone(), scenario["ledger"].clone());
    let mut f = Fixture::start_with(
        scenario["root"].as_str().unwrap(),
        scenario["attached"] == true,
        json!({}),
        json!({}),
        |dir| {
            for (name, content) in files.as_object().into_iter().flatten() {
                let bytes = match content.as_str().unwrap() {
                    "png" => b"\x89PNG\r\n\x1a\n\0\0\0\0".to_vec(),
                    text => text.as_bytes().to_vec(),
                };
                std::fs::write(dir.join(name), bytes).unwrap();
            }
            if !ledger.is_null() {
                std::fs::write(dir.join("s.queue.json"), ledger.to_string()).unwrap();
            }
        },
    )
    .await;
    let root = f.root.clone();
    let dir = f._dir.path().to_str().unwrap().to_owned();
    let stops = Arc::new(Mutex::new((VecDeque::<Value>::new(), 0)));
    let hook: Box<dyn FnMut() + Send> = Box::new({
        let (stops, root, dir) = (stops.clone(), Arc::downgrade(&root), dir.clone());
        move || {
            let actions = {
                let mut stops = stops.lock().unwrap();
                stops.1 += 1;
                stops.0.pop_front().unwrap_or_default()
            };
            for action in actions.as_array().into_iter().flatten() {
                match action[0].as_str().unwrap() {
                    "live" => root.upgrade().unwrap().receive(
                        action[1].as_str().unwrap().into(),
                        substitute(&action[2], &dir),
                    ),
                    "append" => std::io::Write::write_all(
                        &mut std::fs::OpenOptions::new()
                            .append(true)
                            .open(Path::new(&dir).join(action[1].as_str().unwrap()))
                            .unwrap(),
                        action[2].as_str().unwrap().as_bytes(),
                    )
                    .unwrap(),
                    kind => panic!("unknown action {kind}"),
                }
            }
        }
    });
    *root.stops.lock().unwrap() = Some(hook);
    let base = oracle_rows(&f.op("snapshot", Value::Null).await).len();
    let (mut reached, mut marks, mut held) = (vec![], vec![], false);
    for step in scenario["steps"].as_array().unwrap() {
        *stops.lock().unwrap() = (
            step["stops"].as_array().cloned().unwrap_or_default().into(),
            0,
        );
        for (key, value) in step["set"].as_object().into_iter().flatten() {
            f.engine.state.lock().unwrap()[key] = substitute(value, &dir);
        }
        if let Some(method) = step["hold"].as_str() {
            f.engine.state.lock().unwrap()["defer"] = json!(method);
            held = true;
        }
        if step["release"] == true {
            timeout(Duration::from_secs(5), f.engine.deferred.notified())
                .await
                .unwrap();
            let reply = f.engine.state.lock().unwrap()["heldReply"].take();
            f.engine.packets.send(reply).unwrap();
            held = false;
        }
        for live in step["lives"].as_array().into_iter().flatten() {
            root.receive(live[0].as_str().unwrap().into(), substitute(&live[1], &dir));
        }
        if let Some(thread) = step["replay"].as_str() {
            let snapshot = substitute(&step["snapshot"], &dir);
            let replay = root.history_with(thread, snapshot, step["lifecycle"] != false);
            timeout(Duration::from_secs(5), replay)
                .await
                .unwrap()
                .unwrap();
        }
        if step["children"] == true {
            timeout(Duration::from_secs(5), root.children(true))
                .await
                .unwrap()
                .unwrap();
        }
        if held {
            assert!(root.session.flush(Duration::from_secs(5)).await);
        } else {
            settle(&root).await;
        }
        reached.push(stops.lock().unwrap().1);
        marks.push(oracle_rows(&f.op("snapshot", Value::Null).await).len() - base);
    }
    let snapshot = f.op("snapshot", Value::Null).await;
    root.close(false).await;
    let rows = oracle_rows(&snapshot).split_off(base);
    let metadata = &snapshot["row"]["metadata"];
    json!({
        "oracle": scenario["name"],
        "rows": rows,
        "stops": reached,
        "marks": marks,
        "metadata": {
            "name": metadata["name"],
            "conversationHistoryPoints": metadata["conversationHistoryPoints"],
            "conversationHistoryTurns": metadata["conversationHistoryTurns"],
        },
    })
}
/// Runs `scenarios` through the TypeScript root (root_oracle.test.ts).
async fn typescript(scenarios: &Value) -> Vec<Value> {
    let mut child = Command::new("bun")
        .args(["test", "src/flavors/codex/root_oracle.test.ts"])
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .env("HAPI_RUST_CODEX_ROOT_ORACLE", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    input
        .write_all(scenarios.to_string().as_bytes())
        .await
        .unwrap();
    drop(input);
    let out = timeout(Duration::from_secs(60), child.wait_with_output())
        .await
        .unwrap()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|v| v["oracle"].is_string())
        .collect()
}
/// Masks the measured times of duration rows.
fn untimed(mut result: Value) -> Value {
    fn zero(v: &mut Value) {
        match v {
            Value::Number(_) => *v = json!(0),
            Value::Array(a) => a.iter_mut().for_each(zero),
            Value::Object(o) => o.values_mut().for_each(zero),
            _ => {}
        }
    }
    for row in result["rows"].as_array_mut().unwrap() {
        if row[1].as_str().is_some_and(|id| id.contains(":duration:")) {
            zero(&mut row[2]);
        }
    }
    result
}
/// Runs `scenarios` through the TypeScript root and this one, requires the
/// same rows (raw bodies and local IDs), replay stops, rows per step and
/// history metadata, and returns the TypeScript results.
async fn matches_typescript(scenarios: Value) -> Vec<Value> {
    let expected = typescript(&scenarios).await;
    let scenarios = scenarios.as_array().unwrap();
    assert_eq!(expected.len(), scenarios.len());
    for (scenario, expected) in scenarios.iter().zip(&expected) {
        assert_eq!(
            untimed(run_scenario(scenario).await),
            untimed(expected.clone()),
            "{}",
            scenario["name"]
        );
    }
    expected
}
/// The row IDs of a result without their `codex:` prefix; events by type.
fn ids(result: &Value) -> Vec<String> {
    result["rows"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| match row[0].as_str().unwrap() {
            "event" => format!("event:{}", row[1]["type"].as_str().unwrap()),
            _ => {
                let id = row[1].as_str().unwrap();
                id.strip_prefix("codex:").unwrap_or(id).to_owned()
            }
        })
        .collect()
}
fn command(id: &str) -> Value {
    json!({"id":id,"type":"commandExecution","command":"ls","exitCode":0,"status":"completed"})
}
fn answer(id: &str) -> Value {
    json!({"id":id,"type":"agentMessage","text":id,"status":"completed"})
}
fn user(id: &str, text: &str) -> Value {
    json!({"type":"userMessage","id":id,"content":[{"type":"text","text":text}]})
}
fn image(id: &str) -> Value {
    json!({"id":id,"type":"imageGeneration","savedPath":"$DIR/picture.png","status":"completed"})
}
fn title(id: &str, title: &str) -> Value {
    json!({"id":id,"type":"mcpToolCall","server":"hapi","tool":"change_title","arguments":{"title":title},"result":{"Ok":{}},"status":"completed"})
}
fn started(thread: &str, parent: Option<&str>) -> Value {
    json!(["thread/started", {"thread":{"id":thread,"parentThreadId":parent}}])
}
fn completed(thread: &str, turn: &str, item: Value) -> Value {
    json!(["item/completed", {"threadId":thread,"turnId":turn,"item":item}])
}
fn turn_event(method: &str, thread: &str, turn: Value) -> Value {
    json!([method, {"threadId":thread,"turn":turn}])
}
/// A stop action delivering a live notification.
fn live(notification: Value) -> Value {
    json!(["live", notification[0], notification[1]])
}
fn snapshot(thread: &str, turns: Value) -> Value {
    json!({"id":thread,"turns":turns})
}
#[tokio::test]
async fn completion_during_replay_matches_typescript() {
    let replayed = snapshot(
        "child",
        json!([{"id":"old-turn","status":"inProgress","items":[answer("answer"),image("img")]}]),
    );
    let completion = turn_event(
        "turn/completed",
        "child",
        json!({"id":"old-turn","status":"completed","completedAt":102}),
    );
    let reply = |id: &str, text: &str| json!({"id":id,"type":"agentMessage","text":text,"status":"completed"});
    let attached = |items: Vec<Value>| json!({"children":[{"id":"child","parentThreadId":"root","turns":[{"id":"c1","status":"inProgress","items":items}]}]});
    let c1 = |method: &str| {
        let mut turn = json!({"id":"c1","status":"inProgress"});
        if method == "turn/completed" {
            turn = json!({"id":"c1","status":"completed","completedAt":103});
        }
        turn_event(method, "child", turn)
    };
    let results = matches_typescript(json!([
        {"name":"completion at a replay stop","root":"root","files":{"picture.png":"png"},"steps":[
            {"lives":[started("child", Some("root")), turn_event("turn/started", "child", json!({"id":"old-turn","status":"inProgress"}))]},
            {"replay":"child","snapshot":replayed,"stops":[[live(completion)]]},
            {"replay":"child","snapshot":replayed},
            {"replay":"child","snapshot":replayed}
        ]},
        {"name":"trace-only backfill","root":"root","attached":true,"steps":[
            {"set":attached(vec![reply("a1","First."),reply("a2","Second.")])},
            {"lives":[c1("turn/started"), c1("turn/completed")]}
        ]},
        {"name":"backfill stopped at an image","root":"root","attached":true,"files":{"picture.png":"png"},"steps":[
            {"set":attached(vec![reply("a1","First."),image("img"),reply("a2","Second.")])},
            {"lives":[c1("turn/started")],"stops":[[live(c1("turn/completed"))]]}
        ]}
    ]))
    .await;
    // The completion lands at the image read, after the replayed answer.
    assert_eq!(
        ids(&results[0]),
        [
            "child:lifecycle:old-turn:turn/started",
            "child:old-turn:answer:agent_message",
            "child:lifecycle:old-turn:turn/completed",
            "child:old-turn:img:generated_image",
            r#"child:history:lifecycle:old-turn:turn/started:["completed",null,null]"#,
        ]
    );
    assert_eq!(results[0]["stops"], json!([0, 1, 1, 1]));
    assert_eq!(results[0]["marks"], json!([1, 5, 5, 5]));
    let restored = &results[0]["rows"][4][2];
    assert_eq!(restored.get("startedAt"), Some(&Value::Null));
    assert!(restored.get("completedAt").is_none());
    // Each backfill replays traces only; its notification follows it.
    for result in &results[1..] {
        let ids = ids(result);
        assert_eq!(ids[0], "child:c1:a1:agent_message");
        assert_eq!(
            ids[ids.len() - 2..],
            [
                "child:lifecycle:c1:turn/started",
                "child:lifecycle:c1:turn/completed"
            ]
        );
    }
    assert_eq!(results[2]["stops"], json!([0, 2]));
}
#[tokio::test]
async fn live_notifications_at_replay_stops_match_typescript() {
    let rollout = [
        json!({"type":"session_meta","payload":{"id":"child"}}),
        json!({"type":"event_msg","payload":{"type":"task_started","turn_id":"turn"}}),
    ]
    .map(|v| format!("{v}\n"))
    .concat();
    let checkpoint = [
        json!({"type":"compacted","payload":{"message":"Checkpoint body","resume_metadata":{"last_started_turn_id":"turn"}}}),
        json!({"type":"event_msg","payload":{"type":"item_completed","thread_id":"child","turn_id":"turn","item":{"type":"ContextCompaction","id":"compact"}}}),
    ]
    .map(|v| format!("{v}\n"))
    .concat();
    let running = |items: Vec<Value>| json!([{"id":"t","status":"inProgress","items":items}]);
    let child = |id: &str| completed("child", "t", answer(id));
    let results = matches_typescript(json!([
        {"name":"owned child burst","root":"root","files":{"picture.png":"png"},"steps":[
            {"lives":[started("child", Some("root"))]},
            {"replay":"child","snapshot":snapshot("child", running(vec![command("c0"),image("img"),answer("a1"),command("c2")])),
             "stops":[[live(child("L0")),live(child("L1")),live(completed("child","t",command("L2")))]]}
        ]},
        {"name":"unowned sibling","root":"root","files":{"picture.png":"png"},"steps":[
            {"lives":[started("sib", None),started("child", Some("root"))]},
            {"replay":"child","snapshot":snapshot("child", running(vec![answer("a1"),image("img"),answer("a2")])),
             "stops":[[live(completed("sib","x",answer("s1"))),live(child("L1")),
                live(turn_event("turn/completed","sib",json!({"id":"x","status":"completed"}))),live(child("L2"))]]}
        ]},
        {"name":"root turn duration","root":"root","files":{"picture.png":"png"},"steps":[
            {"lives":[turn_event("turn/started","root",json!({"id":"T2","status":"inProgress"}))]},
            {"replay":"root","snapshot":snapshot("root", json!([{"id":"T1","status":"completed","items":[answer("a1"),image("img"),answer("a2")]}])),
             "stops":[[live(turn_event("turn/completed","root",json!({"id":"T2","status":"completed"})))]]}
        ]},
        {"name":"rename","root":"root","files":{"picture.png":"png"},"steps":[
            {"replay":"root","snapshot":snapshot("root", json!([{"id":"T1","status":"completed","items":[title("t1","Replayed title"),image("img"),answer("a1")]}])),
             "stops":[[live(json!(["item/started",{"threadId":"root","turnId":"T2","item":title("t2","Live title")}])),
                live(completed("root","T2",title("t2","Live title")))]]}
        ]},
        {"name":"compaction read","root":"root","files":{"rollout.jsonl":rollout},"steps":[
            {"lives":[started("child", Some("root"))]},
            {"replay":"child","snapshot":{"id":"child","path":"$DIR/rollout.jsonl","turns":[{"id":"turn","status":"completed","items":[
                command("c0"),{"id":"compact","type":"contextCompaction"}]}]},
             "stops":[[["append","rollout.jsonl",checkpoint],live(completed("child","turn",answer("L1")))]]}
        ]},
        {"name":"compaction without a rollout","root":"root","files":{"picture.png":"png"},"steps":[
            {"replay":"root","snapshot":snapshot("root", json!([{"id":"T1","status":"completed","items":[
                {"id":"compact","type":"contextCompaction"},image("img"),answer("a1")]}])),
             "stops":[[live(completed("root","T1",answer("L1")))]]}
        ]},
        {"name":"attach replays a running sub-agent","root":"root","files":{"picture.png":"png"},"steps":[
            {"set":{"children":[{"id":"child","parentThreadId":"root","turns":running(vec![answer("a1"),image("img"),answer("a2")])}],"loaded":["child"]}},
            {"children":true,"stops":[[live(child("L1")),live(json!(["item/started",{"threadId":"child","turnId":"t","item":command("c3")}]))]]}
        ]},
        {"name":"slow live notification","root":"root","files":{"picture.png":"png"},"steps":[
            {"lives":[started("child", Some("root"))]},
            {"set":{"children":[{"id":"other","parentThreadId":"root"}]},"hold":"thread/read",
             "replay":"child","snapshot":snapshot("child", running(vec![command("c0"),image("img"),answer("a1"),command("c2")])),
             "stops":[[live(completed("other","x",answer("slow"))),live(child("L1")),live(child("L2"))]]},
            {"release":true}
        ]}
    ]))
    .await;
    let position = |result: &Value, id: &str| {
        ids(result)
            .iter()
            .position(|v| v == id)
            .unwrap_or_else(|| panic!("{} lacks {id}", result["oracle"]))
    };
    // Live rows land at the stop: after the rows before it, before the rest.
    for (n, live, before, after) in [
        (
            0,
            "child:t:L1:agent_message",
            "child:t:c0:exec_command_end",
            "child:t:img:generated_image",
        ),
        (
            1,
            "child:t:L2:agent_message",
            "child:t:a1:agent_message",
            "child:t:img:generated_image",
        ),
        (
            2,
            "root:duration:T2",
            "root:T1:a1:agent_message",
            "root:T1:img:generated_image",
        ),
        (
            3,
            "root:T2:t2:mcp_tool_call_end",
            "root:T1:t1:mcp_tool_call_end",
            "root:T1:img:generated_image",
        ),
        (
            4,
            "child:turn:L1:agent_message",
            "child:turn:c0:exec_command_end",
            "child:turn:compact:context_compacted:summary",
        ),
        (
            5,
            "root:T1:L1:agent_message",
            "root:T1:compact:context_compacted",
            "root:T1:img:generated_image",
        ),
        (
            6,
            "child:t:L1:agent_message",
            "child:t:a1:agent_message",
            "child:t:img:generated_image",
        ),
    ] {
        let result = &results[n];
        assert!(
            position(result, before) < position(result, live),
            "{}",
            result["oracle"]
        );
        assert!(
            position(result, live) < position(result, after),
            "{}",
            result["oracle"]
        );
        assert_eq!(
            result["stops"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(Value::as_u64)
                .sum::<u64>(),
            1,
            "{}",
            result["oracle"]
        );
    }
    assert!(!ids(&results[1]).iter().any(|id| id.starts_with("sib:")));
    assert_eq!(results[3]["metadata"]["name"], "Live title");
    // The replay finished while the slow notification waited for its
    // ownership lookup; the later ones waited behind it.
    let slow = &results[7];
    assert_eq!(slow["marks"], json!([0, 7, 10]));
    assert_eq!(
        ids(slow)[7..],
        [
            "other:x:slow:agent_message",
            "child:t:L1:agent_message",
            "child:t:L2:agent_message"
        ]
    );
}
#[tokio::test]
async fn live_steer_during_replay_matches_typescript() {
    let turn = |items: Vec<Value>| {
        snapshot(
            "root",
            json!([{"id":"T","status":"completed","items":items}]),
        )
    };
    let mut steer = user("u2", "steer");
    steer["clientId"] = json!("steer-1");
    let steer = live(json!(["item/started",{"threadId":"root","turnId":"T","item":steer}]));
    let queued = json!([{"type":"text","text":"queued"}]);
    let ledger = json!({"version":2,"entries":{"m1":{"input":queued,"state":"queued","batchId":"batch-1"}},
        "batches":{"batch-1":{"clientId":"batch-1","nativeId":"native-1","key":"key","state":"queued","current":0,
            "versions":[{"input":queued,"members":[{"id":"m1","input":queued}],"status":"eligible"}]}}});
    let unproven = |id: &str| {
        let mut item = user(id, "not queued");
        item["clientId"] = json!("batch-1");
        item
    };
    let items = vec![user("u1", "original"), answer("a1"), command("c1")];
    let mut with_unproven = vec![unproven("u0")];
    with_unproven.extend(items.clone());
    let results = matches_typescript(json!([
        {"name":"steer saved at the last replayed alias","root":"root","steps":[
            {"replay":"root","snapshot":turn(items.clone()),"stops":[[],[steer]]}
        ]},
        {"name":"steer saved at the first replayed alias","root":"root","steps":[
            {"replay":"root","snapshot":turn(items.clone()),"stops":[[steer]]}
        ]},
        {"name":"unproven steer","root":"root","ledger":ledger,"steps":[
            {"replay":"root","snapshot":turn(with_unproven),"stops":[[],[
                live(json!(["item/started",{"threadId":"root","turnId":"T","item":unproven("u3")}])),
                live(completed("root","T",answer("L1")))
            ]]}
        ]}
    ]))
    .await;
    // The steer's save is chained behind the replay's, which completes
    // after the replay's whole next stretch.
    assert_eq!(
        ids(&results[0]),
        [
            "root:user:u1",
            "root:user:u1",
            "root:T:a1:agent_message",
            "root:T:c1:exec_command_begin",
            "root:T:c1:exec_command_end",
            "steer-1"
        ]
    );
    assert_eq!(results[0]["stops"], json!([2]));
    assert_eq!(
        results[0]["metadata"]["conversationHistoryTurns"],
        json!({"codex:root:user:u1":"T","steer-1":"T"})
    );
    // Saved at the first alias, it lands before the replay's second save.
    assert_eq!(
        ids(&results[1])[..3],
        ["root:user:u1", "steer-1", "root:user:u1"]
    );
    // An unproven batch neither saves nor stops: the replay does not stop at
    // u0, and the steer applies at once, so the answer behind it does too.
    assert_eq!(results[2]["stops"], json!([2]));
    let ids = ids(&results[2]);
    let at = |id: &str| ids.iter().position(|v| v == id).unwrap();
    assert!(at("root:T:L1:agent_message") < at("root:T:a1:agent_message"));
}
