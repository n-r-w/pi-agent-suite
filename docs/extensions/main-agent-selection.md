# main-agent-selection

## Purpose

`main-agent-selection` allows you to create and select agents with a preconfigured prompt, model, thinking level, allowed tools list, and allowed callable subagents list.

## Configuration

Preferred file: `~/.pi/agent/agent-suite/agent-selection/config.json`.

Legacy fallback file: `~/.pi/agent/config/main-agent-selection.json`.

Full example:

```json
{
  "enabled": true,
  "subagents": {
    "extensions": {
      "mode": "all"
    }
  }
}
```

## Config parameters

| Name | Type or shape | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `enabled` | Boolean | No | `true` | Enables `/agent` and `Ctrl+Alt+A`. Set to `false` to disable this extension. |
| `subagents.extensions` | Object | No | `{ "mode": "all" }` | Controls additional extensions loaded by run-subagent workers. Modes are `none`, `all`, and `explicit`. See [additional extensions](run-subagent.md#additional-extensions) for list syntax and behavior. |

## Agent definitions

Global agent files are Markdown files in `~/.pi/agent/agent-suite/agent-selection/agents/*.md`. A project can add or replace agents with `<cwd>/.pi/agents/*.md`.

The registry follows these rules:

- Both directories use the same file format and support `main`, `subagent`, and `both`.
- Agent IDs are NFC-normalized and matched exactly, including case.
- IDs may use any Unicode language, internal spaces, and punctuation. They must be non-empty, trimmed, and single-line.
- A project file replaces the exact matching global file before its contents are parsed.
- An invalid project file makes only that exact agent identity unavailable instead of exposing the global definition.
- Multiple project files with the same NFC-normalized ID make only that ID unavailable.
- Agent directories are flat. Nested files are not loaded.
- A missing project agent directory leaves the global registry unchanged.

Full example:

```md
---
description: Reviews code and checks implementation risks.
type: both
model:
  id: openai-codex/gpt-5-codex
  thinking: high
tools:
  - read
  - bash
  - mymcp_*
agents:
  - Researcher
  - Reviewer
---
You are a code review agent. Check correctness, risks, and missing validation.
```

## Agent definition fields

| Name | Type or shape | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `description` | Single-line string | No | Empty string | Short text shown in the selector. |
| `type` | `main`, `subagent`, or `both` | No | `main` | Controls where the agent can be used. `main` and `both` agents are available in `/agent`. |
| `model` | Object with optional `id` and `thinking` fields | No | Not set | Sets the model options applied when this main agent is selected. |
| `model.id` | Non-empty string | No | Not set | Selects the model for this main agent. Accepts either `provider/model` or an alias from `model-aliases/config.json`. |
| `model.thinking` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` | No | Not set | Sets the thinking level for this main agent. When the selected model does not expose the requested level, the extension applies the nearest available level: `minimal` and `low` are interchangeable, `medium` and `high` are interchangeable, then it searches higher levels, then lower levels, and finally uses `off`. |
| `tools` | Array of unique non-empty strings | No | Not set | Allows exact tool names or wildcard tool patterns for this main agent. The full wildcard `*` is not allowed. |
| `workflows` | Array of unique single-line workflow IDs | No | Not set | Allows activation of exact NFC-normalized catalog workflows; `[]` allows no new activation, while omission allows all catalog workflows. This field does not block the current active workflow; `tools` still controls workflow operations. |
| `agents` | Array of unique single-line agent IDs | No | Not set | Allows the listed exact NFC-normalized subagents when this main agent is selected. |
| Markdown body | Markdown text after frontmatter | No | Empty after trimming | Becomes the main-agent prompt. |

Only `main` and `both` agent definitions appear in the main-agent selector. `subagent` is used together with the [run-subagent](run-subagent.md) extension.

### Registry warnings

When an agent file has malformed YAML or invalid metadata, Pi displays a warning with the file path and rejection reason. The loader skips that definition and continues startup. For example, an unindented continuation of a `tools` list produces a YAML indentation warning.

The registry also warns about unreadable files or directories and project filenames with the same NFC-normalized identity. Missing optional directories are normal. Other readable definitions remain available.

`main-agent-selection` and `run-subagent` share one warning reporter. It displays each distinct warning once per session, including when both extensions load the registry. Interactive sessions use warning notifications; sessions without a UI use stderr. A changed rejection reason produces a new warning. A new session starts a fresh warning set.

## Usage

- Run `/agent` to open the selector.
- Run `/agent <agent-id>` to select an agent by file name without the `.md` extension.
- Run `/agent none` to clear the selected main agent for the current working directory.
- Press `Ctrl+Alt+A` to open the selector.
- Agent ID matching is exact and case-sensitive after NFC normalization. Selector text search remains case-insensitive.

### Selection during a run

While Pi is running, `/agent`, `/agent none`, and `Ctrl+Alt+A` retain only the last selection in memory. The running agent keeps its prompt, model, thinking level, tools, and workflow policy. Automatic retries, compaction retries, and queued continuations still belong to that run.

The next input received while Pi is idle applies and persists the pending selection before model validation and prompt assembly. Cancelling the selector or entering an unknown agent ID leaves the pending selection unchanged. An idle `/agent` selection replaces it immediately. Session shutdown discards an unapplied selection.

Selecting an agent does not append workflow availability to session history. See [workflow publication](workflow.md) for append-only publication at run start.

### Native Pi MCP tool policy and readiness

When a main agent definition declares an explicit `tools` allowlist on Pi 1.12.0, `main-agent-selection` enforces it across native Pi MCP server tools (`mcp__*`) and MCP resource tools (`list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`):

- **Bounded readiness waiting**: During startup (`--agent`, persisted restoration, `new`/`fork`/`resume`) and interactive `/agent <id>` switches, if `tools` references `mcp__*` or an MCP resource tool, selection waits up to 10 seconds for matching native MCP tools to become available. Startup waits run after `session_start` (during `resources_discover`, once `builtin:mcp` has started). Non-MCP or omitted `tools` incur zero MCP wait.
- **Pending state, rapid switches, and workflow precedence**: While a startup wait is active, a fail-closed restriction stays in place and the startup decision blocks `workflow` startup model/tool synchronization until selection resolves (skipping workflow sync on fatal outcomes, or proceeding on ready/fallback). Rapid interactive `/agent` switches cancel superseded preparation and serialize commits so an earlier switch cannot overwrite or persist over a newer one.
- **Strict fail-hard validation**: Full wildcard `*`, unmatched patterns, disabled/unconfigured/failed/hidden servers, and readiness timeouts reject the selection cleanly without applying partial model/thinking changes or persisting a failed interactive selection. Diagnostics use the format `[main-agent-selection] agent <id> (<filePath>): <issue>`.
- **Allowlist enforcement and discovery hygiene**:
  - `direct` native MCP tools are controlled through active-tool filtering.
  - `codemode` and `deferred` native MCP tools are deterministically blocked before execution with an explicit policy-denial message (`tool <name> is not allowed by the active agent tool policy`) when disallowed by the active allowlist.
  - Outgoing system prompts filter `<mcp_servers>` and `<codemode>` so disallowed native MCP servers and tools are omitted in both custom and default prompts, and outgoing `toolsAdded`/`toolsRemoved` declarations exclude disallowed tools.
  - Running `/agent none` or switching to an agent without `tools` immediately lifts the previous restriction, restoring baseline active tools and unrestricted discovery sections.
- **Prompt-caching note (accepted limitation)**: Within a single agent whose servers connected before Turn 1, the projected prompt prefix remains stable across turns. Switching between agents with different tool policies mid-conversation, or having a second permitted native MCP server finish connecting *after* Turn 1 under an already-satisfied wildcard such as `mcp__*`, re-projects earlier outgoing `system` discovery/tool declarations under the current live policy and registered namespace witnesses, which can invalidate provider prefix caching on models that support mid-conversation system messages.

Explicit `tools` allowlists that omit `mcp__*` no longer implicitly allow or advertise native Pi MCP tools through `codemode` or `tool_search`. Omitting `tools` imposes no additional native Pi MCP restriction.

## CLI flags

| Flag | Type | Description |
| --- | --- | --- |
| `--agent <id>` | String | Applies the agent with the matching ID for the current session only, without persisting to disk. Takes priority over any previously selected agent. |
| `--agent none` | String | Clears the selected main agent for the current session without writing to disk. |

When `--agent` is set, disk-based agent restoration at session start is skipped. Invalid agent IDs produce an error visible in all modes, including `-p` (print) mode via stderr. The flag is ignored in child subagent processes. This extension shares the value of `--agent` with [run-subagent](run-subagent.md#errors-of---subagent), which fails a process that has both `--agent` and `--subagent`: the flags name two agents, so Pi reports an error and runs no agent.

## Process with a launched subagent

`run-subagent` owns flag `--subagent <id>`, which runs one subagent definition as the agent of the Pi process. See [launching a subagent from the command line](run-subagent.md#launching-a-subagent-from-the-command-line). In such a process only that definition shapes the agent, so this extension changes nothing:

- It does not restore the saved main agent or the agent of a session replacement, and it applies no `--agent` value. A process with both flags is an error: [run-subagent](run-subagent.md#errors-of---subagent) reports it and ends the process.
- `/agent`, `/agent none`, and `Ctrl+Alt+A` show a warning and do not open the selector, change the agent, or write state. Therefore no selection can wait for the next input.

Processes without `--subagent` keep the behavior described above.
