# run-subagent

## Purpose

`run-subagent` provides exactly four agent-facing tools:

- `subagent_start` starts a callable agent in a new saved logical session.
- `subagent_steer` sends another prompt to a directly owned logical session.
- `subagent_wait` waits for terminal feedback from selected active direct children.
- `subagent_query` asks a separate auxiliary model a focused question using one saved direct-child conversation as context. It does not invoke the child agent.

Start and steer return after the child accepts the prompt. They do not wait for the child invocation to finish.

## Configuration

Default file: `~/.pi/agent/agent-suite/run-subagent/config.json`.

If the file is missing, the extension uses:

```json
{
  "enabled": true,
  "maxDepth": 1
}
```

| Name | Required | Type | Default | Meaning |
| --- | --- | --- | --- | --- |
| `enabled` | No | Boolean | `true` | Enables runtime behavior. When `false`, all four tool definitions remain registered, the runtime and management screen do not start, and every execution fails closed. |
| `maxDepth` | No | Non-negative safe integer | `1` | Sets the maximum delegation depth. At or beyond this depth, all four subagent tools and both model-visible subagent sections are removed. Unrelated agent tools remain active. |
| `extensionDescriptionPromptFile` | No | Non-empty absolute or home-prefixed path | Bundled `prompts/extension-description.md` | Replaces the shared model-visible Subagents rules with the file's trimmed content. |
| `startDescriptionPromptFile` | No | Non-empty absolute or home-prefixed path | Bundled `prompts/start-description.md` | Replaces the model-visible `subagent_start` description with the file's trimmed content. |
| `steerDescriptionPromptFile` | No | Non-empty absolute or home-prefixed path | Bundled `prompts/steer-description.md` | Replaces the model-visible `subagent_steer` description with the file's trimmed content. |
| `waitDescriptionPromptFile` | No | Non-empty absolute or home-prefixed path | Bundled `prompts/wait-description.md` | Replaces the model-visible `subagent_wait` description with the file's trimmed content. |
| `queryDescriptionPromptFile` | No | Non-empty absolute or home-prefixed path | Bundled `prompts/query-description.md` | Replaces the model-visible `subagent_query` description with the file's trimmed content. |
| `query` | No | Object | `{}` | Configures the auxiliary model and system prompt used by `subagent_query`. |

Each description file must be readable and contain non-whitespace text after trimming. The keys are independent: an omitted key keeps its matching bundled description even when another description uses a custom file.

All five description prompt files (`extensionDescriptionPromptFile`, `startDescriptionPromptFile`, `steerDescriptionPromptFile`, `waitDescriptionPromptFile`, and `queryDescriptionPromptFile`) support conditional `{{#background}}...{{/background}}` and `{{#wait}}...{{/wait}}` sections. Interactive root TUI sessions where `subagent_wait` is hidden render `{{#background}}` sections; child, RPC, print, and JSON sessions render `{{#wait}}` sections. Marker-only lines are stripped. Unknown, nested, unmatched, or unclosed section markers fail the configuration closed.

`query` accepts only these fields:

| Name | Required | Type | Default | Meaning |
| --- | --- | --- | --- | --- |
| `model.id` | No | Non-empty string | Calling agent's current model | Selects a model from the calling Pi process's registry. Accepts either `provider/model` or an alias from `model-aliases/config.json`. |
| `model.thinking` | No | `off`, `minimal`, `low`, `medium`, `high`, or `xhigh` | Alias default thinking, or calling agent's current thinking level | Selects reasoning for the auxiliary request. An alias `model.id` without explicit `thinking` uses the alias default. `off` omits the provider reasoning option. |
| `systemPromptFile` | No | Non-empty absolute or home-prefixed path | Bundled `prompts/query-system.md` | Supplies trimmed non-empty text as the auxiliary system prompt. |

Home-prefixed paths accept `~`, `$HOME`, or `${HOME}`, either alone or followed by `/...`. Other environment variables are not expanded.

Before each model turn, the extension evaluates the active tools after main-agent selection, child tool policy, and depth filtering. If any subagent tool is active, the resolved extension description is appended to the system prompt inside `<subagent_tools_guidelines>...</subagent_tools_guidelines>`. When `subagent_start` is active, each callable agent is appended with its escaped ID and description:

```xml
<available_subagents note="List of available subagent IDs">
<agent id="SubAgentExtractor">
Extracts facts without analysis.
</agent>
</available_subagents>
```

At or beyond `maxDepth`, none of the four subagent tools, `<subagent_tools_guidelines>`, or `<available_subagents>` is included in model context.

Example:

```json
{
  "enabled": true,
  "maxDepth": 2,
  "extensionDescriptionPromptFile": "/absolute/path/to/subagents-rules.md",
  "startDescriptionPromptFile": "/absolute/path/to/subagent-start.md",
  "steerDescriptionPromptFile": "/absolute/path/to/subagent-steer.md",
  "waitDescriptionPromptFile": "/absolute/path/to/subagent-wait.md",
  "queryDescriptionPromptFile": "/absolute/path/to/subagent-query.md",
  "query": {
    "model": {
      "id": "analyst-complex",
      "thinking": "medium"
    },
    "systemPromptFile": "/absolute/path/to/subagent-query-system.md"
  }
}
```

The configuration object accepts only the eight top-level keys listed above. Invalid JSON, unsupported keys, invalid values, invalid section markers, or one unreadable or empty configured prompt file fail the complete configuration closed. All four tools remain registered with bundled descriptions, while runtime behavior and the management screen remain disabled. Existing operations fail with `start_failed`; `subagent_query` fails with `query_failed`. No valid custom value from the same configuration is applied.

Configuration and description files are read once while the extension runtime starts and before Pi creates its first model snapshot. Restart Pi to apply file or configuration changes; the extension does not reload them in a running session.

