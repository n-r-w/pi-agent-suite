# Problem Statement

## Key definitions and abbreviations
See [terms.md](terms.md).

## Context
Agents in `pi-agent-suite` routinely invoke long-running tools: shell commands (`bash`), multi-participant model discussions (`convene_council`), independent advisor consultations (`consult_advisor`), image analysis (`describe_image`), external MCP tool calls (generated `<server_slug>_<tool_slug>` tools), and subagent waits or queries (`subagent_wait`, `subagent_query`). In Pi, a standard `ToolDefinition.execute(...)` call blocks the current assistant turn until the operation finishes or the user aborts the entire run.

While `subagent_start` already returns immediately after prompt acceptance, other long-running tools and `subagent_wait` kept the turn blocked, and live root subagent history delivery (`appendHistory`) did not start a new turn when the main agent went idle.

## Observed Problem
1. **Blocked turns on long-running tools**: When a shell command, MCP request, council discussion, advisor call, vision query, or `subagent_wait` takes tens of seconds or minutes, the agent cannot finish its turn, report interim progress, or yield control back to the user until the call completes or times out.
2. **Blocked user-orchestrator interaction**: While a foreground tool call is still executing, the user cannot finish the current turn and send new follow-up messages to the main agent without aborting the active run (`Escape`).
3. **No automatic wakeup on background completion**: Even when `subagent_start` runs children asynchronously, live root completion previously appended `subagents-feedback` without `triggerTurn: true`, so an idle main session stayed idle until the user manually sent another prompt.
4. **Premature completion notifications**: `completion-sound` and `cmux` triggered on every completed top-level `agent_end`, firing prematurely after the agent launched asynchronous work rather than waiting until all background tasks and active subagents finished.

## Affected Audience
Users and main-session orchestrators using `pi-agent-suite` who run builds, test suites, long searches, MCP servers, council/advisor/vision calls, or delegated subagent trees and want non-blocking turn completion with automatic callback resumption.

## Evidence
Inspecting the package before this feature:
- `pi-package/extensions/run-subagent/index.ts` delivered live root `subagents-feedback` entries with `triggerTurn: false`, leaving idle main sessions parked after children finished.
- `pi-package/extensions/enable-tools/index.ts` and Pi's built-in `createBashToolDefinition` ran `bash` strictly synchronously until completion or `timeout` / signal abort.
- `pi-package/extensions/convene-council/index.ts`, `pi-package/extensions/consult-advisor/index.ts`, `pi-package/extensions/vision/index.ts`, and `pi-package/extensions/mcp-wrapper/index.ts` held `execute()` open for the full model/network duration.
- `pi-package/extensions/completion-sound/index.ts` and `pi-package/extensions/cmux/index.ts` checked only `isChildAgentProcess` and `isCompletedAgentRun(event)` on `agent_end`, ignoring still-running subagents or background operations.

## Impact
HIGH: Long-running tools stall agent turns, force users either to wait passively or abort in-flight work (`Escape`) to talk to the orchestrator, leave idle sessions unresumed when delegated work finishes, and trigger misleading completion sounds/notifications before asynchronous work is actually done.

## Current State
Before this change:
- There is no shared per-session background task coordinator or generic background wrapper across `pi-package` extensions.
- Built-in `bash`, `convene_council`, `consult_advisor`, `describe_image`, generated MCP tools (`<server_slug>_<tool_slug>`), `subagent_wait`, and `subagent_query` have no `background` or `wait_seconds` parameters and no `Ctrl+B` backgrounding gesture.
- No status panel row surfaces active background tasks or the shortcut hint in interactive mode.
- In the initial background implementation, the status row could disappear when a task finished while the main agent was busy, with no visible update until the agent finished its current work.

## Desired State
- Long-running tools support immediate background launch (`background: true` or `wait_seconds: 0`), automatic foreground-to-background transition after a configurable wait threshold (default `30s`), and interactive manual backgrounding via `Ctrl+B` (with a `Press <Shortcut> for background` status panel row).
- When a tool moves to the background, the agent receives a structured handle and can finish its turn cleanly, allowing the user to keep messaging the main orchestrator while background tasks run.
- The user sees the outcome as soon as a background task finishes, even if the main agent is still busy. The full result of a background task or direct subagent resumes an idle main session or reaches a busy agent as soon as it can accept the result without interrupting an ongoing request.
- `completion-sound` and `cmux` stay quiet on intermediate turns and notify only when a top-level run finishes with zero remaining background tasks or active subagents.

## Problem Boundary
- **In scope**:
  - Shared per-session background coordinator (`pi-package/shared/background-tasks/`), `background-tools` extension (`bash` override, `Ctrl+B` shortcut, status panel row, `background-task-result` renderer), and callback delivery.
  - `run-subagent` live wakeup (`triggerTurn: true`), `subagent_wait` detach without stopping subagents, `subagent_query` backgrounding, and preserving `run-subagent` `Escape` cancellation semantics.
  - Background support on `convene_council`, `consult_advisor`, `describe_image`, and generated MCP tools (`<server_slug>_<tool_slug>`).
  - Async-work gating in `completion-sound` and `cmux`.
- **Out of scope**:
  - Dedicated standalone task-management tools (such as separate list/poll/kill tools for the model); tasks resolve automatically via callbacks and abort on `Escape` / `session_shutdown`.
  - Windows-specific PowerShell tool wrappers.
  - Modifying child RPC `agent_settled` completion semantics; child agent processes (`PI_AGENT_SUITE_CHILD_AGENT_PROCESS=1` or worker bridges) retain synchronous execution.

## Assumptions
- Pi loads each extension via Jiti with `moduleCache: false`, so cross-extension coordination must use `WeakMap<ExtensionAPI, ...>` paired with synchronous `pi.events` channels rather than module-level globals.
- Pi's `ctx.ui.onTerminalInput` and `pi.sendMessage(..., { triggerTurn: true, deliverAs })` handle interactive key interception and turn resumption/queuing reliably in interactive, RPC, and test `AgentSession` runtimes.

## Open Questions
None for the problem statement.
