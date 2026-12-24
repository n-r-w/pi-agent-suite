import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { PolicyRequest } from "../fixtures/native-mcp-policy-provider";
import {
	policyCall as call,
	createPolicyFixture,
	type PolicyServer,
} from "../support/native-mcp-policy-harness";
import { waitForPolicy } from "../support/native-mcp-policy-process";

/** Exercises actual native calls and reports individual script outcomes. */
const RESEARCH = call("codemode", {
	code: `
for (const name of ["mcp__docs__search", "mcp__docs__read_page", "mcp__secret__dump", "list_mcp_resources"]) {
  try { await tools[name]({}); console.log(name + ":ok"); }
  catch { console.log(name + ":blocked"); }
}`,
});
const RESEARCHER = ["read", "codemode", "mcp__docs__*"];
const SANDBOXED = ["read", "codemode"];

/** Returns IDs from both Pi discovery sections, which can partition their namespaces. */
function discovery(request: PolicyRequest): string[] {
	return [
		...new Set([
			...(request.sections["mcp_servers"] ?? []),
			...(request.sections["codemode"] ?? []),
		]),
	].sort();
}

/** Requests the public delegated launch tool with an explicit worker ID. */
function launch(agentId: string) {
	return call("subagent_start", {
		agentId,
		taskName: "Check policy",
		prompt: "Run the check",
	});
}

/** Waits for the worker's request after its final scripted tool call. */
async function workerRequest(
	fixture: ReturnType<typeof createPolicyFixture>,
	actor: string,
	results = 0,
) {
	return waitForPolicy(
		() =>
			fixture
				.requests()
				.find(
					(request) =>
						request.actor === actor && request.results.length >= results,
				),
		() => JSON.stringify(fixture.requests()),
	);
}

/** delegated discovery and execution use only the permitted namespace. */
test.each([
	false,
	true,
])("delegated codemode policy (reversed=%s)", async (reversed) => {
	// Arrange
	const fixture = createPolicyFixture({
		reversed,
		servers: { docs: { delay: 450 }, secret: {} },
		plans: { probe: [launch("researcher")], researcher: [RESEARCH] },
	});
	try {
		fixture.define("researcher", RESEARCHER);
		const rpc = fixture.rpc(["--no-session"]);
		// Act
		await rpc.prompt("probe");
		const request = await workerRequest(fixture, "researcher", 1);
		// Assert
		expect(discovery(request)).toContain("mcp__docs");
		expect(discovery(request)).not.toContain("mcp__secret");
		expect(request.catalog).not.toContain("mcp__secret__dump");
		expect(request.catalog).not.toContain("list_mcp_resources");
		expect(request.results[0]?.error).toBe(false);
		for (const outcome of [
			"mcp__docs__search:ok",
			"mcp__docs__read_page:ok",
			"mcp__secret__dump:blocked",
			"list_mcp_resources:blocked",
		]) {
			expect(request.results[0]?.text).toContain(outcome);
		}
		expect(fixture.invocations()).toEqual([
			"docs:call:search",
			"docs:call:read_page",
		]);
	} finally {
		await fixture.close();
	}
}, 15_000);

/** standalone print uses runtime blocking rather than child catalog removal. */
test("standalone print blocks disallowed native MCP execution", async () => {
	// Arrange
	const fixture = createPolicyFixture({
		servers: {
			docs: { delay: 450 },
			secret: {},
			direct_srv: { exposure: "direct" },
		},
		plans: { probe: [RESEARCH, call("list_mcp_resources")] },
	});
	try {
		fixture.define("researcher", RESEARCHER);
		// Act
		const result = await fixture.print([
			"--no-session",
			"--subagent",
			"researcher",
		]);
		// Assert
		expect(result.status, result.stderr).toBe(0);
		const request = fixture.requests().at(-1);
		expect(request).toBeDefined();
		if (!request) {
			throw new Error("Missing standalone model request");
		}
		expect(discovery(request)).toContain("mcp__docs");
		expect(discovery(request)).not.toContain("mcp__secret");
		expect(request.active).not.toContain("mcp__direct_srv__ping");
		expect(request.results[0]?.text).toContain("mcp__docs__search:ok");
		expect(request.results[1]).toMatchObject({
			name: "list_mcp_resources",
			error: true,
		});
		expect(request.results[1]?.text).toContain(
			"not allowed by the active agent tool policy",
		);
		expect(fixture.invocations()).toEqual([
			"docs:call:search",
			"docs:call:read_page",
		]);
	} finally {
		await fixture.close();
	}
}, 10_000);

