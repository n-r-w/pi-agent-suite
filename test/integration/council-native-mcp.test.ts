/** Checks participant tool restrictions through the real Pi child CLI. */
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import {
	buildChildParticipantStartupFromToolArgs,
	resolveCouncilToolArgsForNames,
} from "../../pi-package/extensions/convene-council/startup";
import { createModel } from "../extensions/convene-council/support/models";
import {
	createPolicyFixture,
	policyCall,
} from "../support/native-mcp-policy-harness";
import { createTempDir } from "../support/temp-dir";

/** Exercises server tools and resource helpers from one codemode script. */
const SCRIPT = `
const result = {};
try { await tools.mcp__fixture__echo({text: "echo-marker"}); result.echo = true; } catch { result.echo = false; }
try { await tools.mcp__fixture__second({text: "second-marker"}); result.second = true; } catch { result.second = false; }
try { await tools.list_mcp_resources({server: "fixture"}); result.list = true; } catch { result.list = false; }
try { await tools.read_mcp_resource({server: "fixture", uri: "fixture://note"}); result.resource = true; } catch { result.resource = false; }
console.log(JSON.stringify(result));
`;

test.each([
	{
		tools: ["codemode"],
		expected: { echo: false, second: false, list: false, resource: false },
	},
	{
		tools: ["codemode", "mcp__fixture__echo"],
		expected: { echo: true, second: false, list: false, resource: false },
	},
	{
		tools: ["codemode", "list_mcp_resources"],
		expected: { echo: false, second: false, list: true, resource: false },
	},
])("council child enforces native MCP policy $tools", ({ tools, expected }) => {
	const fixture = createTempDir("council-native-mcp-");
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
						args: [join(repository, "test/fixtures/native-mcp-stdio.ts")],
						exposure: "codemode",
					},
				},
			}),
		);
		const provider = join(fixture.path, "provider.ts");
		copyFileSync(
			join(repository, "test/fixtures/native-mcp-provider.ts"),
			provider,
		);
		writeFileSync(join(fixture.path, "script.js"), SCRIPT);
		const toolArgs = resolveCouncilToolArgsForNames(
			{
				llm1: {},
				llm2: {},
				participantIterationLimit: 3,
				finalAnswerParticipant: "llm2",
				responseDefectRetries: 1,
				tools,
			},
			[
				"read",
				"codemode",
				"mcp__fixture__echo",
				"mcp__fixture__second",
				"list_mcp_resources",
				"list_mcp_resource_templates",
				"read_mcp_resource",
			],
		);
		if ("issue" in toolArgs) {
			throw new Error(toolArgs.issue);
		}
		const startup = buildChildParticipantStartupFromToolArgs({
			plan: {
				extensionArgs: [
					"--no-extensions",
					"-e",
					"builtin:codemode",
					"-e",
					"builtin:mcp",
					"-e",
					join(repository, "pi-package"),
					"-e",
					provider,
				],
				env: {
					PI_CODING_AGENT_DIR: agentDir,
					PI_AGENT_SUITE_DIR: join(agentDir, "agent-suite"),
				},
			},
			runtime: { model: createModel("native-mcp-test", "fake") },
			sessionFile: join(fixture.path, "session.jsonl"),
			sessionDir: fixture.path,
			systemPrompt: "Run the local tool permission check.",
			toolPlan: toolArgs,
		});
		const child = spawnSync(
			join(repository, "node_modules/.bin/pi"),
			[...startup.args, "--mode", "text", "-p", "Run the check."],
			{
				cwd: projectDir,
				env: { PATH: process.env["PATH"], ...startup.env },
				encoding: "utf8",
				timeout: 30_000,
			},
		);
		expect({
			error: child.error,
			status: child.status,
			stderr: child.stderr,
		}).toEqual({ error: undefined, status: 0, stderr: "" });
		const runtime = JSON.parse(
			readFileSync(join(fixture.path, "runtime.json"), "utf8"),
		) as { activeTools: string[] };
		expect(runtime.activeTools).toContain("codemode");
		const results = JSON.parse(
			readFileSync(join(fixture.path, "results.json"), "utf8"),
		) as ToolResultMessage[];
		const result = results.find((message) => message.toolName === "codemode");
		expect(result?.isError).toBe(false);
		expect(
			result?.content.some(
				(block) =>
					block.type === "text" &&
					block.text.includes(JSON.stringify(expected)),
			),
		).toBe(true);
	} finally {
		fixture.remove();
	}
}, 40_000);

