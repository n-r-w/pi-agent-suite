# Idea: Native Pi MCP Tool-Policy Compatibility and Actionable Diagnostics

## Definitions

See [terms.md](terms.md).

## Context and Problem

See [problem.md](problem.md).

## Goal

Make explicit `tools` allowlists in `pi-agent-suite` work predictably and fail-closed with Pi 1.10.0 native MCP tools across all tool-policy surfaces (`run-subagent`, `main-agent-selection`, and `convene-council`), while giving users clear diagnostics that identify the failing agent and definition file whenever tool-policy validation rejects a launch or selection.

## Affected Scenarios

- Launching a delegated subagent (`subagent_start`) whose agent definition declares an explicit `tools` allowlist with or without native Pi MCP patterns (`mcp__*` or MCP resource tools).
- Launching a standalone subagent (`--subagent <id>`) whose agent definition declares an explicit `tools` allowlist with or without native Pi MCP patterns.
- Selecting or restoring a main agent (`--agent <id>`, `/agent <id>`, keyboard shortcut, or persisted session restoration) with an explicit `tools` allowlist, and later switching away or clearing selection (`/agent none`).
- Launching a council (`convene_council`) whose configuration references native Pi MCP tools while native MCP servers are still establishing their initial connection.
- Troubleshooting any rejected tool pattern across overlaid global and project agent directories.

## Scope and Non-Scope

### In Scope
- Startup and mid-connect readiness for native Pi 1.10.0 MCP tools when a declared `tools` allowlist references native MCP server tools (`mcp__*`) or MCP resource tools (`list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`), across `subagent_start`, `--subagent`, `main-agent-selection`, and `convene-council`.
- Strict allowlist enforcement over native Pi MCP tools across `direct`, `codemode`, and `deferred` exposure modes for delegated subagents, standalone subagents, selected main agents, and council participants.
- Preserving strict fail-hard validation when declared tools (built-in, extension, `mcp-wrapper`, or native Pi MCP) are genuinely unconfigured, disabled, unreachable, missing, or invalid (including full wildcard `*`).
- Actionable tool-policy failure diagnostics identifying agent ID, launch/selection context, and agent definition file path (for agent definitions) alongside the failing rule or pattern.

### Out of Scope
- Optional or non-fatal tool patterns (for example `optionalTools` or warn-and-skip for unmatched patterns).
- Modifying Pi core (`@earendil-works/pi-coding-agent`) to add new runtime APIs for unregistering tools or filtering Pi's built-in `mcp_servers` / pending-namespace prompt listings in already-running sessions.
- Changing `mcp-wrapper` tool naming, caching, or startup warning behavior.
- Adding new agent frontmatter keys.

## Requirements

### Functional Requirements