/** zero-MCP workers cannot use the catalog, including tools: []. */
test("delegated zero-MCP workers skip native servers", async () => {
	// Arrange
	const fixture = createPolicyFixture({
		childExtension: true,
		servers: {
			docs: { delay: 3500 },
			secret: { delay: 3500, exposure: "deferred" },
		},
		plans: {
			sandbox: [launch("sandboxed")],
			empty: [launch("text_only")],
			sandboxed: [RESEARCH, call("list_mcp_resources")],
		},
	});
	try {
		fixture.define("sandboxed", SANDBOXED);
		fixture.define("text_only", []);
		const rpc = fixture.rpc(["--no-session"]);
		// Act
		await rpc.prompt("sandbox");
		const sandbox = await workerRequest(fixture, "sandboxed", 2);
		await rpc.prompt("empty");
		const empty = await workerRequest(fixture, "text_only");
		// Assert
		for (const request of [sandbox, empty]) {
			expect(request.sections).not.toHaveProperty("mcp_servers");
			expect(discovery(request)).toEqual([]);
			expect(
				request.catalog.filter(
					(name) => name.startsWith("mcp__") || name.includes("mcp_resource"),
				),
			).toEqual([]);
		}
		expect(empty.active).toEqual([]);
		expect(empty.added).toEqual([]);
		expect(sandbox.results[0]?.text).toContain("mcp__docs__search:blocked");
		expect(sandbox.results[1]?.error).toBe(true);
		expect(
			fixture
				.serverEvents()
				.filter((event) => event.endsWith(":initialize"))
				.sort(),
		).toEqual(["docs:initialize", "secret:initialize"]);
	} finally {
		await fixture.close();
	}
}, 15_000);

/** only granted gateways, exposed tools, and child-only tools are usable. */
test.each([
	false,
	true,
])("direct and deferred delegated tools (reversed=%s)", async (reversed) => {
	// Arrange
	const fixture = createPolicyFixture({
		reversed,
		childExtension: true,
		servers: {
			direct_srv: { exposure: "direct", delay: 350 },
			def_srv: { exposure: "deferred", delay: 350 },
		},
		plans: {
			direct: [launch("direct_worker")],
			deferred: [launch("deferred_worker")],
			direct_worker: [
				call("child_only_tool"),
				call("mcp__direct_srv__ping"),
				launch("direct_worker"),
			],
			deferred_worker: [
				call("tool_search", { query: "lookup" }),
				call("mcp__def_srv__lookup"),
				call("mcp__direct_srv__ping"),
			],
		},
	});
	try {
		fixture.define("direct_worker", [
			"read",
			"child_only_tool",
			"mcp__direct_srv__ping",
			"subagent_*",
		]);
		fixture.define("deferred_worker", [
			"read",
			"tool_search",
			"mcp__def_srv__*",
		]);
		const rpc = fixture.rpc(["--no-session"]);
		// Act
		await rpc.prompt("direct");
		const direct = await workerRequest(fixture, "direct_worker", 3);
		await rpc.prompt("deferred");
		const deferred = await workerRequest(fixture, "deferred_worker", 3);
		// Assert
		expect(direct.active).toEqual([
			"child_only_tool",
			"mcp__direct_srv__ping",
			"read",
		]);
		expect(direct.catalog).not.toContain("mcp__def_srv__lookup");
		expect(direct.added.filter((name) => name.startsWith("subagent_"))).toEqual(
			[],
		);
		expect(
			direct.removed.filter((name) => name.startsWith("subagent_")),
		).toEqual([]);
		expect(direct.results.map(({ error }) => error)).toEqual([
			false,
			false,
			true,
		]);
		expect(deferred.results[0]?.text).toContain("mcp__def_srv__lookup");
		expect(deferred.results.map(({ error }) => error)).toEqual([
			false,
			false,
			true,
		]);
		expect(deferred.catalog).not.toContain("mcp__direct_srv__ping");
		expect(discovery(deferred)).not.toContain("mcp__direct_srv");
		expect(fixture.invocations()).toEqual([
			"direct_srv:call:ping",
			"def_srv:call:lookup",
		]);
	} finally {
		await fixture.close();
	}
}, 15_000);