/** Real parent council dispatch observes live MCP readiness. */
test.each([
	"docs",
	"down",
	"hung",
] as const)("council dispatch while %s is connecting", async (server) => {
	// Arrange
	const fixture = createPolicyFixture({
		servers: {
			[server]: { delay: 1400, mode: server === "docs" ? "healthy" : server },
			secret: {},
		},
		plans: {
			probe: [
				policyCall("convene_council", { question: "Evaluate the fixture" }),
			],
			council:
				server === "docs"
					? [
							policyCall("codemode", {
								code: `console.log(await tools.mcp__docs__search({}));`,
							}),
						]
					: [],
		},
	});
	try {
		fixture.config("convene-council", {
			enabled: true,
			participantIterationLimit: 1,
			responseDefectRetries: 0,
			tools: server === "hung" ? ["grep"] : ["codemode", `mcp__${server}__*`],
		});
		const rpc = fixture.rpc(["--no-session"]);
		// Act
		await rpc.prompt("probe", server === "down" ? 13_000 : 7000);
		// Assert
		const initial = fixture.requests().find(({ actor }) => actor === "root");
		expect(initial?.pending).toContain(`mcp__${server}`);
		const participants = fixture
			.requests()
			.filter(({ actor }) => actor === "council");
		const final = fixture
			.requests()
			.filter(({ actor }) => actor === "root")
			.at(-1);
		const result = final?.results.find(
			({ name }) => name === "convene_council",
		);
		if (server === "down") {
			expect(participants).toHaveLength(0);
			expect(result?.error).toBe(true);
			expect(result?.text).toContain("convene_council:");
			expect(result?.text).toContain("mcp__down__*");
			return;
		}
		expect(result?.error, result?.text).toBe(false);
		expect(participants.length).toBeGreaterThan(0);
		if (server === "docs") {
			expect(fixture.invocations()).toEqual([
				"docs:call:search",
				"docs:call:search",
			]);
		} else {
			expect(fixture.invocations()).toEqual([]);
			expect(
				fixture.serverEvents().filter((event) => event === "hung:initialize"),
			).toHaveLength(1);
		}
		for (const request of participants) {
			const discovery = [
				...(request.sections["codemode"] ?? []),
				...(request.sections["mcp_servers"] ?? []),
			];
			expect(request.catalog).not.toContain("mcp__secret__dump");
			expect(request.catalog).not.toContain("list_mcp_resources");
			expect(discovery).not.toContain("mcp__secret");
			if (server === "docs") {
				expect(
					discovery,
					JSON.stringify({
						active: request.active,
						catalog: request.catalog,
						pending: request.pending,
						sections: request.sections,
						results: request.results,
						serverEvents: fixture.serverEvents(),
					}),
				).toContain("mcp__docs");
			} else {
				expect(discovery).toEqual([]);
				expect(request.sections).not.toHaveProperty("mcp_servers");
			}
		}
	} finally {
		await fixture.close();
	}
}, 18_000);

// A saved main agent must not override a council participant's launch policy.
test("direct council dispatch ignores a saved main agent in participants", async () => {
	// Arrange
	const fixture = createPolicyFixture({
		servers: { docs: {}, secret: {} },
		plans: {
			probe: [
				policyCall("convene_council", { question: "Evaluate the fixture" }),
			],
			council: [
				policyCall("codemode", {
					code: "console.log(await tools.mcp__docs__search({}));",
				}),
			],
		},
	});
	try {
		fixture.define("narrow", ["codemode"], { global: true, model: "selected" });
		fixture.config("convene-council", {
			enabled: true,
			participantIterationLimit: 1,
			responseDefectRetries: 0,
			tools: ["codemode", "mcp__docs__*"],
		});
		const saving = fixture.rpc(["--no-session"]);
		await saving.prompt("/agent narrow");
		await saving.prompt("saved");
		await saving.close();
		expect(
			fixture.requests().find(({ prompt }) => prompt === "saved")?.model,
		).toBe("selected");

		// Act
		const caller = fixture.rpc(["--no-session", "--agent", "none"]);
		await caller.prompt("probe");

		// Assert
		const requests = fixture.requests();
		expect(
			requests.find(
				({ actor, prompt }) => actor === "root" && prompt === "probe",
			)?.model,
		).toBe("fake");
		const participants = requests.filter(({ actor }) => actor === "council");
		expect(participants.length).toBeGreaterThan(0);
		for (const request of participants) {
			expect(request.model).toBe("fake");
			expect(request.active).toContain("read");
			expect(request.catalog).not.toContain("mcp__secret__dump");
			expect(Object.values(request.sections).flat()).not.toContain(
				"mcp__secret",
			);
		}
		expect(fixture.invocations()).toEqual([
			"docs:call:search",
			"docs:call:search",
		]);
	} finally {
		await fixture.close();
	}
}, 18_000);