- [X] FRQ.01: When an agent definition or council configuration declares a `tools` allowlist containing one or more native Pi MCP patterns (`mcp__*` or MCP resource tools) and the relevant native MCP server is configured, enabled, and healthy, launch or selection across `subagent_start`, `--subagent`, `main-agent-selection` (`--agent`, `/agent`, session restoration), and `convene_council` MUST wait (within a bounded time limit) for initial native MCP discovery to settle instead of failing prematurely before servers connect.
- [X] FRQ.02: When an agent definition or council configuration declares a `tools` allowlist with NO native Pi MCP patterns, launch or selection MUST NOT block waiting for native Pi MCP servers to connect.
- [X] FRQ.03: Strict fail-hard validation MUST be preserved for every pattern in `tools` (including native Pi MCP patterns): if a pattern is full wildcard `*`, or matches zero available tools after readiness settles (because the server is unconfigured, disabled, failed to connect, requires sign-in, timed out, or exposes no matching tool), launch or selection MUST fail cleanly without starting a degraded agent, applying partial model/workflow state, or persisting a failed main-agent selection.
- [X] FRQ.04: When an agent definition declares an explicit `tools` allowlist (including `tools: []`) across `subagent_start`, `--subagent`, or `main-agent-selection`, the agent MUST NOT be able to execute any native Pi MCP tool (`mcp__*`) or MCP resource tool that does not match its declared `tools` patterns, regardless of whether that tool uses `direct`, `codemode`, or `deferred` exposure.
- [X] FRQ.05: When an agent definition declares an explicit `tools` allowlist that matches specific native Pi MCP tools or MCP resource tools across `subagent_start`, `--subagent`, or `main-agent-selection`, those matching tools MUST remain usable under their configured exposure mode once connected (`direct` tools declared as active; `codemode` tools callable when `codemode` is also permitted; `deferred` tools discoverable and callable when `tool_search` is also permitted), without granting access to non-matching native MCP servers, non-matching tools, or unlisted MCP resource tools, and without implicitly activating `codemode` or `tool_search` when omitted from `tools`.
- [X] FRQ.06: For newly spawned child processes (`subagent_start` and `convene_council`) with an explicit `tools` allowlist, disallowed native Pi MCP tools and disallowed MCP resource tools MUST be excluded from the child's registered tool catalog (not merely blocked at invocation time), so they are hidden from `codemode` callable tools and `tool_search` results, while permitted child-only extension tools continue to load and work independently of the parent session.
- [X] FRQ.07: In `main-agent-selection`, switching from a restricted agent to another agent or clearing agent selection (`/agent none` or `--agent none`) MUST immediately replace or remove the previous agent's native MCP restrictions so subsequent tool calls follow the new active selection (or unrestricted default behavior when no agent is selected).
- [X] FRQ.08: When an agent definition omits `tools` (`tools` undefined), no new native Pi MCP restriction MUST be imposed beyond existing Pi and extension policies.
- [X] FRQ.09: Every tool-policy failure for an agent definition MUST identify the failing agent ID, the full agent definition file path, and the failing pattern or rule across `subagent_start`, `--subagent`, and `main-agent-selection` (`--agent`, `/agent`, and session restoration), while preserving each surface's existing error delivery mechanism (tool failure for `subagent_start`, stderr + non-zero exit for `--subagent`, warning notification or stderr for `main-agent-selection`). Council tool-policy failures MUST retain council context and the failing pattern or rule.
- [X] FRQ.10: When an agent definition (across `subagent_start`, `--subagent`, and `main-agent-selection`) or council configuration declares an explicit `tools` allowlist, the outgoing system prompt MUST NOT advertise disallowed native Pi MCP servers or disallowed native MCP tools in Pi's discovery sections (`<mcp_servers>` and `<codemode>`), regardless of whether a custom system-prompt template or Pi's default prompt is active. If no native MCP server tools are allowed, `<mcp_servers>` MUST be omitted and disallowed `mcp__*` namespaces and tools MUST be removed from `<codemode>`; if only specific `mcp__*` patterns are allowed, only matching namespaces and tools MAY remain. When a main-agent restriction is cleared or replaced (`/agent none` or switching agents), outgoing discovery sections MUST reflect the new policy.

### Non-Functional Requirements