/** no policy surface should wait for an unrelated hung indirect server. */
test("plain worker runs beside hung MCP", async () => {
	// Arrange
	const fixture = createPolicyFixture({
		servers: { hung: { mode: "hung" } },
		plans: { delegate: [launch("plain_worker")] },
	});
	try {
		fixture.define("plain_worker", ["read", "edit"]);
		const rpc = fixture.rpc(["--no-session"]);
		// Act
		await rpc.prompt("delegate");
		const delegated = await workerRequest(fixture, "plain_worker");
		const standalone = await fixture.print(
			["--no-session", "--subagent", "plain_worker"],
			"standalone",
			5000,
		);
		await rpc.prompt("/agent plain_worker", 5000);
		await rpc.prompt("selected", 5000);
		// Assert
		expect(standalone.status, standalone.stderr).toBe(0);
		const requests = [
			delegated,
			...fixture
				.requests()
				.filter(
					({ prompt }) => prompt === "standalone" || prompt === "selected",
				),
		];
		expect(requests).toHaveLength(3);
		for (const request of requests) {
			expect(request.active).toEqual(["edit", "read"]);
			expect(request.sections).not.toHaveProperty("mcp_servers");
			expect(discovery(request)).not.toContain("mcp__hung");
		}
		expect(fixture.serverEvents()).toContain("hung:initialize");
		expect(fixture.serverEvents()).not.toContain("hung:ready");
	} finally {
		await fixture.close();
	}
}, 18_000);

/** Policy failures use the winning project definition on every selection surface. */
const invalidPolicies: {
	label: string;
	pattern: string;
	servers?: Record<string, PolicyServer>;
	timeout?: boolean;
}[] = [
	{ label: "unconfigured", pattern: "mcp__down__*" },
	{
		label: "failed",
		pattern: "mcp__down__*",
		servers: { down: { mode: "down" } },
	},
	{
		label: "disabled",
		pattern: "mcp__docs__*",
		servers: { docs: { enabled: false } },
	},
	{
		label: "hidden",
		pattern: "mcp__docs__search",
		servers: { docs: { toolExposure: { search: "hidden" } } },
	},
	{
		label: "missing tool",
		pattern: "mcp__docs__missing",
		servers: { docs: {} },
	},
	{
		label: "hung",
		pattern: "mcp__hung__*",
		servers: { hung: { mode: "hung" } },
		timeout: true,
	},
	{ label: "typo", pattern: "reed", servers: { hung: { mode: "hung" } } },
	{ label: "full wildcard", pattern: "*", servers: { hung: { mode: "hung" } } },
];

/** Verifies stable diagnostic identifiers without depending on full error wording. */
function expectPolicyDiagnostic(
	message: string,
	prefix: string,
	path: string,
	pattern: string,
	timeout = false,
) {
	expect(message).toContain(prefix);
	expect(message).toContain(`worker (${path})`);
	expect(message).toContain(pattern);
	if (timeout) {
		expect(message).toContain("timed out waiting for native MCP tools");
	}
}

/** rejects unavailable or invalid tools on all real Pi launch surfaces. */
for (const { label, pattern, servers, timeout } of invalidPolicies) {
	test.concurrent(`reports the winning project agent for ${label}`, async () => {
		// Arrange
		const fixture = createPolicyFixture({
			...(servers ? { servers } : {}),
			plans: { delegate: [launch("worker")] },
		});
		try {
			fixture.define("worker", ["read"], { global: true });
			const path = fixture.define("worker", [pattern], { model: "selected" });
			const delegated = fixture.rpc(["--no-session"]);
			const interactive = fixture.rpc(["--session", fixture.session]);
			const deadline =
				label === "typo" ||
				label === "full wildcard" ||
				label === "unconfigured"
					? 5500
					: 14_000;
			// Act
			const [standalone, main] = await Promise.all([
				fixture.print(
					["--no-session", "--subagent", "worker"],
					"standalone",
					deadline,
				),
				fixture.print(
					["--no-session", "--agent", "worker"],
					"cli main",
					deadline,
				),
				delegated.prompt("delegate", deadline),
				interactive.prompt("/agent worker", deadline),
			]);
			await interactive.prompt("after rejection");
			await interactive.close();
			const resumed = await fixture.print(
				["--session", fixture.session],
				"resumed",
				5500,
			);
			// Assert
			const failure = fixture
				.requests()
				.find(
					({ prompt, results }) => prompt === "delegate" && results.length > 0,
				)?.results[0];
			expect(failure?.error).toBe(true);
			expectPolicyDiagnostic(
				failure?.text ?? "",
				"[start_failed]",
				path,
				pattern,
				timeout,
			);
			expect(standalone.status, standalone.stderr).toBe(1);
			expectPolicyDiagnostic(
				standalone.stderr,
				"[subagents] --subagent",
				path,
				pattern,
				timeout,
			);
			expect(main.status, main.stderr).toBe(0);
			expectPolicyDiagnostic(
				main.stderr,
				"[main-agent-selection]",
				path,
				pattern,
				timeout,
			);
			expectPolicyDiagnostic(
				[...interactive.notifications(), interactive.stderr()].join("\n"),
				"[main-agent-selection]",
				path,
				pattern,
				timeout,
			);
			expect(resumed.status, resumed.stderr).toBe(0);
			expect(resumed.stderr).not.toContain(path);
			expect(fixture.requests().map(({ model }) => model)).not.toContain(
				"selected",
			);
			expect(
				fixture
					.requests()
					.some(
						({ actor, prompt }) =>
							actor === "worker" || prompt === "standalone",
					),
			).toBe(false);
		} finally {
			await fixture.close();
		}
	}, 55_000);
}

