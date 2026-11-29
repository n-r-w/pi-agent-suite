# Idea: Background Tool Execution with Callbacks

## Definitions
See [terms.md](terms.md).

## Context and Problem
See [problem.md](problem.md).

## Goal
Allow long-running tools in `pi-agent-suite` to run in the background (explicitly, after a configurable wait threshold, or via an interactive `Ctrl+B` shortcut) so the agent can finish its turn without blocking user-orchestrator communication, and automatically resume the main session via callback messages when background work or subagents finish.

## Affected Scenarios
- A shell command (`bash`), advisor call, council discussion, vision analysis, MCP tool call, or `subagent_query` takes longer than the foreground wait threshold or is launched with `background: true`.
- The user presses `Ctrl+B` while a foreground backgroundable tool (or `subagent_wait`) is running. The status panel shows `Press Ctrl+B for background` after the configured delay.
- The user sends new prompts to the main orchestrator while one or more background tasks or subagents are still executing.
- A background operation completes successfully, returns an error, or is aborted while the main session is idle, streaming, compacting, or shutting down.
- A direct child subagent finishes in a live root session while `subagent_wait` is not waiting on it (or after `subagent_wait` was detached).
- `completion-sound` or `cmux` evaluates `agent_end` while background tasks or subagents are still running versus after all asynchronous work has settled.

## Scope and Non-Scope
- **In scope**:
  - Generic per-session background coordinator and `runWithBackgroundSupport` wrapper in `pi-package/shared/background-tasks/`.
  - `background-tools` extension (`~/.pi/agent/agent-suite/background-tools/config.json`, `bash` override, unified `background_tasks` tool and `/tasks` command, `Ctrl+B` terminal input gating, `session-status-panel` row, `background-task-result` custom message renderer).
  - `run-subagent` live root `subagents-feedback` wakeup (`triggerTurn: true`), `subagent_wait` detach (`cancelWait`) and interactive-root hiding, `subagent_query` backgrounding, startup `reconstructActive` recovery for `history-pending` feedback, `Ctrl+X` active-subagent stop in `Ctrl+Alt+S` / `/subagents`, and `RUN_SUBAGENT_ACTIVE_COUNT_CHANNEL`.
  - Background parameters (`background`, `wait_seconds`) and hints on `convene_council`, `consult_advisor`, `describe_image`, and generated MCP tools (with collision/badge preservation, per-call `AbortSignal` isolation, `ImageContent` callback forwarding, and `AbortSignal` propagation in `mcp-wrapper`).
  - Synchronous execution and explicit rejection of `background` / `wait_seconds` in one-shot non-interactive modes (`pi -p` / `--mode json`, `!ctx.hasUI`).
  - Synchronous and callback-race-safe completion gating in `completion-sound` and `cmux`.
- **Out of scope**:
  - Windows `powershell` tool additions.
  - Changing child process execution semantics (`isChildAgentProcess` and worker processes stay synchronous).

## Requirements

### Functional Requirements
- [X] FRQ-01: Provide a shared per-session background coordinator and `runWithBackgroundSupport` wrapper accessible across Jiti-isolated extensions via `WeakMap<ExtensionAPI, ...>` and `pi.events`.
  - Origin: requirement R1.
  - Goal: avoid duplicating background lifecycle, timer, signal decoupling, and callback delivery across extensions.
  - Goal achievement: Full.
  - Feasibility: Confirmed (`pi-package/shared/background-tasks/coordinator.ts`, `runner.ts`, `contracts.ts`).
  - Example: `mcp-wrapper` (registered after `background-tools` in `pi-package/package.json`, and resilient across Jiti-isolated extension load orders) resolves `getBackgroundTaskCoordinator(pi)` lazily at execute, render, and shutdown time via `pi-agent-suite:background-tasks:request`.
