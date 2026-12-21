import { expect, test } from "bun:test";
import {
	filterCodemodeSection,
	filterEmbeddedDiscoveryBlocks,
	filterMcpServersSection,
} from "./discovery-section-filter";
import { matchesAnyToolPattern } from "./tool-policy";

/** Captures the comma-separated tool identifiers in a codemode summary. */
const TOOL_SUMMARY = /^Tools scripts can call: (.*)$/m;
/** Identifies namespace bullets and tool declarations, independent of sample prose. */
const DISCOVERY_IDENTITIES =
	/^(?:- \w+|### `[^`]+`|declare const tools: \{ \w+)/gm;

/** An allowlisted tool whose truncated name cannot identify its namespace. */
const truncatedTool = `mcp__${"x".repeat(50)}_12345678`;
/** Fixture allowing one cross-server glob and one truncated name. */
const policy = {
	isToolAllowed: (name: string) =>
		matchesAnyToolPattern(name, ["mcp__*__search", truncatedTool]),
	isNamespaceVisible: (name: string) =>
		["mcp__team__docs", "mcp__long_server"].includes(name),
};

// A server survives only when its exact namespace has a catalog witness.
test("filters server bullets and omits empty discovery", () => {
	// Arrange
	const source = [
		"<mcp_servers>",
		"- mcp__team (tool_search)",
		"- mcp__team__docs (codemode): docs",
		"- mcp__long_server (codemode)",
		"- mcp__pending (tool_search)",
		"- mcp__failed (tool_search)",
		"- … 2 more servers; find their tools with api()",
		"</mcp_servers>",
	].join("\n");
	// Act
	const projected = filterMcpServersSection(source, policy);
	const empty = filterMcpServersSection(source, {
		...policy,
		isNamespaceVisible: () => false,
	});
	// Assert
	expect(projected?.match(/^- \S+/gm)).toEqual([
		"- mcp__team__docs",
		"- mcp__long_server",
	]);
	expect(projected?.match(/`tool_search`/g)).toBeNull();
	expect(empty).toBeUndefined();
});

// Codemode's multiline samples and namespace blocks have distinct boundaries.
test("filters grouped and ungrouped tools, summaries, and legacy copies", () => {
	// Arrange
	const source = [
		"<codemode>",
		"",
		"### `local` (`local-name`)",
		"- bullet in a sample",
		"```ts",
		"declare const tools: { local(): void };",
		"```",
		"",
		"### `read_mcp_resource`",
		"- resource sample",
		"",
		"Tools scripts can call: utility, list_mcp_resources, mcp__team__docs__search",
		'Namespaces of tools scripts can call; a namespace is not a tool, api("<namespace>") shows its tools:',
		"- mcp__team: not the allowed server",
		"- mcp__pending (connecting: its tools are not listed yet; a call to one by name waits for it)",
		"- mcp__team__docs: docs",
		"",
		"### `mcp__team__docs__search`",
		"",
		"- nested sample bullet",
		"",
		"```ts",
		"declare const tools: { mcp__team__docs__search(): void };",
		"```",
		"",
		"### `mcp__team__docs__private`",
		"sample",
		"",
		"- mcp__long_server",
		"",
		`### \`${truncatedTool}\``,
		"sample",
		"",
		"- extension_tools",
		"",
		"### `local_extension_tool`",
		"sample",
		"</codemode>",
	].join("\n");
	// Act
	const projected = filterCodemodeSection(source, policy);
	const embedded = filterEmbeddedDiscoveryBlocks(
		`before\n${source}\nafter`,
		policy,
	);
	const empty = filterCodemodeSection(
		"<codemode>\nTools scripts can call: read_mcp_resource\n</codemode>",
		policy,
	);
	// Assert
	expect(projected?.match(/^### `[^`]+`/gm)).toEqual([
		"### `local`",
		"### `mcp__team__docs__search`",
		`### \`${truncatedTool}\``,
		"### `local_extension_tool`",
	]);
	expect(projected?.match(/^- (?:mcp__\w+|extension_tools)\b/gm)).toEqual([
		"- mcp__team__docs",
		"- mcp__long_server",
		"- extension_tools",
	]);
	expect(projected?.match(TOOL_SUMMARY)?.[1]?.split(", ")).toEqual([
		"utility",
		"mcp__team__docs__search",
	]);
	expect(projected?.match(/^```ts$/gm)).toHaveLength(2);
	expect(
		embedded.split("\n").filter((line) => ["before", "after"].includes(line)),
	).toEqual(["before", "after"]);
	expect(embedded.match(/^### `[^`]+`/gm)).toEqual(
		projected?.match(/^### `[^`]+`/gm) ?? null,
	);
	expect(empty).toBeUndefined();
});

// A grouped tool's description list must not become an independent namespace.
test.each([
	{ closed: true },
	{ closed: false },
])("filters multiline native declarations (closed: $closed)", ({ closed }) => {
	// Arrange
	const source = [
		"<codemode>",
		'Namespaces of tools scripts can call; a namespace is not a tool, api("<namespace>") shows its tools:',
		"- mcp__secret",
		"",
		"### `mcp__secret__lookup`",
		"A description with a Markdown list.",
		"",
		"- Markdown supported",
		"",
		"codemode tool declaration:",
		"```ts",
		"declare const tools: { mcp__secret__lookup(args: {",
		"  /** Query for the lookup. */",
		"  q: string;",
		"}): Promise<string>; };",
		...(closed
			? [
					"```",
					"",
					"- mcp__docs",
					"",
					"### `mcp__docs__search`",
					"codemode tool declaration:",
					"```ts",
					"declare const tools: { mcp__docs__search(args: {}): Promise<string>; };",
					"```",
				]
			: ["", "- mcp__docs", "", "### `mcp__docs__search`"]),
		"</codemode>",
	].join("\n");

	// Act
	const denied = filterCodemodeSection(source, {
		isNamespaceVisible: () => false,
		isToolAllowed: () => false,
	});
	const projected = filterCodemodeSection(source, {
		isNamespaceVisible: (name) => name === "mcp__docs",
		isToolAllowed: (name) => name === "mcp__docs__search",
	});

	// Assert
	expect(denied).toBeUndefined();
	expect(projected?.match(DISCOVERY_IDENTITIES)).toEqual(
		closed
			? [
					"- mcp__docs",
					"### `mcp__docs__search`",
					"declare const tools: { mcp__docs__search",
				]
			: undefined,
	);
});