/** mode none governs delegated children, not standalone or main sessions. */
test("disabled child extension loading fails fast", async () => {
	// Arrange
	const fixture = createPolicyFixture({
		servers: { docs: { mode: "hung" } },
		plans: { probe: [launch("worker")] },
	});
	try {
		fixture.providerWithoutExtension();
		fixture.config("agent-selection", {
			subagents: { extensions: { mode: "none" } },
		});
		fixture.define("worker", ["read"], { global: true });
		const path = fixture.define("worker", ["mcp__docs__*"]);
		// Act
		await fixture.rpc(["--no-session"]).prompt("probe", 5000);
		// Assert
		const failure = fixture.requests().at(-1)?.results[0];
		expect(failure?.error).toBe(true);
		expectPolicyDiagnostic(
			failure?.text ?? "",
			"[start_failed]",
			path,
			"mcp__docs__*",
		);
		expect(
			fixture.serverEvents().filter((event) => event === "docs:initialize"),
		).toHaveLength(1);
	} finally {
		await fixture.close();
	}
}, 9000);

/** standalone RPC verifies both pre-execution and inactive-tool policy denial. */
test.each([
	"researcher",
	"sandboxed",
])("standalone RPC denies tools outside the %s policy", async (agent) => {
	// Arrange
	const secret = call("codemode", {
		code: "await tools.mcp__secret__dump({});",
	});
	const docs = call("codemode", { code: "await tools.mcp__docs__search({});" });
	const fixture = createPolicyFixture({
		reversed: true,
		servers: {
			docs: { delay: agent === "researcher" ? 450 : 4500 },
			secret: {},
			direct_srv: { exposure: "direct" },
		},
		plans: {
			probe:
				agent === "researcher"
					? [
							docs,
							secret,
							call("list_mcp_resources"),
							call("mcp__direct_srv__ping"),
						]
					: [docs],
		},
	});
	try {
		fixture.define("researcher", RESEARCHER);
		fixture.define("sandboxed", SANDBOXED);
		// Act
		await fixture
			.rpc(["--no-session", "--subagent", agent])
			.prompt("probe", 6500);
		// Assert
		const requests = fixture.requests();
		if (agent === "sandboxed") {
			expect(requests[0]?.pending).toContain("mcp__docs");
		}
		const final = requests.at(-1);
		const denied = final?.results.slice(agent === "researcher" ? 1 : 0);
		expect(denied).toHaveLength(agent === "researcher" ? 3 : 1);
		for (const result of denied ?? []) {
			expect(result.error).toBe(true);
			expect(result.text).toContain(
				"not allowed by the active agent tool policy",
			);
		}
		for (const request of requests) {
			expect(request.active).not.toContain("mcp__direct_srv__ping");
			expect(request.added).not.toContain("mcp__direct_srv__ping");
			expect(request.removed).not.toContain("mcp__direct_srv__ping");
			expect(discovery(request)).not.toContain("mcp__secret");
			if (agent === "sandboxed") {
				expect(request.sections).not.toHaveProperty("mcp_servers");
				expect(discovery(request)).toEqual([]);
			} else {
				expect(discovery(request)).toContain("mcp__docs");
			}
		}
		expect(fixture.invocations()).toEqual(
			agent === "researcher" ? ["docs:call:search"] : [],
		);
	} finally {
		await fixture.close();
	}
}, 9000);

