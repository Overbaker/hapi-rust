# Design: close the Rust wrapper gaps left by the upstream v0.37.3 merge

## Context

The TypeScript wrapper (`cli/src`) is the reference. Rust must produce the same observable behaviour, proved by the existing parity layers: the Bun-driven Codex model suites (`crates/hapi-session-wrapper/src/flavors/codex/model_parity.test.ts` via `model_tests.rs`), Rust unit and fixture tests, the cross-language discovery fixture (`crates/hapi-wrapper-core/src/rpc/handlers/tests_discovery.rs`), and process-level parity (`bun run test:parity`, goldens recorded from TS with `bun run parity:record`).

Inputs: proposal.md; codex (astra, ultra) integration analysis; claude (Fable, max) analysis of G1 (G2–G4 not finished, quota/exit). User decisions: G1 uses a resumable replay cursor in production and in the harness; one change, delivered on draft PR #59, smallest-risk gaps first.

## Global constraints

- No TypeScript behaviour change. New TS tests are allowed only to pin existing TS behaviour (oracles for G3, G4).
- No test is skipped, weakened, or normalised to hide a difference. `rustKnownGaps.ts` gets no new behavioural allowance; the agy MCP bridge command stays the only named packaging exception, and new agy scenario names are added to the set that inherits it.
- No sleeps or timing-based ordering in tests; use explicit fences (send, ACK, enqueue, attempt, retirement, ready).
- New goldens are recorded from TS only, scoped to the new scenario names, recorded twice to confirm determinism.
- Commit order on `sync/upstream-20261210`: G4, G3, G2a, G2b, G2c, G1, each as its own commit; `cargo fmt`, `cargo clippy --workspace --all-targets -- -D warnings` clean at every commit.

## G4 — `parentSessionId` on reopen

Add `"parentSessionId"` to the preserved-key list in `metadata::existing` (`crates/hapi-wrapper-core/src/session/metadata.rs:255`, next to `forkedFrom`). `Overrides::patch` stays last, so an explicit override replaces or removes it. Preservation is by key presence, no validation or trimming. The reducer is already applied by `bootstrap.rs` for the initial result, the runner report, and each versioned write, so no flavor code changes.

Tests:
- TS oracle `cli/src/agent/sessionFactory.test.ts`: case "reopen preserves parentSessionId unless overridden" (stored absent/P × override omitted/Q/removed, ambient session ID R).
- Rust `session::metadata::tests::reopen_preserves_parent_session_id` (same matrix on the pure reducer).
- Rust `tests/api_session.rs` `create_and_reopen_through_webhook`: seed the existing row with `parentSessionId` ≠ ambient ID; assert returned metadata, webhook body and flushed row.

## G3 — Claude steer re-check

In `crates/hapi-session-wrapper/src/flavors/claude/launcher.rs` `steer()`:
1. Capture `target` (the `Arc`) at entry; a target already marked aborted counts as no steerable turn.
2. Give the per-turn target an abort flag (`AtomicBool`, exposed as `mark_aborted()`/`is_aborted()` in `remote.rs`). The `abort` RPC closure sets it and enqueues `Command::Abort` in its synchronous prelude; the returned future only awaits completion.
3. Send the dispatch state through `SessionClient::begin_steer_dispatch`. After its ACK and the existing `is_dispatching` check, and before the automatic pending-decision check: if the published target is not `Arc::ptr_eq` with the captured one, or `captured.is_aborted()`, call `self.restore(&r, &ids).await` and return `fail("Active turn changed")`.
4. Keep the existing later `target.steer()` failure path unchanged.

Receive order: `SessionClient` runs each RPC closure's synchronous prelude on the session reader in frame order (`RpcHandlerManager::start_request`) and spawns only the returned future. The `steer-queued-message` closure polls `steer()` once in its prelude, so the target capture, row reservation and dispatch emit happen on receipt. A Stop that follows a Steer, or precedes a dispatch ACK, on the wire is therefore observed in that order, as in TS. Closures must not block; a panicking prelude answers the request with `{"error":...}`.
Order then matches `claudeRemoteLauncher.ts:244–263`: reservation cancelled → target changed/aborted → automatic pending decision → echo + delivery.

Tests:
- TS oracle `cli/src/claude/claudeRemoteLauncher.steer.test.ts`: case "returns Active turn changed when the turn is replaced before the dispatch ACK" (gated ACK, replacement has a pending decision, assert precedence and restore).
- Rust `--test session_e2e` new test `steer_rechecks_active_turn_after_dispatch_ack`: hold the dispatch ACK, replace the turn (same mode hash, pending decision), release; assert error text, restored row, no stdin write, no echo, no denial. Second variant aborts the same target.

## G2a — agy inline images

