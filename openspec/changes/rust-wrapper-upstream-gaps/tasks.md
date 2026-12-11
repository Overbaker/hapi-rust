# Tasks: close the Rust wrapper gaps left by the upstream v0.37.3 merge

All work lands on `sync/upstream-20261210` (draft PR #59), one commit per phase, in this order. Every commit keeps `cargo fmt --check` and `cargo clippy --workspace --all-targets -- -D warnings` clean. TS is the reference: no TS behaviour change, no skipped or weakened tests.

## 1. G4 — parentSessionId on reopen

- [x] 1.1 Add the TS oracle case "reopen preserves parentSessionId unless overridden" to `cli/src/agent/sessionFactory.test.ts` (stored absent/P × override omitted/Q/removed, ambient session ID R).
  Verify: `bun run --cwd cli test src/agent/sessionFactory.test.ts -t "reopen preserves parentSessionId unless overridden"`
- [x] 1.2 Add `parentSessionId` to the preserved keys in `metadata::existing` (`crates/hapi-wrapper-core/src/session/metadata.rs`) and add `session::metadata::tests::reopen_preserves_parent_session_id` with the same matrix.
  Verify: `cargo test -p hapi-wrapper-core --lib session::metadata::tests::reopen_preserves_parent_session_id -- --exact`
- [x] 1.3 Extend `crates/hapi-wrapper-core/tests/api_session.rs` `create_and_reopen_through_webhook`: seed the existing row with a parent different from the ambient ID; assert returned metadata, webhook body and flushed row.
  Verify: `cargo test -p hapi-wrapper-core --test api_session create_and_reopen_through_webhook -- --exact`

## 2. G3 — Claude steer re-check after the dispatch ACK

- [x] 2.1 Add the TS oracle case "returns Active turn changed when the turn is replaced before the dispatch ACK" to `cli/src/claude/claudeRemoteLauncher.steer.test.ts` (gated ACK; replacement turn has a pending decision; assert precedence and restore).
  Verify: `bun run --cwd cli test src/claude/claudeRemoteLauncher.steer.test.ts -t "returns Active turn changed when the turn is replaced before the dispatch ACK"`
- [x] 2.2 Add an abort flag to the per-turn Claude target (set, with `Command::Abort` enqueued, in the `abort` RPC closure's synchronous prelude, which the session reader runs in frame order) and the `Arc::ptr_eq` + abort re-check in `launcher.rs` `steer()` after the dispatch ACK and before the pending-decision check; add `steer_rechecks_active_turn_after_dispatch_ack` (replace and abort variants, unchanged-target control) to `session_e2e`.
  Verify: `cargo test -p hapi-session-wrapper --test session_e2e steer_rechecks_active_turn_after_dispatch_ack -- --exact`

## 3. G2a — agy inline images

- [x] 3.1 Port `agyPromptContent.ts` to `crates/hapi-session-wrapper/src/flavors/agy/prompt_content.rs` with tests ported from `agyPromptContent.test.ts` (MIME set, owned uploads, same-handle size/growth checks, 50 MiB aggregate budget, header token removal, notices).
  Verify: `cargo test -p hapi-session-wrapper --lib flavors::agy::prompt_content::tests`
- [x] 3.2 Add the TS-compatible image echo token (MIME, base64 length, SHA-256 of base64) to `crates/hapi-wrapper-core/src/acp/backend.rs` with `image_echo_token_matches_typescript`.
  Verify: `cargo test -p hapi-wrapper-core --lib acp::backend::tests::image_echo_token_matches_typescript -- --exact`
- [x] 3.3 Carry attachment snapshots on queued agy items; batching key = settings + ordered attachments, steer key = settings only; one builder for prompt and steer with post-build abort / identity / pending-decision re-checks; add `flavors::agy::launcher::tests::image_batching_and_steer_keys`.
  Verify: `cargo test -p hapi-session-wrapper --lib flavors::agy::launcher::tests::image_batching_and_steer_keys -- --exact`
- [x] 3.4 Make the agy fake advertise image support, add TS-recorded scenarios `agy-image-prompt` and `agy-image-steer` (upload through the wrapper RPC), record twice for determinism, add the names to the agy known-gap scenario set.
  Verify: `PARITY_RUNTIME=ts bun run test:parity src/parity/agyParity.integration.ts -t "agy-image"`

## 4. G2b — agy skill discovery

- [x] 4.1 Implement the agy candidate enumerator in `crates/hapi-wrapper-core/src/rpc/handlers/discovery.rs` (four ordered stages, precedence, plugin overrides with BOM, five manifest layouts, project-relative resolution, canonical project boundaries, bounded filter language with literal fallback, per-scope budgets, visit key = manifest+filter+depth) and extend `tests_discovery::supplied_runtime_and_discovery_roots` with the agy tree comparing ordered lists and exact lookup bodies against TS.
  Verify: `cargo test -p hapi-wrapper-core --lib rpc::handlers::discovery::tests_discovery::supplied_runtime_and_discovery_roots -- --exact`
- [x] 4.2 Add TS-recorded parity scenario `agy-skill-lookup` with a seeded plugin tree asserting the qualified name and selected body through `skill_lookup`; record twice.
  Verify: `PARITY_RUNTIME=ts bun run test:parity src/parity/agyParity.integration.ts -t "agy-skill-lookup"`

## 5. G2c — agy wait for sign-in

- [x] 5.1 Add `probe_account()` (SignedIn / SignedOut / Inconclusive; uncached, cancellable, 15 s timeout (TS `PROBE_TIMEOUT_MS`), auth evidence checked even on timeout) to `flavors/agy/models.rs` with `flavors::agy::models::tests::probe_account_classification`.
  Verify: `cargo test -p hapi-session-wrapper --lib flavors::agy::models::tests::probe_account_classification -- --exact`
- [x] 5.2 Implement the startup owner in `flavors/agy/run.rs` + `launcher.rs`: carry SignedOut across bootstrap, monotonic enqueue sequence snapshotted per attempt, one retry per qualifying arrival, one fresh attempt on SignedIn, resume classification keeps the native ID, Stop/queue-close/Kill/terminal-exit semantics, session-ready only with a native ID; add `flavors::agy::run::tests::signin_wait_transitions`.
  Verify: `cargo test -p hapi-session-wrapper --lib flavors::agy::run::tests::signin_wait_transitions -- --exact`
- [x] 5.3 Add scriptable probe results, per-invocation gates and a pre-ready fence to `cli/src/parity/fakes/agy.ts` / `agyRun.ts`; add TS-recorded scenarios `agy-signin-wait` and `agy-signin-kill`; keep the Rust-only exit-86 assertions; record twice.
  Verify: `PARITY_RUNTIME=ts bun run test:parity src/parity/agyParity.integration.ts -t "agy-signin"`

## 6. G1 — resumable Codex history replay

- [x] 6.1 Split `Projection::history_at` into `ReplayCursor` + `Projection::advance` yielding at every TS await boundary (item start, eligible item completion, final child lifecycle, awaited alias/image/compaction lookups, zero-output steps); late-bound final lifecycle, supersession and title eligibility; sequential output unchanged.
  Verify: `cargo test -p hapi-session-wrapper --lib flavors::codex::projection::tests::typescript_projection_ids_and_replay -- --exact`
- [x] 6.2 Add `historyBegin` / `historyResume(token)` to the Rust model driver and `model_parity.test.ts` so callbacks run immediately and nested `notification`/`apply` reach the same model before resume; original TS assertions unchanged.
  Verify: `cargo test -p hapi-session-wrapper --lib flavors::codex::model_tests::original_projection_and_permission_suites -- --exact`
- [x] 6.3 Drive the cursor from `root_projection.rs` / `root.rs`: advance under the guard until a real-I/O lookup (alias save, image, compaction) or Done, commit, drop the guard, dispatch, then requeue behind admitted live work (each applied whole, arrival order) in the per-projection FIFO; notification-owned backfill keeps its notification last; add `root::tests::completion_during_replay_matches_typescript` (raw rows, key presence, stable IDs, trace-only backfill case).
  Verify: `cargo test -p hapi-session-wrapper --lib flavors::codex::root::tests::completion_during_replay_matches_typescript -- --exact`

## 7. Final verification

- [ ] 7.1 Full Rust workspace including the Bun-driven models.
  Verify: `cargo test --workspace`
- [ ] 7.2 Lint and format.
  Verify: `cargo fmt --check && cargo clippy --workspace --all-targets -- -D warnings`
- [ ] 7.3 TypeScript typecheck.
  Verify: `bun typecheck`
- [ ] 7.4 Both runtimes against all TS goldens with a fresh release binary.
  Verify: `cargo build --locked --release -p hapi-session-wrapper && PARITY_RUNTIME=both HAPI_PARITY_RUST_BIN=target/release/hapi-session-wrapper bun run test:parity`
