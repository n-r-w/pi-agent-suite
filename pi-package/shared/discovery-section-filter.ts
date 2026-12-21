import { isNativeMcpServerToolName, isNativeMcpToolName } from "./tool-policy";

/** Read-only policy for the tool and namespace identities that discovery describes. */
export interface DiscoverySectionPolicy {
	/** Whether the current policy allows this tool. */
	readonly isToolAllowed: (name: string) => boolean;
	/** Whether the registered catalog has a usable, allowed witness for this namespace. */
	readonly isNamespaceVisible: (namespace: string) => boolean;
}

/** Pi 1.10.0's server bullets, excluding the overflow line. */
const SERVER_BULLET =
	/^- (mcp__[A-Za-z0-9_]+) \((codemode|tool_search)\)(?:: .*)?$/;
/** Pi's codemode declaration heading, with the original name if it was normalized. */
const TOOL_HEADING = /^### `([^`]+)`(?: \(`([^`]+)`\))?$/;
/** Prefix of a top-level namespace line (with optional description or connecting note). */
const NAMESPACE_BULLET = /^- ([^\s:]+)/;
/** Separates the ungrouped tools from the namespace list in Pi's formatter. */
const NAMESPACE_HEADER = "Namespaces of tools scripts can call;";
/** Pi's compact summary of ungrouped tools shown without declarations. */
const TOOL_SUMMARY = "Tools scripts can call: ";

/** Keeps witnessed MCP servers and rebuilds the explanation for their remaining exposure modes. */
export function filterMcpServersSection(
	rawWrappedSection: string,
	policy: DiscoverySectionPolicy,
): string | undefined {
	const kept: string[] = [];
	const modes = new Set<string>();
	for (const line of unwrap(rawWrappedSection, "mcp_servers")) {
		const match = SERVER_BULLET.exec(line);
		const namespace = match?.[1];
		const mode = match?.[2];
		if (namespace && mode && policy.isNamespaceVisible(namespace)) {
			kept.push(line);
			modes.add(mode);
		}
	}
	if (kept.length === 0) {
		return undefined;
	}
	let intro = "MCP servers whose tools are not declared to you.";
	if (modes.has("codemode")) {
		intro += " Call the tools of `codemode` servers from codemode scripts.";
	}
	if (modes.has("tool_search")) {
		intro += " Load the tools of `tool_search` servers with `tool_search`.";
	}
	return wrap("mcp_servers", [intro, ...kept]);
}

/** One top-level line or one complete declaration, including its multiline sample. */
type CodemodeBlock =
	| { readonly kind: "line"; readonly text: string }
	| {
			readonly kind: "tool";
			readonly name: string;
			readonly lines: readonly string[];
	  };

/** Keeps allowed native declarations and witnessed namespaces alongside unrelated codemode tools. */
export function filterCodemodeSection(
	rawWrappedSection: string,
	policy: DiscoverySectionPolicy,
): string | undefined {
	const blocks = readCodemodeBlocks(unwrap(rawWrappedSection, "codemode"));
	const split = blocks.findIndex(
		(block) => block.kind === "line" && block.text.startsWith(NAMESPACE_HEADER),
	);
	const ungrouped = filterUngrouped(
		split === -1 ? blocks : blocks.slice(0, split),
		policy,
	);
	const heading = blocks[split];
	if (heading?.kind === "line") {
		const namespaces = filterNamespaces(blocks.slice(split + 1), policy);
		if (namespaces.length > 0) {
			ungrouped.push(heading.text, ...namespaces);
		}
	}
	return ungrouped.length > 0 ? wrap("codemode", ungrouped) : undefined;
}

/** Reads tool samples before interpreting any top-level namespace bullets. */
function readCodemodeBlocks(lines: readonly string[]): CodemodeBlock[] {
	const blocks: CodemodeBlock[] = [];
	let grouped = false;
	for (let index = 0; index < lines.length; ) {
		const line = lines[index] ?? "";
		const heading = TOOL_HEADING.exec(line);
		const id = heading?.[1];
		if (id !== undefined) {
			const end = sampleEnd(lines, index + 1, id, grouped);
			blocks.push({
				kind: "tool",
				name: heading?.[2] ?? id,
				lines: lines.slice(index, end),
			});
			index = end;
		} else {
			grouped ||= line.startsWith(NAMESPACE_HEADER);
			blocks.push({ kind: "line", text: line });
			index += 1;
		}
	}
	return blocks;
}