- [X] NRQ.01: **Zero regression on non-MCP workflows**: Agents and councils that do not declare native Pi MCP patterns MUST incur no additional network wait or startup latency.
- [X] NRQ.02: **Bounded failure**: Waiting for initial native MCP discovery MUST have a bounded deadline so a hung MCP server cannot hang `subagent_start`, `--subagent`, `main-agent-selection`, or `convene_council` indefinitely; timeout MUST produce a clear, actionable failure diagnostic naming the agent and definition file (or council).
- [X] NRQ.03: **Platform transparency for already-running sessions**: In already-running sessions (`--subagent` and `main-agent-selection`), where Pi 1.10.0 provides no runtime API to unregister `codemode`/`deferred` tools after process startup, outgoing system prompt sections (`<mcp_servers>`, `<codemode>`) MUST still hide disallowed native MCP servers and tools (`FRQ.10`), disallowed `direct` MCP tools MUST stay excluded from active tools, and every call to a disallowed `codemode`/`deferred` MCP tool MUST be deterministically blocked before execution with an explicit policy-denial message (accepting only that Pi's internal `tool_search` or `codemode` `api()` runtime lookup itself may still see registered tools if probed directly).
- [X] NRQ.04: **Consistent cross-extension policy ownership**: Tool-policy pattern matching, native MCP classification, and agent-definition file-path tracking MUST be owned by shared modules rather than duplicated per extension.
- [X] NRQ.05: **Cross-platform and isolated testability**: All new behavior MUST be verifiable with isolated fixtures and fakes (no real user files, network calls, or credentials), plus targeted real-Pi integration checks covering native MCP enforcement and async startup for `run-subagent`.

## Justification of Requirements

- `FRQ.01`, `NRQ.01`, `NRQ.02` close `PRM.01` (`PRB.01`, `PRB.02`, `PRB.03`): healthy native Pi MCP servers succeed instead of failing prematurely during startup or mid-connect, without penalizing non-MCP agents or hanging indefinitely on stuck servers.
- `FRQ.03` preserves strict fail-hard semantics from the approved problem boundary (no silent degradation on typos, missing extensions, disabled/unconfigured/failed MCP servers, or full wildcard `*`).
- `FRQ.04`, `FRQ.05`, `FRQ.06`, `FRQ.07`, `FRQ.08`, `FRQ.10`, `NRQ.03` close `PRM.02` (`PRB.04`, `PRB.05`): explicit `tools` allowlists enforce least-privilege access over native Pi MCP tools across all exposure modes and session lifecycles, and keep outgoing system prompt discovery sections free of disallowed native MCP servers and tools.
- `FRQ.09` closes `PRM.03` (`PRB.06`, `PRB.07`): every tool-policy rejection identifies the agent ID and exact overlaid definition file path alongside the failing pattern.
- `NRQ.04`, `NRQ.05` preserve suite consistency and verification rules across extensions.

### Omitted or Changed Items from Raw Input (GitHub Issue #82)
- **Omitted**: Issue #82's suggestions to skip unmatched patterns with a warning or add per-pattern optionality syntax (`?`) were intentionally omitted; the agreed contract keeps `tools` strictly fail-hard and fixes the underlying Pi 1.10.0 native MCP incompatibility and diagnostic gap instead.

## Critical Scenarios

- SCN.01 (verifies `FRQ.01`, `FRQ.05`, `FRQ.06`, `FRQ.10`): **Delegated subagent with allowed `codemode` native MCP server**.
  - Precondition: Two healthy native Pi MCP servers are configured in `mcp.json`: `docs` (`exposure: "codemode"`, tools `search`, `read_page`, resources enabled) and `secret` (`exposure: "codemode"`, tool `dump`). Agent `researcher` (`/project/.pi/agents/researcher.md`) declares `tools: [read, codemode, mcp__docs__*]`.
  - Trigger: Parent invokes `subagent_start` for `researcher` at startup before child MCP connections finish.
  - Expected behavior: Launch waits (bounded) for native MCP discovery and succeeds. Outgoing system prompt discovery sections (`<codemode>`, `<mcp_servers>`) include `mcp__docs` and contain no mention of `mcp__secret`. A `codemode` script successfully calls `mcp__docs__search` and `mcp__docs__read_page`, while `mcp__secret__dump` and `list_mcp_resources` are absent from the child's catalog and fail if invoked.
- SCN.02 (verifies `FRQ.02`, `FRQ.04`, `FRQ.06`, `FRQ.10`, `NRQ.01`): **Delegated subagent with `codemode` or `tools: []` and zero native MCP tools**.
  - Precondition: Healthy `docs` (`codemode`) and `secret` (`deferred`) native MCP servers exist in `mcp.json`. Agent `sandboxed` declares `tools: [read, codemode]` (and variant `text_only` declares `tools: []`).
  - Trigger: Parent invokes `subagent_start` for `sandboxed` (and for `text_only`).
  - Expected behavior: Launch completes immediately without waiting for MCP connections. Outgoing system prompt omits `<mcp_servers>` completely and lists no `mcp__docs` or `mcp__secret` namespaces/tools in `<codemode>`. Calling any `mcp__*` tool or MCP resource tool fails because those tools are excluded from the child's catalog; `text_only` runs with zero active tools and zero reachable native MCP tools.
- SCN.03 (verifies `FRQ.01`, `FRQ.05`, `FRQ.06`, `FRQ.10`): **Delegated subagent with `direct` and `deferred` native MCP exposures plus child-only extension tools**.
  - Precondition: Healthy `direct_srv` (`exposure: "direct"`, tool `ping`) and `def_srv` (`exposure: "deferred"`, tool `lookup`) exist in `mcp.json`; the child also loads an extension registering `child_only_tool` (absent in parent).
  - Trigger: (A) `subagent_start` for `direct_worker` with `tools: [read, child_only_tool, mcp__direct_srv__ping]`; (B) `subagent_start` for `deferred_worker` with `tools: [read, tool_search, mcp__def_srv__*]`.
  - Expected behavior: In (A), launch waits for `direct_srv` and succeeds; `read`, `child_only_tool`, and `mcp__direct_srv__ping` are active; `codemode` and `tool_search` are NOT activated; `mcp__def_srv__lookup` is excluded and hidden from prompt discovery. In (B), launch succeeds; `tool_search` discovers and loads `mcp__def_srv__lookup` and calls succeed; `mcp__direct_srv__ping` is excluded and hidden.
- SCN.04 (verifies `FRQ.02`, `FRQ.10`, `NRQ.01`): **Non-MCP agent/council does not block on a hung native MCP server**.
  - Precondition: `hung` server in `mcp.json` accepts connections but never completes MCP initialization. Agent `plain_worker` declares `tools: [read, edit]`.
  - Trigger: Launch/select `plain_worker` via `subagent_start`, `--subagent plain_worker`, `/agent plain_worker`, or invoke `convene_council` with `tools: ["grep"]`.
  - Expected behavior: Startup/selection completes immediately without waiting for `hung` to time out, and outgoing `<mcp_servers>` / `<codemode>` prompt sections do not advertise `mcp__hung`.
- SCN.05 (verifies `FRQ.03`, `FRQ.09`, `NRQ.02`): **Strict fail-hard and actionable diagnostics on unavailable/failed/timed-out tools and typos across all surfaces**.
  - Precondition: Project agent `/project/.pi/agents/worker.md` overrides global `/global/agents/worker.md`. Cases: (a) `mcp__down__*` where `down` fails to connect, is disabled, unconfigured, or requires sign-in; (b) `mcp__hung__*` where `hung` exceeds the bounded readiness deadline; (c) `mcp__docs__missing` where `docs` connects without that tool; (d) typo `reed` or full wildcard `*`; (e) `mcp__docs__*` when `subagents.extensions.mode` is `"none"` (built-in MCP not loaded in child).
  - Trigger: Attempt `subagent_start`, `--subagent worker`, `--agent worker`, `/agent worker`, and (for council config equivalents) `convene_council`.
  - Expected behavior: Every case fails hard within the bounded deadline (in case (e) immediately without waiting), starts no degraded worker, applies no partial model/workflow state, and persists no failed `/agent` selection. Every agent-based error names agent ID `worker`, full path `/project/.pi/agents/worker.md`, and the offending pattern/rule (or readiness timeout). Council failures name council context and the offending pattern/rule.
- SCN.06 (verifies `FRQ.01`, `FRQ.04`, `FRQ.05`, `FRQ.10`, `NRQ.03`): **Standalone subagent (`--subagent <id>`) native MCP startup, prompt hygiene, and pre-execution blocking**.
  - Precondition: Healthy `docs` (`codemode`), `direct_srv` (`direct`), and `secret` (`codemode`) exist in `mcp.json`.
  - Trigger: (A) `pi --subagent researcher` (`tools: [read, codemode, mcp__docs__*]`); (B) `pi --subagent sandboxed` (`tools: [read, codemode]`).
  - Expected behavior: In (A), startup waits for `docs` and succeeds; outgoing prompt advertises only `mcp__docs` (not `mcp__secret`); `mcp__direct_srv__ping` is excluded from active tools; `codemode` call to `mcp__docs__search` succeeds; calling `mcp__secret__dump` or `list_mcp_resources` is blocked before execution with an explicit policy-denial message. In (B), startup does not wait; `<mcp_servers>` is omitted and `<codemode>` has no `mcp__*` namespaces; any call to `mcp__docs__search` is blocked before execution.
- SCN.07 (verifies `FRQ.01`, `FRQ.04`, `FRQ.05`, `FRQ.07`, `FRQ.08`, `FRQ.10`, `NRQ.03`): **Main-agent selection startup, mid-connect switch, and restriction clearing**.
  - Precondition: Healthy `docs` (`codemode`), `secret` (`codemode`), and `direct_srv` (`direct`) exist in `mcp.json`.
  - Trigger: (1) Start session with `--agent researcher` (`tools: [read, codemode, mcp__docs__*]`) or restore persisted `researcher`; (2) In a fresh session while `docs` is still connecting, run `/agent researcher`; (3) Switch to `/agent open_main` (omits `tools`) or clear via `/agent none`.
  - Expected behavior: (1) and (2) wait (bounded) for `docs`, succeed, advertise only `mcp__docs` in outgoing prompt sections, keep `mcp__direct_srv__ping` inactive, allow `mcp__docs__search`, and block `mcp__secret__dump` before execution. (3) immediately lifts restrictions: `mcp__secret__dump` becomes callable again, `mcp__direct_srv__ping` returns to active tools, and outgoing `<mcp_servers>` / `<codemode>` sections reflect unrestricted discovery.
- SCN.08 (verifies `FRQ.01`, `FRQ.03`, `FRQ.06`, `FRQ.10`, `NRQ.02`): **Council (`convene_council`) mid-connect readiness and restricted prompt hygiene**.
  - Precondition: Healthy `docs` (`codemode`) and `secret` (`codemode`) exist in `mcp.json`.
  - Trigger: Invoke `convene_council` with `tools: ["codemode", "mcp__docs__*"]` immediately after session startup while `docs` is still connecting (and repeat with failing server `down`).
  - Expected behavior: For healthy `docs`, `convene_council` waits (bounded) for initial discovery, launches participants allowing only `mcp__docs__*`, and excludes `mcp__secret` and unlisted resource tools from both participant catalogs and outgoing prompt sections. For failing `down`, `convene_council` fails cleanly before spawning any participant.
- SCN.09 (verifies `FRQ.08`): **Agent definition omitting `tools` imposes no native MCP restriction**.
  - Precondition: Agent `open_worker` omits `tools`; `docs` (`codemode`) and `direct_srv` (`direct`) exist in `mcp.json`.
  - Trigger: Launch/select via `subagent_start`, `--subagent open_worker`, or `/agent open_worker`.
  - Expected behavior: Starts without waiting for MCP discovery; all configured native MCP tools remain usable and visible per Pi's default behavior.
- SCN.10 (verifies `FRQ.10`): **Prompt discovery filtering works with both custom `system-prompt` template and native Pi system prompt**.
  - Precondition: Restricted agent `researcher` (`tools: [read, codemode, mcp__docs__*]`) and `sandboxed` (`tools: [read, codemode]`) with `docs` and `secret` in `mcp.json`, tested both with Suite's custom `system-prompt` template active and with Pi's default prompt.
  - Trigger: Capture outgoing system messages before model requests.
  - Expected behavior: In both prompt modes, `researcher` sees only `mcp__docs` (never `mcp__secret`) in `<codemode>` / `<mcp_servers>`, and `sandboxed` sees no `<mcp_servers>` section and no `mcp__*` namespaces in `<codemode>`.
- NRQ.04: no scenario. Architectural ownership constraint (shared modules for tool-policy matching, native MCP classification, and agent file-path tracking), verified by design/code review and unit tests.
- NRQ.05: no scenario. Testability and verification constraint, verified by running the isolated unit test suite and real-Pi integration tests.

## Open Questions

No open questions remain for requirements. (Resolved: `NRQ.03` pre-execution blocking boundary is accepted for already-running sessions `--subagent` and `main-agent-selection`; `FRQ.09` includes both agent ID and full definition file path across all agent-based surfaces including `subagent_start`.)

## Technical Supplement

No technical supplement needed at the requirements stage; platform constraints verified from Pi 1.10.0 are captured only where they define observable boundaries (`NRQ.03`).

## References

- [problem.md](problem.md)
- [terms.md](terms.md)
- GitHub Issue #82: https://github.com/n-r-w/pi-agent-suite/issues/82
- `docs/extensions/run-subagent.md`, `docs/extensions/convene-council.md`, `docs/specs/issues/pi-1.1.0-migration/solution.md`, `docs/specs/features/subagent-extension-loading/solution.md`
