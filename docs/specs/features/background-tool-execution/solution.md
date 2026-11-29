# Technical Solution: Background Tool Execution with Callbacks

## Problem Statement
Long-running tools in `pi-agent-suite` blocked the active agent turn until completion or cancellation, preventing the user from continuing interaction with the orchestrator, leaving idle sessions parked after live subagent completions, and triggering `completion-sound` / `cmux` notifications prematurely. See [problem.md](problem.md), [terms.md](terms.md), and [prd.md](prd.md).

## Proposed Solution
The implementation introduces a shared per-session background runtime (`pi-package/shared/background-tasks/`), a new `background-tools` extension (`pi-package/extensions/background-tools/`), and targeted integrations in `run-subagent`, `convene-council`, `consult-advisor`, `vision`, `mcp-wrapper`, `completion-sound`, and `cmux`.

### Shared runtime and cross-extension singleton (`pi-package/shared/background-tasks/`)
Because Pi loads each extension via Jiti with `moduleCache: false`, extensions cannot share state through module-level variables. The shared runtime uses a `WeakMap<ExtensionAPI, CoordinatorHolder>` paired with synchronous `pi.events` request/reply discovery:
- `pi-agent-suite:background-tasks:request` (`BACKGROUND_TASKS_COORDINATOR_CHANNEL`): `background-tools` creates the session's `BackgroundTaskCoordinator` via `getOrCreateBackgroundTaskCoordinator(pi)` and subscribes on this channel; other extensions resolve it lazily via `getBackgroundTaskCoordinator(pi)`.
- `pi-agent-suite:background-tasks:active-count` (`BACKGROUND_TASKS_ACTIVE_COUNT_CHANNEL`): returns `{ count }` for active backgrounded tasks only (`task.phase === "background" && !task.settled` via `getActiveBackgroundCount()`, excluding foreground-phase tasks).
- `pi-agent-suite:run-subagent:active-count` (`RUN_SUBAGENT_ACTIVE_COUNT_CHANNEL`): answered by non-child `run-subagent` root runtimes with `{ count: coordinator.getActiveCount() }` (active/starting child sessions plus active waits).
- `getActiveAsyncWorkCount(pi)` sums both active-count queries safely (returning `0` if `pi.events` is absent or a channel returns invalid data).