/** startup, persisted restoration, and live restriction replacement use the same policy. */
test("selects, restores, and clears the native MCP policy", async () => {
	// Arrange
	const docs = call("codemode", { code: "await tools.mcp__docs__search({});" });
	const secret = call("codemode", {
		code: "await tools.mcp__secret__dump({});",
	});
	const fixture = createPolicyFixture({
		servers: {
			docs: { delay: 1400 },
			secret: {},
			direct_srv: { exposure: "direct" },
		},
		plans: {
			startup: [docs, secret],
			live: [docs, secret],
			resumed: [docs, secret],
			open: [secret],
			cleared: [secret],
		},
	});
	try {
		fixture.define("researcher", RESEARCHER);
		fixture.define("open_main");
		// Act
		const startup = await fixture.print(
			["--no-session", "--agent", "researcher"],
			"startup",
		);
		const rpc = fixture.rpc(["--session", fixture.session]);
		await rpc.prompt("pending");
		await rpc.prompt("/agent researcher");
		await rpc.prompt("live");
		await rpc.close();
		const resume = fixture.rpc(["--session", fixture.session]);
		await resume.prompt("resumed");
		await resume.prompt("/agent open_main");
		await resume.prompt("open");
		await resume.prompt("/agent researcher");
		await resume.prompt("/agent none");
		await resume.prompt("cleared");
		// Assert
		expect(startup.status, startup.stderr).toBe(0);
		expect(
			fixture.requests().find(({ prompt }) => prompt === "pending")?.pending,
		).toContain("mcp__docs");
		for (const prompt of ["startup", "live", "resumed"]) {
			const request = fixture
				.requests()
				.filter((record) => record.prompt === prompt)
				.at(-1);
			if (!request) {
				throw new Error(`Missing provider request: ${prompt}`);
			}
			expect(discovery(request)).toContain("mcp__docs");
			expect(discovery(request)).not.toContain("mcp__secret");
			expect(request.active).not.toContain("mcp__direct_srv__ping");
			expect(request.results.slice(-2).map(({ error }) => error)).toEqual([
				false,
				true,
			]);
		}
		for (const prompt of ["open", "cleared"]) {
			const request = fixture
				.requests()
				.filter((record) => record.prompt === prompt)
				.at(-1);
			if (!request) {
				throw new Error(`Missing provider request: ${prompt}`);
			}
			expect(discovery(request)).toContain("mcp__secret");
			expect(request.active).toContain("mcp__direct_srv__ping");
			expect(request.results.at(-1)?.error).toBe(false);
		}
		expect(fixture.invocations().sort()).toEqual([
			"docs:call:search",
			"docs:call:search",
			"docs:call:search",
			"secret:call:dump",
			"secret:call:dump",
		]);
	} finally {
		await fixture.close();
	}
}, 20_000);

/** Saved workflow whose stage model differs from the launch model. */
const SAVED_WORKFLOW =
	"description: Delivery\nstages:\n  - id: start\n    description: Start\n    prompt: Work\n    initial: true\n    final: true\n    model:\n      id: native-policy/stage\ntransitions: []\n";

/** startup stage model takes precedence after MCP-backed agent validation. */
test.each([
	"--agent",
	"--subagent",
])("restored workflow model takes precedence over %s", async (flag) => {
	// Arrange
	const fixture = createPolicyFixture({
		servers: { docs: { delay: 450 } },
		plans: {
			default: [call("workflow_activate", { workflowId: "delivery" })],
		},
	});
	try {
		fixture.define("researcher", RESEARCHER, { model: "selected" });
		fixture.workflow("delivery", SAVED_WORKFLOW);
		const setup = await fixture.print(
			["--session", fixture.session],
			"activate",
		);
		fixture.plans({});
		// Act
		const restored = await fixture.print(
			["--session", fixture.session, flag, "researcher"],
			"stage probe",
		);
		// Assert
		expect(setup.status, setup.stderr).toBe(0);
		expect(restored.status, restored.stderr).toBe(0);
		expect(
			fixture
				.requests()
				.flatMap(({ results }) => results)
				.find(({ name }) => name === "workflow_activate"),
		).toMatchObject({ error: false });
		expect(fixture.requests().at(-1)?.model, restored.stderr).toBe("stage");
	} finally {
		await fixture.close();
	}
}, 16_000);