New `crates/hapi-session-wrapper/src/flavors/agy/prompt_content.rs`, a port of `agyPromptContent.ts`:
- Eligible MIME (trimmed, case-insensitive): png, jpeg, jpg, webp, gif; emit `image/jpeg` for jpg.
- Read only uploads registered to this hub session through the core upload registry; open once, check regular file, size and growth on the same handle; 50 MiB aggregate decoded budget, inclusive of zero remaining.
- Output: optional text block, then image blocks in input order. Remove only the matching space-delimited `@path` token in the first header line per successfully encoded image; failures keep the reference and emit the TS notice text verbatim.
- Queue items carry their attachment snapshot (`run.rs` enqueue path, from `formatMessageWithAttachments` semantics in `runAgy.ts:161`). Batching key = settings hash + ordered attachment list; steer compatibility key = settings only (permission/model/effort).
- One builder for first delivery and steer. After building a prompt, re-check abort; after building a steer, re-check target/backend identity and pending decisions.
- ACP echo: extend `crates/hapi-wrapper-core/src/acp/backend.rs` image `user_message_chunk` handling with the TS echo token (MIME, base64 length, SHA-256 of the base64 string); the launcher uses the same token function.

Tests: Rust `flavors::agy::prompt_content::tests` (vectors ported from `agyPromptContent.test.ts`), `acp::backend::tests::image_echo_token_matches_typescript`, and TS-recorded parity scenarios `agy-image-prompt` and `agy-image-steer` (fake advertises image support, upload through the wrapper RPC).

## G2b — agy skill discovery

Implement one agy candidate enumerator in `crates/hapi-wrapper-core/src/rpc/handlers/discovery.rs`, used by both listing and `resolve_skill` when the flavor is agy, porting `skills.ts:1174` and its helpers: four ordered stages, nearest-project precedence, first matching qualified name, plugin namespaces without double qualification, `config.json` plugin enable overrides (UTF-8 BOM accepted), the five plugin manifest layouts, project-relative resolution against the declaring project then the repo root, canonical workspace boundaries for project discovery only, bounded TS filter language with literal fallback, per-scope budgets (project and user declarations budgeted independently), cycle handling that keys visits by (manifest, filter, depth). The generic `installed_plugins.json` path is not reused for agy.

Tests: extend `tests_discovery::supplied_runtime_and_discovery_roots` with an agy tree (two plugins with the same skill basename and different bodies, a nearer project duplicate, a disabled plugin re-enabled by config) comparing ordered lists and exact lookup bodies against TS through Bun; TS-recorded parity scenario `agy-skill-lookup`.

## G2c — agy wait for sign-in

- Probe: `flavors/agy/models.rs` gains `probe_account() -> Account { SignedIn, SignedOut, Inconclusive }`, uncached and cancellable, using combined stdout+stderr and the TS case-insensitive auth patterns (`agyModels.ts` `checkOutputForAuthError`), checking auth evidence even on timeout; timeout without evidence = Inconclusive. Probe timeout = the TS value (`PROBE_TIMEOUT_MS` = 15 s in `agyModels.ts`), bounded before the webhook by the runner startup deadline.
- Startup owner: `run.rs` keeps version and pre-webhook exit-86 checks. A proven SignedOut initialize result is carried across bootstrap into one interactive hub session. Before waiting, install queue arrival tracking (monotonic `u64` enqueue sequence) and Stop/Kill/queue-close handlers. Each attempt snapshots the sequence; an arrival during initialize, model probe or teardown qualifies the next retry; several arrivals trigger one retry; old queued work alone never retries.
- SignedIn probe result: exactly one immediate fresh attempt with a new process. Inconclusive: ordinary ACP failure path.
- Failed advertised resume: classify sign-in before abandoning the native ID; SignedOut waits and keeps the ID.
- Publish session-ready only after a native session ID exists. Guidance text = `agySignIn.ts` verbatim.
- Kill/terminal exit cancel pending startup and probe work and retire processes; Stop answers and leaves the retry usable; queue close ends the wait.
- Parity fake (`cli/src/parity/fakes/agy.ts`, `agyRun.ts`): scriptable probe results, per-invocation gates, a pre-ready fence so a signed-out scenario does not wait for session-ready.

Tests: Rust `flavors::agy::run::tests` transitions (signed-out wait, arrival retry, single fresh attempt, kill during each phase); TS-recorded parity scenarios `agy-signin-wait` and `agy-signin-kill`; the existing Rust-only exit-86 assertions stay.

## G1 — resumable Codex history replay