### Configuration (`pi-package/shared/background-tasks/config.ts`)
Configuration is read from `~/.pi/agent/agent-suite/background-tools/config.json` (or `$PI_AGENT_SUITE_DIR/background-tools/config.json` when `PI_AGENT_SUITE_DIR` is non-empty, with no fallback to legacy `config/` directories):
- Missing file: valid with defaults (`enabled: true`, `waitTimeoutSeconds: 30`, `deliverAs: "steer"`, `shortcut: "ctrl+b"`, `shortcutHintDelaySeconds: 5`, `abortOnEscape: true`, `tools: {}`).
- `waitTimeoutSeconds`: finite number in `[0, 2147483]` (`MAX_WAIT_TIMEOUT_SECONDS = Math.floor(2_147_483_647 / 1000)`); `0` disables automatic timeout transition while still allowing `background: true`, `wait_seconds`, and `Ctrl+B`.
- `deliverAs`: `"steer"` delivers a callback before the next model request, `"followUp"` waits until the current work would otherwise end, and `"nextTurn"` waits for the next user prompt. A callback cannot enter a model request already in progress.
- `shortcut`: non-empty valid Pi `KeyId` string (validated against Pi's modifier/key grammar, rejecting duplicates like `ctrl+ctrl+b` or invalid combos like `ctrl+escape`).
- `shortcutHintDelaySeconds`: finite number in `[0, 2147483]`; `0` shows the shortcut hint immediately. This setting does not affect shortcut handling or automatic backgrounding.
- `abortOnEscape`: boolean controlling whether aborted `agent_end` stops running background tasks.
- `tools`: per-tool overrides `{ enabled?: boolean, waitTimeoutSeconds?: number }`, resolved with `Object.hasOwn(config.tools, toolName)` (`enabled = config.enabled && (override?.enabled ?? true)`, `waitTimeoutSeconds = override?.waitTimeoutSeconds ?? config.waitTimeoutSeconds`).
- Strict schema: unknown keys or invalid values fail closed (`enabled: false`) and notify the UI with `[background-tools] <issue>`.

### `runWithBackgroundSupport` wrapper (`pi-package/shared/background-tasks/runner.ts`)
`runWithBackgroundSupport` wraps any tool's `executeTask(taskSignal, update)`:
1. Validates `waitSeconds` at runtime (`Number.isFinite(waitSeconds) && waitSeconds >= 0`; JSON Schema `minimum: 0` is omitted for Anthropic strict-mode compatibility).
2. Runs synchronously in bypass mode when `isChildAgentProcess(env)` is true (`PI_AGENT_SUITE_CHILD_AGENT_PROCESS === "1"`). In non-interactive root modes (`!ctx.hasUI`, such as `pi -p` or `--mode json`), explicit `background: true` or `wait_seconds` throws a non-interactive error and default calls run synchronously without timeout backgrounding. Nested calls through `ctx.executeTool()` run synchronously unless `background: true` or `wait_seconds` opts in. The specialized `subagent_wait` path uses the same rule. Synchronous bypass also applies when no coordinator exists, `!coordinator.isEnabledForTool(toolName)`, or the caller's `signal` is already aborted.
3. On `background === true || waitSeconds === 0`, allocates an independent `taskAbortController`, registers an immediate background task (`transitionReason: "explicit"`), starts `executeTask(taskAbortController.signal, noopUpdate)`, and immediately resolves the foreground tool call with `formatBackgroundResult`.
4. Otherwise, registers a foreground task (`phase: "foreground"`), links `options.signal` to `taskAbortController` for the foreground phase only, arms a wait timer if effective timeout `> 0`, and exposes `onBackgroundRequested` for `Ctrl+B`.
5. If `executeTask` completes before transition, it settles normally in the foreground. If timeout or `Ctrl+B` fires first, `cleanupForeground()` clears the timer and detaches the foreground `options.signal` listener so `taskAbortController` survives normal `agent_end`, resolves the foreground call with `formatBackgroundResult(..., lastPartialResult)`, and later delivers settlement when `executeTask` finishes.
6. Background settlement maps `taskSignal.aborted` -> `"aborted"`, `result.isError === true` or thrown error -> `"failed"`, otherwise `"completed"`, and sends:
   - `customType: "background-task-result"`, `display: true`, `details: { taskId, toolName, label, status, durationMs, summary?, error? }`,
   - delivery options `{ triggerTurn: true, deliverAs: config.deliverAs }`.

### Lifecycle, compaction, `Ctrl+B`, status panel, and renderer (`pi-package/extensions/background-tools/`)
- **Load order (`pi-package/package.json`)**: `background-tools` is registered after `system-prompt` and `project-rules` and before `mcp-wrapper`, `enable-tools`, and `main-agent-selection` (`package-order.test.ts`). This initializes the coordinator and registers the `bash` override before `mcp-wrapper` and downstream tool policy extensions inspect the tool registry at `session_start`.
- **`bash` override (`bash-tool.ts`)**: wraps `createBashToolDefinition` with `defaultActive: false` so Pi still owns tool selection, reading `pi.getSettings()` lazily at execution time (`shellCommandPrefix`, `shellPath`), keeping `timeout` as the shell execution timeout distinct from `wait_seconds`, extending `outputSchema` / `structuredContent` with optional `backgrounded` and `task_id` (plus `exit_code` and `wall_time_seconds`), and appending `[background]` / `(wait Ns)` badges in `renderCall`.
- **Interactive `Ctrl+B` (`index.ts`)**: uses `ctx.ui.onTerminalInput` (instead of `pi.registerShortcut`, avoiding Pi's startup conflict warning with editor `cursorLeft`) gated on `activeUiPromptDepth === 0`, `!isKeyRelease(data)`, `matchesKey(data, shortcut)`, and `hasForegroundBackgroundableTasks()`. When idle or inside a UI prompt, `Ctrl+B` passes through unchanged.
- **Status panel row (`index.ts`)**: acquires `"background-tasks"` at `order: 20` on `session-status-panel`, showing the background count immediately and the shortcut hint once the oldest active foreground task reaches `shortcutHintDelaySeconds`. A session-scoped timer refreshes the row at that threshold even if the coordinator state does not change. The row hides when neither segment is visible. RPC, print, and child modes omit these UI bindings.
- **Completion results**: the status subscriber updates the count of running tasks. The result appears in the conversation when Pi delivers the callback, with no separate completion notice.
- **Custom message renderer (`message-renderer.ts`)**: renders `"background-task-result"` inside a themed `Box(options.outputPad, 1)` (`toolSuccessBg` for `completed`, `toolErrorBg` for `failed`/`aborted`) with compact 4-line normalized preview + expand hint and full `Markdown` on `Ctrl+O`.
- **Unified inspection and stop (`control-tool.ts`, `tasks-command.ts`)**: in non-child root sessions (`ctx.hasUI`), `background-tools` registers the `background_tasks` tool (`action: "list" | "stop"`, `task_id`, `session_id`, `all`) and the `/tasks` command, coordinating with `BackgroundTaskCoordinator.abortTask`/`abortAll` (which target `phase === "background"` tasks only, leaving foreground calls intact) and `run-subagent` via `RUN_SUBAGENT_LIST_CHANNEL` and `RUN_SUBAGENT_ABORT_CHANNEL`. Explicit stops suppress duplicate wakeup callbacks.
- **Lifecycle guards (`coordinator.ts`, `index.ts`)**:
  - `session_start` invokes `coordinator.handleSessionStart()` synchronously before awaiting config reads (aborting prior-session tasks and clearing buffered callbacks immediately), uses a monotonic `lifecycleEpoch` to ignore stale async config reads, and re-attaches UI bindings after Pi's `resetExtensionUI()`.
  - `completion-gate.ts` buffers background tool and live subagent results in one session queue. Successful compaction drains the queue in order; after a threshold interruption it drains at the resumed `agent_start`. An aborted compaction saves buffered results without waking the session.
  - `compaction-trigger` publishes its interruption state synchronously through `pi.events` before aborting the current request. `agent_end` skips cancellation and completion notifications during that interruption. On user cancellation, the coordinator aborts active tasks when `abortOnEscape` is enabled and uses the run signal to suppress completions that race with `agent_end`.
  - `session_shutdown` aborts tasks, clears buffered callbacks, unsubscribes `pi.events` listeners, and marks the coordinator stale.

### `run-subagent` integration (`pi-package/extensions/run-subagent/`)
- **Live feedback wakeup (`background-integration.ts`, `persistence.ts`, `index.ts`)**: `SessionStore.appendHistory` invokes `writer.appendHistory(feedback, { live: true })`. For non-child root sessions, `createRootFeedbackDelivery` sends `subagents-feedback` (`SUBAGENT_HISTORY_CUSTOM_TYPE`) with `{ triggerTurn: true, deliverAs }` (reading `deliverAs` from `background-tools` config, defaulting to `"steer"`), using the shared compaction queue and checking that the root runtime still owns each result before sending it. Historical startup `reconcileActive` omits `{ live: true }`, keeping `triggerTurn: false`.
- **`subagent_wait` detach (`contracts.ts`, `background-integration.ts`)**: accepts optional `background?: boolean` and `wait_seconds?: number`. It admits `coordinator.wait(...)` first so validation/admission errors and `no_active_sessions` are unchanged. Explicit `request.timeout` is never shortened by global `waitTimeoutSeconds: 30`; an auto-detach timer is armed only for `wait_seconds > 0` or `tools.subagent_wait.waitTimeoutSeconds > 0`. Detach calls `coordinator.cancelWait(..., detachSentinel)` without stopping child subagents, marks the foreground coordinator handle complete so no duplicate `background-task-result` is emitted, and returns `{ outcome: "backgrounded", reason, sessionIds, message }`.
- **Bidirectional `Ctrl+B` coordination**: `run-subagent` attaches its own `onTerminalInput` listener in non-child interactive root sessions and registers active waits with `bgCoordinator.registerForegroundTask(...)`, coordinating via microtask-scoped `pendingCtrlBConsume` / `hasOtherTaskMoving` so both `bash`/other foreground tools and `subagent_wait` background together without double-handling or leaking `Ctrl+B`.
- **`subagent_query`, `subagent_wait` visibility, targeted abort & bypasses**: In interactive root sessions (`ctx.hasUI && !isChildAgentEnvironment() && workerBridge === undefined`), `filterSubagentTools` hides `subagent_wait` from active tools (while keeping it registered for agent `tools` policy validation and active in child subagents and non-interactive `-p` runs) so the main orchestrator finishes turns instead of polling. In non-interactive root sessions (`!ctx.hasUI`), `subagent_wait` stays synchronous and rejects explicit `background: true` / `wait_seconds`. `SubagentCoordinator` exposes `abortSession`, `abortSessionByKey`, and `abortAllSessions` (wired to `RUN_SUBAGENT_ABORT_CHANNEL` and `Ctrl+X` in the `Ctrl+Alt+S` management screen). Startup `reconstructActive` passes `{ recoverUndeliveredFeedback: true }` to `reconcileActive` so `history-pending` feedback queued before shutdown is recovered on reopen. `subagent_query` accepts optional `background` and `wait_seconds` via `runWithBackgroundSupport` and places the full answer in callback `summary`. Both `subagent_wait` and `subagent_query` bypass backgrounding when `workerBridge !== undefined || isChildAgentEnvironment()`. Existing `handleAgentEnd` `Escape` child-tree shutdown is preserved.

### Package tool integrations (`convene-council`, `consult-advisor`, `vision`, `mcp-wrapper`)
All four extensions add optional `background` and `wait_seconds`, wrap execution with `runWithBackgroundSupport`, check `isChildAgentProcess(env)` for bypass, render `[background]` / `(wait Ns)` call badges, and propagate `isError: true` so failures settle as `status: "failed"`:
- `convene-council` snapshots `contextFiles`, `thinkingLevel`, and `availableTools` at `execute()` entry; preserves `executionMode: "sequential"` and returns `details: undefined` in `formatCouncilBackgroundResult`.
- `consult-advisor` snapshots `thinkingLevel`, `loadedSkillRoots`, and `contextFiles`; emits an initial `"Consulting advisor..."` partial `onUpdate`; checks `signal?.aborted` during preparation; and rethrows `AbortError` when the active signal is aborted instead of returning `isError: true`.
- `vision` (`describe_image`) emits `"Analyzing image..."`, rethrows abort errors so aborted tasks settle as `"aborted"`, and returns `isError: true` on image/vision errors.
- `mcp-wrapper` uses `adaptMcpInputSchemaWithBackground`, `extractMcpCallArgs`, and badge ownership flags (`ownsBackground` / `ownsWaitSeconds`) so existing upstream `background` or `wait_seconds` properties on an MCP tool are preserved, forwarded untouched, and never rendered as Pi background badges; forwards `taskSignal` into `McpClientManager.callTool(..., callerSignal)` without closing the shared server connection on caller abort (while preventing post-abort recovery retries, propagating `AbortError`, and leaving `callSeconds`/`maxTotalSeconds` independent; a timed-out request leaves the connection open while other calls are active); preserves `ImageContent` parts in callback payloads via `formatBackgroundCallbackPayload`; calls `getBackgroundTaskCoordinator(options.pi)?.handleSessionStart()` at the start of `session_start` and `handleSessionShutdown()` at the start of `session_shutdown` before `await manager?.closeAll()` regardless of extension load order; and maps MCP `isError: true` to top-level `isError: true`.

### `completion-sound` and `cmux` async work gating (`completion-gate.ts`)
Both `pi-package/extensions/completion-sound/index.ts` and `pi-package/extensions/cmux/index.ts` use `runCompletionNotificationGate` (`pi-package/shared/background-tasks/coordinator.ts` + `completion-gate.ts`), checking `getActiveAsyncWorkCount(pi) > 0`, `hasPendingCallbackTurn(pi)`, and `hasContextPendingMessages(ctx)` plus monotonic callback epoch stability across `await readConfig()`. This prevents both intermediate notifications while async work runs and double-notifications when the last background task or subagent finishes during `agent_end` before its callback turn runs.

### Critical scenarios
| Scenario | Mechanism |
|---|---|
| SCN-01 Immediate background launch | `background: true` or `wait_seconds: 0` in `runWithBackgroundSupport` / `subagent_wait` detach |
| SCN-02 Wait-threshold transition | `waitTimeoutSeconds` / `wait_seconds` timer + `cleanupForeground()` decoupling `taskAbortController` |
| SCN-03 Interactive `Ctrl+B` | `onTerminalInput` gated on active foreground tasks and `activeUiPromptDepth === 0`; bidirectional `run-subagent` handoff |
| SCN-04 User messaging while running | Foreground `execute()` settles cleanly; `agent_end` leaves tasks alive; callbacks use `{ triggerTurn: true, deliverAs }` |
| SCN-05 Failure, abort, compaction, shutdown | `isError: true` -> `"failed"`, FIFO compaction buffer, `abortOnEscape` / `session_shutdown` cleanup, `run-subagent` `Escape` preserved |
| SCN-06 `subagent_wait` & live wakeup | `cancelWait` without stopping children; `subagents-feedback` `{ triggerTurn: true, deliverAs }`; `reconcile` stays `triggerTurn: false` |
| SCN-07 Notification gating | `getActiveAsyncWorkCount(pi) > 0` synchronous guard in `completion-sound` and `cmux` `agent_end` |

### Verification
- Unit tests alongside `pi-package/shared/background-tasks/*.test.ts` and each integrated extension (`background-tools`, `run-subagent`, `convene-council`, `consult-advisor`, `vision`, `mcp-wrapper`, `completion-sound`, `cmux`), using fake timers, fake `ExtensionAPI`, and isolated temp directories.
- Opaque-box E2E tests in `test/integration/background-tools-e2e.test.ts` exercising real Pi `AgentSession` + fake `StreamFn` across immediate backgrounding, wait timeouts, `Ctrl+B`, mid-run user messaging, failure/abort/compaction, `subagent_wait` detach + live wakeup, M3 package tools, and `completion-sound` / `cmux` gating.
- Repository verification via `bun run verify`, `bun run check`, and `pi --no-session --no-extensions --offline -p -e .`.

### Documentation
- Feature spec: `docs/specs/features/background-tool-execution/{terms.md,problem.md,prd.md,solution.md}`.
- Extension docs: `docs/extensions/background-tools.md` (new) and updates to `run-subagent.md`, `convene-council.md`, `consult-advisor.md`, `vision.md`, `mcp-wrapper.md`, `completion-sound.md`, and `cmux.md`.
- Package overview and changelog: `README.md` and `pi-package/CHANGELOG.md` (`## [Unreleased]`).

### Trade-offs
- Using `ctx.ui.onTerminalInput` instead of `pi.registerShortcut` avoids startup shortcut conflict warnings with Pi's built-in `ctrl+b` (`cursorLeft`) and keeps normal editing intact when idle, at the cost of gating input manually against `activeUiPromptDepth` and key-release events.
- Decoupling `taskAbortController` from `options.signal` once backgrounded allows tasks to outlive a turn and report results later, relying on `agent_end` abort detection and `session_shutdown` to prevent leaked processes.
- Keeping `subagent_wait` out of `background-task-result` callback emission avoids duplicate notifications with `subagents-feedback`, requiring explicit bidirectional `Ctrl+B` coordination between `background-tools` and `run-subagent`.

### Alternatives
- **Adding three separate `bg_list` / `bg_wait` / `bg_kill` tools**: rejected in favor of a single unified `background_tasks` tool (`action: "list" | "stop"`) plus user-facing `/tasks` command and `Ctrl+X` shortcut in `Ctrl+Alt+S` so both model and user can stop unwanted tasks cleanly with minimal tool surface.
- **Allowing background execution in `pi -p` / `--mode json` and delaying process exit**: rejected in favor of keeping one-shot non-interactive invocations synchronous and failing loudly on explicit `background: true` / `wait_seconds`, avoiding indefinite hangs in scripted pipelines.
- **Wrapping `subagent_wait` directly in `runWithBackgroundSupport` without `cancelWait` detach**: rejected because child completion would trigger both `subagents-feedback` and `background-task-result`, and global 30s `waitTimeoutSeconds` would silently override explicit `subagent_wait` `timeout` arguments.
- **Polling active background work asynchronously in `completion-sound` / `cmux`**: rejected because synchronous `pi.events` count queries prevent race conditions across concurrent `agent_end` handlers.

## Overengineering and Overspecification Considerations
- Tasks remain scoped to the live session (no persistent cross-restart shell daemon) and abort cleanly on `Escape` / shutdown, while `background_tasks` / `/tasks` / `Ctrl+X` cover targeted runtime cancellation.
- Child processes (`isChildAgentProcess`) stay synchronous to preserve deterministic child RPC termination without complex cross-process callback plumbing.
- Extension-internal helper names, formatting phrasing, and status icons remain encapsulated per extension.

## Open Questions
None.

## References
- `pi-package/shared/background-tasks/{contracts.ts,config.ts,coordinator.ts,runner.ts}`
- `pi-package/extensions/background-tools/{index.ts,bash-tool.ts,message-renderer.ts}`
- `pi-package/extensions/run-subagent/{contracts.ts,background-integration.ts,persistence.ts,index.ts}`
- `pi-package/extensions/{convene-council,consult-advisor,vision,mcp-wrapper,completion-sound,cmux}/`
- [background-tools extension documentation](../../../extensions/background-tools.md)
