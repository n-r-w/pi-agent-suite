import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { waitForNativeMcpReadiness } from "../../shared/native-mcp-readiness";
import {
	classifyToolPolicy,
	filterAvailableToolInfos,
	resolveToolPolicy,
	type ToolPolicyClassification,
} from "../../shared/tool-policy";

/** A final strict policy result, or cancellation before it could be applied. */
export type DiscoveredToolPolicy =
	| { readonly tools: readonly string[] }
	| { readonly issue: string }
	| { readonly cancelled: true };

/** Classifies against Pi's usable catalog without starting a readiness timer. */
export function classifyCurrentToolPolicy(
	pi: ExtensionAPI,
	patterns: readonly string[],
): ToolPolicyClassification {
	return classifyToolPolicy(patterns, availableNames(pi));
}

/** Observes MCP readiness after session start, then takes a final usable catalog snapshot. */
export async function discoverToolPolicy(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	patterns: readonly string[],
	signal: AbortSignal,
): Promise<DiscoveredToolPolicy> {
	const readiness = await waitForNativeMcpReadiness(pi, ctx, patterns, {
		signal,
	});
	if (signal.aborted || readiness.status === "aborted") {
		return { cancelled: true };
	}
	if (readiness.status === "timed_out") {
		return { issue: readiness.issue };
	}

	const names = availableNames(pi);
	const result = classifyToolPolicy(patterns, names);
	if (result.kind === "matched") {
		return { tools: result.tools };
	}
	// The readiness helper can settle without waiting when built-in MCP is unavailable.
	return result.kind === "needs_native_mcp"
		? resolveToolPolicy(result.patterns, names)
		: { issue: result.issue };
}

/** Hidden Pi registrations do not satisfy tool policy. */
function availableNames(pi: ExtensionAPI): string[] {
	return filterAvailableToolInfos(pi.getAllTools()).map((tool) => tool.name);
}
