import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createTempDir } from "../support/temp-dir";

interface DiscoveryDump {
	readonly presentedSections: readonly string[];
	readonly activeTools: readonly string[];
	readonly systemPrompt: string;
}

/** Captures final section identities and active tools before model access. */
function writeDebugExtension(path: string): void {
	writeFileSync(
		path,
		[
			'import { writeFileSync } from "node:fs";',
			'import { getCurrentSystemMessage } from "@earendil-works/pi-ai";',
			"export default function inspectDiscovery(pi) {",
			'  pi.registerProvider("discovery-probe", {',
			'    name: "Discovery probe", api: "openai-completions",',
			'    baseUrl: "http://127.0.0.1:1/v1", apiKey: "fixture",',
			'    models: [{ id: "fake", name: "Fake", reasoning: false, input: ["text"],',
			"      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },",
			"      contextWindow: 128000, maxTokens: 4096 }],",
			"  });",
			"  pi.registerTool({",
			'    name: "fixture_lookup", label: "Fixture lookup",',
			'    description: "Fixture tool for codemode discovery", exposure: "codemode",',
			'    parameters: { type: "object", properties: {} },',
			'    execute: async () => ({ content: [{ type: "text", text: "ok" }] }),',
			"  });",
			"  let systemPrompt = '';",
			'  pi.on("resources_discover", async () => {',
			// Settle the fixture before Pi chooses which discovery section should list it.
			"    await Promise.allSettled(pi.getPendingNamespaces().map(({ ready }) => ready));",
			"  });",
			'  pi.on("before_agent_start", (event) => {',
			"    systemPrompt = event.systemPrompt;",
			"  });",
			'  pi.on("context_with_system", (event) => {',
			"    const current = getCurrentSystemMessage(event.messages);",
			"    writeFileSync(process.env.PI_DISCOVERY_DUMP_FILE, JSON.stringify({",
			"      presentedSections: Object.keys(current?.sections ?? {}),",
			"      activeTools: pi.getActiveTools(),",
			"      systemPrompt,",
			"    }));",
			"    process.exit(23);",
			"  });",
			"}",
		].join("\n"),
	);
}

test.each([
	"main",
	"child",
])("Pi preserves discovery section identities in the %s request", (mode) => {
	// Arrange: load the same Pi discovery sources in an unrestricted main and restricted child.
	const fixture = createTempDir("pi-discovery-");
	const repository = resolve(import.meta.dir, "../..");
	try {
		const agentDir = join(fixture.path, "agent");
		const projectDir = join(fixture.path, "project");
		mkdirSync(agentDir);
		mkdirSync(projectDir);
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ packages: [], checkForUpdates: false }),
		);
		writeFileSync(
			join(agentDir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					fixture: {
						command: process.execPath,
						args: ["-e", "process.exit(1)"],
						exposure: "codemode",
					},
				},
			}),
		);
		const debugExtension = join(fixture.path, "debug.ts");
		const dumpFile = join(fixture.path, "dump.json");
		writeDebugExtension(debugExtension);
		const env = {
			PATH: Bun.env["PATH"],
			HOME: fixture.path,
			USERPROFILE: fixture.path,
			PI_SKIP_VERSION_CHECK: "1",
			PI_CODING_AGENT_DIR: agentDir,
			PI_AGENT_SUITE_DIR: join(agentDir, "agent-suite"),
			PI_DISCOVERY_DUMP_FILE: dumpFile,
			...(mode === "child"
				? {
						PI_AGENT_SUITE_CHILD_AGENT_PROCESS: "1",
						PI_SUBAGENT_TOOL_PATTERNS: JSON.stringify(["codemode"]),
					}
				: {}),
		};
		// Act: capture the outgoing request before model access.
		const result = spawnSync(
			join(repository, "node_modules/.bin/pi"),
			[
				"--no-session",
				"--no-extensions",
				"--tools",
				"+codemode",
				"--model",
				"discovery-probe/fake",
				"-p",
				"-e",
				"builtin:codemode",
				"-e",
				"builtin:mcp",
				"-e",
				join(repository, "pi-package"),
				"-e",
				debugExtension,
				"inspect discovery",
			],
			{ cwd: projectDir, encoding: "utf8", env, timeout: 30_000 },
		);
		// Assert: keep Pi discovery in main, but omit native MCP discovery in the child.
		expect(result.error).toBeUndefined();
		expect(result.status).toBe(23);
		const dump = JSON.parse(readFileSync(dumpFile, "utf8")) as DiscoveryDump;
		expect(dump.activeTools).toContain("codemode");
		expect(dump.presentedSections).toContain("codemode");
		expect(dump.presentedSections).toContain("agent_suite");
		if (mode === "child") {
			expect(dump.presentedSections).not.toContain("mcp_servers");
			expect(dump.activeTools).toEqual(["codemode"]);
		} else {
			expect(dump.presentedSections).toContain("mcp_servers");
		}
	} finally {
		fixture.remove();
	}
}, 40_000);