- [X] FRQ-02: Support three foreground-to-background transition modes on `bash`, `subagent_query`, `convene_council`, `consult_advisor`, `describe_image`, and generated MCP tools: immediate launch (`background: true` or `wait_seconds: 0`), automatic wait-threshold transition (default `30s`, configurable globally, per tool, or via `wait_seconds`), and manual TUI backgrounding via `Ctrl+B` (surfacing `Press <Shortcut> for background` in the status panel row once at least one active foreground task reaches the configurable hint delay of 5 seconds by default, plus `[background]`/`(wait <N>s)` call badges on `bash`, `convene_council`, `consult_advisor`, `describe_image`, and generated MCP tools).
  - Origin: requirement R1 and user follow-up #1.
  - Goal: let agents and users avoid blocking turns on slow operations without losing partial output or breaking idle `Ctrl+B` cursor movement.
  - Goal achievement: Full.
  - Feasibility: Confirmed (`runner.ts`, `background-tools/index.ts`, `bash-tool.ts`).
  - Example: running `bash` with `wait_seconds: 5` or pressing `Ctrl+B` while it streams returns a synthetic `backgrounded: true, task_id` result and leaves the command running under an independent `AbortController`.
- [X] FRQ-03: Show the result in the conversation when Pi delivers it to the agent, without a separate completion notice. Deliver callback messages (`customType: "background-task-result"`, `display: true`) via `pi.sendMessage(..., { triggerTurn: true, deliverAs })` on completion, tool error (`isError: true`), thrown failure, or task abort, buffering FIFO during compaction and suppressing callbacks on `Escape` abort (when `abortOnEscape: true`) or `session_shutdown`.
  - Origin: requirements R1 and R2, user follow-up #3.
  - Goal: provide the full result to the agent at its earliest safe opportunity and show that same result to the user.
  - Goal achievement: Full.
  - Feasibility: Confirmed (`coordinator.ts`, `message-renderer.ts`).
  - Example: while a background `bash` task runs, the user sends another message to the orchestrator; when `bash` finishes later, `"background-task-result"` triggers a turn with the captured output or error.
- [X] FRQ-04: Update `run-subagent` so live root subagent completion delivers `subagents-feedback` with `{ triggerTurn: true, deliverAs }` (preserving `triggerTurn: false` for startup `reconcile`), allow `subagent_wait` to detach via `cancelWait` without stopping child subagents or emitting duplicate `background-task-result` messages, wrap `subagent_query`, and preserve `run-subagent` `Escape` cancellation behavior.
  - Origin: requirements R1 and R2, user follow-ups #2 and #3.
  - Goal: unify non-blocking delegation and automatic session wakeup without breaking subagent tree cancellation or double-notifying on `subagent_wait`.
  - Goal achievement: Full.
  - Feasibility: Confirmed (`run-subagent/background-integration.ts`, `run-subagent/index.ts`, `run-subagent/persistence.ts`).
  - Example: pressing `Ctrl+B` during `subagent_wait` detaches the wait with `outcome: "backgrounded"` while the observed child subagent keeps running and later resumes the root session via `subagents-feedback`.
- [X] FRQ-05: Keep child agent processes (`PI_AGENT_SUITE_CHILD_AGENT_PROCESS=1` or worker bridge) and non-interactive one-shot invocations (`pi -p`, `--mode json`, `!ctx.hasUI`) synchronous, rejecting explicit `background` / `wait_seconds` in non-interactive mode, hiding `background_tasks` when non-interactive, and preserving upstream generated MCP tool schemas/arguments/rendering when an MCP server tool already defines `background` or `wait_seconds` (while isolating per-call aborts from shared MCP connections and preserving callback images).
  - Origin: requirement R2, MCP protocol compatibility, and non-interactive safety.
  - Goal: keep child RPC `agent_settled` termination predictable, prevent `-p` / `--mode json` from returning `0` while backgrounded tasks get dropped, and avoid breaking existing MCP tool contracts.
  - Goal achievement: Full.
  - Feasibility: Confirmed (`runner.ts`, `background-tools/index.ts`, `mcp-wrapper/schema-adapter.ts`, `mcp-wrapper/index.ts`, `mcp-wrapper/client-manager.ts`, `mcp-wrapper/rendering.ts`).
  - Example: an MCP server tool with its own `background` parameter forwards `background` untouched to the MCP server without rendering a Pi `[background]` badge, while `wait_seconds` remains available in interactive mode if not already declared.
