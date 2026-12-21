# Technical Solution: Native Pi MCP Tool-Policy Compatibility and Actionable Diagnostics

## Problem Statement

See [problem.md](problem.md) and [prd.md](prd.md).

In `pi-agent-suite` 2.24.1 on Pi 1.10.0:
- Agents declaring native Pi MCP tools (`mcp__*` or MCP resource tools) in `tools` fail startup validation because Pi loads `builtin:mcp` after package extensions by default and connects to MCP servers asynchronously after `session_start`.
- Explicit `tools` allowlists in `run-subagent` (`subagent_start`, `--subagent`) and `main-agent-selection` (`--agent`, `/agent`, session restoration) fail to restrict `codemode`/`deferred` native MCP tools, lose control of `direct` MCP tools and discovery gateways (`codemode`, `tool_search`) when Pi updates active tools after Suite's `before_agent_start`, and leak disallowed native MCP servers into outgoing `<mcp_servers>` and `<codemode>` prompt discovery sections.
- `convene_council` and `/agent` fail when invoked while a healthy native MCP server is still establishing its initial connection.
- Tool-policy failures omit absolute agent definition file paths across all agent callers and omit agent IDs in `subagent_start` and `main-agent-selection`.

## Proposed Solution

Establish one authoritative owner per responsibility under `pi-package/shared/` and wire all four surfaces (`subagent_start`, `--subagent`, `main-agent-selection`, `convene-council`) plus `workflow` startup precedence through the same contracts:

1. **Pure policy, usable catalog projection, and diagnostic formatting (`pi-package/shared/tool-policy.ts`)**: single-pass pattern classification, `exposure !== "hidden"` catalog filtering, native MCP predicates, and shared identity/file/rule formatting.
2. **Absolute provenance on file-backed definitions (`pi-package/shared/agent-registry.ts`)**: resolve and store the winning absolute path `filePath = resolve(file.directory.path, file.entry)` on every file-backed `AgentDefinition`.
3. **Post-`session_start` lifecycle barrier (`resources_discover`) and bounded readiness (`pi-package/shared/native-mcp-readiness.ts`)**: begin readiness observation after all `session_start` handlers (including `builtin:mcp`) finish, settle as soon as every required pattern is satisfied, share one epoch-scoped startup decision across `main-agent-selection`, `--subagent`, workers, and `workflow`, and reuse Pi's existing RPC `extension_error` channel for worker failures.
4. **Pi CLI adapter for child catalog isolation (`pi-package/shared/pi-native-mcp-cli.ts`)**: pass `--no-mcp` (plus omitted-gateway exclusions) when a child allows zero native MCP tools, pass `--tools` + `--exclude-tools` when a child allows specific native MCP tools, and reject non-CLI-encodable tool combinations contextually before spawn rather than failing open.
5. **Unified runtime enforcement (`pi-package/shared/agent-runtime-composition.ts`) and outgoing request projection (`pi-package/shared/prompt-composition.ts` + `pi-package/shared/discovery-section-filter.ts`)**: keep batch filters separate from read-only allowlist queries, union agent-granted gateways without mutating baseline, filter outgoing `toolsAdded`/`toolsRemoved` and `<mcp_servers>`/`<codemode>` in `context_with_system` using actual connected `ToolInfo.namespace` witnesses, and enforce pre-execution `tool_call` blocking plus explicit denial for denied deferred follow-up calls.

### 1. Pure Tool Policy, Usable Catalog Projection, and Diagnostics (`pi-package/shared/tool-policy.ts`)

Keep `pi-package/shared/tool-policy.ts` pure (no Pi SDK runtime imports, I/O, or global state):

- **Usable catalog projection (`filterAvailableToolInfos`)**:
  - Operates on a structural `{ readonly name: string; readonly exposure?: string; readonly namespace?: { readonly name: string } }` slice and excludes `exposure === "hidden"`.
  - Pi registers disabled, withdrawn, and `toolExposure: "hidden"` native MCP tools with `exposure: "hidden"` while preventing activation and execution. Every fast-path check, readiness recheck, final resolution, council snapshot, and discovery witness lookup uses this single projection.
- **Native MCP constants and predicates** (matching Pi 1.10.0 `core/mcp-servers.js`):
  - `NATIVE_MCP_RESOURCE_TOOLS = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"] as const`.
  - `NATIVE_MCP_GATEWAY_TOOLS = ["codemode", "tool_search"] as const`.
  - `isNativeMcpServerToolName(name)`: `name.startsWith("mcp__")`.
  - `isNativeMcpResourceToolName(name)`: membership in `NATIVE_MCP_RESOURCE_TOOLS`.
  - `isNativeMcpToolName(name)`: server tool or resource tool.
- **Single-pass classification (`classifyToolPolicy(patterns, availableToolNames)`)**:
  - Shares the exact matching engine with `resolveToolPolicy` (exact or anchored escaped `*` glob, deduplicated order, `[]` -> `{ kind: "matched", tools: [] }`, star-only -> `{ kind: "invalid", issue: "full wildcard * is not allowed" }`).
  - Evaluates every pattern once, collecting matches and unsatisfied patterns.
  - If any unsatisfied pattern cannot match a native Pi MCP tool (`!canPatternMatchNativeMcp(pattern)`), returns `{ kind: "unmatched", issue: "tool pattern <firstNonNativePattern> did not match any available tool" }` immediately (definite typos such as `reed` fail fast and are never masked by a connecting `mcp__docs__*` pattern).
  - If every unsatisfied pattern can match a native Pi MCP tool, returns `{ kind: "needs_native_mcp", patterns: unmatchedNativePatterns }`.
  - Otherwise returns `{ kind: "matched", tools: resolved }`.
