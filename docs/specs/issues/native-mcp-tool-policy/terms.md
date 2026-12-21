# Terms

- Agent definition: a Markdown file with YAML frontmatter in a global or project agents directory that defines an agent's ID, type (`main`, `subagent`, or `both`), prompt, and optional constraints such as `tools`.
- Agent overlay: the discovery rule under which a project-level agent definition overrides a global agent definition with the same normalized ID.
- Tool allowlist: the explicit `tools` list declared in an agent definition or council configuration, containing exact tool names and narrow wildcard patterns (excluding full wildcard `*`) that restrict which tools the agent may use.
- Strict tool-policy validation: the rule that every pattern in a tool allowlist must match at least one available tool; an invalid or unmatched pattern aborts agent launch or selection instead of running with a degraded toolset.
- Native Pi MCP tool: a tool provided by Pi's built-in MCP integration (from `mcp.json` or extension-registered MCP servers), named `mcp__<server>__<tool>`, plus Pi's MCP resource tools (`list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`).
- MCP exposure mode: how Pi makes a native MCP server's tools reachable to the model: `direct` (declared directly as active tools), `codemode` (callable from `codemode` scripts without being declared as active tools), `deferred` (loaded on demand via `tool_search`), or `hidden` (unreachable).
- Suite MCP wrapper tool: a tool exposed by `pi-agent-suite`'s `mcp-wrapper` extension, named `<server_slug>_<tool_slug>` rather than `mcp__<server>__<tool>`.
- Delegated subagent: a child Pi worker process started by a parent session via `subagent_start`.
- Standalone subagent: a Pi session launched directly with the `--subagent <id>` CLI flag without a parent Pi session.
- Main-agent selection: selecting a `main` or `both` agent definition for the primary Pi session via `--agent <id>`, `/agent`, keyboard shortcut, or persisted session restoration.
- Council session: a multi-model review launched via `convene_council`, whose participant Pi processes run under the council's configured tool allowlist.
