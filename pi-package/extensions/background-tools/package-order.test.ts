import { describe, expect, test } from "bun:test";
import packageJson from "../../package.json" with { type: "json" };

const SYSTEM_PROMPT_EXTENSION = "./extensions/system-prompt/index.ts";
const MCP_WRAPPER_EXTENSION = "./extensions/mcp-wrapper/index.ts";
const BACKGROUND_TOOLS_EXTENSION = "./extensions/background-tools/index.ts";
const ENABLE_TOOLS_EXTENSION = "./extensions/enable-tools/index.ts";
const MAIN_AGENT_SELECTION_EXTENSION =
	"./extensions/main-agent-selection/index.ts";

describe("background-tools package order", () => {
	test("registers once before mcp-wrapper, enable-tools, and main-agent-selection", () => {
		const extensions = packageJson.pi.extensions;
		const occurrences = extensions.filter(
			(entry) => entry === BACKGROUND_TOOLS_EXTENSION,
		);
		expect(occurrences).toHaveLength(1);

		const bgIndex = extensions.indexOf(BACKGROUND_TOOLS_EXTENSION);
		expect(extensions.indexOf(SYSTEM_PROMPT_EXTENSION)).toBeLessThan(bgIndex);
		expect(bgIndex).toBeLessThan(extensions.indexOf(MCP_WRAPPER_EXTENSION));
		expect(bgIndex).toBeLessThan(extensions.indexOf(ENABLE_TOOLS_EXTENSION));
		expect(bgIndex).toBeLessThan(
			extensions.indexOf(MAIN_AGENT_SELECTION_EXTENSION),
		);
	});
});
