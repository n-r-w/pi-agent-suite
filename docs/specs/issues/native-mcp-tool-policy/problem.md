# Problem Statement

## Key definitions and abbreviations

See [terms.md](terms.md).

- MCP: Model Context Protocol.
- CLI: Command-line interface.

## Context

`pi-agent-suite` enforces strict tool-policy validation whenever an agent definition or council configuration declares a `tools` allowlist. Users rely on this allowlist for two complementary guarantees:
1. An agent never starts silently without a capability it explicitly declared (typos, obsolete tool names, or missing extensions fail loudly).
2. An agent is restricted strictly to the tools declared in its allowlist.

On Pi 1.10.0, users increasingly connect external tools through Pi's built-in MCP integration (`mcp.json`, producing `mcp__<server>__<tool>` and MCP resource tools) across `codemode`, `deferred`, and `direct` exposure modes, alongside or instead of the suite's `mcp-wrapper` extension. While `convene-council` already enforces native MCP restrictions for its child participants once tools are discovered in the parent session, agent definitions used by `run-subagent` and `main-agent-selection` do not behave consistently with Pi 1.10.0's native MCP lifecycle and exposure model.

## Observed Problem

- PRM.01: Agents whose tool allowlists reference native Pi MCP tools fail to start even when the configured MCP servers are enabled and healthy, making native MCP unusable in restricted agent definitions.
  - PRB.01: Delegated subagent launch (`subagent_start`) fails during startup with an unmatched tool-pattern error whenever the agent definition lists any native Pi MCP tool pattern (such as `mcp__codegraph__*`) or MCP resource tool (such as `list_mcp_resources`), even when the corresponding MCP server in `mcp.json` is healthy and reachable. Example: an agent definition containing `tools: [read, codemode, mcp__codegraph__*]` aborts every `subagent_start` call with `[start_failed] tool pattern mcp__codegraph__* did not match any available tool`.
  - PRB.02: Standalone subagent launch (`--subagent <id>`) and main-session startup with a pre-selected agent (`--agent <id>` or restored persisted agent) fail during startup with the same unmatched tool-pattern error when the agent definition lists native Pi MCP tools, even when the configured MCP servers are healthy.
  - PRB.03: Interactive main-agent switching (`/agent <id>`) and council startup (`convene_council`) fail with an unmatched tool-pattern error if invoked while a healthy configured native Pi MCP server is still establishing its initial connection.

- PRM.02: Explicit agent tool allowlists fail to enforce least-privilege boundaries over native Pi MCP tools in delegated subagents, standalone subagents, and selected main agents, allowing restricted agents to reach unintended external tools.
  - PRB.04: An agent whose definition declares an explicit `tools` allowlist with `codemode` or `tool_search` and zero native MCP patterns (for example `tools: [read, codemode]`) can still discover and invoke native Pi MCP server tools exposed via `codemode` or `deferred` modes, violating the allowlist boundary (unlike `convene-council`, which blocks unlisted native MCP tools).
  - PRB.05: An agent whose definition intends to allow only one subset of native Pi MCP tools (for example a single server `mcp__docs__*`) cannot restrict access away from other configured native MCP servers or MCP resource tools, and `direct`-exposure native MCP tools that become available after startup are not governed consistently with the declared allowlist.

- PRM.03: Tool-policy failure messages omit which agent definition and file caused the failure, slowing troubleshooting across overlaid global and project agent directories.
  - PRB.06: When `subagent_start` aborts due to an invalid or unmatched tool pattern, the error message reports only the bare pattern mismatch and names neither the agent ID, the launch path, nor the agent definition file path.
  - PRB.07: When main-agent selection (`/agent` or `--agent`) rejects an agent due to a tool-policy error, the warning omits both the agent ID and the definition file path; when `--subagent <id>` rejects an agent, stderr names the agent ID and flag but omits the definition file path, leaving ambiguity when project and global agent definitions share an ID.

## Affected Audience

- Pi 1.10.0 users who configure native MCP servers (`mcp.json` or extension-registered MCP servers) and define restricted agents (`main`, `subagent`, or `both`) with explicit `tools` allowlists.
- Users and teams maintaining overlaid global and project agent definitions who need actionable diagnostics when a tool pattern fails validation.