Chosen design: a replay cursor.
- `projection.rs`: split `history_at` into `ReplayCursor::new(snapshot, revision, replay_child_lifecycle)` and `Projection::advance(&mut self, cursor, host) -> Step`, where `Step` is `Yield` (a TS await boundary was reached; effects so far are committed) or `Done`. Per-invocation state (snapshot position, item phase start/complete, legacy-turn selection, latest title candidate, entry title revision) lives in the cursor; converter, emitted IDs, child watermarks, terminal map and title state stay on the per-thread `Projection`. Final child lifecycle, supersession and title eligibility are computed when the cursor reaches them.
- Yield points exactly mirror TS awaits in `cli/src/codex/shared/projection.ts` (`project()` for item start, eligible item completion, final child lifecycle, and awaited alias/image/compaction lookups), including zero-output steps. Synchronous send groups that TS emits without an await stay inside one segment.
- Production (`root_projection.rs`, `root.rs`): app-server notifications reach TS as socket macrotasks, so they interleave with `history()` only where it awaits real I/O (root user-message alias save, image registration, compaction read); every other await resolves in the same microtask drain. Rust therefore advances the cursor inside one consumer job until it stops at such a lookup or is `Done`, commits, and only there requeues the continuation behind the live notifications already admitted, each applied whole in arrival order (single per-projection FIFO in the existing root notification consumer). No microtask-count emulation and no `yield_now`-based ordering. Ownership, generation and shutdown checks stay in the existing root path. A backfill started by a notification (`history_with(..., false)`) keeps that notification after the backfill. Root-level expected orders are generated from the TS root with macrotask delivery.
- Model harness: driver ops `historyBegin` and `historyResume(token)`; each returns effects up to the next yield or send. Bun runs callbacks immediately (allowing nested `notification`/`apply` on the same model), then resumes the token. Aliases/lookups are requested per step from the host. A failed step discards only its cursor. `model_parity.test.ts` keeps the original TS assertions unchanged.

Tests: `projection::tests::typescript_projection_ids_and_replay` unchanged and green (sequential equivalence); `model_tests::original_projection_and_permission_suites` green including the interleaving case; new `root::tests::completion_during_replay_matches_typescript` (barrier after the replayed answer, completion admitted through the real consumer, raw-row assertions incl. key presence and stable IDs; plus a notification-owned trace-only backfill case).

## PBT properties

| Gap | Property | Invariant | Falsification |
|-|-|-|-|
| G1 | Scheduled replay equivalence | For equal prior state, snapshot and callback schedule, TS and Rust emit identical ordered row IDs/bodies and metadata updates | Move one injected notification across every yield point (before first item, inside a send callback, after a zero-output step, between item start/completion, before final lifecycle, after completion) with same/older/newer turn IDs; compare raw rows |
| G1 | Idempotent replay | Replaying an identical snapshot twice emits nothing new; live completion and newly available timing still emit their own rows | Replay twice, inject rename/completion, reset and hub-reset, reattach; compare IDs and key presence |
| G1 | FIFO | Live notifications admitted during a suspended replay apply in arrival order | Inject 2–5 notifications in random order per run; assert application order = arrival order |
| G2a | Prompt fidelity | ACP blocks, notices and restored draft equal TS | Generate attachment sets (image-only, empty text, mixed docs, duplicates, failed reads, budget −1/0/+1 byte); compare exact blocks |
| G2a | Delivery fidelity | Batch membership and consumed local ID equal TS | Two same-caption images with different bytes, split echoes, shorter text steer |
| G2b | List/lookup agreement | Same ordered list; each name resolves to the same body/error | Random plugin trees with duplicate basenames, overrides, cycles, depth/size bounds |
| G2b | Bounded discovery | Traversal terminates with the TS-visible set; user declarations keep their own budget | Exhaust the project budget; diamond and cycle manifests |
| G2c | Account evidence decides recovery | Same failure + probe result → same decision (wait / one fresh attempt / ordinary failure) | Auth evidence just before timeout, valid catalog, unparseable output; count ACP launches |
| G2c | Lossless, controllable wait | Queued rows survive; one retry per qualifying arrival; Kill ends with no later ready | Gate each phase; cancel one of two rows; kill before gate release |
| G3 | Stale steer cannot consume | Changed or aborted target after a good ACK → "Active turn changed", row restored, zero side effects | Hold ACK; replace with equal-hash turn with pending decision; abort variant; unchanged-target control |
| G4 | Reopen preserves parentage | Override wins; otherwise current parent presence/value is preserved on each reducer call | Matrix stored{absent,P} × override{omitted,Q,removed} × retry with changed/removed current parent |

## Risks

- G1 is the largest change and touches the root scheduler; mitigated by keeping sequential vectors byte-identical and landing it last.
- G2c changes startup ownership; mitigated by keeping exit-86 fallback assertions and fences in the fake.
- Analysis confidence is reduced: only one external model completed the full analysis (antigravity quota exhausted; claude run stopped after G1).
