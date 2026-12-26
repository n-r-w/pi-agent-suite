# Changelog

## [2.27.0] - 2026-12-26

### Added

- Compatible [Subfleet](https://github.com/n-r-w/subfleet) managed Pi chats can resume on the first background command or subagent result without waiting for slower work. To use this in mixed chats, update both [Subfleet](https://github.com/n-r-w/subfleet) and `background-tools` before starting a new chat. Standalone RPC Bash still batches results at the end of the run and does not require a paired update.

### Changed

- Require Pi 1.12.0. Update Pi before installing this version.

## [2.26.1] - 2026-12-25

### Fixed

- Aligned the TypeBox version used for development with Pi 1.11.0 so the npm publish workflow can type-check background bash. The 2.26.0 release did not reach npm.

## [2.26.0] - 2026-12-25

### Added

- RPC orchestrators and subagents can run bash commands in the background while working on other tasks. Results return before the request settles, cancellation stops outstanding commands, and completion notifications wait for final success.

## [2.25.2] - 2026-12-25

### Changed

- `subagent_query` now waits for the answer by default so callers receive it directly instead of a background task ID. To keep background queries available, set `tools.subagent_query.enabled` to `true` in `agent-suite/background-tools/config.json`.

## [2.25.1] - 2026-12-24

### Changed

- Require Pi 1.11.0. Update Pi before installing this version.

### Fixed

- Native Pi MCP allowlist enforcement now rewrites Pi 1.11.0's `codemode` direct-call guidance for disallowed `codemode` and `deferred` tools into the explicit policy-denial message instead of instructing the model to invoke them through a `codemode` script.
- Skill path tracking in `context-projection` and `skill-restoration` now preserves a literal leading `@`, matching Pi 1.11.0's `read` tool path resolution.

## [2.25.0] - 2026-12-22

### Changed

- `run-subagent`, `main-agent-selection`, and `convene-council` now wait (with a bounded timeout) for native Pi 1.10.0 MCP tools to connect when an explicit `tools` allowlist references `mcp__*` or MCP resource tools, without adding startup latency for non-MCP agents or councils.
- Explicit `tools` allowlists now enforce least-privilege access over native Pi MCP tools across `direct`, `codemode`, and `deferred` exposures, isolate newly spawned child catalogs (`--no-mcp` when no native MCP tools are allowed, `--tools`/`--exclude-tools` when specific native MCP tools are allowed), and filter disallowed native MCP servers and tools from outgoing `<mcp_servers>` and `<codemode>` prompt discovery sections. This is an intentional tightening: explicit `tools` allowlists that omit `mcp__*` no longer implicitly allow or advertise native Pi MCP tools through `codemode` or `tool_search`. No migration or user action is required unless an existing agent relied on undeclared native MCP access.
- Switching away from a restricted main agent or running `/agent none` immediately restores baseline tools and unrestricted discovery sections. Rapid interactive `/agent` switches cancel superseded waits and serialize commits, and startup selection finishes before `workflow` synchronizes its stage model and tools.
- Tool-policy failures across `subagent_start`, `--subagent`, and `main-agent-selection` now include the failing agent ID and absolute definition file path alongside the offending rule or timeout. `convene-council` retains its council-prefixed diagnostics for UI notifications and thrown tool errors.

### Fixed

- Subagent and council launches on Windows no longer fail with `spawn pi ENOENT` or lose worker IPC across managed installs, custom agent directories, and global package-manager installs. No user action required.

## [2.24.1] - 2026-12-12

### Changed

- Require Pi 1.10.0. Update Pi before installing this version.
- MCP integration tests now wait for connection attempts to finish before checking tool permissions and server discovery. This does not change how agents connect to MCP servers.

## [2.24.0] - 2026-12-11

### Changed

- Require Pi 1.9.1. Update Pi before installing this version.
- The bundled system prompt includes the model that receives each request and follows model switches. Remove `{{model}}` from your own template to omit the model section. Existing custom templates without `{{model}}` still omit it.

## [2.23.4] - 2026-12-10

### Changed

- Require Pi 1.9.0. Update Pi before installing this version.
- Preserve Pi's codemode and MCP discovery information alongside Suite's custom system prompt, so agents can find available tool namespaces.

## [2.23.3] - 2026-12-05

### Changed

- Require Pi 1.8.0. Update Pi before installing this release.
- Clarified when agents should notify an already running subagent if its task changes.

### Fixed

- RPC sessions now expose `subagent_wait` and keep long-running tool calls in the foreground, so RPC clients can receive the results in the current run. Late subagent feedback is recorded without starting a new run.
- Updated the MCP client's locked `cross-spawn` dependency to address vulnerabilities that affect Windows.

## [2.23.2] - 2026-11-29

### Added

- `run-subagent` description prompt files now support conditional `{{#background}}` and `{{#wait}}` sections so one file can tailor instructions for interactive background callbacks versus synchronous `subagent_wait` sessions, and `subagent_query` now supports a custom description prompt file like the other subagent tools.

### Changed

- Updated default `subagent_start` and `subagent_query` descriptions to instruct interactive main agents to finish their turn while waiting for background subagents instead of polling readiness or interim progress, and consolidated bundled wait-mode prompt variants into the main prompt files using conditional sections.

### Fixed

- The npm package now declares its MIT license and includes the full license text.

## [2.23.1] - 2026-11-29

### Changed

- The hint for moving a task to the background now appears after a configurable delay. `Ctrl+B` still works immediately.

### Fixed

- Stabilized tests for background execution in `vision`. The extension's behavior is unchanged.

## [2.23.0] - 2026-11-29

### Added

- [Background tools](https://github.com/n-r-w/pi-agent-suite/blob/main/docs/extensions/background-tools.md) let long-running tools finish in the background during interactive sessions. Use `/tasks` to view or stop background tasks and active subagents.
- Press `Ctrl+X` in `/subagents` to stop the selected subagent.

### Changed

- When a subagent finishes, its result can resume an idle interactive session. `subagent_wait` is no longer offered to the main agent in interactive sessions.
- Completion sounds and cmux notifications wait for background work to finish. Background tasks and subagents keep running during automatic compaction.

### Fixed

- MCP call timeouts no longer interrupt concurrent tool calls to the same server.

## [2.22.8] - 2026-11-28

### Changed

- Require Pi 1.7.0. Update Pi before installing this release.

## [2.22.7] - 2026-11-26

### Changed

- Require Pi 1.6.1. Update Pi before installing this release.

## [2.22.6] - 2026-11-21

### Fixed

- `openai-websocket` retries a request over WebSocket if the connection drops before the first response event. If the response has already started, Pi handles the retry and still tries WebSocket first. Replacement connections also use handshake retries.
- `openai-websocket` honors Pi's `websocketConnectTimeoutMs: 0` or `"disabled"` without disabling handshake retries.

## [2.22.5] - 2026-11-20

### Added

- `openai-websocket` retries a failed handshake before a model request's first WebSocket send. By default it retries up to twice, with a 500 ms pause before each retry, within the original connection timeout. Set `handshakeRetry` in the extension config to change the retry count or pause.

### Changed

- Require Pi 1.6.0. Update Pi before installing this release.

## [2.22.4] - 2026-11-19

### Changed

- activate_toolset: clarify deferred codemode activation instructions

## [2.22.3] - 2026-11-10

### Changed

- Require Pi 1.5.2. Update Pi before installing this release. Pi now defaults to idle prompt cache warming, which can incur cache refresh costs between agent runs; set `"cacheWarming": "streaming"` in global Pi settings to retain the previous behavior.

## [2.22.2] - 2026-11-08

### Added

- `{{#workflowAgent}}...{{/workflowAgent}}` sections in `system-prompt` templates: only an agent with the active `workflow_activate` tool receives their text. They may stand at the top level or inside a role section.

### Changed

- When `/agent` selects another main agent, the workflow extension offers only the workflow tools that apply to the new agent. For example, an agent with `workflows: []` loses `workflow_activate` after the switch.
- When the agent activates an unchanged catalog workflow again, the workflow extension refers to the rules and stage graph that the session already shows and does not repeat them. For a workflow from `workflow_create`, the extension still sends the rules and graph on each activation.
- Refined the bundled system prompt and subagent rules: conversation style of the main agent, token usage, and skill loading.

### Fixed

- When Pi drops a workflow record before saving it, for example when you press Escape during a response, the workflow extension sends the instructions of that stage again on the next entry into it. The extension also starts the next run of the agent with the current workflow state, so the agent does not continue without the dropped activation, stage entry, or exit.
- After a compaction or a session resume, the workflow extension restores the current rules and stage graph of a workflow when the session shows only an earlier version of its definition, for example after a change of the catalog file.

## [2.22.1] - 2026-11-04

### Added

- Package logo in the [Pi package gallery](https://pi.dev/packages) and in the README.

## [2.22.0] - 2026-11-04

### Breaking changes

- Keep a workflow active on its final stage after the agent run ends. Leave it with the new `workflow_exit` tool, and add `workflow_exit` to an explicit `tools` allowlist that names only the older workflow tools.
- Require a nonempty `basis` in each `workflow_transition` call.
- Earlier package versions cannot restore workflow state saved by this version.

### Added

- Workflow format 3:
  - `nested: true`: the workflow starts on top of the active one, which continues at its stage after the nested workflow exits;
  - `workflow` on a transition: the request starts this nested check, and `allow` of `workflow_exit` permits or refuses the transition; the check starts regardless of the agent's `workflows` list;
  - `workflow` on a stage of a catalog workflow: each entry into the stage starts this nested workflow after the stage record, regardless of the agent's `workflows` list;
  - `kind`: activation options are grouped by the kinds of `workflow/kinds.yaml`.
- `workflow_exit` tool, configurable by `exitDescriptionPromptFile`.
- File references `{{path}}` in strings of catalog workflows: the extension substitutes the file text, and a missing file excludes the workflow.

### Changed

- Rewrite the default shared guidance and the workflow tool descriptions. Review custom description overrides.
- Create format-3 workflows with `workflow_create`.
- Keep workflow tools offered after they first become applicable in the session, within the agent tool policy.
- Accept a `workflow_transition` call without `ground` when the selected transition declares exactly one ground, in formats 2 and 3. A rejected ground lists each declared ground with its condition.

### Fixed

- Correct README descriptions of `workflows` settings.

## [2.21.2] - 2026-11-02

### Fixed

- Restore the workflow stage and transition graph after compaction and when resuming older compacted sessions. Checkpoints omit the graph when it is already visible in the model context.

## [2.21.1] - 2026-11-02

### Added

- Package changelog for Pi's "Extension Updates" notices after future package updates.
- Patch, minor, and major release preparation checks for a nonempty changelog entry for the target version before installing dependencies or running tests.

### Changed

- Require Pi 1.5.0. Update Pi before installing this release.

## [2.21.0] - 2026-11-01

### Added

- Configurable WebSocket transport for OpenAI Responses requests through the `openai` provider.
