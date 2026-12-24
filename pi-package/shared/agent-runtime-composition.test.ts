import { describe, expect, test } from "bun:test";
import {
	createEventBus,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { adaptPromptHandler } from "../../test/support/prompt-handlers";
import { getAgentRuntimeComposition } from "./agent-runtime-composition.ts";
import { getPromptComposition } from "./prompt-composition";
import { getToolsetRuntime } from "./toolsets/runtime";

/** Catalog metadata used by the runtime. */
type CatalogTool = Pick<
	ReturnType<ExtensionAPI["getAllTools"]>[number],
	"name" | "exposure" | "namespace"
>;

interface Handler {
	readonly name: string;
	readonly run: (event: unknown, ctx: unknown) => Promise<unknown> | unknown;
}

function createPi(
	active: readonly string[],
	registered: readonly (string | CatalogTool)[] = active,
): ExtensionAPI & { readonly handlers: Handler[] } {
	let activeTools = [...active];
	const handlers: Handler[] = [];
	const definitions = new Map<string, CatalogTool>();
	return {
		handlers,
		events: createEventBus(),
		on(name: string, run: Handler["run"]): void {
			handlers.push({
				name,
				run: adaptPromptHandler(name, run) as Handler["run"],
			});
		},
		getActiveTools(): readonly string[] {
			return activeTools;
		},
		getAllTools() {
			return [
				...registered.map((tool) =>
					typeof tool === "string" ? { name: tool } : tool,
				),
				...definitions.values(),
			];
		},
		registerTool(definition: CatalogTool) {
			definitions.set(definition.name, definition);
		},
		setActiveTools(names: readonly string[]): void {
			activeTools = [...names];
		},
	} as unknown as ExtensionAPI & { readonly handlers: Handler[] };
}

describe("agent runtime composition", () => {
	/**
	 * Proves extension-loading publication records order without invoking active-tool actions.
	 * Input and expected output: a deferred tool stays inactive until runtime reconciliation, then appears after read.
	 * Edge case: publication occurs before the composition has captured a Pi active-tool baseline.
	 * Dependencies: lazy baseline initialization and stable registration ordering.
	 */
	test("defers published baseline tools until runtime reconciliation", () => {
		const pi = createPi(["read"], ["read", "describe_image"]);
		const composition = getAgentRuntimeComposition(pi);

		composition.publishBaselineToolNames(["describe_image"]);
		expect(pi.getActiveTools()).toEqual(["read"]);

		composition.reconcileActiveTools();
		expect(pi.getActiveTools()).toEqual(["read", "describe_image"]);
	});

	test("publishes restrictive filters without invoking extension-loading actions", () => {
		let runtimeReady = false;
		let activeTools = ["read", "deferred_tool"];
		const pi = {
			events: createEventBus(),
			on() {},
			getActiveTools() {
				if (!runtimeReady) {
					throw new Error("Extension runtime not initialized");
				}
				return [...activeTools];
			},
			getAllTools() {
				return activeTools.map((name) => ({ name }));
			},
			setActiveTools(names: readonly string[]) {
				if (!runtimeReady) {
					throw new Error("Extension runtime not initialized");
				}
				activeTools = [...names];
			},
		} as unknown as ExtensionAPI;
		const composition = getAgentRuntimeComposition(pi);

		expect(() =>
			composition.publishRestrictiveToolFilter("deferred", (candidates) =>
				candidates.filter((name) => name !== "deferred_tool"),
			),
		).not.toThrow();
		// A second load-time owner can publish while Pi actions are also unavailable.
		expect(() =>
			composition.publishRestrictiveToolPatterns("council-policy", ["read"]),
		).not.toThrow();
		expect(composition.isToolAllowed("deferred_tool")).toBe(false);
		runtimeReady = true;
		composition.reconcileActiveTools();
		expect(activeTools).toEqual(["read"]);
	});

	test("atomically replaces one owner's baseline tools", () => {
		// Purpose: dynamic providers must replace stale registered definitions without removing unrelated baseline tools.
		// Input and expected output: a provider changes old_tool to new_tool while read remains active.
		// Edge case: a restrictive filter is evaluated only against the replacement catalog.
		// Dependencies: lazy baseline capture and final composition reconciliation.
		const pi = createPi(["read", "old_tool"], ["read", "old_tool", "new_tool"]);
		const composition = getAgentRuntimeComposition(pi);
		composition.replaceBaselineToolNames("provider", ["old_tool"]);
		composition.setRestrictiveToolFilter("provider-policy", (candidates) =>
			candidates.filter((name) => name !== "old_tool"),
		);

		composition.replaceBaselineToolNames("provider", ["new_tool"]);

		expect(pi.getActiveTools()).toEqual(["read", "new_tool"]);
	});

	test("preserves a late external activation across agent-start turns", async () => {
		const registered = ["read"];
		const pi = createPi(["read"], registered);
		getAgentRuntimeComposition(pi);
		const start = pi.handlers.find(
			(handler) => handler.name === "before_agent_start",
		);
		expect(start).toBeDefined();
		await start?.run({ systemPrompt: "" }, { cwd: "/tmp" });
		registered.push("room_tool");
		pi.setActiveTools(["read", "room_tool"]);
		await start?.run({ systemPrompt: "" }, { cwd: "/tmp" });
		await start?.run({ systemPrompt: "" }, { cwd: "/tmp" });
		expect(pi.getActiveTools()).toEqual(["read", "room_tool"]);
	});

	test("does not adopt unregistered external tool names", () => {
		const pi = createPi(["read"]);
		const composition = getAgentRuntimeComposition(pi);
		composition.reconcileActiveTools();
		pi.setActiveTools(["read", "disconnected_tool"]);
		composition.reconcileActiveTools();
		expect(pi.getActiveTools()).toEqual(["read"]);
	});

	test("does not restore an externally deactivated or disconnected tool", () => {
		const pi = createPi(["read", "room_tool"]);
		const composition = getAgentRuntimeComposition(pi);
		composition.reconcileActiveTools();
		pi.setActiveTools(["read"]);
		composition.reconcileActiveTools();
		composition.setRestrictiveToolNames("child", ["read", "room_tool"]);
		expect(pi.getActiveTools()).toEqual(["read"]);
	});

	test("filters late external activation and restores it when restrictions lift", () => {
		const pi = createPi(["read", "hidden"], ["read", "hidden", "room_tool"]);
		const composition = getAgentRuntimeComposition(pi);
		composition.setSelectedAgentContribution({
			prompt: "",
			tools: ["read", "room_tool"],
		});
		composition.setRestrictiveToolNames("child", ["read"]);
		composition.setRestrictiveToolFilter("deny-room", (names) =>
			names.filter((name) => name !== "room_tool"),
		);
		pi.setActiveTools(["read", "room_tool"]);
		composition.reconcileActiveTools();
		expect(pi.getActiveTools()).toEqual(["read"]);
		composition.setRestrictiveToolNames("child", undefined);
		composition.setRestrictiveToolFilter("deny-room", undefined);
		expect(pi.getActiveTools()).toEqual(["read", "room_tool"]);
		composition.clearSelectedAgentContribution();
		expect(pi.getActiveTools()).toEqual(["read", "hidden", "room_tool"]);
	});

	test("does not adopt a retired owner tool activated before staged replacement", () => {
		const pi = createPi(
			["read", "old_tool"],
			["read", "old_tool", "new_tool", "room_tool"],
		);
		const composition = getAgentRuntimeComposition(pi);
		composition.replaceBaselineToolNames("provider", ["old_tool"]);
		composition.setRestrictiveToolFilter("deferred", (names) =>
			names.filter((name) => name !== "old_tool"),
		);
		pi.setActiveTools(["read", "old_tool", "room_tool"]);
		composition.stageBaselineToolNames("provider", ["new_tool"]);
		composition.setRestrictiveToolFilter("deferred", (names) => names);
		expect(pi.getActiveTools()).toEqual(["read", "new_tool", "room_tool"]);
		composition.reconcileActiveTools();
		expect(pi.getActiveTools()).toEqual(["read", "new_tool", "room_tool"]);
		pi.setActiveTools(["read", "new_tool", "room_tool", "old_tool"]);
		composition.reconcileActiveTools();
		expect(pi.getActiveTools()).toEqual(["read", "new_tool", "room_tool"]);
		composition.stageBaselineToolNames("provider", ["old_tool"]);
		composition.reconcileActiveTools();
		expect(pi.getActiveTools()).toEqual(["read", "room_tool", "old_tool"]);
	});

	test("retires the active old owner tool when replacing its catalog", () => {
		const pi = createPi(["read", "old_tool"], ["read", "old_tool", "new_tool"]);
		const composition = getAgentRuntimeComposition(pi);
		composition.replaceBaselineToolNames("provider", ["old_tool"]);
		composition.replaceBaselineToolNames("provider", ["new_tool"]);
		composition.reconcileActiveTools();
		expect(pi.getActiveTools()).toEqual(["read", "new_tool"]);
	});

	test("does not re-add an externally deactivated owner tool during replacement", () => {
		const pi = createPi(["read", "old_tool"], ["read", "old_tool", "new_tool"]);
		const composition = getAgentRuntimeComposition(pi);
		composition.replaceBaselineToolNames("provider", ["old_tool"]);
		pi.setActiveTools(["read"]);
		composition.replaceBaselineToolNames("provider", ["new_tool"]);
		expect(pi.getActiveTools()).toEqual(["read", "new_tool"]);
	});

	test("keeps added baseline tools subject to restrictive allowlists", () => {
		const pi = createPi(["read"]);
		const composition = getAgentRuntimeComposition(pi);
		composition.setRestrictiveToolNames("child", ["read"]);
		composition.addBaselineToolNames(["grep"]);

		expect(pi.getActiveTools()).toEqual(["read"]);
	});

	/**
	 * Proves named dynamic restrictions are re-evaluated by the sole active-tool owner.
	 * Input and expected output: a depth filter removes a subagent tool and cannot grant an unknown name.
	 * Edge case: a later baseline addition remains filtered instead of restoring the restricted tool.
	 * Dependencies: stable baseline publication and named restrictive composition layers.
	 */
	test("keeps named restrictive filters enforced across later reconciliation", () => {
		const pi = createPi(
			["read", "subagent_start"],
			["read", "subagent_start", "grep"],
		);
		const composition = getAgentRuntimeComposition(pi);
		composition.setRestrictiveToolFilter("subagent-depth", (candidates) => [
			...candidates.filter((name) => name !== "subagent_start"),
			"forbidden_tool",
		]);

		composition.addBaselineToolNames(["grep"]);

		expect(pi.getActiveTools()).toEqual(["read", "grep"]);
	});

	/**
	 * Proves every main-agent tool policy is a remove-only filter of the stable baseline.
	 * Input and expected output: a reordered allowlist with registered baseline-external write preserves [read, edit]; clearing a narrower policy restores read under the child restriction.
	 * Edge case: write is registered but absent from the baseline, so the policy cannot grant it.
	 * Dependencies: selected-agent contribution updates and named restrictive layers both trigger composition reconciliation.
	 */
	test("treats main-agent tools as a baseline-ordered remove-only filter", () => {
		const pi = createPi(
			["read", "grep", "edit"],
			["read", "grep", "edit", "write"],
		);
		const composition = getAgentRuntimeComposition(pi);
		composition.setRestrictiveToolNames("child", ["read", "edit"]);
		composition.setSelectedAgentContribution({
			prompt: "Main-agent prompt",
			tools: ["edit", "write", "read"],
		});

		expect(pi.getActiveTools()).toEqual(["read", "edit"]);

		composition.setSelectedAgentContribution({
			prompt: "Main-agent prompt",
			tools: ["edit"],
		});
		expect(pi.getActiveTools()).toEqual(["edit"]);

		composition.clearSelectedAgentContribution();
		expect(pi.getActiveTools()).toEqual(["read", "edit"]);
	});

	test("restores eligible tools at their stable baseline positions", () => {
		const pi = createPi(["read", "workflow_transition", "workflow_create"]);
		const composition = getAgentRuntimeComposition(pi);
		composition.setRestrictiveToolNames("workflow", [
			"read",
			"workflow_create",
		]);
		expect(pi.getActiveTools()).toEqual(["read", "workflow_create"]);

		composition.setRestrictiveToolNames("workflow", [
			"read",
			"workflow_transition",
			"workflow_create",
		]);

		expect(pi.getActiveTools()).toEqual([
			"read",
			"workflow_transition",
			"workflow_create",
		]);
	});

	// Lifecycle reconciliation preserves allowed search activations, not blocked ones.
	test.each([
		"deferred",
		"codemode",
	] as const)("enforces owner intersections for %s activations", async (exposure) => {
		// Arrange
		const direct = "mcp__team__docs__search";
		const late = "mcp__team__private";
		const restored = "mcp__team__docs__restored";
		const loaded = "mcp__team__docs__lookup";
		const blocked = "mcp__team__docs__private";
		const neverLoaded = "mcp__team__docs__unloaded";
		const pi = createPi(
			["read", "subagent_start", restored],
			[
				"read",
				"subagent_start",
				"codemode",
				"tool_search",
				direct,
				late,
				...[restored, loaded, blocked, neverLoaded].map((name) => ({
					name,
					exposure,
				})),
			],
		);
		const runtime = getAgentRuntimeComposition(pi);
		const run = async (name: string, event?: unknown) =>
			pi.handlers.find((entry) => entry.name === name)?.run(event, {});
		// Act and assert: seed the resumed tool, then admit new actions across turns.
		await run("agent_start");
		expect(pi.getActiveTools()).toContain(restored);
		runtime.setSelectedAgentContribution({
			prompt: "",
			tools: ["read"],
			toolPatterns: [
				"read",
				"codemode",
				"tool_search",
				"subagent_*",
				"mcp__team__docs__*",
			],
		});
		runtime.setRestrictiveToolPatterns("child-policy", [
			"read",
			"codemode",
			"tool_search",
			"subagent_*",
			direct,
			restored,
			loaded,
		]);
		runtime.setRestrictiveToolNames("child-policy", [
			"read",
			"tool_search",
			"subagent_start",
		]);
		runtime.setRestrictiveToolPredicate(
			"depth",
			(name) => name !== "subagent_start",
		);
		pi.setActiveTools([...pi.getActiveTools(), direct, late, loaded, blocked]);
		await run("tool_execution_end");
		await run("turn_start");
		expect(new Set(pi.getActiveTools())).toEqual(
			new Set(["read", "tool_search", direct, restored, loaded]),
		);
		expect(await run("tool_call", { toolName: blocked })).toMatchObject({
			block: true,
		});
		const error = (text: string, toolName = blocked) => ({
			message: {
				role: "toolResult",
				toolName,
				isError: true,
				content: [{ type: "text", text }],
			},
		});
		expect(
			await run("message_end", error(`Tool ${blocked} not found`)),
		).toMatchObject({
			message: {
				content: [
					{ type: "text", text: expect.stringContaining("not allowed") },
				],
			},
		});
		expect(
			await run("message_end", error("Invalid arguments")),
		).toBeUndefined();
		expect(
			await run(
				"message_end",
				error("Tool mcp__unknown not found", "mcp__unknown"),
			),
		).toBeUndefined();
		runtime.setRestrictiveToolNames("child-policy", undefined);
		runtime.setRestrictiveToolPatterns("child-policy", undefined);
		runtime.setRestrictiveToolPredicate("depth", undefined);
		runtime.clearSelectedAgentContribution();
		expect(new Set(pi.getActiveTools())).toEqual(
			new Set(["read", "subagent_start", direct, late, restored, loaded]),
		);
	});

	// An unrestricted loadout should retain explicit search activations, not passive demotions.
	test("keeps explicitly loaded codemode tools without an agent policy", async () => {
		// Arrange
		const demoted = {
			name: "mcp__docs__demoted",
			exposure: "direct" as CatalogTool["exposure"],
		};
		const loaded = { name: "mcp__docs__lookup", exposure: "codemode" as const };
		const pi = createPi(
			["tool_search", demoted.name],
			["tool_search", demoted, loaded],
		);
		const composition = getAgentRuntimeComposition(pi);
		composition.reconcileActiveTools();
		const onToolEnd = pi.handlers.find(
			({ name }) => name === "tool_execution_end",
		);
		const onTurnStart = pi.handlers.find(({ name }) => name === "turn_start");

		// Act: Pi demotes an active direct registration and separately loads a search match.
		demoted.exposure = "codemode";
		pi.setActiveTools(["tool_search", demoted.name, loaded.name]);
		await onToolEnd?.run({}, {});
		await onTurnStart?.run({}, {});

		// Assert
		expect(new Set(pi.getActiveTools())).toEqual(
			new Set(["tool_search", loaded.name]),
		);
	});

	// A notification without a message cannot be a tool-result denial.
	test("ignores message-end notifications without a message", async () => {
		// Arrange
		const pi = createPi([]);
		getAgentRuntimeComposition(pi);
		const handler = pi.handlers.find(({ name }) => name === "message_end");
		if (!handler) {
			throw new Error("message_end handler was not registered");
		}
		// Act
		const result = await handler.run({ type: "message_end" }, {});
		// Assert
		expect(result).toBeUndefined();
	});

	// Direct-call codemode guidance for disallowed native MCP tools becomes a policy denial while allowed, unknown, and unrelated errors pass through.
	test("rewrites Pi codemode direct-call guidance for disallowed native MCP tools", async () => {
		// Arrange
		const allowed = "mcp__team__docs__search";
		const blocked = "mcp__team__secret__dump";
		const hyphenated = "mcp__team__secret__read-item";
		const resource = "list_mcp_resources";
		const pi = createPi(
			["read", "codemode"],
			[
				"read",
				"codemode",
				{ name: allowed, exposure: "codemode" },
				{ name: blocked, exposure: "codemode" },
				{ name: hyphenated, exposure: "deferred" },
				{ name: resource, exposure: "deferred" },
			],
		);
		const runtime = getAgentRuntimeComposition(pi);
		runtime.setSelectedAgentContribution({
			prompt: "",
			tools: ["read", "codemode"],
			toolPatterns: ["read", "codemode", "mcp__team__docs__*"],
		});
		const onMessageEnd = pi.handlers.find(({ name }) => name === "message_end");
		if (!onMessageEnd) {
			throw new Error("message_end handler was not registered");
		}
		const toolError = (toolName: string, text: string) => ({
			message: {
				role: "toolResult",
				toolName,
				isError: true,
				content: [{ type: "text", text }],
			},
		});
		const codemodeHint = (toolName: string, identifier = toolName) =>
			`Tool ${toolName} is not available as a direct tool call: call it from a codemode script, as \`await tools.${identifier}(args)\``;

		// Act
		const blockedResult = await onMessageEnd.run(
			toolError(blocked, codemodeHint(blocked)),
			{},
		);
		const hyphenatedResult = await onMessageEnd.run(
			toolError(
				hyphenated,
				codemodeHint(hyphenated, "mcp__team__secret__read_item"),
			),
			{},
		);
		const resourceResult = await onMessageEnd.run(
			toolError(resource, codemodeHint(resource)),
			{},
		);
		const allowedResult = await onMessageEnd.run(
			toolError(allowed, codemodeHint(allowed)),
			{},
		);
		const unknownResult = await onMessageEnd.run(
			toolError("mcp__unknown__dump", codemodeHint("mcp__unknown__dump")),
			{},
		);
		const mismatchedResult = await onMessageEnd.run(
			toolError(blocked, codemodeHint(allowed)),
			{},
		);
		const unrelatedResult = await onMessageEnd.run(
			toolError(blocked, "Server failed inside codemode script"),
			{},
		);

		// Assert
		expect(blockedResult).toMatchObject({
			message: {
				content: [
					{
						type: "text",
						text: `tool ${blocked} is not allowed by the active agent tool policy`,
					},
				],
			},
		});
		expect(hyphenatedResult).toMatchObject({
			message: {
				content: [
					{
						type: "text",
						text: `tool ${hyphenated} is not allowed by the active agent tool policy`,
					},
				],
			},
		});
		expect(resourceResult).toMatchObject({
			message: {
				content: [
					{
						type: "text",
						text: `tool ${resource} is not allowed by the active agent tool policy`,
					},
				],
			},
		});
		expect(allowedResult).toBeUndefined();
		expect(unknownResult).toBeUndefined();
		expect(mismatchedResult).toBeUndefined();
		expect(unrelatedResult).toBeUndefined();
	});

	// The live prompt view witnesses namespaces using registered metadata, not tool-name prefixes.
	test("projects only namespaces with usable tools matching the live policy", () => {
		// Arrange
		const truncated = `mcp__${"x".repeat(50)}_12345678`;
		const pi = createPi(
			["read"],
			[
				"read",
				{
					name: truncated,
					exposure: "codemode",
					namespace: { name: "mcp__long" },
				},
				{
					name: "mcp__team__docs__search",
					exposure: "codemode",
					namespace: { name: "mcp__team__docs" },
				},
				{
					name: "mcp__hidden__search",
					exposure: "hidden",
					namespace: { name: "mcp__hidden" },
				},
				{
					name: "mcp__team__read",
					exposure: "codemode",
					namespace: { name: "mcp__team" },
				},
			],
		);
		const runtime = getAgentRuntimeComposition(pi);
		runtime.publishRestrictiveToolPatterns("child-policy", [
			"mcp__*__search",
			truncated,
		]);
		const messages = [
			{
				role: "system" as const,
				content: "",
				timestamp: 1,
				sections: {
					mcp_servers:
						"<mcp_servers>\n- mcp__long (codemode)\n- mcp__team__docs (codemode)\n- mcp__team (codemode)\n- mcp__hidden (codemode)\n- mcp__pending (codemode)\n</mcp_servers>",
				},
			},
		];
		// Act
		const [projected] = getPromptComposition(pi).present(messages);
		// Assert
		const servers =
			projected?.role === "system"
				? projected.sections?.["mcp_servers"]
				: undefined;
		expect(servers?.match(/^- mcp__\w+/gm)).toEqual([
			"- mcp__long",
			"- mcp__team__docs",
		]);
	});

	// Native discovery is restricted only while a tool allowlist is present.
	test("restores discovery while the subagent-depth restriction remains registered", () => {
		// Arrange
		const pi = createPi(["read", "subagent_start"]);
		const runtime = getAgentRuntimeComposition(pi);
		runtime.setRestrictiveToolPredicate(
			"subagent-depth",
			(name) => name !== "subagent_start",
		);
		const sections = {
			mcp_servers: "<mcp_servers>\n- mcp__failed (codemode)\n</mcp_servers>",
			codemode:
				'<codemode>\nNamespaces of tools scripts can call; a namespace is not a tool, api("<namespace>") shows its tools:\n- mcp__pending (connecting: its tools are not listed yet; a call to one by name waits for it)\n</codemode>',
		};
		const messages = [
			{
				role: "system" as const,
				content: "",
				timestamp: 1,
				sections,
				toolsRemoved: [{ name: "read" }, { name: "subagent_start" }],
			},
		];
		const prompt = getPromptComposition(pi);

		// Act
		const [predicateOnly] = prompt.present(messages);
		runtime.setSelectedAgentContribution({
			prompt: "",
			toolPatterns: ["read"],
		});
		const [restricted] = prompt.present(messages);
		runtime.clearSelectedAgentContribution();
		const [restored] = prompt.present(messages);

		// Assert
		expect(predicateOnly).toMatchObject({
			sections,
			toolsRemoved: [{ name: "read" }],
		});
		expect(restricted).toMatchObject({
			sections: {},
			toolsRemoved: [{ name: "read" }],
		});
		expect(restricted).not.toHaveProperty("sections.mcp_servers");
		expect(restricted).not.toHaveProperty("sections.codemode");
		expect(restored).toEqual(predicateOnly);
	});

	// Read-only queries must not change the eligibility of a real deferred toolset.
	test("keeps activate_toolset usable after repeated prompt and policy queries", async () => {
		// Arrange
		const pi = createPi(["read", "files_read"]);
		const toolsets = getToolsetRuntime(pi);
		toolsets.replaceProvider("fixture", [
			{
				providerId: "fixture",
				name: "files",
				description: "Fixture",
				toolNames: ["files_read"],
				activate: async () => ["files_read"],
			},
		]);
		const runtime = getAgentRuntimeComposition(pi);
		runtime.setRestrictiveToolPatterns("child-policy", [
			"read",
			"activate_toolset",
			"files_read",
		]);
		const prompt = getPromptComposition(pi);
		let batchCalls = 0;
		runtime.publishRestrictiveToolFilter("observer", (names) => {
			batchCalls += 1;
			return names;
		});
		const beforeQueries = batchCalls;
		// Act
		for (let index = 0; index < 3; index += 1) {
			expect(runtime.isToolAllowed("activate_toolset")).toBe(true);
			prompt.present([
				{
					role: "system",
					content: "",
					timestamp: 1,
					toolsRemoved: [{ name: "files_read" }],
				},
			]);
		}
		expect(pi.getActiveTools()).toEqual(["read", "activate_toolset"]);
		expect(batchCalls).toBe(beforeQueries);
		await toolsets.activate("files");
		// Assert
		expect(pi.getActiveTools()).toEqual(["read", "files_read"]);
	});

	/**
	 * Proves the owner of the launch flag shares its value with other extensions through the composition.
	 * Input and expected output: no resolver reports no launch; a registered resolver reports its current value to another extension runtime.
	 * Edge case: the resolver is read lazily, so a value that appears after registration is visible.
	 * Dependencies: the event bus is the only channel between extension runtimes.
	 */
	test("reports the launched subagent through the registered resolver", () => {
		const owner = createPi(["read"]);
		const reader = { ...owner } as ExtensionAPI;
		let flagValue: string | undefined;

		expect(getAgentRuntimeComposition(reader).getLaunchedSubagentId()).toBe(
			undefined,
		);

		getAgentRuntimeComposition(owner).setLaunchedSubagentResolver(
			() => flagValue,
		);
		expect(getAgentRuntimeComposition(reader).getLaunchedSubagentId()).toBe(
			undefined,
		);

		flagValue = "Extractor";
		expect(getAgentRuntimeComposition(reader).getLaunchedSubagentId()).toBe(
			"Extractor",
		);

		getAgentRuntimeComposition(owner).setLaunchedSubagentResolver(undefined);
		expect(getAgentRuntimeComposition(reader).getLaunchedSubagentId()).toBe(
			undefined,
		);
	});

	/**
	 * Proves the owner of flag `--agent` shares its value with other extensions through the composition.
	 * Input and expected output: no resolver reports no value; a registered resolver reports its current value to another extension runtime.
	 * Edge case: the resolver is read lazily, and removing it clears the value.
	 * Dependencies: the event bus is the only channel between extension runtimes.
	 */
	test("reports the agent flag value through the registered resolver", () => {
		const owner = createPi(["read"]);
		const reader = { ...owner } as ExtensionAPI;
		let flagValue: string | undefined;

		expect(getAgentRuntimeComposition(reader).getAgentFlagId()).toBe(undefined);

		getAgentRuntimeComposition(owner).setAgentFlagResolver(() => flagValue);
		expect(getAgentRuntimeComposition(reader).getAgentFlagId()).toBe(undefined);

		flagValue = "Lead";
		expect(getAgentRuntimeComposition(reader).getAgentFlagId()).toBe("Lead");

		getAgentRuntimeComposition(owner).setAgentFlagResolver(undefined);
		expect(getAgentRuntimeComposition(reader).getAgentFlagId()).toBe(undefined);
	});
});
