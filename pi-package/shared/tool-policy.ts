/** Shared rejection for patterns without a literal constraint. */
export const FULL_WILDCARD_TOOL_POLICY_ISSUE = "full wildcard * is not allowed";

/** Global resource tools owned by Pi's built-in MCP extension. */
export const NATIVE_MCP_RESOURCE_TOOLS = [
	"list_mcp_resources",
	"list_mcp_resource_templates",
	"read_mcp_resource",
] as const;

/** Discovery and invocation gateways whose availability is controlled separately. */
export const NATIVE_MCP_GATEWAY_TOOLS = ["codemode", "tool_search"] as const;

/** Prefix Pi uses for generated native MCP server names and namespaces. */
const NATIVE_MCP_PREFIX = "mcp__";

/** Tool metadata required to identify usable catalog entries and namespace witnesses. */
export interface ToolCatalogEntry {
	/** Registered tool name. */
	readonly name: string;
	/** Optional in catalogs that do not track visibility. */
	readonly exposure?: string;
	/** Registered namespace, when supplied. */
	readonly namespace?: {
		/** Namespace identity reported by the tool catalog. */
		readonly name: string;
	};
}

/** Removes registrations that cannot be used, preserving the original entries. */
export function filterAvailableToolInfos<T extends ToolCatalogEntry>(
	tools: readonly T[],
): T[] {
	return tools.filter((tool) => tool.exposure !== "hidden");
}

/** Distinguishes strict resolution failures from patterns that can still arrive via native MCP. */
export type ToolPolicyClassification =
	| { kind: "matched"; tools: readonly string[] }
	| { kind: "invalid"; issue: string }
	| { kind: "unmatched"; issue: string }
	| { kind: "needs_native_mcp"; patterns: readonly string[] };

/** Resolves patterns strictly, preserving the first failure and legacy result shape. */
export function resolveToolPolicy(
	patterns: readonly string[],
	availableTools: readonly string[],
): { readonly tools: readonly string[] } | { readonly issue: string } {
	const result = evaluateToolPatterns(patterns, availableTools);
	return result.kind === "matched"
		? { tools: result.tools }
		: { issue: result.issue };
}

/** Resolves usable tools or identifies native MCP patterns that need readiness checks. */
export function classifyToolPolicy(
	patterns: readonly string[],
	availableTools: readonly string[],
): ToolPolicyClassification {
	return evaluateToolPatterns(
		patterns,
		availableTools,
		canPatternMatchNativeMcp,
	);
}

/** Evaluates each pattern once, collecting matches in first-seen order and stopping on definite failures. */
function evaluateToolPatterns(
	patterns: readonly string[],
	availableTools: readonly string[],
): Exclude<ToolPolicyClassification, { kind: "needs_native_mcp" }>;
function evaluateToolPatterns(
	patterns: readonly string[],
	availableTools: readonly string[],
	canWaitForPattern: (pattern: string) => boolean,
): ToolPolicyClassification;
function evaluateToolPatterns(
	patterns: readonly string[],
	availableTools: readonly string[],
	canWaitForPattern?: (pattern: string) => boolean,
): ToolPolicyClassification {
	const resolved = new Set<string>();
	const pending = new Set<string>();

	for (const pattern of patterns) {
		if (isFullWildcard(pattern)) {
			return { kind: "invalid", issue: FULL_WILDCARD_TOOL_POLICY_ISSUE };
		}

		const matches = availableTools.filter(createPatternMatcher(pattern));
		if (matches.length === 0) {
			if (!canWaitForPattern?.(pattern)) {
				return {
					kind: "unmatched",
					issue: `tool pattern ${pattern} did not match any available tool`,
				};
			}
			pending.add(pattern);
		}
		for (const tool of matches) {
			resolved.add(tool);
		}
	}

	return pending.size > 0
		? { kind: "needs_native_mcp", patterns: [...pending] }
		: { kind: "matched", tools: [...resolved] };
}

/** Creates an exact-name or anchored, escaped glob matcher for one pattern. */
function createPatternMatcher(pattern: string): (toolName: string) => boolean {
	if (!pattern.includes("*")) {
		return (toolName) => toolName === pattern;
	}
	const expression = new RegExp(
		`^${pattern.split("*").map(escapeRegexSegment).join(".*")}$`,
	);
	return (toolName) => expression.test(toolName);
}

/** Escapes one non-wildcard pattern segment for regular-expression matching. */
function escapeRegexSegment(segment: string): string {
	return segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Returns true when a wildcard pattern has no literal tool-name constraint. */
export function isFullWildcard(pattern: string): boolean {
	return pattern.includes("*") && pattern.replaceAll("*", "").length === 0;
}

/** Tests a single name against the permitted exact names and constrained globs. */
export function matchesAnyToolPattern(
	toolName: string,
	patterns: readonly string[],
): boolean {
	return patterns.some(
		(pattern) =>
			!isFullWildcard(pattern) && createPatternMatcher(pattern)(toolName),
	);
}

/** Identifies names in Pi's native server-tool and namespace prefix. */
export function isNativeMcpServerToolName(name: string): boolean {
	return name.startsWith(NATIVE_MCP_PREFIX);
}

/** Identifies the built-in MCP tools that operate on global resources. */
export function isNativeMcpResourceToolName(name: string): boolean {
	return NATIVE_MCP_RESOURCE_TOOLS.some((tool) => tool === name);
}

/** Identifies native MCP tools, not the independent discovery gateways. */
export function isNativeMcpToolName(name: string): boolean {
	return isNativeMcpServerToolName(name) || isNativeMcpResourceToolName(name);
}

/** Checks if a pattern could be satisfied by one of Pi's native resource tools. */
export function canPatternMatchNativeMcpResource(pattern: string): boolean {
	return (
		!isFullWildcard(pattern) &&
		NATIVE_MCP_RESOURCE_TOOLS.some(createPatternMatcher(pattern))
	);
}

/** Checks whether a pattern's literal prefix permits a native server tool. */
export function canPatternMatchNativeMcpServer(pattern: string): boolean {
	if (isFullWildcard(pattern)) {
		return false;
	}
	const firstStar = pattern.indexOf("*");
	if (firstStar === -1) {
		return isNativeMcpServerToolName(pattern);
	}
	const prefix = pattern.slice(0, firstStar);
	return (
		isNativeMcpServerToolName(prefix) || NATIVE_MCP_PREFIX.startsWith(prefix)
	);
}

/** Identifies patterns that may need to wait for native tools to appear. */
export function canPatternMatchNativeMcp(pattern: string): boolean {
	return (
		canPatternMatchNativeMcpServer(pattern) ||
		canPatternMatchNativeMcpResource(pattern)
	);
}

/** Correlates unresolved patterns with pending namespace signals, not authorization. */
export function canPatternMatchPendingNamespace(
	pattern: string,
	namespace: string,
): boolean {
	if (!isNativeMcpServerToolName(namespace) || isFullWildcard(pattern)) {
		return false;
	}
	const nsPrefix = `${namespace}__`;
	const firstStar = pattern.indexOf("*");
	if (firstStar === -1) {
		return pattern.startsWith(nsPrefix);
	}
	const head = pattern.slice(0, firstStar);
	return head.length >= nsPrefix.length
		? head.startsWith(nsPrefix)
		: nsPrefix.startsWith(head);
}

/** Adds agent identity and available file provenance to a tool-policy diagnostic. */
export function formatAgentToolPolicyIssue(
	agentId: string,
	filePath: string | undefined,
	issue: string,
): string {
	const provenance = filePath ? ` (${filePath})` : "";
	return `agent ${agentId}${provenance}: ${issue}`;
}