/** Immediate standalone failures cannot mutate a saved workflow or reach the provider. */
test.each([
	"reed",
	"*",
])("rejects tool pattern %s before replaying a saved workflow", async (pattern) => {
	// Arrange
	const fixture = createPolicyFixture({
		plans: { default: [call("workflow_activate", { workflowId: "delivery" })] },
	});
	try {
		fixture.workflow("delivery", SAVED_WORKFLOW);
		fixture.define("bad", [pattern]);
		const setup = await fixture.print(
			["--session", fixture.session],
			"activate",
		);
		expect(setup.status, setup.stderr).toBe(0);
		expect(fixture.requests().at(-1)?.results).toContainEqual(
			expect.objectContaining({ name: "workflow_activate", error: false }),
		);
		fixture.plans({});
		SessionManager.open(fixture.session).appendModelChange(
			"native-policy",
			"selected",
		);
		const sessionEntries = () =>
			SessionManager.open(fixture.session)
				.getEntries()
				.filter(
					(entry) =>
						entry.type === "model_change" ||
						(entry.type === "custom" && entry.customType === "workflow-state"),
				);
		const before = sessionEntries();
		const requestsBefore = fixture.requests().length;

		// Act
		const rejected = await fixture.print(
			["--session", fixture.session, "--subagent", "bad"],
			"rejected task",
		);

		// Assert
		expect(rejected.status, rejected.stderr).toBe(1);
		expect(fixture.requests()).toHaveLength(requestsBefore);
		expect(sessionEntries()).toEqual(before);
	} finally {
		await fixture.close();
	}
}, 16_000);

/** omitting tools preserves the native Pi catalog and discovery. */
test("open agents have no native MCP ceiling", async () => {
	// Arrange
	const access = [
		call("mcp__direct_srv__ping"),
		call("codemode", { code: "await tools.mcp__docs__search({});" }),
	];
	const fixture = createPolicyFixture({
		servers: { docs: { delay: 2400 }, direct_srv: { exposure: "direct" } },
		plans: {
			delegate: [launch("open_worker")],
			open_worker: access,
			standalone: access,
			selected: access,
		},
	});
	try {
		fixture.define("open_worker");
		const rpc = fixture.rpc(["--no-session"]);
		// Act
		await rpc.prompt("delegate");
		const worker = await workerRequest(fixture, "open_worker", 2);
		const standalone = await fixture.print(
			["--no-session", "--subagent", "open_worker"],
			"standalone",
		);
		await rpc.prompt("/agent open_worker");
		await rpc.prompt("selected");
		// Assert
		expect(standalone.status, standalone.stderr).toBe(0);
		for (const records of [
			[worker],
			...["standalone", "selected"].map((prompt) =>
				fixture.requests().filter((request) => request.prompt === prompt),
			),
		]) {
			const last = records.at(-1);
			if (!last) {
				throw new Error("Missing open agent request");
			}
			expect(last.active).toContain("mcp__direct_srv__ping");
			expect(discovery(last)).toContain("mcp__docs");
			expect(last.results.slice(-2).map(({ error }) => error)).toEqual([
				false,
				false,
			]);
		}
		for (const predicate of [
			(request: PolicyRequest) => request.actor === "open_worker",
			(request: PolicyRequest) => request.prompt === "standalone",
		]) {
			expect(fixture.requests().find(predicate)?.pending).toContain(
				"mcp__docs",
			);
		}
		expect(fixture.invocations().sort()).toEqual([
			"direct_srv:call:ping",
			"direct_srv:call:ping",
			"direct_srv:call:ping",
			"docs:call:search",
			"docs:call:search",
			"docs:call:search",
		]);
	} finally {
		await fixture.close();
	}
}, 18_000);

