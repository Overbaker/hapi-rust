## ADDED Requirements

### Requirement: Codex history replay interleaves live notifications like TypeScript

The Rust Codex projection SHALL replay a thread snapshot as a resumable cursor that yields at every point where `SharedCodexProjection.history()` awaits (each projected item start, each eligible item completion, the final child lifecycle, and awaited alias/image/compaction lookups, including steps that emit nothing). A live notification that becomes eligible while a replay is suspended SHALL be applied before the replay resumes. Replay state that later steps depend on (child terminal state, supersession, title eligibility) SHALL be read when the cursor reaches that step, not precomputed.

#### Scenario: completion arrives while the replayed answer is being sent
- **WHEN** turn `old-turn` has started live, a snapshot reports it `inProgress` with a completed answer item, and sending the replayed answer triggers a live `turn/completed` with `completedAt: 102`
- **THEN** the emitted `agent-run-update` rows match TypeScript: the second-to-last has `status: "completed"` and `completedAt: 102000`; the last has `status: "completed"`, `startedAt: null`, and no `completedAt` key

#### Scenario: sequential replays are unchanged
- **WHEN** no notification arrives during a replay
- **THEN** the emitted row IDs and bodies are identical to the pre-change Rust output and to TypeScript (`typescript_projection_ids_and_replay`)

#### Scenario: live-to-live order is preserved
- **WHEN** two live notifications arrive during one suspended replay
- **THEN** they are applied in arrival order before the replay resumes

### Requirement: agy prompts carry inline images

The Rust agy wrapper SHALL convert eligible image attachments into ACP image content blocks exactly as `cli/src/agy/utils/agyPromptContent.ts` does, for first delivery and for steers, when the backend advertises image prompt support.

#### Scenario: supported image attachment
- **WHEN** a queued message has a PNG, JPEG/JPG, WebP or GIF attachment registered as an upload of this hub session and the backend supports image prompts
- **THEN** the prompt contains the optional text block followed by one image block per successful attachment in input order (`image/jpeg` for JPG), and only the successfully encoded `@path` header tokens are removed

#### Scenario: unsupported or failing attachment
- **WHEN** image prompts are unsupported, the MIME type is not eligible, the file is not an owned regular upload, or the 50 MiB aggregate decoded-byte budget is exceeded
- **THEN** the original `@path` reference stays in the text and the TypeScript notice is emitted

#### Scenario: steer compatibility and batching
- **WHEN** two queued messages have identical permission/model/effort but different attachment lists
- **THEN** they are not batched together, and an image steer onto a text turn with identical settings is accepted, as in TypeScript

### Requirement: agy skill lookup uses Antigravity plugin discovery

Rust skill listing and `skill_lookup` for the agy flavor SHALL enumerate candidates in the same four ordered stages as `cli/src/modules/common/skills.ts` (project conventional skills and plugins, project declarations, user conventional skills and plugins, user declarations), with the same precedence, plugin enable overrides, manifest layouts, filter semantics and bounds (256 KiB manifest, depth 16, 64 expansions, 256 targets per budget scope, 128 KiB skill body).

#### Scenario: list and lookup agree with TypeScript
- **WHEN** the same home, cwd and plugin tree are given to TypeScript `listSkills`/`resolveSkill` and to Rust
- **THEN** the ordered names and descriptions are equal and every listed name resolves to the same body or error

### Requirement: agy waits for sign-in instead of failing

When ACP startup fails and a live, uncached account probe proves the user is signed out, the Rust agy wrapper SHALL keep one interactive hub session open, publish the TypeScript sign-in guidance, keep queued messages editable and cancellable, and retry startup once per new message arrival (tracked by a monotonic enqueue sequence captured per attempt). A signed-in probe permits exactly one immediate fresh attempt; an inconclusive probe takes the ordinary ACP failure path. Stop, queue close, Kill and terminal exit SHALL behave as in TypeScript while startup is pending. The pre-webhook exit-86 fallback for missing agy, old versions and inconclusive initialize failures SHALL be kept.

#### Scenario: signed out, then signed in
- **WHEN** initialize fails, the probe output contains auth evidence, the user sends two messages, cancels one, then signs in and sends another
- **THEN** exactly one retry follows the qualifying arrival, the remaining queued message is delivered, and session-ready is published only after a native session ID exists

#### Scenario: kill while waiting
- **WHEN** Kill arrives while initialize, new, resume or the probe is pending
- **THEN** the pending work is cancelled, its processes retired, the wrapper exits within its bounded shutdown, and no later retry or ready event occurs

### Requirement: Claude steer re-checks the active turn after dispatch is persisted

After `steer_state(ids, "dispatching")` succeeds and the reservation is still dispatching, the Rust Claude launcher SHALL verify that the published target is the same turn (`Arc::ptr_eq`) captured at steer entry and that it has not been aborted, before checking pending decisions, registering the echo, writing stdin or denying permissions. Otherwise it SHALL restore the reservation through the existing restore path and return `{"steered":false,"error":"Active turn changed"}`.

#### Scenario: turn replaced while the dispatch ACK is pending
- **WHEN** the active turn is replaced by a turn with the same mode hash and a pending decision while the dispatch ACK is outstanding, then the ACK succeeds
- **THEN** the result is `Active turn changed`, the queued row is restored, and no echo, stdin write, permission denial or consumed event happens

#### Scenario: turn aborted while the dispatch ACK is pending
- **WHEN** the same target is aborted before the ACK resolves
- **THEN** the result is `Active turn changed` with the same restoration and no side effects

### Requirement: Reopened sessions keep parentSessionId

When rebuilding metadata for an existing hub session, the Rust shared reducer SHALL preserve `parentSessionId` from the current metadata by key presence on every invocation (initial result, runner report, and each versioned write), and an explicit override SHALL replace or remove it, matching `cli/src/agent/sessionFactory.ts`.

#### Scenario: stored parent survives reopen
- **WHEN** an existing session with `parentSessionId: "P"` is reopened with no override and an ambient session ID `Q`
- **THEN** the returned metadata, the runner webhook and the persisted row keep `"P"`

#### Scenario: override wins
- **WHEN** the reopen carries an explicit override (replacement or removal)
- **THEN** the override is applied after preservation
