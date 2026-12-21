import {
	canPatternMatchNativeMcp,
	FULL_WILDCARD_TOOL_POLICY_ISSUE,
	isFullWildcard,
	isNativeMcpServerToolName,
	isNativeMcpToolName,
	matchesAnyToolPattern,
	NATIVE_MCP_GATEWAY_TOOLS,
	NATIVE_MCP_RESOURCE_TOOLS,
} from "./tool-policy";

/** An encoded child launch or the validation issue that must stop it before spawn. */
type ChildNativeMcpCliResult =
	| {
			readonly ok: true;
			readonly args: readonly string[];
			readonly nativeMcpDisabled: boolean;
	  }
	| { readonly ok: false; readonly issue: string };

/** Finds the first token that cannot survive Pi's CLI parsing losslessly. */
export function checkCliEncodablePatterns(
	patterns: readonly string[],
): string | undefined {
	for (const pattern of patterns) {
		if (isFullWildcard(pattern)) {
			return FULL_WILDCARD_TOOL_POLICY_ISSUE;
		}
		if (
			pattern.length === 0 ||
			pattern.includes(",") ||
			pattern.trim() !== pattern ||
			pattern.startsWith("+") ||
			pattern.startsWith("-")
		) {
			return `tool pattern ${pattern} cannot be combined with native MCP child catalog isolation`;
		}
	}
	return undefined;
}

/** Encodes raw worker patterns while leaving open policies and local-only tool loading unchanged. */
export function buildWorkerNativeMcpCliArgs(
	toolPatterns: readonly string[] | undefined,
): ChildNativeMcpCliResult {
	if (toolPatterns === undefined) {
		return { ok: true, args: [], nativeMcpDisabled: false };
	}
	if (toolPatterns.some(isFullWildcard)) {
		return { ok: false, issue: FULL_WILDCARD_TOOL_POLICY_ISSUE };
	}

	const allows = (tool: string) => matchesAnyToolPattern(tool, toolPatterns);
	if (!toolPatterns.some(canPatternMatchNativeMcp)) {
		return buildCliArgs(
			true,
			undefined,
			NATIVE_MCP_GATEWAY_TOOLS.filter((tool) => !allows(tool)),
		);
	}
	const issue = checkCliEncodablePatterns(toolPatterns);
	if (issue !== undefined) {
		return { ok: false, issue };
	}

	// Pi filters the native catalog only when the allowlist contains a literal MCP prefix.
	// This exact sentinel is not a generated tool name.
	const entries = toolPatterns.some(isNativeMcpServerToolName)
		? toolPatterns
		: [...toolPatterns, "mcp__"];
	const omitted = [
		...NATIVE_MCP_RESOURCE_TOOLS,
		...NATIVE_MCP_GATEWAY_TOOLS,
	].filter((tool) => !allows(tool));
	return buildCliArgs(false, entries, omitted);
}

/** Encodes a council's exact tool ceiling after parent-side validation. */
export function buildCouncilNativeMcpCliArgs(
	exactAllowedTools: readonly string[],
): ChildNativeMcpCliResult {
	const issue = checkCliEncodablePatterns(exactAllowedTools);
	if (issue !== undefined) {
		return { ok: false, issue };
	}

	const omittedGateways = NATIVE_MCP_GATEWAY_TOOLS.filter(
		(tool) => !exactAllowedTools.includes(tool),
	);
	if (!exactAllowedTools.some(isNativeMcpToolName)) {
		return buildCliArgs(true, exactAllowedTools, omittedGateways);
	}

	const omittedResources = NATIVE_MCP_RESOURCE_TOOLS.filter(
		(tool) => !exactAllowedTools.includes(tool),
	);
	// Resource-only allowlists otherwise keep every server tool registered in Pi.
	const omittedServerTools = exactAllowedTools.some(isNativeMcpServerToolName)
		? []
		: ["mcp__*"];
	return buildCliArgs(false, exactAllowedTools, [
		...omittedServerTools,
		...omittedResources,
		...omittedGateways,
	]);
}

/** Constructs Pi's arguments without emitting an empty exclusion flag. */
function buildCliArgs(
	nativeMcpDisabled: boolean,
	allowed: readonly string[] | undefined,
	excluded: readonly string[],
): ChildNativeMcpCliResult {
	const args = nativeMcpDisabled ? ["--no-mcp"] : [];
	if (allowed !== undefined) {
		args.push("--tools", allowed.join(","));
	}
	if (excluded.length > 0) {
		args.push("--exclude-tools", excluded.join(","));
	}
	return { ok: true, args, nativeMcpDisabled };
}