- [X] FRQ-06: Gate `completion-sound` and `cmux` `agent_end` notifications on `getActiveAsyncWorkCount(pi) === 0`, zero pending callback turns, and epoch stability across async config reads so notifications fire once only when all delegated/background work finishes.
  - Origin: user follow-up #4 and concurrency review.
  - Goal: notify the user once only when all delegated/background work and callback turns are actually finished.
  - Goal achievement: Full.
  - Feasibility: Confirmed (`completion-sound/index.ts`, `cmux/index.ts`, `shared/background-tasks/completion-gate.ts`).
  - Example: when the main agent finishes its turn after backgrounding `bash` (even if the task finishes mid-`agent_end`), `completion-sound` and `cmux` stay silent until the `background-task-result` turn finishes with zero active tasks/subagents.
- [X] FRQ-07: Provide targeted inspection and cancellation of active background tasks (`bg-*`) and direct subagents (`#sessionId`) via the unified `background_tasks` tool (`action: "list" | "stop"`), interactive `/tasks` command, and `Ctrl+X` inside the `run-subagent` management screen (`Ctrl+Alt+S` / `/subagents`).
  - Origin: user follow-up #6–#9.
  - Goal: allow both the user and orchestrator model to stop specific unwanted background tasks or subagents cleanly without waiting for session abort/shutdown or triggering duplicate callbacks.
  - Goal achievement: Full.
  - Feasibility: Confirmed (`background-tools/{control-tool.ts,tasks-command.ts}`, `shared/background-tasks/coordinator.ts`, `run-subagent/{coordinator.ts,management-screen/screen.ts}`).
  - Example: running `background_tasks({ action: "stop", task_id: "bg-1" })`, selecting a task in `/tasks`, or pressing `Ctrl+X` on a running subagent stops the target work immediately.

### Non-Functional Requirements
- [X] NRQ-01: Configuration at `~/.pi/agent/agent-suite/background-tools/config.json` (respecting `PI_AGENT_SUITE_DIR`) validates strictly and fails closed on invalid JSON, unknown keys, or out-of-range values with a UI warning (`[background-tools] ...`), while missing config enables safe defaults (`enabled: true`, `waitTimeoutSeconds: 30`, `deliverAs: "steer"`, `shortcut: "ctrl+b"`, `shortcutHintDelaySeconds: 5`, `abortOnEscape: true`, `tools: {}`).
  - Origin: project configuration safety conventions.
  - Goal: prevent silent misconfiguration and keep interactive keybindings safe.
  - Goal achievement: Full.
  - Feasibility: Confirmed (`shared/background-tasks/config.ts`, `extensions/background-tools/index.ts`).
- [X] NRQ-02: Anthropic strict JSON Schema compatibility: omit `minimum: 0` from tool JSON Schemas for `wait_seconds` and enforce finite non-negative validation at runtime.
  - Origin: provider schema constraints across `bash`, `run-subagent`, `convene-council`, `consult-advisor`, `vision`, and `mcp-wrapper`.
  - Goal: avoid schema rejection on Anthropic strict tool-use mode while rejecting negative/non-finite `wait_seconds` at call time.
  - Goal achievement: Full.
  - Feasibility: Confirmed (`bash-tool.ts`, `run-subagent/contracts.ts`, `runner.ts`).
- [X] NRQ-03: All automated tests use isolated fakes/temp directories (no real network, models, git state, or user `~/.pi` files) and pass `bun run verify`, `bun run check`, and offline `pi --no-session --no-extensions --offline -p -e .` package loading.
  - Origin: `AGENTS.md` testing/validation rules and Acceptance Criteria.
  - Goal: keep CI deterministic and prove real Pi package loading.
  - Goal achievement: Full.
  - Feasibility: Confirmed (`shared/background-tasks/*.test.ts`, `extensions/*/*.test.ts`, `test/integration/background-tools-e2e.test.ts`).