/** Projects native tool names whether represented by a full declaration or a compact summary. */
function filterUngrouped(
	blocks: readonly CodemodeBlock[],
	policy: DiscoverySectionPolicy,
): string[] {
	const allowed = (name: string) =>
		!isNativeMcpToolName(name) || policy.isToolAllowed(name);
	return blocks.flatMap((block) => {
		if (block.kind === "tool") {
			return allowed(block.name) ? block.lines : [];
		}
		if (!block.text.startsWith(TOOL_SUMMARY)) {
			return [];
		}
		const names = block.text
			.slice(TOOL_SUMMARY.length)
			.split(", ")
			.filter((name) => name && allowed(name));
		return names.length > 0 ? [TOOL_SUMMARY + names.join(", ")] : [];
	});
}

/** Projects witnessed MCP namespaces while preserving non-MCP extension namespaces as-is. */
function filterNamespaces(
	blocks: readonly CodemodeBlock[],
	policy: DiscoverySectionPolicy,
): string[] {
	const lines: string[] = [];
	let mode: "omit" | "filter" | "keep" = "omit";
	for (const block of blocks) {
		if (block.kind === "tool") {
			if (
				mode === "keep" ||
				(mode === "filter" && policy.isToolAllowed(block.name))
			) {
				lines.push(...block.lines);
			}
			continue;
		}
		const namespace = NAMESPACE_BULLET.exec(block.text)?.[1];
		if (namespace !== undefined) {
			mode = namespaceMode(namespace, policy);
		}
		if (
			mode === "keep" ||
			(mode === "filter" && (namespace !== undefined || block.text === ""))
		) {
			lines.push(block.text);
		}
	}
	return lines;
}

/** Chooses filtering only for native namespaces witnessed by the usable catalog. */
function namespaceMode(
	name: string,
	policy: DiscoverySectionPolicy,
): "omit" | "filter" | "keep" {
	if (!isNativeMcpServerToolName(name)) {
		return "keep";
	}
	return policy.isNamespaceVisible(name) ? "filter" : "omit";
}

/** Filters previously embedded native discovery blocks without rewriting surrounding prompt text. */
export function filterEmbeddedDiscoveryBlocks(
	content: string,
	policy: DiscoverySectionPolicy,
): string {
	return content.replace(
		/^(<(mcp_servers|codemode)>\n[\s\S]*?\n<\/\2>)$/gm,
		(block: string, _matched: string, name: string) =>
			(name === "mcp_servers"
				? filterMcpServersSection(block, policy)
				: filterCodemodeSection(block, policy)) ?? "",
	);
}

/** Reads only sections with Pi's exact opening and closing wrapper. */
function unwrap(source: string, name: string): string[] {
	const open = `<${name}>\n`;
	const close = `\n</${name}>`;
	return source.startsWith(open) && source.endsWith(close)
		? source.slice(open.length, -close.length).split("\n")
		: [];
}

/** Serializes a discovery projection as one Pi system section. */
function wrap(name: string, lines: readonly string[]): string {
	return `<${name}>\n${lines.join("\n")}\n</${name}>`;
}

/** Locates Pi's generated declaration footer, falling back to the next block for samples without one. */
function sampleEnd(
	lines: readonly string[],
	start: number,
	id: string,
	grouped: boolean,
): number {
	let boundary: number | undefined;
	for (let index = start; index < lines.length; index += 1) {
		const line = lines[index] ?? "";
		if (
			line.startsWith(`declare const tools: { ${id}(`) &&
			lines[index - 1] === "```ts"
		) {
			// A generated signature can span multiple lines. Ignore fallback boundaries inside its sample.
			const fenceEnd = lines.indexOf("```", index + 1);
			return fenceEnd === -1 ? lines.length : fenceEnd + 1;
		}
		if (
			boundary === undefined &&
			(TOOL_HEADING.test(line) ||
				line.startsWith(NAMESPACE_HEADER) ||
				line.startsWith(TOOL_SUMMARY) ||
				(grouped && lines[index - 1] === "" && NAMESPACE_BULLET.test(line)))
		) {
			boundary = index;
		}
	}
	return boundary ?? lines.length;
}
