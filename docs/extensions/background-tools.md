# background-tools

## Purpose

`background-tools` supports [background bash within a Pi RPC request](#rpc-bash) and background tools with callback wakeup in an interactive root TUI session. In the interactive session:

- It initializes the per-session background task coordinator shared across `pi-package` extensions (`bash`, `subagent_query`, `convene_council`, `consult_advisor`, `describe_image`, generated MCP tools, and `subagent_wait` when called in a TUI session).
- It wraps Pi's built-in `bash` tool with optional `background` and `wait_seconds` parameters, partial output preservation on transition.
- It provides the unified `background_tasks` tool (`action: "list" | "stop"`) and the `/tasks` command so either the agent or the user can inspect and stop running background tool tasks (`bg-*`) and active subagents (`#sessionId`), even while the orchestrator is idle.
- It handles interactive `Ctrl+B` manual backgrounding, publishes a `Background` row in the compact session status panel, and renders `background-task-result` callback messages.

In the TUI, when a tool moves to the background—immediately via `background: true` or `wait_seconds: 0`, automatically after `waitTimeoutSeconds` / `wait_seconds`, or manually via `Ctrl+B`—the foreground tool call resolves with a structured handle so the agent can finish its turn and the user can keep messaging the orchestrator. When the background task finishes, fails, or aborts, the coordinator sends a `background-task-result` callback that resumes an idle session automatically or queues for the next turn boundary.

In `pi-package/package.json`, `background-tools` is registered after `system-prompt` and `project-rules` and before `mcp-wrapper`, `enable-tools`, and `main-agent-selection` so `mcp-wrapper` and downstream tool-policy extensions see the `bash` override and active coordinator at `session_start`, while `mcp-wrapper` also resolves the coordinator lazily at call, render, and shutdown time.

## Configuration

Default path: `~/.pi/agent/agent-suite/background-tools/config.json`.

If `PI_AGENT_SUITE_DIR` is set and non-empty, the config file is `$PI_AGENT_SUITE_DIR/background-tools/config.json`. There is no fallback to legacy `config/` directories.

If the config file is missing, the extension is enabled with its defaults.

`subagent_query` waits for the answer by default. To allow background queries in the interactive root TUI, set `tools.subagent_query.enabled` to `true`. Setting a timeout alone does not enable them.

### Full config example

```json
{
  "enabled": true,
  "waitTimeoutSeconds": 30,
  "deliverAs": "steer",
  "shortcut": "ctrl+b",
  "shortcutHintDelaySeconds": 5,
  "abortOnEscape": true,
  "tools": {
    "bash": {
      "enabled": true,
      "waitTimeoutSeconds": 15
    },
    "subagent_wait": {
      "waitTimeoutSeconds": 60
    }
  }
}
```

### Parameters

| Parameter | Required | Type or shape | Default | Meaning |
| --- | --- | --- | --- | --- |
| `enabled` | No | Boolean | `true` | Enables or disables background tool execution globally. Set to `false` to keep all supported tools synchronous. |
| `waitTimeoutSeconds` | No | Finite number from `0` to `2147483` | `30` | Default foreground wait threshold in seconds before automatically moving a running tool to the background. `0` disables automatic timeout transition while keeping `background: true`, `wait_seconds`, and `Ctrl+B` active. |
| `deliverAs` | No | `"followUp"`, `"steer"`, or `"nextTurn"` | `"steer"` | `steer` delivers the result before the next model request without interrupting a request in progress. `followUp` waits until the current work would otherwise end. `nextTurn` waits for the next prompt. This setting also applies to live root subagent feedback. |
| `shortcut` | No | Valid Pi `KeyId` string | `"ctrl+b"` | Interactive TUI shortcut used to move active foreground backgroundable tools to the background (validated against Pi's modifier and key grammar). |
| `shortcutHintDelaySeconds` | No | Finite number from `0` to `2147483` | `5` | Time a task must spend in the foreground before the shortcut hint appears. Set to `0` to show the hint immediately. The shortcut works before the hint appears. |
| `abortOnEscape` | No | Boolean | `true` | Aborts running background tasks and suppresses their pending callbacks when the agent run ends via `Escape` / abort. |
| `tools` | No | Object keyed by non-empty tool name | `{}` | Per-tool overrides. |
| `tools.<toolName>.enabled` | No | Boolean | `false` for `subagent_query`, `true` otherwise | Enables or disables backgrounding for a specific tool (effective state requires both top-level `enabled` and the tool override to be `true`). |
| `tools.<toolName>.waitTimeoutSeconds` | No | Finite number from `0` to `2147483` | Inherited from `waitTimeoutSeconds` | Overrides the automatic foreground wait threshold in seconds for a specific tool. |

When background execution is disabled for a tool, its schema omits the extension’s `background` and `wait_seconds` arguments. Generated MCP tools keep arguments defined by their server.

Unsupported keys, unreadable or malformed JSON, or out-of-range values fail the configuration closed (`enabled: false`) and show a `[background-tools] ...` warning notification when UI is available.

## Tool parameters and `bash` override

Supported package tools add two optional arguments in interactive root TUI sessions (enforced at runtime as finite `wait_seconds >= 0`; JSON Schema `minimum: 0` is omitted for Anthropic strict-mode compatibility):

| Name | Required | Type or shape | Meaning |
| --- | --- | --- | --- |
| `background` | No | Boolean | When `true`, starts the operation immediately in the background and returns a task handle. |
| `wait_seconds` | No | Non-negative finite number | Overrides the foreground wait threshold in seconds for this call (`0` starts immediately in the background). |

Nested calls made through `ctx.executeTool()` wait for the tool's final result by default. The configured wait threshold and `Ctrl+B` do not detach them unless the caller supplies `background: true` or `wait_seconds`.

For `bash`:

- The override follows Pi's tool selection. It does not activate `bash` if `defaultTools`, `--tools`, or `--exclude-tools` leaves it out.
- `background-tools` wraps Pi's `createBashToolDefinition` and reads `shellCommandPrefix` and `shellPath` lazily from `pi.getSettings()` at execution time.
- `timeout` remains the shell command's own execution timeout and continues running if the command moves to the background; `wait_seconds` controls only how long the foreground tool call waits before detaching.
- `outputSchema` and `structuredContent` preserve Pi's `output`, `truncated`, `full_output_path`, `full_output_error`, `exit_code`, and `wall_time_seconds`, and add optional `backgrounded` (`boolean`) and `task_id` (`string`) when backgrounded.
- The tool call header shows the command. The background start result shows the task ID and any partial output. If the command moves to the background after starting in the foreground, the result also shows why it moved and how long it ran in the foreground. The partial output also remains in `structuredContent.output`.

## RPC bash

In root and child RPC sessions that load this extension and allow Pi's built-in `bash`, the model can request:

```json
{ "command": "bun run typecheck", "background": true, "timeout": 120 }
```

The call returns a `task_id` immediately so the agent can do other work. Pi delivers each command's output or failure with that ID in the same RPC request. Results already available after tool calls can reach the next model call. In standalone RPC, if the model finishes first, Pi waits for the remaining commands and delivers their results as a batch before `agent_settled`. This also covers new commands started while processing earlier results. An unrecovered model error does not trigger a retry for result delivery.

- If a child already uses a different bash provider, it keeps that provider and its execution environment. This extension does not add background support to it.
- Without `background: true`, bash waits normally. Global and per-bash enablement apply. RPC does not offer `wait_seconds`, timer-based detachment or interactive task controls. The interactive `deliverAs` and `abortOnEscape` settings do not govern RPC commands.
- A background command keeps the request open until it ends, times out or is cancelled. Pi never classifies commands by name or age. If a process should outlive the request, the agent must launch it independently rather than rely on this flag.
- In standalone RPC, `abort` stops outstanding shells and drops pending results without waking the model. This also applies if an extension aborts the run before a separate recovery prompt. Already delivered results remain in history.
- Hosts continue to wait for `agent_settled`, not `agent_end`. No callback starts another run after settlement. The host's own RPC `bash` command and other model tools are unchanged.

### Managed Subfleet chats

A compatible Subfleet managed Pi extension and `background-tools` share one RPC coordinator, regardless of load order. When independent model work ends, the first available command or subagent result can resume the model without waiting for unfinished work. Accepted Steer also resumes the model without cancelling that work. Pi's native recovery takes precedence; a terminal model error stops outstanding commands before settlement. An older `background-tools` release that does not participate can still delay results by joining all commands.

For first-result delivery in mixed chats, update both Subfleet and `background-tools` to compatible versions before starting a new chat. Standalone RPC and interactive sessions do not require a paired update.

When stopping, replacing, or quitting a parked session, managed hosts must send native `abort` first, then immediately send the private wake command that calls the coordinator's `cancel()`, without awaiting the abort acknowledgement. Pi waits for idle before acknowledging abort or emitting shutdown.

For integrations, `bun run build:rpc-coordinator --out <path>` writes a self-contained ESM coordinator with the MIT notice and source Git revision. Build from the pinned clean source revision when distributing it.

## Compact session status panel

In interactive TUI mode, the shared session status panel above Pi's editor shows the background task count and, once a foreground task reaches the configured delay, the shortcut hint:

```text
Background: ⧗ 1 running · Press Ctrl+B for background
```

- The background count appears immediately when a task starts running in the background.
- The shortcut hint appears only while at least one active foreground task has reached `shortcutHintDelaySeconds`.
- The row hides when there is neither a background count nor a shortcut hint to show.

RPC and print modes do not construct or publish the status panel row.

## Shortcut and TUI rendering

- **`Ctrl+B` shortcut**: Handled via `ctx.ui.onTerminalInput` rather than `pi.registerShortcut` so Pi does not emit a startup `[Extension issues]` conflict warning against the editor's built-in `cursorLeft` binding. The shortcut triggers only when no UI prompt modal is open, the event is not a key release, `matchesKey(data, shortcut)` matches, and at least one foreground backgroundable task (including `subagent_query` when opted in, or `subagent_wait` when active) is active. When idle, `Ctrl+B` passes through as normal cursor movement.
- **Tool call badges**: `bash`, `convene_council`, `consult_advisor`, `describe_image`, and generated MCP tools display `[background]` (for `background: true` or `wait_seconds: 0`) or `(wait <N>s)` in `renderCall`. The shortcut hint appears only in the status panel, not in tool cards.
- **`background-task-result` message renderer**: Renders inside a themed `Box` (`toolSuccessBg` for `completed`, `toolErrorBg` for `failed` or `aborted`) with semantic status icons (`✓` for `completed`, `■` for `aborted`, `✗` for `failed`), task ID, tool name, duration, and label. The compact header uses one row and clips the task label only when it does not fit. `Ctrl+O` shows the full label, wrapped to the available width. Compact mode wraps the output to the terminal width and shows the first four screen lines (keeping text-only preview and showing an expand hint when images or extra lines are present). Expanded mode (`Ctrl+O`) renders the full output as Markdown and displays any attached images inline below the box (respecting terminal capabilities and `terminal.showImages` / `terminal.imageWidthCells`, or falling back to readable `[mimeType]` text descriptions when disabled or unsupported).

## Interactive lifecycle, compaction, and cancellation

- **Normal `agent_end`**: Running background tasks survive completed turns and keep their own independent `AbortController` decoupled from the foreground turn signal.
- **Cancellation (`Escape`)**: When `abortOnEscape` is `true`, cancellation stops running background tasks and suppresses results that finish as the run aborts. Interactive `Escape` clears Pi's queue before aborting; if a host calls `session.abort()` without clearing the queue (such as RPC `abort` without `clear_queue`), a result already queued in Pi before the abort remains under host queue control. (`run-subagent` preserves its own `Escape` handling independently; see [run-subagent](run-subagent.md#pi-cancellation).)
- **Targeted stop (`background_tasks` tool and `/tasks` command)**: In root sessions, `background_tasks` lets the agent run `action: "list"` or `action: "stop"` with `task_id` (`bg-*`), `session_id` (active direct subagent ID), or `all: true`; a stop request with no target or multiple targets returns an error without stopping anything; in interactive TUI sessions, `/tasks` opens a selector listing active background tasks and subagents to stop one or all. Stop actions affect only backgrounded tasks (`phase: "background"`) and active subagents (leaving active foreground tool calls untouched) and suppress duplicate wakeup callbacks.
- **Completion results**: Pi shows the result in the conversation without a separate completion notice. If you press `Alt+Up` to return queued input to the editor, Pi includes any undelivered result with the next prompt in that session. The command does not run again.
- **Branch changes**: A task keeps running when you switch branches. Its result is delivered only if the active branch contains the original tool call at delivery time. Otherwise the result is discarded, even if you return later.
- **Compaction**: An automatic interruption by `compaction-trigger` keeps background tasks and subagents running and does not send the final completion notification. Tool results and live subagent feedback share one queue and are delivered in completion order after compaction. If Pi cancels compaction, delivering buffered results does not start a new run.
- **`session_start` and `session_shutdown`**: `session_start` reloads configuration safely across async races and re-acquires UI bindings; `session_shutdown` aborts active tasks, discards buffered callbacks, unsubscribes `pi.events` listeners, and marks the coordinator stale.
- **Other modes**: Child processes do not start the interactive coordinator or register interactive controls. Print and JSON sessions do not offer background execution. RPC exposes only [explicit background bash](#rpc-bash); other package tools stay synchronous. RPC UI notifications and dialogs remain available.

See also: [run-subagent](run-subagent.md), [convene-council](convene-council.md), [consult-advisor](consult-advisor.md), [vision](vision.md), [mcp-wrapper](mcp-wrapper.md), [completion-sound](completion-sound.md), and [cmux](cmux.md).
