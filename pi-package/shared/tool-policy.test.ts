import { expect, test } from "bun:test";
import {
	canPatternMatchNativeMcp,
	canPatternMatchNativeMcpResource,
	canPatternMatchNativeMcpServer,
	canPatternMatchPendingNamespace,
	classifyToolPolicy,
	filterAvailableToolInfos,
	formatAgentToolPolicyIssue,
	isNativeMcpToolName,
	matchesAnyToolPattern,
	resolveToolPolicy,
} from "./tool-policy";

// Hidden tools are unusable, and callers keep metadata on surviving entries.
test("projects the usable catalog without losing entry identity", () => {
	// Arrange
	const tools = [
		{ name: "read", id: 1 },
		{ name: "mcp__docs__old", exposure: "hidden", id: 2 },
		{ name: "mcp__docs__search", exposure: "deferred", id: 3 },
	] as const;

	// Act
	const usable = filterAvailableToolInfos(tools);

	// Assert
	expect(usable).toEqual([tools[0], tools[2]]);
	expect(usable[1]).toBe(tools[2]);
});

// A definite miss stops waiting, even if an earlier miss could appear later.
test("reports the first definite miss rather than waiting on native MCP", () => {
	expect(
		classifyToolPolicy(["mcp__docs__*", "reed", "editt"], ["read"]),
	).toEqual({
		kind: "unmatched",
		issue: "tool pattern reed did not match any available tool",
	});
	expect(resolveToolPolicy(["mcp__docs__*", "reed"], ["read"])).toEqual({
		issue: "tool pattern mcp__docs__* did not match any available tool",
	});
});

// Exact and anchored glob matching preserve first-match order and treat literals literally.
test("shares escaped matching with strict resolution", () => {
	// Arrange
	const patterns = ["mcp__*__search", "read[1]*", "mcp__docs__search"];
	const available = [
		"other_mcp__docs__search",
		"read1",
		"mcp__docs__search",
		"read[1]",
		"mcp__team__search",
	];

	// Act
	const classified = classifyToolPolicy(patterns, available);
	const resolved = resolveToolPolicy(patterns, available);

	// Assert
	const tools = ["mcp__docs__search", "mcp__team__search", "read[1]"];
	expect(classified).toEqual({ kind: "matched", tools });
	expect(resolved).toEqual({ tools });
	expect(matchesAnyToolPattern("read[1]", patterns)).toBe(true);
	expect(matchesAnyToolPattern("read1", patterns)).toBe(false);
});

// Empty allowlists permit nothing, while every star-only token is invalid.
test("distinguishes empty, invalid, and unresolved native policies", () => {
	expect(classifyToolPolicy([], ["read"])).toEqual({
		kind: "matched",
		tools: [],
	});
	expect(classifyToolPolicy(["mcp__docs__*", "**"], [])).toEqual({
		kind: "invalid",
		issue: "full wildcard * is not allowed",
	});
	expect(matchesAnyToolPattern("read", ["**"])).toBe(false);
	expect(
		classifyToolPolicy(["read", "mcp__docs__*", "list_mcp_resourc*"], ["read"]),
	).toEqual({
		kind: "needs_native_mcp",
		patterns: ["mcp__docs__*", "list_mcp_resourc*"],
	});
});

// Candidate checks distinguish resource tools, server tools, and discovery gateways.
test("classifies native MCP names and possible glob matches", () => {
	expect(isNativeMcpToolName("codemode")).toBe(false);
	expect(isNativeMcpToolName("read_mcp_resource")).toBe(true);
	expect(isNativeMcpToolName("mcp__docs__search")).toBe(true);
	expect(canPatternMatchNativeMcpResource("*_mcp_resource*")).toBe(true);
	expect(canPatternMatchNativeMcpServer("mc*__search")).toBe(true);
	expect(canPatternMatchNativeMcpServer("mc__docs")).toBe(false);
	expect(canPatternMatchNativeMcpServer("mcp__docs__search")).toBe(true);
	expect(canPatternMatchNativeMcp("**")).toBe(false);
	expect(canPatternMatchNativeMcp("list_files")).toBe(false);
});

// Namespace correlation only accelerates plausible native settlements.
test("checks pending namespace prefixes without authorizing discovery", () => {
	expect(
		canPatternMatchPendingNamespace("mcp__team__search", "mcp__team"),
	).toBe(true);
	expect(
		canPatternMatchPendingNamespace("mcp__team__search", "mcp__team__docs"),
	).toBe(false);
	expect(
		canPatternMatchPendingNamespace("mcp__team__docs__*", "mcp__team__docs"),
	).toBe(true);
	expect(canPatternMatchPendingNamespace("mcp__team*", "mcp__team__docs")).toBe(
		true,
	);
	expect(canPatternMatchPendingNamespace("*search", "mcp__docs")).toBe(true);
	expect(canPatternMatchPendingNamespace("*search", "wrapper")).toBe(false);
	expect(canPatternMatchPendingNamespace("*", "mcp__docs")).toBe(false);
});

// Synthetic definitions keep the diagnostic but have no path to display.
test("formats issues with identity and optional file provenance", () => {
	expect(
		formatAgentToolPolicyIssue("docs", "/agents/docs.md", "unknown tool"),
	).toBe("agent docs (/agents/docs.md): unknown tool");
	expect(formatAgentToolPolicyIssue("docs", undefined, "unknown tool")).toBe(
		"agent docs: unknown tool",
	);
	expect(formatAgentToolPolicyIssue("docs", "", "unknown tool")).toBe(
		"agent docs: unknown tool",
	);
});