## Critical Scenarios
- SCN-01: Immediate background launch
  - Requirements: FRQ-02, FRQ-03
  - Level: external
  - Area: `bash`, `subagent_query`, `convene_council`, `consult_advisor`, `describe_image`, generated MCP tools, `background-tools`
  - Flow: tool called with `background: true` or `wait_seconds: 0` returns immediately with a background task handle; agent ends its turn; user can send messages; callback arrives on completion/error and resumes the session.
- SCN-02: Automatic wait-threshold transition
  - Requirements: FRQ-02, FRQ-03
  - Level: external
  - Area: `runWithBackgroundSupport`, `background-tools` config, per-tool `wait_seconds`
  - Flow: slow tool exceeds `wait_seconds` (or config `waitTimeoutSeconds`, default `30s`), detaches from foreground with partial output preserved, survives normal `agent_end`, and delivers a `"background-task-result"` callback upon settlement.
- SCN-03: Interactive `Ctrl+B` manual backgrounding
  - Requirements: FRQ-02, FRQ-04
  - Level: external
  - Area: `ctx.ui.onTerminalInput`, `session-status-panel`, `background-tools`, `run-subagent`
  - Flow: the status panel shows `Press Ctrl+B for background` once an active foreground tool or `subagent_wait` reaches the configured delay. When no `ui_prompt` modal is open, pressing `Ctrl+B` backgrounds all active foreground tools and waits and consumes the keypress, even before the hint appears. When idle, `Ctrl+B` falls through to Pi's `cursorLeft`.
- SCN-04: User messaging during background execution
  - Requirements: FRQ-02, FRQ-03
  - Level: external
  - Area: main `AgentSession`, `BackgroundTaskCoordinator`
  - Flow: while a background task runs, the user sends another prompt without blocking. When the task finishes during a model request, Pi queues the result. By default it appears in the conversation and reaches the agent before its next model request without interrupting the request in progress. When idle, the result starts a new turn.
- SCN-05: Background failure, `Escape` abort, compaction, and shutdown
  - Requirements: FRQ-03, FRQ-04, NRQ-01
  - Level: external
  - Area: `BackgroundTaskCoordinator`, `run-subagent`
  - Flow: tool errors (`isError: true`) and thrown exceptions settle as `status: "failed"` callbacks; automatic threshold compaction preserves active work and buffers tool results and subagent feedback in completion order until the session resumes; `Escape` abort (`abortOnEscape: true`) and `session_shutdown` abort running tasks and suppress stale callbacks; `run-subagent` preserves its existing `Escape` child-tree shutdown.
- SCN-06: `subagent_wait` detach and live subagent wakeup
  - Requirements: FRQ-04
  - Level: external
  - Area: `run-subagent`
  - Flow: `subagent_wait` retains its explicit `timeout` parameter (unaffected by global `waitTimeoutSeconds: 30`) and detaches cleanly on `background: true`, `wait_seconds`, `tools.subagent_wait.waitTimeoutSeconds`, or `Ctrl+B` without stopping child subagents or emitting duplicate `"background-task-result"` messages; live child completion triggers a turn via `subagents-feedback` (`triggerTurn: true`).
- SCN-07: Completion notification gating
  - Requirements: FRQ-06
  - Level: external
  - Area: `completion-sound`, `cmux`, `pi.events` active-count channels
  - Flow: `completion-sound` and `cmux` suppress notifications at `agent_end` whenever `getActiveAsyncWorkCount(pi) > 0`, firing once the final turn completes with zero active background tasks or subagents.

## Open Questions
None.

## Technical Supplement
See [solution.md](solution.md).

## References
- [problem.md](problem.md): problem context and boundaries.
- [background-tools extension documentation](../../../extensions/background-tools.md): configuration, parameters, TUI behavior, and lifecycle.
- [run-subagent extension documentation](../../../extensions/run-subagent.md): `subagent_wait`, `subagent_query`, and live feedback delivery.
- [completion-sound extension documentation](../../../extensions/completion-sound.md) and [cmux extension documentation](../../../extensions/cmux.md): async work gating behavior.