## Evidence

- GitHub Issue #82 reported repeated `subagent_start` failures with `[start_failed] tool pattern mcp__codegraph__* did not match any available tool` and noted that the error named neither the agent nor the offending definition file.
- Inspection of `pi-agent-suite` 2.24.1 on Pi 1.10.0 confirms:
  - Native Pi MCP servers connect asynchronously after session startup, so native MCP tools are absent when startup tool-policy checks run for `subagent_start`, `--subagent`, and `--agent`.
  - In `run-subagent` and `main-agent-selection`, `codemode` and `deferred` native MCP tools remain callable even when omitted from an agent's `tools` allowlist, whereas `convene-council` already restricts them (`test/integration/council-native-mcp.test.ts`).
  - Tool-policy failures in `subagent_start` and `main-agent-selection` report neither agent identity nor definition file path, and `--subagent` omits the file path.

## Impact

- PRM.01: **HIGH**: any agent definition that explicitly declares native Pi MCP tools cannot be launched via `subagent_start`, `--subagent`, or `--agent` on Pi 1.10.0.
- PRM.02: **HIGH**: restricted agents with `codemode` or `tool_search` silently bypass their declared tool allowlist for native Pi MCP servers, breaking the least-privilege boundary expected from explicit `tools` definitions.
- PRM.03: **MEDIUM**: users must manually search global and project agent directories to locate the agent and file behind a failed tool pattern.

## Current State

- Strict tool-policy validation runs synchronously against currently registered tools at startup (`subagent_start`, `--subagent`, `--agent`) or selection/execution time (`/agent`, `convene_council`).
- Native Pi MCP tools are unavailable during startup validation and remain callable through `codemode`/`deferred` modes in `run-subagent` and `main-agent-selection` regardless of the agent's `tools` allowlist.
- `convene-council` enforces native MCP allowlists and exclusions when the parent session already sees the MCP tools, but fails if invoked before initial MCP connection completes.
- Tool-policy failures omit agent definition file paths across all agent-based callers and omit agent ID in `subagent_start` and `main-agent-selection`.

## Desired State

- Agent definitions with explicit `tools` allowlists work predictably with Pi 1.10.0 native MCP servers across `codemode`, `deferred`, and `direct` exposure modes: agents declaring valid native MCP tools start and access only the permitted tools, agents omitting native MCP tools cannot bypass the allowlist to call them, and strict fail-hard validation still rejects genuinely missing, misconfigured, disabled, or failed tools.
- Every tool-policy error clearly identifies the failing agent (or council context) and, for agent definitions, the exact definition file path alongside the failing pattern.

## Problem Boundary

- **Included**:
  - Native Pi 1.10.0 MCP tool-policy compatibility (startup and mid-connect availability, plus allowlist enforcement) across `run-subagent` (`subagent_start` and `--subagent`), `main-agent-selection` (`--agent`, `/agent`, session restoration), and `convene-council` (`convene_council`).
  - Actionable tool-policy error diagnostics (agent ID, launch/selection context, and definition file path) across `run-subagent`, `main-agent-selection`, and `convene-council`.
- **Excluded**:
  - Adding optional or non-fatal tool patterns (for example `optionalTools` or warn-and-skip); `tools` remains strictly fail-hard when required tools are genuinely unavailable.
  - Replacing or changing `mcp-wrapper`'s tool naming or caching model.
  - Changing Pi core (`@earendil-works/pi-coding-agent`) itself.

## Assumptions

- Strict fail-hard semantics for `tools` remain desired: when a declared native MCP server is disabled, unconfigured, fails to connect, or lacks a declared tool, agent launch or selection should fail rather than silently running without that tool.
- Users expect `run-subagent` and `main-agent-selection` to honor the same least-privilege guarantee for native Pi MCP tools that `convene-council` already enforces.

## Open Questions

- QST.01: Confirm whether the external reporter in GitHub Issue #82 used a native Pi `mcp.json` server (and which exposure mode) or an extension-registered tool. (Already asked in Issue #82; does not block solving the confirmed Pi 1.10.0 defects above.)
