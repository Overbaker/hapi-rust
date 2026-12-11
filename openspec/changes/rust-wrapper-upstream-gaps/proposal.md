# Close the Rust wrapper gaps left by the upstream v0.37.3 merge

## Why

Branch `sync/upstream-20261210` merges tiann/hapi up to f19bab0f into `deploy/next` (merge d7f44120) and ports most of the TypeScript wrapper changes to the Rust session wrapper (f1ff8e4d). The Rust wrapper must match the TypeScript wrapper's observable behaviour (parity suites in `crates/hapi-session-wrapper` and `cli/src/parity`). Five behaviour gaps remain. One of them still fails `cargo test --workspace`.

## What changes

- **G1 — Codex history replay interleaving.** In TS, `SharedCodexProjection.history()` awaits each `send`, so a live `turn/completed` notification can be applied in the middle of a replay. The Rust `Projection::history_at` (`crates/hapi-session-wrapper/src/flavors/codex/projection.rs`) runs the whole replay under one lock. TS case "preserves explicit unknown timing when completion arrives during active history replay" (`cli/src/codex/shared/projection.child-history.test.ts`) fails in `flavors::codex::model_tests::original_projection_and_permission_suites`. Rust must yield at the same points as TS so notifications that arrive during replay interleave identically, in production and in the model-parity harness (`model_parity.test.ts`).
- **G2a — agy inline images** (upstream #2562, `cli/src/agy/utils/agyPromptContent.ts`): attachments become ACP image content blocks. Rust agy launcher lacks it.
- **G2b — agy Antigravity skill discovery** (upstream #2562, `cli/src/agy/agyAcpRemoteLauncher.ts`). Rust lacks it.
- **G2c — agy wait for sign-in** (upstream #2690, `cli/src/agy/agySignIn.ts` + launcher): wait for the user to sign in instead of failing. Rust lacks it (it never had the stream-json fallback).
- **G3 — Claude steer re-check.** After `steer_state(..., "dispatching")` resolves, TS re-checks `this.steerTarget !== active || active.signal.aborted` and restores the reservation with "Active turn changed" (`cli/src/claude/claudeRemoteLauncher.ts`). Rust `flavors/claude/launcher.rs` `steer()` does not.
- **G4 — `parentSessionId` on reopen.** TS `cli/src/agent/sessionFactory.ts` preserves `metadata.parentSessionId` when rebuilding metadata on reopen (explicit override wins). Rust drops it.

The agy MCP bridge command difference (`hapi-session-wrapper mcp` vs `bun <lib>/src/index.ts mcp`) stays a named known gap in `cli/src/parity/rustKnownGaps.ts`: it is an intentional packaging difference, not behaviour.

## Out of scope

No TypeScript behaviour changes; TS is the reference. Tests are not weakened or skipped. No App Bridge or company-specific code.

## Impact

`crates/hapi-session-wrapper` (codex, claude, agy flavors), `crates/hapi-wrapper-core` if metadata handling lives there, the Rust model-parity harness, `cli/src/parity/rustKnownGaps.ts`.