The root agent has depth `0`. With the default `maxDepth` of `1`, the root can start direct children, but those children cannot delegate further. A process started with `--subagent` has no parent that sets `PI_SUBAGENT_DEPTH`, so it has depth `1`, as a direct child of a root agent has. See [launching a subagent from the command line](#launching-a-subagent-from-the-command-line).

## Additional extensions

Configure child extension loading in `~/.pi/agent/agent-suite/agent-selection/config.json`. The suite root follows `PI_AGENT_SUITE_DIR` when set. This is separate from `run-subagent/config.json`.

```json
{
  "subagents": {
    "extensions": {
      "mode": "explicit",
      "include": [
        "builtin:codemode",
        "/absolute/path/to/custom-extension.ts"
      ]
    }
  }
}
```

| Mode | Child extension loading |
| --- | --- |
| `none` | Only `pi-package`. User, project, and built-in extension discovery is disabled. |
| `all` | `pi-package` plus extensions enabled by ordinary Pi user and project settings. |
| `explicit` | `pi-package` plus only the sources listed in `include`. Automatic discovery is disabled. |

An absent file, `subagents` section, or `extensions` section uses `all`. This permits ordinary Pi extension settings without an implicit package-only restriction. Select `none` to require package-only workers.

`include` is required and permitted only in `explicit` mode. It accepts file paths, directory paths, and `builtin:<name>` identifiers using Pi's `-e` semantics. Relative paths resolve against the child's project working directory. Entries must be non-whitespace strings; an empty array loads no additional extensions. Built-in extensions such as `builtin:codemode` are additional extensions and must be listed in `explicit` mode.

The top-level object accepts `enabled` and `subagents`. `enabled` retains its main-agent selection meaning. The `subagents` object accepts only `extensions`, which accepts only `mode` and the explicit-mode `include` list. Invalid JSON, unreadable files, unknown keys, or invalid values reject run-subagent extension loading with a diagnostic identifying the configuration file. This setting has no legacy configuration fallback.

Extension loading and tool permission are separate. The agent's `tools` policy still restricts its final tool set. `defaultTools` and enable-tools can activate a registered tool, but neither can supply an extension disabled by the loading mode.

The policy is read once during extension initialization. Restart Pi to apply changes. New direct children, nested children, and resumed terminal sessions use the policy. Steering an active child reuses its already loaded extensions. Other package child launchers are outside this setting.

## Callable agents and tool policy

Callable agents come from the shared agent registry documented in [main-agent-selection](main-agent-selection.md). Global definitions under `~/.pi/agent/agent-suite/agent-selection/agents` are extended or replaced by definitions under `<cwd>/.pi/agents`.

Registry failures produce [warnings](main-agent-selection.md#registry-warnings) while startup continues. `run-subagent` uses the shared reporter even when loaded alone, so each distinct warning appears once per session.

A project agent definition supplies the child prompt, model, thinking level, tool patterns, workflow policy, and callable subagents. Each child resolves its own tool patterns against its complete runtime tool catalog. The caller's active tool list does not become the child's tool list.

An agent definition can allow any subset of the four tools by name. At or beyond the configured depth limit, all four subagent tools are removed while unrelated child tools remain active. Invalid child tool policy fails closed by activating no child tools.

### Native Pi MCP tool policy and readiness

When an agent definition sets an explicit `tools` allowlist on Pi 1.12.0, both `subagent_start` and `--subagent` enforce it across native Pi MCP server tools (`mcp__*`) and MCP resource tools (`list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`):

- **Bounded readiness waiting**: When `tools` references `mcp__*` or an MCP resource tool, startup waits up to 10 seconds after `session_start` (during `resources_discover`, once `builtin:mcp` has started) for matching native MCP tools to become available. For `subagent_start` workers using native MCP, the parent startup watchdog is 20 seconds (non-MCP launches keep the 10-second watchdog). When `tools` omits native MCP patterns or is omitted altogether, no MCP readiness wait is performed.
- **Strict fail-hard validation**: Full wildcard `*`, unmatched patterns (including typos), disabled/unconfigured/failed/hidden/timed-out servers, and `subagents.extensions.mode: "none"` (when `builtin:mcp` is not loaded) all fail immediately or after the bounded deadline without starting a degraded agent.
- **Child catalog isolation (`subagent_start`)**:
  - When `tools` allows zero native MCP tools (including `tools: []` and `tools: [read, codemode]`), the child is spawned with `--no-mcp` and `--exclude-tools` for any omitted discovery gateway (`codemode`, `tool_search`). Pre-ready `extension_error` events for `register_mcp_server` are ignored under `--no-mcp` so unrelated extensions do not break startup.
  - When `tools` allows specific native MCP tools, the child is spawned with `--tools` (isolating the allowlist) and `--exclude-tools` for unlisted MCP resource tools and omitted `codemode`/`tool_search` gateways.
  - If a pattern list combines native MCP isolation with a token that cannot be losslessly encoded in Pi's CLI flags (such as `,`, leading `+`/`-`, or leading/trailing whitespace), `subagent_start` rejects the launch before spawning with a contextual error.
- **Discovery hygiene and `--subagent` platform boundary**: Outgoing system prompts filter `<mcp_servers>` and `<codemode>` so disallowed native MCP servers and tools are omitted (in both custom and default prompts), and outgoing `toolsAdded`/`toolsRemoved` declarations exclude disallowed tools. Because `--subagent` runs inside an already-started Pi session where registered `codemode`/`deferred` tools cannot be unregistered at runtime, it enforces prompt discovery hygiene, excludes disallowed `direct` MCP tools from active tools, and deterministically blocks calls to disallowed `codemode`/`deferred` tools before execution with an explicit policy-denial message (`tool <name> is not allowed by the active agent tool policy`).
- **Prompt-caching note (accepted limitation)**: When all required native MCP servers finish connecting before Turn 1, the projected prompt prefix remains stable across turns. If an agent uses a broad wildcard such as `mcp__*` that is already satisfied by one server before Turn 1 and a second permitted native MCP server finishes connecting after Turn 1, re-projecting outgoing `<mcp_servers>`/`<codemode>` sections against live registered namespace witnesses can rewrite an earlier outgoing `system` message and invalidate provider prefix caching on models that support mid-conversation system messages.
- **Actionable diagnostics**: Tool-policy failures identify the agent ID, absolute definition file path, and offending rule or pattern:
  - `subagent_start`: `[start_failed] agent <id> (<filePath>): <issue>`
  - `--subagent`: `[subagents] --subagent <id> (<filePath>): <issue>` (on stderr, with exit code `1`)

Omitting `tools` imposes no additional native Pi MCP restriction beyond existing Pi and extension policies. Explicit `tools` allowlists that omit `mcp__*` no longer implicitly allow or advertise native Pi MCP tools through `codemode` or `tool_search`.

The optional `workflows` frontmatter field restricts which catalog workflows the child can activate. Matching is exact and case-sensitive after NFC normalization; omission allows activation of every catalog workflow, and `workflows: []` allows no catalog activation. This field does not block the current active workflow; child tools still control workflow operations. Unknown or NFC-equivalent duplicate names reject the launch before authorization and process startup. The launcher sends canonical IDs to the child through its owned environment; callers do not configure this transport directly.

## Launching a subagent from the command line

`pi --subagent <id>` runs the subagent definition with this ID as the agent of the Pi process. An external launcher uses it to run the same definition that `subagent_start` runs, without a Pi parent. `run-subagent` alone registers the flag.

```bash
pi --subagent Reviewer
```

The ID selects a definition with `type: subagent` or `type: both` from the shared registry, with the exact, case-sensitive matching that `subagent_start` uses. At session start the extension applies the definition to the process:

- The agent gets the prompt, tools, allowed workflows, and callable subagents of the definition, as a child started by `subagent_start` does.
- The model and the thinking level follow the rules for a child. A configured `model.id` is applied to the session. Without it, the session model stays. A configured thinking level, or otherwise the current session level, is applied as the nearest level that the model supports.
- The system prompt contains the child-agent sections of the template. See [role sections](system-prompt.md#role-sections).
- [main-agent-selection](main-agent-selection.md#process-with-a-launched-subagent) does not restore a saved main agent, applies no `--agent` value, and rejects `/agent` and its shortcut. A process with both `--agent` and `--subagent` fails; see [errors of `--subagent`](#errors-of---subagent).
- The process does not carry `PI_AGENT_SUITE_CHILD_AGENT_PROCESS`. Usage, knowledge, footer, cmux, completion-sound, workflow, and algorithms treat it as a root process.

The process has delegation depth `1` when `PI_SUBAGENT_DEPTH` is absent, and children that it starts have depth `2`. With `maxDepth` `1` the agent has no subagent tools and no subagent guidance. With `maxDepth` `2` or more it has the subagent tools that its `tools` policy allows. Subject to depth and tool restrictions, omitting `agents` permits all callable definitions, `agents: []` permits none, and a nonempty list permits only the callable definitions whose IDs it names.

### Errors of `--subagent`

When Pi cannot apply the agent named by `--subagent`, the process runs no agent and makes no model request. Causes:

| Cause | Reason that the process reports |
| --- | --- |
| No definition has the ID, or the file of the definition is invalid | The ID has no valid definition. For an invalid file, the reason includes the validation message of the registry. |
| The definition has `type: main` | `--subagent` runs only `type: subagent` or `type: both`. |
| The model cannot be used | The model of the definition is not found, Pi has no credentials for its provider, or the credential command of the provider fails. The extension resolves the credentials at session start, also when the model of the definition equals the session model or the definition names no model. |
| The definition cannot be applied | A tool pattern matches no tool, uses full wildcard `*`, times out waiting for native MCP tools, or fails to apply (including workflow validation errors). Tool-policy errors are reported as `[subagents] --subagent <id> (<filePath>): <issue>`. |
| `--agent` is set in the same process | The two flags name two agents. [main-agent-selection](main-agent-selection.md#cli-flags) shares the `--agent` value for this check. |
| `enabled: false`, or an invalid configuration, disables `run-subagent` | A disabled `run-subagent` cannot apply the definition. The reason includes the configuration issue, if there is one. |

The extension reacts to a failure as follows:

- It writes the reason to stderr with the prefix `[subagents]`. The reason goes to stderr in every mode, because a launcher reads stderr without any protocol. A warning notification reaches an RPC launcher only when the launcher handles extension UI requests.
- It requests the shutdown of the process and sets exit code `1`.
- It holds each input until the start of the session settles, so no task reaches the agent before the failure. After the failure, it handles each input without a run of the agent. In RPC mode, a `prompt` command, which carries a task, gets a response with disposition `handled`. Other RPC commands run as usual until the process ends. For example, `compact` on a resumed session with history still calls the provider, because Pi checks the shutdown request after it runs the command.

How the process ends depends on the mode:

- Print mode ignores the shutdown request. The process ends after the extension handles the task, and the exit code is `1`.
- RPC mode completes a requested shutdown after the next command of any kind, or when the launcher closes stdin. The process therefore stays alive until the launcher sends a command or closes stdin. Pi ends RPC mode with exit code `0` after a requested shutdown, so the extension sets the exit code `1` when the process exits.

## Startup acceptance

Child prompt startup is serialized across package child launchers until each initial prompt is accepted, rejected, or fails to start. Accepted invocations then run concurrently.

Before delivery, leading `/` characters are removed from a child prompt. If no non-whitespace text remains, the prompt is rejected. This prevents a child prompt from entering Pi's extension-command path.

The selected model is resolved once before recovery. `ModelRegistry.hasConfiguredAuth(model)` must report configured authorization; otherwise no child process or retry is created. Every attempt then acquires the package-wide FIFO startup slot and calls `ModelRegistry.getApiKeyAndHeaders(model)`. An unavailable credential result releases the slot and waits before another attempt without creating a process.

Only a failed RPC response for the first `prompt` can trigger child replacement. Its first error line must be exactly `No API key found for <provider>.` for the selected provider, and the prompt must not have been accepted. Status, projection, extension, and other service events do not block recovery. A failed process exits before the FIFO slot is released. A successful prompt response permanently ends recovery for that operation. Initial starts and terminal-session continuations use this policy; active steering does not start a process and does not use it.

The shared policy reads one configuration file during extension startup. When `PI_AGENT_SUITE_DIR` is empty or unset, it appends `agent-suite/child-startup/config.json` to Pi's agent directory. Pi resolves that directory from a non-empty `PI_CODING_AGENT_DIR`, otherwise from `~/.pi/agent`. When `PI_AGENT_SUITE_DIR` is non-empty, the file is `$PI_AGENT_SUITE_DIR/child-startup/config.json`. No other configuration path is checked.

Default configuration:

```json
{
  "authRetry": {
    "maxRetries": 10,
    "delayMs": 2000
  }
}
```

`maxRetries` is a non-negative integer and counts retries after the first attempt. `delayMs` is a positive integer and applies as a fixed delay without exponential growth or randomization. A missing file or omitted field uses the displayed defaults. An unreadable file, malformed JSON, unsupported key, or invalid value rejects extension loading.

Each attempt appends a `child-auth-startup-diagnostic` session entry containing the launcher, provider, attempt counts, stage, prompt-acceptance state, decision, fixed reason code, and duration. The record excludes credentials and `auth.json` content. Exhausted recovery returns the original sanitized failure followed by the final recovery reason and retains the structured attempt records on `ChildAuthStartupRecoveryError`.

## Compact session status panel

In interactive root TUI mode, the extension publishes an `Agents` row above Pi's editor after the session owns at least one direct or nested subagent:

```text
Agents: ⧗ 0 · ✓ 1 · ✗ 0 · ■ 0 · Ctrl+Alt+S
```

The row counts running, successful, failed, and aborted sessions across the complete owned hierarchy. It shares one panel and one upper separator with other package status producers. The separator and ordinary row text use Pi's dim color; the four agent icons retain their semantic accent, success, error, and warning colors. When the hierarchy becomes empty, only the `Agents` row disappears; other rows remain visible. Every row is clipped to the terminal width and ends with `…` when content is hidden.

RPC and print modes do not construct or publish the interactive status panel.

## Interactive management screen

In interactive TUI mode, either entry opens the same full-terminal overlay:

- `/subagents`
- `Ctrl+Alt+S`

The overlay is available only after the interactive root runtime starts. RPC and print modes do not construct the management screen or register its command and shortcut. While an active subagent is selected, `Ctrl+X` stops that subagent (and its nested descendants) without waiting for an active main turn.

### Hierarchy and selected-session header

The hierarchy contains every recorded root and descendant session beneath its direct caller. Siblings retain creation order. Each node uses two visual rows: the first shows its expansion marker, status, agent ID, and owner-local session ID; the second shows its task name. Caller connectors, indentation, collapsing, and scrolling keep arbitrary-depth hierarchies navigable.

Owner-local session IDs can repeat under different callers. Selection and message routing use the owning session together with its local ID, so a status update, repeated numeric ID, or update elsewhere in the tree does not move the selection. If the selected session disappears, selection moves to the first visible root; an empty hierarchy has no selection.

The status symbols are:

- `●` for an active invocation;
- `✓` for successful completion;
- `✗` for failure;
- `■` for abort.

The outer title shows `SUBAGENTS` and the total session count, followed by non-zero `●<running>`, `✗<failed>`, and `✓<completed>` counts in that order. Aborted sessions keep `■` on their hierarchy nodes but have no title aggregate. With no sessions, the title is `SUBAGENTS · 0 total`, while the selected-session pane and editor remain empty.

The selected-session header shows the caller ancestry from the root session through the selected session. Every segment contains the agent ID and its owner-local session ID. If the ancestry does not fit, the oldest ancestors are removed first and `… ›` marks the omission; the selected identity remains visible. The header never displays `Path:`, child UUIDs, or routing identities.

The second row shows status and the initial prompt. The third row shows available elapsed time, model ID, the latest prompt cache hit rate, cumulative session cost and processed tokens, and token usage relative to the context window. While the selected invocation is active, its elapsed time is derived from `startedAtMs` and refreshed every 10 seconds. Terminal sessions show the finalized `elapsedMs`. Single-line header fields fold ASCII spaces and terminal spacing characters into one ordinary space before width clipping. Elapsed time is rounded down to whole seconds and uses seconds below one minute, `mm:ss` below one hour, and `h:mm:ss` from one hour. Context token values below 1,000 are shown as integers; values of 1,000 or more use `k` with at most one decimal place, such as `34k/190k`. Elapsed time and model ID are each omitted when unavailable. When `footer/config.json` enables `showCacheHitRate`, cache activity is shown after the model as an integer such as `CH87`; missing cache activity omits the segment. The usage store sums all retained regular responses, continuations, and auxiliary requests with the selected child Pi session ID. It renders this aggregate as `$2.12 · T1.2M` after `CH` when present and before context usage. Cost uses two fractional digits. Processed tokens equal `input + output + cacheRead + cacheWrite` and use the `/usage` compact token format. An unavailable usage store omits both aggregate fields. Context token usage appears only when both the used-token count and context-window size are available; otherwise the complete token/context value is omitted without a synthetic `0/...`, `?/...`, or context-window-only placeholder. A positive `context-projection` status prefixes the active context usage, for example `~139k/344k/372k`, and updates without a new conversation entry. A zero, invalid, missing, or cleared projection status removes only that prefix. While the invocation is active, the header uses context usage from the latest loaded assistant response only when its model matches the invocation model. Terminal invocation metadata takes precedence over the live projection snapshot. A continuation on another model does not reuse context usage measured by the prior model.

### Responsive layout

Wide mode reserves at least 24 terminal columns for the hierarchy and 40 for the selected-session pane, excluding the two outer borders and the separator. A total width of 67 columns is therefore the first wide layout. At 66 columns or fewer, the screen uses one pane.

Wide mode shows the hierarchy on the left and the selected header, conversation, and editor on the right. Every new overlay starts with hierarchy focus; in one-pane mode it always opens on the hierarchy. Confirming a selected node opens its full-width conversation and editor. `Escape` returns from that pane to the hierarchy; another `Escape` closes the overlay. In wide mode, `Escape` closes the overlay directly.

### Conversation presentation

The conversation shows the selected saved session's active root-to-leaf branch in chronological order. Selecting another node replaces the conversation and moves its viewport to the latest content. Context-projection custom entries are excluded, and custom entries with `display: false` are not shown.

#### Live runtime status

An active selected session shows the child Pi runtime status between the conversation and editor:

- `Working...`
- retry countdown;
- manual, automatic, or context-overflow compaction;
- branch summarization.

The status is transient projection state, not a synthetic session entry, so it never appears in saved history. The active invocation retains the latest state and includes it in each selected-session snapshot. Opening or switching selection therefore does not require the original event to arrive again.

The row uses Pi's public `Loader`. It does not advertise a cancellation key because `Escape` remains owned by overlay navigation and closing.

Presentation uses Pi's public conversation components:

- User messages use `UserMessageComponent`.
- Assistant messages use `AssistantMessageComponent`, including Pi's assistant text and thinking presentation.
- Tool calls and their matching results use `ToolExecutionComponent`.
- Displayable custom messages use `CustomMessageComponent` with its standard custom-type text or Markdown presentation.

The management pane removes `OSC 133;A/B/C` shell-history markers from nested component rows before composition. These terminal-global markers corrupt Ghostty when an overlay redraw emits them again. Visible text, SGR styling, and OSC 8 hyperlinks are preserved.

Tool presentation follows three paths:

- Pi built-ins `read`, `bash`, `edit`, `write`, `grep`, `find`, and `ls` use renderers from Pi's public `create*ToolDefinition` factories. The registry passes their call, result, and shell presentation explicitly to `ToolExecutionComponent`, including native edit diffs. These display-only definitions cannot execute tools.
- Package tools publish their exact call, result, and shell presentation through Pi's shared extension event bus. The management pane resolves these presentations by tool name, independent of extension load order and Jiti module isolation. This covers the four Subagents tools, MCP wrapper tools, `consult_advisor`, and `convene_council`.
- Other tool names use the universal presentation: the JSON call preview starts on the tool-name row and occupies at most two visual lines; collapsed results occupy at most five visual lines and include a hidden-line count with the configured expansion key; expanded results use full Markdown; failures use error styling; and Pi supplies the normal tool shell.
- Collapsed arbitrary text uses the same whitespace, JSON-string, and terminal-control normalization as MCP tool previews. Expanded result text remains unchanged.

Each overlay reads Pi's effective `outputPad` setting when it opens and applies that horizontal padding to its tool components. Reopening the overlay reads the setting again. The pane passes recorded tool durations to Pi's native renderer in compact and expanded views. For example, a result with `durationMs: 2500` displays `Took 2.5s`; older results without a recorded duration retain Pi's presentation without timing.

`Ctrl+O`, the default `app.tools.expand` binding, toggles all tool and custom-message expansion states regardless of focus. Each overlay samples Pi's current main-conversation tool-expansion state when that overlay opens. Toggling expansion inside the overlay changes only that open overlay and does not change the main conversation.

Conversation scrolling uses the configured up, down, page-up, and page-down bindings and counts wrapped visual rows. New content remains visible while the viewport is at the bottom. After the user scrolls upward, new content does not move the viewport. The pane does not show a scroll percentage.

Selection loads the complete saved root-to-leaf branch through Pi's public `SessionManager` after an asynchronous file preflight, then publishes its latest dependency-complete user turn. The screen reveals preceding turns from that in-memory branch until Pi's rendered rows fill the current conversation viewport. `Loading earlier messages…` marks the upper boundary of an incomplete preview. Its scroll column uses `⋮` and `▒` instead of a proportional thumb because the visible row count is still growing. Adding earlier entries preserves the top visible component and its row offset. When the root turn becomes visible, the normal proportional scroll thumb replaces the loading track.

### Focus, editing, and message routing

`Tab` and `Shift+Tab` cycle through the focus zones available in the current layout. Wide mode offers hierarchy, conversation, and editor focus when a session is selected. Narrow hierarchy mode has only hierarchy focus; narrow conversation mode cycles between conversation and editor. These keys, tool expansion, navigation, and `Escape` are consumed by the overlay rather than sent to the child session.

With hierarchy focus:

- Up and down move through visible nodes in creation order.
- Left collapses an expanded branch; otherwise it selects the direct parent.
- Right expands a collapsed branch; otherwise it selects the first child.

With conversation focus, up and down scroll by visual row and page-up and page-down scroll by page. With editor focus, Pi's editor owns text navigation, paste, multiline input, and submission.

Submitting an empty editor is a no-op. Pi clears submitted text while acceptance is pending. If the selected session accepts the message, the editor stays clear and the selected branch refreshes. If routing rejects the message or throws an error, the exact submitted text is restored and Pi shows an error notification.

The overlay can message any selected descendant, including one whose numeric ID repeats elsewhere. Routing uses the selected session's complete owner-qualified identity. An active invocation receives the message as steering; a terminal session starts a continuation of the same saved logical session.

### Updates, errors, restoration, and disposal

Session creation, status changes, continuations, and selected-conversation activity update the overlay without changing a still-valid selection. A continuation updates the existing logical-session node instead of adding another node. Active selection requests the complete append-order entry set through Pi RPC `get_entries` and combines it with the supervisor's latest transient runtime status. The response's `leafId` selects the current branch without reading the concurrently written session file. Later refreshes request only entries after the last received entry ID. Activity received while the initial request is in flight schedules an incremental refresh after the selected loader owns that snapshot, so an entry appended after the opening snapshot was produced does not wait for another activity event. If one valid response exceeds the normal RPC line buffer, it is parsed as a stream. Scalar entry strings longer than 4,096 characters in that oversized response retain their first 4,095 characters followed by `…`. When an active session terminates, its final saved branch is loaded through `SessionManager`.

The installed Pi version owns saved-session parsing and migration; the extension does not interpret Pi's storage format. Only the selected complete saved branch or complete active entry set is retained in memory. Changing selection discards its conversation payload. An in-flight saved-session load is allowed to finish because `SessionManager.open()` can migrate the file, but its stale result cannot publish after another session becomes selected. Concurrent requests for the same saved file share one loading operation. If a selected-conversation refresh fails, Pi shows an error notification and the last successfully loaded conversation remains visible.

Reopening the overlay in the same extension runtime retains expanded hierarchy branches and the selected session only while those sessions still exist. The conversation payload is reloaded instead of retained while the overlay is closed. Independently, every reopened overlay resamples Pi's current main-conversation tool-expansion state; tool-expansion changes from the prior overlay are not retained. Hierarchy scroll resets to the top, focus and one-pane state reset to the hierarchy. If the retained selection is missing or invalid, the first visible root is selected.

Closing the overlay returns to the unchanged main conversation editor and viewport, clears the selected-conversation payload, and stops applying background refreshes. An in-flight `SessionManager.open()` operation finishes without publishing its result. Shutting down the owning runtime performs the same cleanup.

## Tool requests

Every request is a closed object. Extra properties are rejected.

### `subagent_start`

Starts a callable agent in a new saved logical session.

| Name | Required | Type or shape | Meaning |
| --- | --- | --- | --- |
| `agentId` | Yes | Trimmed single-line Unicode string | Exact NFC-normalized ID of an available callable agent. |
| `taskName` | Yes | Trimmed single-line string with schema length 3–60 | Short name for the delegated task. |
| `prompt` | Yes | String containing at least one non-whitespace Unicode code point | Initial child prompt. |
| `cwd` | No | Non-blank directory path, at most 4,096 characters | Working directory of the subagent and every continuation. Relative paths resolve against the immediate calling agent's working directory. Omission uses that caller's directory. |

The extension validates the original start arguments through Pi's `prepareArguments` hook before Pi normalizes optional nulls or converts primitive types. A supplied `cwd` must be a string. For example, `"cwd": null` and `"cwd": 42` produce `invalid_request` before authorization or process startup; `"cwd": "42"` remains a valid relative directory name.

For example, a caller working in `/work/main` can pass `"cwd": "/work/other"`. The child process then runs in `/work/other`. If that child starts another subagent without `cwd`, the nested subagent also runs in `/work/other`. Passing `"cwd": "."` has the same effect as omission for a new session.

The extension resolves symlinks and retains the physical absolute directory in the logical session. Relative paths use the immediate caller's physical directory. For example, if `/work/alias` points to `/work/projects/parent`, a nested `cwd: "../sibling"` selects `/work/projects/sibling`. Directory comparisons in the TUI and project registry also use physical paths. Terminal continuations through `subagent_steer`, management-screen messages, owner restart, and copied fork hierarchies use that directory. Sessions saved before directory metadata was introduced retain the previous owner-directory behavior. A missing, inaccessible, or non-directory path produces `start_failed` with the path before a child process starts. Active steering continues in the running process.

Pi and package extensions retain their normal project-loading behavior relative to the child's directory, including project context such as `AGENTS.md`, project rules, project agent definitions, skills, settings, and extension discovery subject to the configured child extension-loading policy. This parameter adds no separate project-configuration source. For nested delegation, the root supervisor checks availability and resolves the requested agent's model, thinking, tools, and workflows using the immediate caller's project registry. A project-only definition such as `/work/other/.pi/agents/LocalReviewer.md` can therefore be called by a subagent working in `/work/other`. The immediate caller's `agents` restriction still applies. Calls from the root project retain its existing registry snapshot.

The start-tool presentation and selected-session header show a clipped working-directory row only when the child's directory differs from its immediate caller's directory. The start-tool card uses the emphasized `Cwd:` label, matching `Name:` and `Prompt:`. The selected-session header uses lowercase `cwd:` and ordinary muted text for the entire row without bold emphasis. Explicitly passing the caller's own directory adds no row. Compact and expanded tool views use the same condition, in both the main conversation and subagent conversations.

Saved child sessions remain in `run-subagent/sessions/<encoded owner directory>/`; `cwd` changes the process directory independently of session storage.

After the child accepts the prompt, the tool returns:

```json
{
  "outcome": "accepted",
  "sessionId": 1
}
```

The child can remain active after this result. If the request fails before acceptance, no logical session, persistence record, feedback, or owner-history message is created.

### `subagent_steer`

Sends a prompt to a directly owned logical session.

| Name | Required | Type or shape | Meaning |
| --- | --- | --- | --- |
| `sessionId` | Yes | Positive integer | Owner-local session ID returned by `subagent_start`. |
| `prompt` | Yes | String containing at least one non-whitespace Unicode code point | Prompt to deliver. |

After the child accepts the prompt, the tool returns:

```json
{
  "outcome": "accepted",
  "sessionId": 1
}
```

For an active session, the current invocation accepts the prompt as steering. For a terminal session, a new invocation continues the same saved logical session. The session ID and saved session identity do not change.

If terminal completion and steering overlap, exactly one invocation accepts the prompt: the active invocation or the next continuation. A successful result never means that the invocation has finished.

### `subagent_wait`

Waits for the first terminal feedback from selected direct children that are active when the wait begins.

In an interactive root TUI session, `run-subagent` hides `subagent_wait` from active tools so the orchestrator can finish its turn and resume when `subagents-feedback` arrives. In child, RPC, print, and JSON sessions, `subagent_wait` remains available subject to the agent's tool policy.

| Name | Required | Type or shape | Meaning |
| --- | --- | --- | --- |
| `sessionIds` | Yes | Non-empty array of distinct positive integers | Directly owned logical sessions to observe. |
| `timeout` | Yes | Integer from `1` through `3600` | Maximum wait duration in seconds. |
| `background` | No | Boolean | In a non-child root session, detaches the wait immediately without stopping the observed subagents. |
| `wait_seconds` | No | Non-negative finite number | In a non-child root session, detaches the wait after waiting this many seconds (`0` detaches immediately). |

Listed terminal sessions are ignored. If none of the listed sessions is active, the tool returns immediately:

```json
{
  "outcome": "no_active_sessions"
}
```

If selected feedback is observed strictly before the timeout, the tool returns one of these shapes:

```json
{
  "outcome": "feedback",
  "sessionId": 1,
  "status": "success",
  "elapsedSeconds": 3,
  "output": "Final child output"
}
```

```json
{
  "outcome": "feedback",
  "sessionId": 1,
  "status": "failure",
  "elapsedSeconds": 3,
  "error": "Failure details"
}
```

```json
{
  "outcome": "feedback",
  "sessionId": 1,
  "status": "abort",
  "elapsedSeconds": 3,
  "error": "Abort details"
}
```

`elapsedSeconds` is the total child invocation runtime, not the time spent inside the current wait. The value is rounded up to a whole second and has a one-second minimum.

If no selected feedback is observed strictly before the timeout, the tool returns:

```json
{
  "outcome": "timeout"
}
```

Timeout does not stop or change any child. Feedback observed at the timeout boundary belongs to owner history rather than the timed-out wait.

In an interactive root TUI session with [background-tools](background-tools.md) enabled for `subagent_wait`:

- `subagent_wait` admits the wait first so admission errors (`unknown_session`, `not_owner`, `wait_already_active`) and immediate `no_active_sessions` behave normally.
- Explicit `timeout` is never shortened by the global `background-tools` `waitTimeoutSeconds` (`30`s) default; an automatic detach timer is armed only when `wait_seconds > 0` is passed or `tools.subagent_wait.waitTimeoutSeconds > 0` is configured in `background-tools/config.json`.
- Passing `background: true` or `wait_seconds: 0`, exceeding the configured wait threshold, or pressing `Ctrl+B` (coordinated bidirectionally with `background-tools`) detaches the wait without stopping the observed child subagents and without emitting a duplicate `background-task-result` message:

```json
{
  "outcome": "backgrounded",
  "reason": "manual",
  "sessionIds": [1],
  "message": "Wait detached; subagents are still running."
}
```

- Root RPC, print, and JSON sessions keep `subagent_wait` synchronous and reject explicit `background: true` or `wait_seconds` arguments.
- Child and worker processes (`PI_AGENT_SUITE_CHILD_AGENT_PROCESS=1` or nested worker bridges) bypass wait backgrounding and retain synchronous waits.

Each owner can have at most one active wait. When eligible waits overlap, one becomes active and every other call fails with `wait_already_active`. A wait observes only the selected sessions that were active when that wait began.

### `subagent_query`

Asks one auxiliary model a focused question using a directly owned saved child conversation. By default, the tool waits for the answer and returns it directly.

The `background` and `wait_seconds` parameters are available only in the interactive root TUI when `tools.subagent_query.enabled` is explicitly set to `true` in the [background-tools configuration](background-tools.md#configuration) and background execution is enabled globally.

| Name | Required | Type or shape | Meaning |
| --- | --- | --- | --- |
| `sessionId` | Yes | Positive integer | Owner-local ID of one direct child. |
| `question` | Yes | String containing at least one non-whitespace Unicode code point | Question XML-escaped and appended after the saved conversation inside one `<question>...</question>` block. |
| `background` | No | Boolean | Runs the query immediately in the background and returns a task handle. |
| `wait_seconds` | No | Non-negative finite number | Overrides the foreground wait threshold from `background-tools` (`0` runs immediately in the background). |

With background queries enabled, exceeding the wait threshold, passing `background: true` or `wait_seconds: 0`, or pressing `Ctrl+B` returns a backgrounded handle and delivers the answer or failure later via a `background-task-result` callback; child and worker processes bypass backgrounding synchronously. For an immediate background launch, the tool-result text contains only the task ID as JSON (`{"taskId":"bg-1"}`). The callback header includes both this task ID and the child session ID, so multiple questions to the same child can finish in any order.

The default tool shell shows the pending question as a bounded plain-text preview or a complete expanded Markdown section. After completion, the collapsed view shows the elapsed time, clips the normalized question to one visual row without wrapping, and bounds the plain-text answer preview. The expanded view shows the complete question and answer as separate Markdown sections.

The operation does not start, steer, wait for, resume, stop, or invoke the child agent. It reads one saved root-to-leaf branch through Pi's public `SessionManager`, validates every entry, applies only `context-projection` replacements persisted in that branch, appends one XML-escaped `<question>...</question>` block, and sends no tools to the auxiliary model. The child system prompt and general calling-agent project context are not copied. When the `knowledge` extension resolves applicable stored knowledge, the query system context includes its `<knowledge>` block.

The auxiliary model request runs in the Pi process of the calling agent. That process supplies the configured or current model, thinking level, authentication, cancellation signal, knowledge context, and cost attribution. A worker process requests only the authorized saved branch from the root runtime; that branch payload contains `sessionId` but not the question, session path, model, credentials, system prompt, answer, usage, or cost.

The same root transport also carries closed knowledge read, mutation-acquire, mutation-release, and cancellation requests. Knowledge payloads never include model credentials or prompts. The root knowledge coordinator releases queued or active work when a child runtime disconnects or stops.

The query does not retry, truncate the branch, read process-local projection replacements, or merge current loaded-skill state. A missing or empty saved session, invalid branch, unavailable model or authentication, oversized input, provider failure, or empty text response fails with `query_failed`. Provider error responses and completion exceptions retain their available diagnostic message after the public error sanitization boundary.

## Feedback delivery

Each normally terminal invocation produces one feedback value with status `success`, `failure`, or `abort`. That feedback has one destination:

- The matching active wait returns it once.
- If no matching active wait can return it, it enters the direct owner's conversation history once.

Feedback returned by a wait is not duplicated in owner history. If several selected children finish before one wait settles, the wait returns one feedback value and the others enter owner history. Those other values cannot be consumed by a later wait.

When [background execution](background-tools.md#rpc-bash) is enabled for the child's built-in bash, it can overlap explicit background commands with other work. The child processes their results before normal settlement. Aborting a Pi run stops its managed shells even when the child invocation continues with a separate recovery prompt.

A hidden `compaction-trigger-interruption` message marks threshold compaction as part of the active child invocation. The following intermediate `agent_settled` produces no feedback and does not stop the child process. The first assistant result after compaction restores normal completion handling. Failed manual compaction produces failure feedback with the compaction diagnostic. Parent cancellation and transport failure remain immediate terminal outcomes.

If normal feedback is selected for a matching wait but the owning runtime stops before that wait can return, the feedback is saved for owner history and delivered once when the owner session reopens.

History delivery includes `Duration: N seconds` between the completion header and child output or error. `N` follows the same total-invocation rounding rule as `elapsedSeconds`. When final invocation metadata contains context usage and positive projection savings, the `subagent_wait` card and direct feedback header render the shared `~saved/current/window` context value.

History delivery follows the owner's turn boundary and [background-tools](background-tools.md) `deliverAs` setting (default `"steer"`):

- In an interactive root TUI session, terminal child feedback is delivered with `triggerTurn: true` and `deliverAs`: `"steer"` and `"followUp"` start a new agent turn when idle (or queue according to `deliverAs` while a turn is running), whereas `"nextTurn"` attaches the feedback to the next user prompt. Live subagent results and background tool results share a queue during compaction and are delivered in completion order. Session shutdown discards queued results.
- In RPC, print, and JSON modes, an active root session records terminal child feedback in its history without starting another model request. Use `subagent_wait` when the current run needs the result of an active child. Child sessions also wait explicitly.
- During historical startup reconciliation of interrupted pre-shutdown feedback, history entries are appended with `triggerTurn: false` so reopening a session records missed feedback without automatically starting a new turn.

A timeout, a no-active result, or feedback from an unselected child does not change child execution.

## Pi cancellation

When the main Pi agent run is cancelled, the root runtime stops every active child in its complete ownership hierarchy. Automatic interruption by `compaction-trigger` is not a cancellation and leaves child invocations running. The `agent_end` handler recognizes cancellation from either a final assistant `stopReason` of `aborted` or an aborted active `ExtensionContext.signal`. The signal check covers cancellation during a tool call when Pi reports the final assistant outcome as `error`. Active waits cease, each affected invocation becomes terminal abort, forced-abort feedback is withheld, and saved logical sessions remain available for later continuation. The root runtime and its writer remain active for the next user prompt; only `session_shutdown` disposes them. `run-subagent` preserves this `Escape` / abort child-tree shutdown behavior independently of [background-tools](background-tools.md)'s `abortOnEscape` setting.

Pi cancellation uses one ordering boundary for each root or nested operation:

- A start or terminal-session steer is ordered against prompt acceptance.
- An active-session steer is ordered against dispatch reservation.
- A wait is ordered against feedback, timeout, or no-active settlement.
- A query cancellation stops its in-flight auxiliary model request without changing the child session.

When cancellation wins:

- A start or terminal-session steer completes process and bridge cleanup without recording a new logical session or continuation.
- An active-session steer canceled before dispatch sends no steering prompt, applies no prompt, and sends no child abort.
- A wait removes its admission, timer, resolver, and bridge correlation before cancellation becomes observable. Later child feedback follows normal owner-history delivery.
- A query returns no answer and no `query_failed` result after caller cancellation wins.
- The tool call propagates as Pi cancellation. It returns neither a normal Subagents outcome nor a failed Subagents `{ code, message }` result.

Once active-steer dispatch is reserved, cancellation cannot win. If child Pi returns a successful steer response, the call returns the accepted result and applies the prompt exactly once, even when the parent observed cancellation before receiving that response. A rejected child steer response remains `message_rejected`; no child abort is sent in either case.

For a nested active steer, the root cancellation acknowledgment states whether cancellation won before dispatch. When dispatch won, the worker waits for the original steer response, returns that accepted or failed outcome, and closes the original and cancellation correlations once.

For start or terminal-session steer, prompt acceptance first keeps the accepted result and tracked logical-session or invocation state. For a wait, settlement first keeps its feedback, timeout, or no-active result and any selected feedback destination. Later cancellation does not undo a completed outcome.

## Session identity

`sessionId` is a positive integer local to the direct owner. Different owners, including owners in separate branches, can use the same number for different logical sessions. Therefore, `subagent_steer`, `subagent_wait`, and `subagent_query` can address only the caller's direct children.

Accepted session IDs increase within each saved owner session and remain stable across later continuations. A failed start can consume a candidate number, so accepted IDs can contain gaps. A skipped number identifies no logical session.

The original callable agent identity remains attached to the saved logical session. A terminal continuation uses that agent's current definition resolved for the owning runtime's working directory.

## Native fork behavior

A Pi native `/fork` or `/clone` retains the selected root branch and creates a new root Pi session ID. At fork materialization, that root branch selects only direct children whose latest state is terminal success. Each copied child's current source branch recursively selects its direct terminal-success descendants. Every selected child is copied from its current source branch, so copied child history can be later than the selected root fork point.

The copied hierarchy preserves each direct owner's local session IDs. Every included child receives a new Pi session ID and independent session file. `subagent_steer`, `subagent_wait`, `subagent_query`, owner-local ID allocation, and the management screen operate on the copied hierarchy without affecting the original hierarchy. Materialization includes retained terminal-success descendants regardless of `maxDepth`; `maxDepth` limits only new delegation.

## Process lifetime and terminal outcomes

Each active invocation runs in a separate saved child Pi process owned by the Pi runtime that started it. The process remains supervised after start or steer acceptance and does not outlive its owning runtime.

Normal completion produces exactly one terminal state and one feedback disposition:

- successful completion becomes terminal success;
- failed completion becomes terminal failure;
- child abort becomes terminal abort.

Normal child completion uses Pi RPC `agent_settled`. A low-level `agent_end` is not terminal because Pi can still perform an automatic retry, compact the context and retry, or process a queued continuation. Parent cancellation, transport failure, and process exit remain independent terminal boundaries because they can prevent `agent_settled` from arriving.

If an accepted child process exits before a normal terminal event, the invocation becomes terminal failure. Its failure feedback states that the child exited without a terminal event and includes the available exit code, signal, or both. The saved logical session remains available for later continuation.

When the owning Pi runtime stops first:

- every active child invocation owned by that runtime becomes terminal abort;
- active waits cease;
- runtime-forced abort feedback is not returned by a wait or added to owner history;
- child processes and invocations started beneath them are stopped;
- saved logical sessions remain available for reopening and later continuation.

If communication between an owning runtime and a child runtime fails, the affected runtime fails closed: its active work is stopped, its waits cease, and no reconnect or response retry is attempted. Feedback already selected for normal delivery keeps its one destination instead of being delivered twice or lost.

At a completion, process-exit, runtime-stop, or fail-stop boundary, the first observed outcome wins. Later competing observations do not replace the terminal state or create another feedback destination.

## Persistence and reopening

Child sessions are stored under the suite's `run-subagent/sessions/` directory. The default path is:

```text
~/.pi/agent/agent-suite/run-subagent/sessions/<encoded-resolved-cwd>/<childPiSessionId>/
```

When `PI_AGENT_SUITE_DIR` is set, the same `run-subagent/sessions/<encoded-resolved-cwd>/<childPiSessionId>/` path is used under that suite directory. Each project is grouped by Pi 0.84.2's encoded resolved working directory, and each fresh child gets its own `childPiSessionId` directory. Continuations reuse the persisted `childSessionDir` and `childSessionFile`; existing saved paths require no migration.

The owning Pi session saves logical-session identity, direct-owner relationships, accepted continuations, terminal outcomes, and whether feedback was returned by a wait or added to history. This state remains outside model context. Reopening recursively restores every saved descendant with the same owner-local ID and saved child conversation, regardless of the current `maxDepth`. Lowering `maxDepth` prevents deeper `subagent_start` calls but does not hide historical sessions.

A saved invocation that was active but has no saved terminal outcome reopens as terminal abort. Its logical session remains continuable through `subagent_steer` with the same owner-local ID.

Reopening also completes delivery for terminal feedback interrupted by shutdown. Feedback already returned by a wait or added to history keeps that destination. Otherwise, feedback is added to owner history once. Repeated reopening does not duplicate the history message or change the selected terminal state.

## Failed tool results

Failed calls use Pi's failed-tool channel with `{ code, message }` and no normal `outcome`. Known causes use concise stable messages without process or storage details. An unavailable saved query conversation returns `Subagent is not ready, please try again after some time`. Unknown causes retain a bounded prefix of their original message after terminal-control and bidirectional-control removal, single-line whitespace normalization, and grapheme-safe truncation to 2,000 UTF-16 code units. An empty sanitized message becomes `Unknown error`. The same safety boundary applies to failure and abort feedback returned by `subagent_wait`.

| Code | Applies to | Meaning and retry condition |
| --- | --- | --- |
| `invalid_request` | All four tools | The closed request contract is violated. Retry with corrected input. |
| `agent_unavailable` | `subagent_start` | `agentId` does not identify an available subagent. Retry after availability changes. |
| `unknown_session` | `subagent_steer`, `subagent_wait`, `subagent_query` | No addressed ID is known as a non-owned session, and at least one addressed ID is unknown. Retry with corrected input. |
| `not_owner` | `subagent_steer`, `subagent_wait`, `subagent_query` | An addressed session is known but is not directly owned by the caller. For a wait containing unknown and known non-owned IDs, this code takes precedence. Retry with corrected input. |
| `message_rejected` | `subagent_start`, `subagent_steer` | A structurally valid initial or steering prompt was rejected. A start or steer may be retried in a later call. |
| `start_failed` | `subagent_start`, terminal-session `subagent_steer` | The required invocation could not start or exited before accepting its prompt. A later call may retry. |
| `query_failed` | `subagent_query` | The saved branch or auxiliary model request could not produce an answer. Retry after correcting the identified session, configuration, context size, authentication, or provider issue. |
| `wait_already_active` | `subagent_wait` | The owner already has the one permitted active wait, or this call lost an overlapping admission. Retry after the active wait ends. |

Structural request violations produce `invalid_request` before session, ownership, availability, or runtime checks. Each failed call returns one applicable code. A retry is a new call and does not retroactively change the failed call.
