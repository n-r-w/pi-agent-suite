# convene-council

## Purpose

`convene-council` adds the `convene_council` tool.

Use it when a complex question needs two model participants to compare answers before returning a final answer.

The models with the highest "thinking" level and reasoning capabilities are recommended for best results. Each participant runs in an isolated child Pi session with a Pi-compatible UUIDv7 session ID.

When the `knowledge` extension resolves applicable stored knowledge, the shared external context package supplies the same `<knowledge>` block to both participants.

## Council context

Council participants receive raw active-branch evidence, not Pi's effective context used by provider requests. The context package keeps original target entries even when later `context_edit` records omit or replace them. It does not render the edit records as separate evidence blocks. Repository `context-projection` replacements are also ignored, and the pending council tool call is removed before the package is shared with participants.

## Configuration

Default config file: `~/.pi/agent/agent-suite/convene-council/config.json`.

If `PI_AGENT_SUITE_DIR` is set, the config file is `$PI_AGENT_SUITE_DIR/convene-council/config.json`.

The extension is disabled when the config file is missing or when `enabled` is not `true`.

### Full config example

```json
{
  "enabled": true,
  "llm1": {
    "model": {
      "id": "analyst-complex",
      "thinking": "high"
    }
  },
  "llm2": {
    "model": {
      "id": "review-fast",
      "thinking": "medium"
    }
  },
  "participantIterationLimit": 3,
  "finalAnswerParticipant": "llm2",
  "responseDefectRetries": 1,
  "tools": ["grep", "fetch_*"]
}
```

### Parameters

| Parameter | Required | Type or shape | Default | Meaning |
| --- | --- | --- | --- | --- |
| `enabled` | No | Boolean | `false` | Enables the extension only when set to `true`. |
| `llm1` | No | Object with optional `model` | Uses the current session model and thinking level | Configures the first participant. |
| `llm1.model` | No | Object with optional `id` and `thinking` | Uses the current session model and thinking level | Configures the first participant model. |
| `llm1.model.id` | No | Non-empty string | Current session model | Model for the first participant. Accepts either `provider/model` or an alias from `model-aliases/config.json`. |
| `llm1.model.thinking` | No | One of `off`, `minimal`, `low`, `medium`, `high`, `xhigh` | Current thinking level | Thinking level for the first participant. |
| `llm2` | No | Object with optional `model` | Uses the current session model and thinking level | Configures the second participant. |
| `llm2.model` | No | Object with optional `id` and `thinking` | Uses the current session model and thinking level | Configures the second participant model. |
| `llm2.model.id` | No | Non-empty string | Current session model | Model for the second participant. Accepts either `provider/model` or an alias from `model-aliases/config.json`. |
| `llm2.model.thinking` | No | One of `off`, `minimal`, `low`, `medium`, `high`, `xhigh` | Current thinking level | Thinking level for the second participant. |
| `participantIterationLimit` | No | Positive integer | `3` | Maximum number of discussion iterations before returning a no-consensus result. |
| `finalAnswerParticipant` | No | One of `llm1`, `llm2` | `llm2` | Participant that writes the final answer after agreement. |
| `responseDefectRetries` | No | Non-negative integer | `1` | Number of retries for malformed participant responses or defective final answers. |
| `tools` | No | Array of non-empty tool-name patterns | Participants receive only `read` | Additional tools available to participants. `read` is always included. Exact tool names and wildcard patterns such as `fetch_*` are allowed. Full wildcard `*` is rejected. Each pattern must match at least one available tool. |

Participant startup applies the resolved `tools` allowlist to native MCP server tools and resource helpers, including calls through `codemode`. For example, `tools: ["codemode", "mcp__docs__search"]` permits that server tool while excluding other native MCP tools. `tools: ["codemode", "list_mcp_resources"]` permits listing resources while excluding `read_mcp_resource`. The participant always retains `read`.

### Native Pi MCP readiness, isolation, and diagnostics