- **Readiness candidate predicates (waiting only, never used to authorize disclosure)**:
  - `canPatternMatchNativeMcpResource(pattern)`: non-full-wildcard matching at least one of `NATIVE_MCP_RESOURCE_TOOLS`.
  - `canPatternMatchNativeMcpServer(pattern)`: non-full-wildcard where either (no `*`) `pattern.startsWith("mcp__")`, or (has `*`, `prefix = pattern.slice(0, firstStar)`) `prefix.startsWith("mcp__") || "mcp__".startsWith(prefix)`.
  - `canPatternMatchPendingNamespace(pattern, namespace)`: used only to decide which pending `mcp__*` promises accelerate rechecks.
- **Diagnostic formatting (`formatAgentToolPolicyIssue`)**:
  - Shared helper formatting identity, absolute path, and rule: `agent <agentId> (<filePath>): <issue>` (or `agent <agentId>: <issue>` for synthetic definitions without a file path).
  - Each surface owns its surface prefix and delivery channel with zero doubled prefixes:
    - `subagent_start`: `[start_failed] agent <id> (<filePath>): <issue>` via `SubagentToolError` (subject to `public-error.ts`'s existing 2,000-code-unit bound).
    - `--subagent`: `[subagents] --subagent <id> (<filePath>): <issue>` on stderr + exit listener setting `exitCode = 1` + `ctx.shutdown()`.
    - `main-agent-selection`: `[main-agent-selection] agent <id> (<filePath>): <issue>` via warning notification or stderr.
    - `convene-council`: `[convene-council] <issue>` in UI notifications AND `convene_council: <issue>` in thrown non-UI/tool errors.

### 2. Absolute Provenance on `AgentDefinition` (`pi-package/shared/agent-registry.ts`)

- Add `readonly filePath?: string` to `AgentDefinition` (attached only on successful parse in `readAgentDefinition`, never accepted as a frontmatter key).
- Resolve `const filePath = resolve(file.directory.path, file.entry)` so the winning overlaid path is always absolute even when `PI_AGENT_SUITE_DIR` or `PI_CODING_AGENT_DIR` is relative.
- Keep `filePath` guaranteed non-empty for every file-backed load from `loadAgentDefinitions`; optionality exists only for synthetic in-memory fixtures.

### 3. Post-`session_start` Lifecycle Barrier and Bounded Readiness (`pi-package/shared/native-mcp-readiness.ts`)

#### 3.1 `resources_discover` Barrier and Unified Startup Decision
Pi 1.10.0 loads `builtin:mcp` after package extensions in default startup and executes `session_start` handlers sequentially. A `setImmediate` timer scheduled during `session_start` can fire during an intervening async `session_start` handler before `builtin:mcp.session_start` has executed.

Instead, every startup path (`subagent_start` worker, `--subagent`, and `main-agent-selection` startup/reload/switch) uses Pi's post-`session_start` hook **`resources_discover`** (`AgentSession.bindExtensions` runs `await emit("session_start")` -> `reportUnhandledMcpServers()` -> `await extendResourcesFromExtensions()`, before print, json, rpc, or interactive modes accept prompts):

1. During `session_start`, evaluate `classifyToolPolicy(patterns, availableNames)`:
   - `matched`, `invalid`, or `unmatched` (definite non-native miss): complete synchronously inside `session_start` with zero delay.
   - `needs_native_mcp`: install fail-closed restrictions (`[]` / pending deny-all), stage the pending startup context for the current lifecycle epoch, register a single epoch-scoped startup decision promise on `AgentRuntimeComposition`, and return from `session_start` without starting any timer and without releasing the startup gate or sending IPC ready.
2. Inside `pi.on("resources_discover", ...)` (after `builtin:mcp.session_start` has run), begin the single epoch-scoped `waitForNativeMcpReadiness` operation and resolve the startup decision once to `{ status: "ready" | "fatal" | "fallback" | "cancelled" }`.
3. Every consumer (`LaunchGate`, `restorationState.current`, `input`, `before_agent_start`, and `workflow` startup sync) joins that exact same terminal decision promise. On `session_shutdown`, `reload`, supersession, or epoch change, abort the active controller and settle/discard stale work cleanly.

#### 3.2 Readiness Observation Algorithm (`pi-package/shared/native-mcp-readiness.ts`)
`waitForNativeMcpReadiness(pi, ctx, patterns, options)` runs under one bounded deadline (`DEFAULT_NATIVE_MCP_READINESS_TIMEOUT_MS = 10_000` ms) and optional `AbortSignal`:

1. **Immediate recheck**: Run `classifyToolPolicy(patterns, getAvailableToolNames(pi))`. If not `needs_native_mcp`, return `{ status: "settled" }` immediately.
2. **Built-in MCP provenance fast-fail (`SCN.05(e)`)**: Check `pi.getCommands().some((cmd) => cmd.sourceInfo?.path === "builtin:mcp")` (injectable for unit tests). If `builtin:mcp` is not loaded (for example `subagents.extensions.mode: "none"` or `--no-mcp`), return `{ status: "settled" }` immediately (0 ms wait) so strict validation fails fast.
3. **Zero-config fast-fail (no duplicate config parser)**: Check only whether at least one native MCP config source exists: `existsSync(join(getAgentDir(), "mcp.json"))`, or (`ctx.isProjectTrusted()` and `existsSync(join(ctx.cwd, ".pi", "mcp.json"))`), or `pi.getMcpServers().length > 0`, or any `mcp__*` entry exists in `pi.getPendingNamespaces()`. If none exists, no native MCP server can possibly connect -> return `{ status: "settled" }` immediately (0 ms wait). Do **not** partially parse or merge `mcp.json` to veto waiting (which breaks on project-level `enabled: true` overrides of disabled global `direct` servers).
4. **Accelerated observation + bounded catalog polling**:
   - Inspect `pi.getPendingNamespaces()` filtered to `entry.namespace.name.startsWith("mcp__")` relevant to unmatched patterns (all `mcp__*` pending entries when an unmatched resource-tool pattern exists, otherwise `canPatternMatchPendingNamespace`).
   - Attach rejection-safe settlement handlers (`.then(onSettle, onSettle)`, never an unhandled bare `.finally()`) that immediately re-run `classifyToolPolicy` on every individual server settlement, finishing as soon as every required pattern is satisfied (without waiting for an unrelated hung server).
   - Because pure `direct`-exposure servers do not register pending namespaces (and project overrides can flip disabled global servers to `direct`), also run a bounded 50 ms `setInterval` checking `classifyToolPolicy(patterns, getAvailableToolNames(pi))` under the same shared 10 s deadline until either all patterns match, all active pending namespaces settled when no direct possibility applies, or the deadline/abort fires.
5. **Final recheck & cleanup**: Clear all timers in `finally`. Perform one final `classifyToolPolicy` check before returning `{ status: "timed_out", patterns }`. Timeout diagnostics state what was not observed (`timed out waiting for native MCP tools matching <patterns>`), without guessing a network error cause.

### 4. Child Process CLI Adapter (`pi-package/shared/pi-native-mcp-cli.ts`)

Isolate Pi 1.10.0's CLI `--tools` / `--exclude-tools` / `--no-mcp` encoding in one shared adapter used by both `run-subagent` and `convene-council`:

- **Representability check (`checkCliEncodablePatterns`)**:
  - Pi's `--tools` / `--exclude-tools` parser splits on `,`, trims outer whitespace, and treats leading `+`/`-` as modifiers (`cli/args.js:151-169`, `settings-manager.js:37-54`).
  - Whenever `--tools` is required to isolate native MCP tools (`FRQ.06`), every entry passed to `--tools` must be losslessly representable (no `,`, no leading/trailing whitespace, no leading `+`/`-`, no full wildcard `*`).
  - If a pattern list combines a native MCP requirement with a non-CLI-encodable token (for example `"+local"` or `"a,b"`), return a contextual pre-spawn validation issue (`tool pattern <token> cannot be combined with native MCP child catalog isolation`) rather than silently omitting `--tools` and failing open (`FRQ.06`) or crashing Pi's raw CLI parser (`FRQ.09`). Apply the same representability check to council's exact list.
- **Delegated subagent worker (`buildWorkerNativeMcpCliArgs(toolPatterns)`)**:
  - `toolPatterns === undefined`: return `{ args: [], nativeMcpDisabled: false }` (`FRQ.08`).
  - **Zero native MCP patterns allowed** (`!toolPatterns.some(canPatternMatchNativeMcp)`, including `tools: []` and `tools: [read, codemode]`):
    - Emit `--no-mcp`. Verified in Pi 1.10.0 (`cli/args.js:364`, `resource-loader.js:432-433`): disables `builtin:mcp` completely (even if `subagents.extensions` included `builtin:mcp`), so zero MCP servers connect, zero hung `direct` servers delay the child's first prompt (`SCN.04`), `builtin:mcp` never auto-activates omitted gateways, and `mcp-wrapper` continues working normally.
    - Also emit `--exclude-tools` for any gateway in `["codemode", "tool_search"]` NOT matched by `toolPatterns`.
    - Return `{ args, nativeMcpDisabled: true }`.
  - **Native MCP patterns present (`toolPatterns.some(canPatternMatchNativeMcp)`)**:
    - Validate representability (`checkCliEncodablePatterns`); fail cleanly with contextual issue if unrepresentable.
    - Emit `--tools <entries>` containing `toolPatterns`, appending exact `"mcp__"` ONLY if no entry literally starts with `"mcp__"` (forces Pi's `_allowlistFiltersMcp = true`; verified by live Pi 1.10.0 probe that exact `"mcp__"` cannot collide with any generated `mcp__<server>__<tool>` name).
    - Emit `--exclude-tools` listing every tool in `NATIVE_MCP_RESOURCE_TOOLS` and `NATIVE_MCP_GATEWAY_TOOLS` NOT matched by `toolPatterns`.
    - Return `{ args, nativeMcpDisabled: false }`.
- **Council participant (`buildCouncilNativeMcpCliArgs(exactAllowedTools)`)**:
  - Council retains its mandatory `read` rule in `convene-council/startup.ts` and passes the resulting exact list to the shared adapter.
  - Validate representability (`checkCliEncodablePatterns`).
  - When `exactAllowedTools` contains zero native MCP tools: emit `--no-mcp`, `--tools <csv>`, and `--exclude-tools` for omitted gateways (`codemode`/`tool_search`).
  - When `exactAllowedTools` contains native MCP tools: emit `--tools <csv>` and `--exclude-tools` for unlisted `mcp__*` (when no `mcp__*` tool is allowed), unlisted resource tools, and omitted gateways.

### 5. Surface-Specific Integration Flows

#### 5.1 Delegated Subagents (`run-subagent`: `subagent_start`)
- **Parent preflight & transport (`agent-policy.ts`, `invocation-contracts.ts`, `invocation-supervisor.ts`, `invocation-process.ts`, `subagent-environment.ts`, `environment.ts`)**:
  - Validate full wildcard `*` and CLI representability in `resolveLaunchConfiguration` before auth/spawn, formatting failures with `formatAgentToolPolicyIssue`.
  - Carry authoritative `agentFilePath: agent.filePath` and `nativeMcpDisabled` on `InvocationLaunchConfiguration` / `InvocationHandle` (preserved across cwd overrides, auth retries, and resumes).
  - Add `SUBAGENT_AGENT_FILE_ENV = "PI_SUBAGENT_AGENT_FILE"` in `shared/subagent-environment.ts`; centralize owned child env scrubbing (`PI_SUBAGENT_*` and `PI_COUNCIL_*`, Windows case-insensitive key matching) in `shared/child-agent-environment.ts` and call it from both `run-subagent/environment.ts` and `convene-council/runner.ts`.
  - **Handling `--no-mcp` + extension-registered MCP servers (`register_mcp_server`)**: When `handle.nativeMcpDisabled === true`, `InvocationSupervisor.handleRpcEvent` ignores pre-ready `extension_error` events whose `event` field is `"register_mcp_server"` (Pi emits this when an unrelated child extension calls `pi.registerMcpServer()` under `--no-mcp`). All other `extension_error` events (`session_start`, `resources_discover`, etc.) remain fatal.
  - **External watchdog**: Keep `WORKER_READY_TIMEOUT_MS = 10_000` for non-MCP launches; for native-MCP launches increase the watchdog to `WORKER_NATIVE_MCP_READY_TIMEOUT_MS = 20_000`, formatting watchdog expiry with the launch's `agentId` and `filePath` and a truthful worker-startup-timeout message.
- **Child worker startup (`run-subagent/index.ts`, `agent-policy.ts`)**:
  - In `handleSessionStart`:
    - Read `agentId`, `filePath`, and `policy.patterns`. If `policy.patterns !== undefined`, install fail-closed pattern restriction on `AgentRuntimeComposition` (`child-policy: []` while pending).
    - Run `classifyToolPolicy(policy.patterns, getAvailableToolNames(pi))`:
      - `matched`: apply `child-policy` + raw `toolPatterns`, complete `initializeWorkerSession()` synchronously in `session_start`.
      - `invalid` / `unmatched`: keep `child-policy: []` and throw `new Error(formatAgentToolPolicyIssue(...))` synchronously in `session_start`.
      - `needs_native_mcp`: stage pending worker startup for the current `lifecycleEpoch`, register the epoch startup decision on `AgentRuntimeComposition`, withhold `initializeWorkerSession()` (`workerBridge.activate`), and return from `session_start`.
  - In `pi.on("resources_discover", ...)` (for staged worker startup):
    - Run `waitForNativeMcpReadiness`, check epoch/abort, then run final `classifyToolPolicy`:
      - On `matched`: apply `child-policy` + raw `toolPatterns`, settle startup decision as `"ready"`, and call `initializeWorkerSession()` (sending `subagents-ready` over IPC).
      - On failure or timeout: keep `child-policy: []`, settle startup decision as `"fatal"`, and **throw `new Error(formatAgentToolPolicyIssue(...))`** from the awaited `resources_discover` handler -> verified via live Pi 1.10.0 RPC probe to emit `extension_error` (`event: "resources_discover"`), caught by `InvocationSupervisor.handleRpcEvent` (`!handle.accepted`) to reject startup with `InvocationStartError("start_failed", formattedIssue)` and terminate the child. No new IPC wire message is required.

#### 5.2 Standalone Subagents (`run-subagent`: `--subagent <id>`)
- In `launched-subagent.ts` + `launch-gate.ts` + `run-subagent/index.ts`:
  - Keep **one** `LaunchGate` completion promise across `session_start` and `resources_discover`; do **not** call `createRootRuntime()` while launch validation is staged or failed.
  - When `definition.tools` classifies as `needs_native_mcp`: install fail-closed pending restriction, register the epoch startup decision on `AgentRuntimeComposition` (so `workflow` also waits for `--subagent`), return from `session_start`, and run `waitForNativeMcpReadiness` inside `resources_discover` (before applying model or thinking level).
  - On failure/timeout: settle startup decision as `"fatal"` (preventing `workflow` from writing model/journal state), call `gate.fail(ctx, formatLaunchedSubagentIssue(...))` (`[subagents] --subagent <id> (<filePath>): <issue>` on stderr, exit listener setting `exitCode = 1`, `ctx.shutdown()`), and keep `LaunchGate` failed so `input` / `before_agent_start` suppress prompts.
  - On success: publish `SelectedAgentContribution` (carrying resolved `tools` and raw `toolPatterns`), apply model/thinking, settle startup decision as `"ready"`, and finish `createRootRuntime()`.

#### 5.3 Main-Agent Selection (`main-agent-selection/index.ts`) and Workflow Startup Precedence (`workflow/index.ts`)
- **Cancellable prepare + serialized commit**:
  - Maintain a monotonically increasing `selectionEpoch` + `AbortController` for the cancellable prepare phase (lookup + `waitForNativeMcpReadiness`), plus a serialized commit chain so an in-flight `pi.setModel` / persistence write never interleaves with a superseding `/agent` or `/agent none`. A superseded operation neither commits, persists, nor reports errors.
  - Thread `isProjectTrusted: () => ctx.isProjectTrusted()` into `MainAgentContext`.
  - Preserve existing busy-run queueing (`docs/extensions/main-agent-selection.md`): when `!ctx.isIdle()`, queue the latest choice and apply it before the next idle input; when idle, apply immediately (rechecking idle after async MCP wait).
- **Startup (`--agent`, persisted restoration, `new`/`fork`/`resume`)**:
  - When `needs_native_mcp`: keep the single `restorationState.current` promise unresolved across `session_start` -> `resources_discover`, install fail-closed pending restriction, register the epoch startup decision on `AgentRuntimeComposition`, and begin `waitForNativeMcpReadiness` inside `resources_discover`.
  - On failure/timeout: clear pending fail-closed restriction and selection (`clearMainAgentSelection`), report `[main-agent-selection] agent <id> (<filePath>): <issue>`, apply no model/thinking changes, persist no failed interactive selection, and settle startup decision as `"fallback"`.
- **Interactive `/agent <id>`**: directly runs prepare (`waitForNativeMcpReadiness`) + serialized commit under `selectionEpoch`.
- **Unified startup decision for `workflow/index.ts`**:
  - `AgentRuntimeComposition` exposes `registerStartupDecision(epoch, promise)` / `getPendingStartupDecision()` returning `{ status: "ready" | "fatal" | "fallback" | "cancelled" }`.
  - Covers **all three** staged startup producers (`main-agent-selection`, `--subagent`, and worker).
  - During `workflow/index.ts` `session_start`, if `composition.getPendingStartupDecision()` is present, `workflow` defers its startup stage model/tool synchronization to `resources_discover`: awaits the startup decision, skips synchronization on `"fatal"` or `"cancelled"`, and runs stage model/tool sync on `"ready"` or `"fallback"`, preserving exact selection-before-workflow startup precedence on both main and standalone sessions without replaying workflow models on ordinary interactive `/agent` switches.

#### 5.4 Council (`convene-council`: `index.ts`, `loop.ts`, `startup.ts`, `runner.ts`)
- **Live native MCP refresh preserving entry snapshot**:
  - `convene-council/index.ts` binds a narrow `refreshNativeMcpTools(patterns, signal)` capability into `loop.ts` (for both foreground and background task dispatch) alongside the submission-time non-MCP `availableTools` snapshot.
  - In `loop.ts`: whenever `config.tools` contains any `canPatternMatchNativeMcp` pattern, refresh usable (`exposure !== "hidden"`) native MCP tools at execution time via `refreshNativeMcpTools` (bounded by `waitForNativeMcpReadiness` + task `signal`) and merge them with the frozen submission-time non-MCP snapshot, so both connecting servers (`SCN.08`) and servers withdrawn between background submission and execution are accurately reflected without altering non-MCP entry tools.
  - On failure, timeout, or unencodable CLI tokens, emit `[convene-council] <issue>` to UI when available and throw `new Error(\`convene_council: ${issue}\`)` before spawning any participant.
- **Single participant plan & child prompt hygiene**:
  - Resolve mandatory `read` + exact allowed tools once; derive participant tool metadata, CLI args (`buildCouncilNativeMcpCliArgs`), and `PI_COUNCIL_TOOL_ALLOWLIST` from that single plan (removing CSV reparsing in `loop.ts`), carrying it through `buildChildParticipantStartupFromToolArgs` into `startup.env` for every retry.
  - Scrub `PI_SUBAGENT_*` and stale `PI_COUNCIL_*` env keys via the shared helper in `shared/child-agent-environment.ts` before merging explicit `startup.env`.
  - In `convene-council/index.ts` child initialization (before any tool-registration-disabled early return): decode `PI_COUNCIL_TOOL_ALLOWLIST` explicitly (fail-closed `[]` if malformed) and register it as a restrictive policy owner on `AgentRuntimeComposition`, which pushes the policy view to `PromptComposition`.
- **Scope boundary for council children**: Council retains its documented parent-validated tool ceiling (`docs/extensions/convene-council.md`); independent child-side MCP reconnection failure after successful parent validation is not turned into a second child readiness protocol in this change.

### 6. Unified Runtime Enforcement (`AgentRuntimeComposition`) and Outgoing Request Projection (`PromptComposition`)

#### 6.1 `AgentRuntimeComposition` (`pi-package/shared/agent-runtime-composition.ts`)
Keep `AgentRuntimeComposition` as the single per-session runtime owner of reversible restrictions:

- **Owner-specific policy state (logical AND across owners, OR within each owner)**:
  - `selectedAgentContribution`: retains resolved `tools?: readonly string[]` and adds `toolPatterns?: readonly string[]`.
  - `restrictiveToolPatterns: Map<string, readonly string[]>` (for `"child-policy"`, `"council-policy"`, and temporary `"pending-startup"` fail-closed restrictions).
  - Existing `restrictiveToolNames` and `restrictiveToolFilters` (such as `"subagent-depth"` and deferred `mcp-wrapper` toolsets) remain independent owners.
- **Separating batch reconciliation from read-only policy queries (avoiding stateful filter side effects)**:
  - Batch `restrictiveToolFilters` (such as `toolsets/runtime.ts`, which inspects all upstream candidates together and publishes visible toolset state) execute **only** inside `reconcileActiveTools()`.
  - `reconcileActiveTools()` caches its reconciled direct/group active-tool result (`lastReconciledActiveTools`, plus explicit depth-blocked tool names from pure `subagent-depth` check) without re-invoking stateful filters during prompt presentation or `tool_call`.
  - **Reversible agent-granted gateways (preserving `baselineActiveTools`)**:
    - Never mutate `baselineActiveTools` to add agent-requested inactive gateways (`codemode`, `tool_search`).
    - Instead, during `reconcileActiveTools()`, compute `candidates = union(baselineActiveTools, currentAgentRequestedGateways)` (where `currentAgentRequestedGateways` includes registered `codemode`/`tool_search` matched by the currently active `selectedAgentContribution.toolPatterns` or `"child-policy"` patterns) **before** applying all owner intersections. When `/agent none` or an open agent clears the restriction, `currentAgentRequestedGateways` becomes empty and `baselineActiveTools` restores cleanly to its original pre-selection state.
  - For any `isNativeMcpToolName(name)` in `candidates`, test against all active pattern/name owners (instead of only the initial startup exact-name snapshot) so late-arriving allowed `direct` MCP tools and `tool_search`-loaded allowed `deferred` tools stay active, while disallowed `direct` or `tool_search`-loaded tools are stripped.
  - Record `lastAppliedActiveTools` from the actual accepted `this.pi.getActiveTools()` after `pi.setActiveTools(resolved)`, and verify `filterAvailableToolInfos` (excluding `hidden` or demoted non-direct tools) before restoring suppressed direct tools into `baseline`.
  - Call `reconcileActiveTools()` on `before_agent_start`, `agent_start`, `turn_start`, and `tool_execution_end` (immediately after `tool_search` runs, before `prepareNextTurnWithContext`).
- **Read-only authorization (`isToolAllowed(toolName)`)**:
  - Evaluates all independent read-only owners with logical AND:
    - `selectedAgentContribution.toolPatterns` (if defined: `matchesAnyToolPattern(toolName, patterns)`),
    - every entry in `restrictiveToolPatterns` (`matchesAnyToolPattern(toolName, patterns)`),
    - every entry in `restrictiveToolNames` (for non-native tools, or when no paired pattern owner exists for that key),
    - pure depth restriction (`subagent_*` blocked at `maxDepth`),
    - without calling stateful `restrictiveToolFilters` (preserving `activate_toolset` and deferred wrapper groups).
- **Pre-execution `tool_call` guard + deferred `tool_search` denial presentation (`message_end`)**:
  - Register one `pi.on("tool_call", ...)` handler in `AgentRuntimeComposition`: if `!isToolAllowed(event.toolName)` (covering disallowed `mcp__*`, disallowed resource tools, omitted `codemode`/`tool_search`, and `subagent_*` at `maxDepth`), return `{ block: true, reason: \`tool ${event.toolName} is not allowed by the active agent tool policy\` }`.
  - Because `tool_execution_end` reconciliation removes a `tool_search`-loaded disallowed deferred tool from `activeTools` before the next turn, a subsequent top-level call to that name is rejected by Pi's `agent-loop` with `"Tool <name> not found"` before reaching `tool_call`. Register a paired `pi.on("message_end", ...)` handler (verified on live Pi 1.10.0) that detects only an unsuccessful `toolResult` (`isError === true`) whose `toolName` is a registered native MCP tool denied by `!isToolAllowed(toolName)` and whose error is Pi's missing-tool error, replacing its text with the explicit policy-denial message (`NRQ.03`). Unrelated errors and argument validation errors are never masked.
- **Structural live policy view for `PromptComposition`**:
  - Install a narrow structural `PromptToolPolicyView` on `PromptComposition` (zero reverse import from `PromptComposition` to `AgentRuntimeComposition`):
    - `isToolAllowed(name: string): boolean` (read-only multi-owner AND predicate);
    - `isNamespaceVisible(namespace: string): boolean`: checks `filterAvailableToolInfos(pi.getAllTools())` for at least one registered non-hidden tool whose `tool.namespace?.name === namespace` AND `isToolAllowed(tool.name)` is `true`. Uses Pi's actual `ToolInfo.namespace` metadata (handling 64-char truncated tool names, double-underscore server names like `team` vs `team__docs`, and cross-server globs like `mcp__*__search` accurately) and omits unverified pending or failed servers rather than guessing via prefix heuristics.

#### 6.2 `PromptComposition` (`pi-package/shared/prompt-composition.ts`) & `discovery-section-filter.ts`
- **Prevent reverse-order opaque leaks in `PromptComposition.read(event)`**:
  - When `options.sections[PACKAGE_SECTION]` is absent, temporarily delete `DISCOVERY_SECTIONS` (`codemode`, `mcp_servers`) alongside `options.model` before reading `event.systemPrompt`, restoring them in `finally`.
- **Non-destructive projection in `PromptComposition.present(messages)` (`context_with_system`)**:
  - Run projection whenever a `PromptToolPolicyView` is active, **including** when `stored === undefined` (Pi's native default system prompt, `SCN.10`).
  - **Section replay**: keep an unmodified raw section accumulator separately from `previousPresentedSections`; filter `<mcp_servers>` and `<codemode>` through `discovery-section-filter.ts` using `PromptToolPolicyView` before computing minimal `diffPresentedSections`, so switching `open -> docs -> none` cleanly hides and later restores discovery sections without mutating persisted transcript history.
  - **Legacy embedded discovery copies**: if a resumed pre-change `agent_suite` message already contains a matching native `<mcp_servers>\n...\n</mcp_servers>` or `<codemode>\n...\n</codemode>` block from an older release, apply the same section filter to that block at outgoing projection time only (leaving persisted history and user prose untouched).
  - **Direct outgoing tool-declaration filtering (no second replay engine)**: on each `role === "system"` message with `toolsAdded` or `toolsRemoved`, filter both arrays directly by `policy.isToolAllowed(tool.name)` and omit empty fields (identical to Pi's own `_installHiddenDeclarationsProjection`, which commutes with transcript replay under a fixed per-request name predicate). This guarantees disallowed `direct` MCP tools, omitted `codemode`/`tool_search`, `tool_search`-loaded forbidden tools, and depth-blocked `subagent_*` are never declared in any outgoing provider request (`FRQ.04`, `FRQ.05`, `NRQ.03`).
  - Update `getEffectivePrompt(ctx)` to project through `this.present(messages)` whenever a `PromptToolPolicyView` is active (even on Pi's default prompt).
- **Safe Pi-format adapter (`pi-package/shared/discovery-section-filter.ts`)**:
  - **`filterMcpServersSection(rawWrappedSection, policy)`**: unwraps `<mcp_servers>...</mcp_servers>`, keeps only bullet lines matching `/^- (mcp__[A-Za-z0-9_]+) \((codemode|tool_search)\)(?:: .*)?$/` where `policy.isNamespaceVisible(namespace)` is `true`, drops overflow lines (`- … N more server...`) and unrecognized entries (fail-closed), omits the section completely if zero server lines survive, and otherwise rebuilds the intro line matching only surviving exposure modes.
  - **`filterCodemodeSection(rawWrappedSection, policy)`**: unwraps `<codemode>...</codemode>`, parses pre-namespace ungrouped `### \`id\` (\`rawName\`)` / `### \`id\`` blocks (preserving multiline sample bodies without mistaking `- ` inside samples for namespace bullets) and `Tools scripts can call: ...` summary lines, dropping any native MCP tool (including ungrouped resource tools in `codemode.mode: "only"`) where `!policy.isToolAllowed(toolName)`. After the `Namespaces of tools scripts can call...` header, splits `- <namespace>...` blocks: drops any `mcp__*` block unless `policy.isNamespaceVisible(namespace)` is `true` (and filters nested `### ` tool blocks inside surviving namespaces by `policy.isToolAllowed`), preserves non-`mcp__*` extension namespaces, drops the `Namespaces...` heading if none remain, and omits `<codemode>` completely if empty.

### 7. Verification Strategy

Following `AGENTS.md` (isolated Bun tests, colocated unit tests, **no prompt-prose assertions**: assert structural decisions, section presence/absence, parsed namespace/tool identity sets, `toolsAdded`/`toolsRemoved` name sets, `activeTools`, `tool_call` / `message_end` denial outcomes, and server-side invocation counts; plus manual live inspection with a temporary debug extension per `AGENTS.md` Validation rule 5):

- **Colocated unit tests (isolated temp dirs via `test/support/temp-dir.ts`)**:
  - `pi-package/shared/tool-policy.test.ts`: `filterAvailableToolInfos` (hidden exclusion), `classifyToolPolicy` (non-native typo priority), candidate predicates, `formatAgentToolPolicyIssue`.
  - `pi-package/shared/native-mcp-readiness.test.ts`: `sourceInfo.path === "builtin:mcp"` fast-fail, zero-config fast-fail, rejection-safe early settlement beside hung unrelated server, bounded direct polling + untrusted project isolation, abort cleanup.
  - `pi-package/shared/pi-native-mcp-cli.test.ts`: `--no-mcp` + omitted gateway exclusions, `--tools` + `"mcp__"` sentinel for non-prefixed globs, pre-spawn rejection of non-CLI-encodable tokens (`+`/`-`/`,`/whitespace), council exact-list args.
  - `pi-package/shared/discovery-section-filter.test.ts` & `prompt-composition.test.ts`: witness-based `<mcp_servers>`/`<codemode>` filtering (cross-server globs, 64-char truncated names, `team` vs `team__docs`, pending/failed omission, multiline samples, `mode: "only"` ungrouped resource tools, legacy embedded blocks, reverse load order `read()`), direct `toolsAdded`/`toolsRemoved` filtering across `open -> docs -> none`, native default prompt path, and `getEffectivePrompt`.
  - `pi-package/shared/agent-registry.test.ts`: absolute `filePath` resolution with relative roots and global/project overlays.
  - `pi-package/shared/agent-runtime-composition.test.ts`: multi-owner AND intersection, batch `restrictiveToolFilters` isolation (verifying `activate_toolset` is unaffected by repeated policy/prompt queries), reversible agent-granted gateways (baseline unchanged after `/agent none`), `tool_call` + `message_end` denial, multi-producer `registerStartupDecision` barrier.
  - `pi-package/extensions/run-subagent/*.test.ts`, `main-agent-selection/index.test.ts`, `workflow/index.test.ts`, `convene-council/{startup,loop}.test.ts` (keeping existing `test/extensions/convene-council/loop.test.ts` coverage intact and colocating new unit cases): `resources_discover` barrier, RPC `extension_error` startup failure, `--no-mcp` `register_mcp_server` suppression, selection supersession + serialized commit, workflow startup model precedence on both main and standalone resume, council entry-snapshot preservation + env cross-scrubbing, updated diagnostics.
- **Real-Pi integration tests (`test/integration/`)**:
  - Use a dedicated deterministic fake provider that does **not** globally wait on all pending namespaces, testing both default (Suite-first) and reversed (CLI built-ins before settings) extension load orders:
    - `test/integration/subagent-native-mcp.test.ts`: `SCN.01` (`codemode` allowed `docs`, hidden/blocked `secret`, union of discovery sections), `SCN.02` (`--no-mcp` for `tools: [read, codemode]` and `tools: []`, zero omitted gateways, early `register_mcp_server` extension tolerated), `SCN.03` (`direct` + `deferred` + `tool_search` + child-only extension + `maxDepth` non-reactivation), `SCN.04` (non-MCP child does not wait on hung server), `SCN.05` (fail-hard with `agentId` + absolute `filePath` across hidden/disabled/failed/mode-none/typo/timeout), `SCN.06` (`--subagent` in print/rpc modes + `tool_call` and `message_end` explicit denials), `SCN.07` (`main-agent-selection` startup/switch/clear + workflow precedence), `SCN.09` (omitted `tools` unrestricted control), `SCN.10` (custom and default system prompts + legacy replay).
    - Update `test/integration/council-native-mcp.test.ts` (real mid-connect parent readiness `SCN.08` and Suite-first order) and `test/integration/pi-discovery-presentation.test.ts` (restricted-child discovery expectation matching `FRQ.10`).

## Performance and Resource Considerations

- **Non-MCP children (`subagent_start` and `convene_council`)**: Passing `--no-mcp` skips loading `builtin:mcp` and avoids spawning unused MCP server processes, reducing child startup latency, memory, and CPU relative to v2.24.1.
- **Non-MCP main/standalone sessions**: Zero added network I/O, timers, or deferred lifecycle hops; `classifyToolPolicy` runs once in memory.
- **Admission queue note**: `run-subagent`'s existing FIFO startup serialization (`ChildStartupGate` / `child-auth-startup.ts`, protecting credential refresh) is intentionally preserved; `NRQ.01` guarantees zero added local MCP wait per non-MCP launch rather than redesigning cross-launch admission concurrency.
- **Native MCP sessions**: Indirect servers wake immediately on individual `pending.ready` settlements; bounded 50 ms polling stops immediately on match, timeout, or abort. Filtering `<mcp_servers>`, `<codemode>`, and `toolsAdded`/`toolsRemoved` operates on small metadata structures and reduces outgoing LLM token count.
- **Prompt-caching trade-off (accepted limitation)**: Under normal single-agent multi-turn work (including workers, `--subagent`, and council participants), all required servers connect before Turn 1 and the projected prefix stays byte-stable across turns. Because `PromptComposition.present()` projects all `role === "system"` messages against the live active policy and live namespace witnesses (matching Pi's own `_installHiddenDeclarationsProjection`), two rarer transitions can rewrite an earlier `system` message and invalidate prefix caching on providers that support mid-conversation system messages: (1) switching between agents with different tool policies mid-conversation (required to avoid leaving disallowed servers/tools in earlier outgoing system messages), and (2) a second permitted native MCP server connecting *after* Turn 1 under an already-satisfied broad wildcard such as `mcp__*` (re-projecting `<mcp_servers>`/`<codemode>` with the newly registered namespace). Both are accepted limitations.

## Rollout and Data Migration

- No data migration, persisted-state schema change, or user action is required.
- **Intentional behavioral tightening**: Agents with explicit `tools` allowlists that omit `mcp__*` will no longer have implicit access to native Pi MCP tools via `codemode`/`tool_search`, and disallowed native MCP servers will no longer be advertised in outgoing discovery prompt sections. Document this clearly in `pi-package/CHANGELOG.md` and `docs/extensions/{run-subagent,main-agent-selection,convene-council}.md`.
- Existing tests asserting bare tool-policy error messages without agent ID/file path or expecting unrestricted discovery sections in restricted children will be updated alongside implementation.

## Security Considerations

- **Multi-layer least-privilege enforcement (`PRM.02`)**:
  - Zero-MCP child processes disable `builtin:mcp` completely via `--no-mcp`.
  - MCP-permitted child processes isolate the child tool catalog via `--tools` / `--exclude-tools` (failing closed before spawn if a non-CLI-encodable token prevents lossless catalog isolation).
  - All sessions enforce outgoing `toolsAdded`/`toolsRemoved` declaration filtering, `<mcp_servers>`/`<codemode>` prompt filtering, lifecycle `reconcileActiveTools()`, pre-execution `tool_call` blocking (direct and nested `codemode` calls), and `message_end` explicit denial presentation for denied `tool_search` follow-up calls.
- **Explicitly accepted platform boundaries (no Pi core changes)**:
  - Between a background `pi.registerTool()` callback and the next Pi lifecycle hook, Pi 1.10.0 offers no pre-registration veto on `pi.getActiveTools()`; outgoing request projection (`toolsAdded`/`toolsRemoved`, `<mcp_servers>`, `<codemode>`), lifecycle reconciliation, and execution blocking ensure disallowed tools are never declared to the model or executed (`NRQ.03`).
  - In already-running sessions (`--subagent`, `main-agent-selection`), Pi provides no runtime API to remove `codemode`/`deferred` tools from internal `tool_search` / `api()` probing; execution is deterministically blocked and prompt discovery remains clean.
  - Native Pi MCP resource tools (`list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`) are global Pi tools, not per-server tools.
  - In already-running sessions where an unrelated `direct`-exposure server hangs in `mcp.json`, Pi's own `builtin:mcp.before_agent_start` still runs `waitForDirectServers` on the first prompt; Suite adds zero wait of its own (and zero-MCP children avoid this completely via `--no-mcp`).
  - Council retains parent-validated tool ceilings (`docs/extensions/convene-council.md`) rather than introducing a second child-side MCP validation RPC protocol.
  - Extremely long paths/rules in `subagent_start` remain subject to `public-error.ts`'s existing 2,000-code-unit safety bound.
- **Project trust and env isolation**: Config existence checks inspect `<cwd>/.pi/mcp.json` only when `ctx.isProjectTrusted()` is true; `PI_SUBAGENT_*` and `PI_COUNCIL_*` env vars are cross-scrubbed via `shared/child-agent-environment.ts`.

## Overengineering and Overspecification Considerations

- **Justified additions**:
  - `native-mcp-readiness.ts`, `pi-native-mcp-cli.ts`, and `discovery-section-filter.ts` keep Pi 1.10.0 lifecycle, CLI encoding, and section parsing isolated from pure `tool-policy.ts` and `prompt-composition.ts`.
  - Using Pi's `resources_discover` + existing RPC `extension_error` path eliminates adding a new IPC message kind to `runtime-wire.ts` / `runtime-bridge.ts`.
  - Using `--no-mcp` for zero-MCP children eliminates complex exclusion workarounds and wasted child MCP server processes.
  - Directly filtering `toolsAdded`/`toolsRemoved` arrays by predicate in `PromptComposition.present()` avoids building a second tool-declaration replay/diff engine.
  - Keeping zero-config fast-fail as an existence check avoids duplicating Pi's `mcp.json` merge/validation engine.
- **Rejected as disproportionate**:
  - Redesigning `ChildStartupGate` / `child-auth-startup` FIFO admission serialization (protects credential refresh races and is outside Issue #82 scope).
  - Adding a second independent child-side MCP readiness RPC failure channel inside `convene-council` participants beyond parent validation + exact child ceiling.
- **Deliberately left to the implementer**:
  - Exact internal helper/type names inside the new shared modules.
  - Exact polling interval (~50 ms) for bounded catalog observation and exact wording of the `tool_call` / `message_end` policy-denial message.
  - Exact env var identifier for council child allowlist forwarding (`PI_COUNCIL_TOOL_ALLOWLIST` or equivalent internal name).

## Open Questions

No open questions remain. All four approved contract boundaries (pre-spawn contextual rejection of non-CLI-encodable tool tokens combined with native MCP, parent-validated council ceiling with live native MCP refresh, preserved FIFO startup serialization, and observable request/call enforcement under Pi 1.10.0's public hook surface) are fixed in this solution.

## References

- [problem.md](problem.md) - Approved problem statement.
- [terms.md](terms.md) - Approved domain glossary.
- [prd.md](prd.md) - Approved requirements (`FRQ.01`-`FRQ.10`, `NRQ.01`-`NRQ.05`) and critical scenarios (`SCN.01`-`SCN.10`).
- `pi-package/shared/{tool-policy,agent-registry,agent-runtime-composition,prompt-composition,child-agent-environment,subagent-environment}.ts` - Shared policy, composition, and environment owners.
- `pi-package/extensions/{run-subagent,main-agent-selection,convene-council,workflow}/` - Affected extensions.
- `test/integration/{council-native-mcp,pi-discovery-presentation,subagent-extensions,subagents-runtime-bridge}.test.ts` - Existing real-Pi integration baselines.
