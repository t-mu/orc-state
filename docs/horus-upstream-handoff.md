# Horus upstream handoff

Prepared for review on 27 November 2026 as orc-state 1.1.0.
The user requested a reviewable release commit. Publication and the Horus dependency bump await that review.

## Implemented contract

| Brief item | Implementation |
|---|---|
| 1 | `GET /v1/sessions/<session_id>/output-tail`, `ControlClient.outputTail(sessionId, { maxBytes? }, callOptions?)`, public `SessionOutputTail`, and health feature `session_output_tail_v1`. |
| 2a | Snapshot `modes.version: 1`, nullable mode flags, and `normal_screen` while the alternate screen is active. Health feature `terminal_modes_v1`. |
| 2b–2c | Ordinary text uses literal keys. Explicit paste uses `inputTerminal(id, lease, text, { kind: 'paste' })` and one bracketed paste buffer. Health feature `terminal_paste_v1`. |
| 2d | Capture and output share the existing cockpit control client. Attaching viewers discard pre-capture output and receive a snapshot sequence point followed by greater output sequences. Health feature `terminal_snapshot_sequence_v1`. |
| 3a | Durable response, wait clearing and response event share one SQLite transaction. Identical retries emit no event. Delayed replay checks request identity before clearing a wait. |
| 4 | `ControlClientOptions.maxBodyBytes` (default 16 MiB) and `maxLineBytes` (default 1 MiB), `ControlError.code === 'limit_exceeded'`, `subscribe(after, { onHeartbeat, signal })`, and `ProjectWatcher.requestStatusRefresh(projectId)`. |
| 5 | `registry_ok` is emitted once on recovery and clears the notice in cockpit, watch and TUI. |

The protocol version and persistence schemas stay at their existing versions.
All output paths are resolved by the server from project-local session records.
Current output logs are agent-scoped, including structured Codex logs. They can include earlier sessions.
A missing source returns an unavailable DTO. A missing session returns `not_found`.
Health feature absence means the route is unsupported. Horus should refresh vanished sessions
without treating the whole coordinator as disconnected.

Tmux 3.2 remains the supported minimum. Formats missing from a tmux version return null.
Alternate screen, cursor/keypad and mouse formats exist in the inspected 3.2 source.
Bracketed paste is read from `bracket_paste_flag`; focus reporting is read from
`pane_private_modes` when available. Tmux 3.8 is the recommended target for the
desktop/flavor. Native qualification here uses macOS with tmux 3.6a and a temporary
3.8 build. The temporary build used `--disable-utf8proc --disable-jemalloc` with
the host's existing libraries. Deployment image qualification remains separate.

## Scope and remaining adoption checks

The optional conditional-cancel/termination reporting in item 3b and optional task pagination/body
limits in item 4 are deferred. Workers' OS process isolation from the earlier incident is a separate
work item.

The Horus repository and its plan-pack receipt schema were absent from this checkout.
This handoff uses orc's normal verification and independent review instead.
Horus's own mode tests, IPC integration tests and dependency bump have therefore not run here.
After publication Horus can pin 1.1.0, remove the matching bundle-time receive patch, and replace
its workaround assertions with the new contract assertions. In particular, wire desktop paste
actions explicitly to `kind: 'paste'`, restore terminal modes before rendering snapshot contents,
restore the saved normal screen before entering alternate screen, and clear registry errors
on `registry_ok`. Native mouse reports remain subject to the broker's existing mouse-input filtering.

## Review

Independent critic and integrator both approved the final output-tail implementation at
`42892a24f4b1d20aa8fc9844f595f061d2ae515c`, after inspecting the final test and build evidence.
Their review covers authorization, bounded reads, UTF-8, source attribution,
public DTO/client integration and feature detection. No output-tail findings remain.

## Verification receipt

All checks ran on macOS with Node 24.21.0. The final full suite used two workers,
with no parallel qualification jobs. Earlier default-concurrency runs had timing/process
failures; the CLI integration mock also needed its expected optional input-kind argument updated.
The completed reduced-concurrency run passed all 3,574 tests, with three skipped.

| Command or check | Result | Local evidence |
|---|---|---|
| `npm run build` | Passed | `/private/tmp/horus-release-build-final.log` |
| `npm run typecheck:consumer` | Passed against emitted package declarations | `/private/tmp/horus-release-consumer.log` |
| `npm run pack:smoke` | Passed | `/private/tmp/horus-release-pack-final.log` |
| `npm run install:smoke` | Passed with a fresh npm project and isolated cache | `/private/tmp/horus-release-install-final.log` |
| `npm test -- --maxWorkers=2` | 3,574 passed, three skipped; includes type checks and lint | `/private/tmp/horus-release-tests-limited.log` |
| `npx vitest run --config vitest.e2e.config.mjs` | 32 passed | `/private/tmp/horus-release-e2e.log` |
| Native tmux 3.8 terminal/control checks | 112 passed, one opt-in smoke skipped; includes active bracketed-paste and focus reporting | `/private/tmp/horus-tmux38-tests-final.log` |
| `orc doctor --json` after public CLI project registration/init in a temporary repository | Exit 0; no state errors or lifecycle issues; events schema 10, runtime schema 6 | `/private/tmp/horus-release-doctor.log` |

The final qualification marks an incomplete UTF-8 suffix as truncated, in addition to
omitting it from returned text. Source and returned-text byte bounds both remain enforced.
Temporary evidence files are local test artifacts. The acceptance tests and public contracts
are committed so the checks can be repeated on a release runner.

## Rollback

Revert application commits or reinstall the prior package through the normal release workflow.
These changes introduce no database migration and require no state deletion or restoration.
Preserve Horus drafts and preferences during its dependency update.