- **Bounded mid-connect readiness and live refresh**: When `tools` references native Pi MCP server tools (`mcp__*`) or MCP resource tools (`list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`), council execution waits up to 10 seconds for matching native MCP tools to become available and refreshes usable (non-hidden) native MCP tools at execution time while preserving the submission-time snapshot of non-MCP tools. Non-MCP configurations incur zero MCP wait.
- **Child catalog isolation**: When the resolved participant tool list allows zero native MCP tools, participants are spawned with `--no-mcp` and `--exclude-tools` for any omitted discovery gateway (`codemode`, `tool_search`). When specific native MCP tools are allowed, participants receive `--tools` plus `--exclude-tools` for unlisted MCP tools/resource tools and omitted gateways. Pattern lists containing non-CLI-encodable tokens (such as `,`, leading `+`/`-`, or leading/trailing whitespace) are rejected before spawn.
- **Prompt hygiene and parent-validated ceiling**: The resolved allowlist is forwarded to participants so outgoing `<mcp_servers>` and `<codemode>` prompt discovery sections omit disallowed native MCP servers and tools (and outgoing `toolsAdded`/`toolsRemoved` declarations exclude disallowed tools). Council retains its parent-validated tool ceiling scope: validation happens in the parent before participants spawn. Participants whose forwarded allowlist includes native MCP tools perform a bounded, best-effort `resources_discover` wait so parent-validated servers can finish connecting before Turn 1 discovery; other participants do not wait.
- **Diagnostics**: Tool-policy failures, readiness timeouts, and non-CLI-encodable tokens are reported as `[convene-council] <issue>` in UI notifications and thrown as `convene_council: <issue>` before spawning any participant.

Explicit `tools` allowlists that omit `mcp__*` no longer implicitly allow or advertise native Pi MCP tools through `codemode` or `tool_search`.

Unsupported keys make the config invalid.

## Authentication startup recovery

Each participant model must report configured authorization through `ModelRegistry.hasConfiguredAuth(model)`. An unconfigured participant returns an authentication error without creating a child process or retry. Every recovery attempt acquires the package-wide FIFO startup slot and calls `ModelRegistry.getApiKeyAndHeaders(model)`. An unavailable credential result releases the slot and waits before another attempt without starting Pi.

The FIFO slot covers credential resolution, process start, and the successful or failed RPC response for the first `prompt`. A successful response releases the slot while the participant continues generating its answer, so accepted participants can run in parallel. Before RPC delivery, all contiguous leading `/` characters are removed from every participant prompt. An empty result is rejected.

Only a failed first-`prompt` RPC response whose first error line is exactly `No API key found for <provider>.` for the selected provider can replace a child. Status, projection, extension, and other service events before that response do not block recovery. The failed process exits before the FIFO slot is released. Every replacement after such a rejection creates a new process with the same participant session paths. A successful prompt response, cancellation, a later participant turn, a transport failure, or another error prevents replacement.

The shared policy reads one configuration file during extension startup. When `PI_AGENT_SUITE_DIR` is empty or unset, it appends `agent-suite/child-startup/config.json` to Pi's agent directory. Pi resolves that directory from a non-empty `PI_CODING_AGENT_DIR`, otherwise from `~/.pi/agent`. When `PI_AGENT_SUITE_DIR` is non-empty, the file is `$PI_AGENT_SUITE_DIR/child-startup/config.json`. No other configuration path is checked.

`authRetry.maxRetries` is a non-negative integer with default `10`; `authRetry.delayMs` is a positive integer with default `2000`. The delay is fixed without exponential growth or randomization. A missing file or omitted field uses the defaults. An unreadable file, malformed JSON, unsupported key, or invalid value rejects extension loading.

Each attempt appends a `child-auth-startup-diagnostic` session entry with the launcher, provider, attempt counts, stage, prompt-acceptance state, decision, fixed reason code, and duration. Entries exclude credentials and `auth.json` content. Exhausted recovery returns the sanitized original error plus the final recovery reason.

## Tool input

`convene_council` accepts a closed parameter object:

| Name | Required | Type or shape | Meaning |
| --- | --- | --- | --- |
| `question` | Yes | String | Question presented to both council participants. |
| `background` | No | Boolean | When `true`, starts the council discussion immediately in the background and returns a task handle. |
| `wait_seconds` | No | Non-negative finite number | Overrides the foreground wait threshold from `background-tools` before moving to the background (`0` starts immediately in the background). |

```json
{
  "question": "Which implementation approach should we use?"
}
```

## Background execution

In interactive root TUI sessions, `convene_council` integrates with [background-tools](background-tools.md):

- By default it waits up to the configured `background-tools` threshold (default `30` seconds, or `tools.convene_council.waitTimeoutSeconds` when overridden) before moving the discussion to the background.
- When launched with `background: true`, `wait_seconds: 0`, after the wait threshold, or via `Ctrl+B`, the foreground tool call returns a background task handle and preserves `contextFiles`, thinking level, and available tools snapshotted at call entry.
- Upon completion (or error, where `isError: true` settles as `failed`), `background-tools` delivers a `background-task-result` callback that resumes the session automatically.
- In child, RPC, print, and JSON sessions, `convene_council` always runs synchronously without background hints.

## Output

When the participants agree, the tool returns the final answer.

When the participants do not agree before `participantIterationLimit`, the tool returns a no-consensus result with the latest answer from each participant.