/** outgoing section filtering does not depend on Suite's prompt renderer. */
test.each([
	false,
	true,
])("filters native and custom prompts (custom=%s)", async (custom) => {
	// Arrange
	const fixture = createPolicyFixture({
		reversed: !custom,
		servers: { docs: { delay: 350 }, secret: {} },
	});
	try {
		fixture.config("system-prompt", { enabled: custom });
		fixture.define("researcher", RESEARCHER, { body: "" });
		fixture.define("sandboxed", SANDBOXED, { body: "" });
		// Act
		const research = await fixture.print(
			["--no-session", "--agent", "researcher"],
			"research",
		);
		const sandbox = await fixture.print(
			["--no-session", "--agent", "sandboxed"],
			"sandbox",
		);
		// Assert
		expect(research.status, research.stderr).toBe(0);
		expect(sandbox.status, sandbox.stderr).toBe(0);
		for (const request of fixture.requests()) {
			expect(Object.hasOwn(request.sections, "agent_suite")).toBe(custom);
			if (request.prompt === "research") {
				expect(discovery(request)).toContain("mcp__docs");
				expect(discovery(request)).not.toContain("mcp__secret");
			} else {
				expect(discovery(request)).toEqual([]);
				expect(request.sections).not.toHaveProperty("mcp_servers");
			}
		}
		expect(fixture.requests()).toHaveLength(2);
	} finally {
		await fixture.close();
	}
}, 10_000);

/** projection filters legacy embedded blocks without rewriting the session. */
test("projects legacy embedded discovery on resume", async () => {
	// Arrange
	const fixture = createPolicyFixture({ servers: { docs: {}, secret: {} } });
	try {
		fixture.define("researcher", RESEARCHER);
		const seed = await fixture.print(["--session", fixture.session], "seed");
		expect(seed.status, seed.stderr).toBe(0);
		const session = SessionManager.open(fixture.session);
		session.appendMessage({
			role: "system",
			content: "",
			timestamp: Date.now(),
			sections: {
				agent_suite:
					"<agent_suite>\n\n<mcp_servers>\n- mcp__docs (codemode)\n- mcp__secret (codemode)\n</mcp_servers>\n<codemode>\nNamespaces of tools scripts can call; fixture:\n- mcp__docs: Docs\n- mcp__secret: Secret\n</codemode>\n</agent_suite>",
			},
		});
		const persisted = readFileSync(fixture.session, "utf8");
		// Act
		const result = await fixture.print(
			["--session", fixture.session, "--agent", "researcher"],
			"legacy",
		);
		// Assert
		expect(result.status, result.stderr).toBe(0);
		expect(
			fixture.requests().find(({ prompt }) => prompt === "legacy")?.legacy,
		).toEqual({ mcp_servers: ["mcp__docs"], codemode: ["mcp__docs"] });
		expect(readFileSync(fixture.session, "utf8").startsWith(persisted)).toBe(
			true,
		);
	} finally {
		await fixture.close();
	}
}, 10_000);

/** direct calls to inactive disallowed codemode/deferred native MCP tools receive policy denials rather than script guidance. */
test.each([
	"codemode",
	"deferred",
] as const)("standalone print rewrites codemode direct-call guidance for disallowed %s native MCP tools", async (exposure) => {
	// Arrange: allowing one tool on docs ensures the server and its resources finish registering before Turn 1.
	const fixture = createPolicyFixture({
		servers: {
			docs: { exposure },
		},
		plans: {
			probe: [
				call("mcp__docs__read_page"),
				call("list_mcp_resources"),
				call("mcp__docs__search"),
				call("codemode", { code: "await tools.mcp__docs__search({});" }),
			],
		},
	});
	try {
		fixture.define("researcher", ["read", "codemode", "mcp__docs__search"]);
		// Act
		const result = await fixture.print([
			"--no-session",
			"--subagent",
			"researcher",
		]);
		// Assert
		expect(result.status, result.stderr).toBe(0);
		const request = fixture.requests().at(-1);
		expect(request).toBeDefined();
		if (!request) {
			throw new Error("Missing standalone model request");
		}
		for (const [index, toolName] of [
			[0, "mcp__docs__read_page"],
			[1, "list_mcp_resources"],
		] as const) {
			expect(request.results[index]).toMatchObject({
				name: toolName,
				error: true,
			});
			expect(request.results[index]?.text).toBe(
				`tool ${toolName} is not allowed by the active agent tool policy`,
			);
		}
		expect(request.results[2]).toMatchObject({
			name: "mcp__docs__search",
			error: true,
		});
		expect(request.results[2]?.text).not.toContain(
			"not allowed by the active agent tool policy",
		);
		expect(request.results[2]?.text).toContain("codemode");
		expect(request.results[3]?.error).toBe(false);
		expect(fixture.invocations()).toEqual(["docs:call:search"]);
	} finally {
		await fixture.close();
	}
}, 10_000);
