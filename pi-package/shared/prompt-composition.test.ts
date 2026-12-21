import { expect, test } from "bun:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	getCurrentSystemMessage,
	getSystemMessageText,
} from "@earendil-works/pi-ai";
import {
	type BeforeAgentStartEvent,
	createEventBus,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import {
	getPromptComposition,
	markPromptCompositionStale,
} from "./prompt-composition.ts";

/** Creates an isolated extension runtime with observable hook registration. */
function createPi() {
	const handlers = new Map<
		string,
		((event: { messages: AgentMessage[] }) => unknown)[]
	>();
	const pi = {
		events: createEventBus(),
		on(
			name: string,
			handler: (event: { messages: AgentMessage[] }) => unknown,
		) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		},
	} as unknown as ExtensionAPI;
	return { pi, handlers };
}

test("shares one outgoing presentation hook across extension APIs", () => {
	const { pi, handlers } = createPi();
	const other = { ...pi } as ExtensionAPI;
	expect(getPromptComposition(other)).toBe(getPromptComposition(pi));
	expect(handlers.get("context_with_system")).toHaveLength(1);
});

test("publishes native sections without forcing a complete prompt", () => {
	const { pi } = createPi();
	const event = {
		systemPrompt: "base",
		systemPromptOptions: { sections: {} },
	} as BeforeAgentStartEvent;
	const composition = getPromptComposition(pi);
	const result = composition.publish(event, "rendered");
	expect(result).toBeUndefined();
	expect(Object.keys(event.systemPromptOptions.sections)).toHaveLength(1);
	expect(event.systemPromptOptions.forceSystemPrompt).toBeUndefined();
});

test("keeps historical positions and tool declarations when prompt state changes", () => {
	const { pi } = createPi();
	const composition = getPromptComposition(pi);
	const event = {
		systemPrompt: "base",
		systemPromptOptions: { sections: {} },
	} as BeforeAgentStartEvent;
	composition.publish(event, "first");
	const [name] = Object.keys(event.systemPromptOptions.sections);
	if (!name) {
		throw new Error("Missing native section");
	}
	const first: AgentMessage = {
		role: "system",
		content: "",
		sections: { automatic: "native", [name]: `<${name}>\n\nfirst\n</${name}>` },
		timestamp: 1,
	};
	const user: AgentMessage = { role: "user", content: "request", timestamp: 2 };
	const update: AgentMessage = {
		role: "system",
		content: "",
		sections: { [name]: `<${name}>\n\nsecond\n</${name}>` },
		toolsAdded: [
			{
				name: "read",
				description: "Read",
				parameters: { type: "object", properties: {} },
			},
		],
		timestamp: 3,
	};
	const before = composition.present([first, user]);
	const after = composition.present([first, user, update]);
	expect(after.slice(0, before.length)).toEqual(before);
	expect(after[1]).toBe(user);
	expect(after[2]?.role).toBe("system");
	expect(
		after[2] && "toolsAdded" in after[2] ? after[2].toolsAdded : undefined,
	).toBe(update.toolsAdded);
	const initial = after[0];
	expect(
		initial?.role === "system" ? Object.keys(initial.sections ?? {}) : [],
	).toEqual([name]);
});

test("keeps Pi's model and discovery section updates independent of Suite text", () => {
	const { pi } = createPi();
	const composition = getPromptComposition(pi);
	const packageSection = "<agent_suite>\n\nsuite\n</agent_suite>";
	const messages: AgentMessage[] = [
		{
			role: "system",
			content: "",
			sections: {
				automatic: "native",
				codemode: "tools-a",
				mcp_servers: "servers-a",
				model: "first-model-section",
				agent_suite: packageSection,
			},
			timestamp: 1,
		},
		{
			role: "system",
			content: "",
			sections: {
				codemode: "tools-b",
				mcp_servers: null,
				model: "second-model-section",
			},
			timestamp: 2,
		},
		{
			role: "system",
			content: "",
			sections: { codemode: null },
			timestamp: 3,
		},
		{
			role: "system",
			content: "",
			sections: { agent_suite: null },
			timestamp: 4,
		},
	];
	const projected = composition.present(messages);
	const first = projected[0];
	const second = projected[1];
	expect(
		first?.role === "system" ? Object.keys(first.sections ?? {}) : [],
	).toEqual(["agent_suite", "codemode", "mcp_servers", "model"]);
	expect(second?.role === "system" ? second.sections : undefined).toEqual({
		codemode: "tools-b",
		mcp_servers: null,
		model: "second-model-section",
	});
	expect(
		projected[2]?.role === "system" ? projected[2].sections : undefined,
	).toEqual({ codemode: null });
	expect(
		Object.keys(getCurrentSystemMessage(projected)?.sections ?? {}).sort(),
	).toEqual(["automatic", "model"]);
});

test("reads the base for Suite contributors without folding in the native model", () => {
	// Arrange
	const { pi } = createPi();
	const composition = getPromptComposition(pi);
	const model = { id: "fixture", name: "Fixture", provider: "fixture" };
	const seen: unknown[] = [];
	const discovery = { codemode: "fixture", mcp_servers: "fixture" };
	const sections = { ...discovery, other: "fixture" };
	const systemPromptOptions = { sections, model };
	const event = {
		type: "before_agent_start",
		systemPromptOptions,
		get systemPrompt() {
			seen.push(systemPromptOptions.model, Object.keys(sections));
			return "base";
		},
	} as unknown as BeforeAgentStartEvent;

	// Act
	composition.read(event);

	// Assert
	expect(seen).toEqual([undefined, ["other"]]);
	expect(sections).toEqual({ ...discovery, other: "fixture" });
	expect(event.systemPromptOptions.model).toBe(model);
});

test("effective prompt accounting uses the projected discovery sections", () => {
	const { pi } = createPi();
	const composition = getPromptComposition(pi);
	const messages: AgentMessage[] = [
		{
			role: "system",
			content: "",
			sections: {
				agent_suite: "<agent_suite>\n\nsuite\n</agent_suite>",
				codemode: "tools",
				mcp_servers: "servers",
			},
			timestamp: 1,
		},
	];
	const projected = getCurrentSystemMessage(composition.present(messages));
	if (!projected) {
		throw new Error("Missing projected system message");
	}
	const ctx = {
		getSystemPrompt: () => "native",
		sessionManager: { buildSessionProjection: () => ({ messages }) },
	} as unknown as Parameters<typeof composition.getEffectivePrompt>[0];
	expect(composition.getEffectivePrompt(ctx)).toBe(
		getSystemMessageText(projected),
	);
});

test("leaves native prompt presentation unchanged when no contributor replaces it", () => {
	const { pi } = createPi();
	const messages: AgentMessage[] = [
		{ role: "system", content: "native", timestamp: 1 },
		{ role: "user", content: "request", timestamp: 2 },
	];
	expect(getPromptComposition(pi).present(messages)).toEqual(messages);
});

test("restores native sections when the recorded package section is removed", () => {
	const { pi } = createPi();
	const composition = getPromptComposition(pi);
	const event = {
		systemPrompt: "base",
		systemPromptOptions: { sections: {} },
	} as BeforeAgentStartEvent;
	composition.publish(event, "rendering");
	const sections = Object.fromEntries(
		Object.entries(event.systemPromptOptions.sections).map(([name, value]) => [
			name,
			`<${name}>\n${value}\n</${name}>`,
		]),
	);
	const name = Object.keys(sections)[0];
	if (!name) {
		throw new Error("Missing native section");
	}
	const messages: AgentMessage[] = [
		{
			role: "system",
			content: "",
			sections: { automatic: "native", ...sections },
			timestamp: 1,
		},
		{ role: "system", content: "", sections: { [name]: null }, timestamp: 2 },
	];
	const current = getCurrentSystemMessage(composition.present(messages));
	expect(Object.keys(current?.sections ?? {})).toEqual(["automatic"]);
});

test("retains an empty rendering through native storage and effective-prompt accounting", () => {
	const { pi } = createPi();
	const composition = getPromptComposition(pi);
	const event = {
		systemPrompt: "base",
		systemPromptOptions: { sections: {} },
	} as BeforeAgentStartEvent;
	composition.publish(event, "");
	const sections = Object.fromEntries(
		Object.entries(event.systemPromptOptions.sections)
			.filter(([, value]) => Boolean(value))
			.map(([name, value]) => [name, `<${name}>\n${value}\n</${name}>`]),
	);
	const native = {
		role: "system" as const,
		content: "",
		sections: { automatic: "native", ...sections },
		timestamp: 1,
	};
	const projected = getCurrentSystemMessage(composition.present([native]));
	expect(Object.keys(projected?.sections ?? {})).toEqual(
		Object.keys(event.systemPromptOptions.sections),
	);
	const ctx = {
		getSystemPrompt: () => getSystemMessageText(native),
		sessionManager: { buildSessionProjection: () => ({ messages: [native] }) },
	} as unknown as Parameters<typeof composition.getEffectivePrompt>[0];
	expect(composition.getEffectivePrompt(ctx)).toBe(composition.read(event));
});

test("uses native section identity when prompt text includes a storage-tag example", () => {
	const { pi } = createPi();
	const composition = getPromptComposition(pi);
	const prompt = "Example: <agent_suite>\n\nexample\n</agent_suite>";
	const ctx = {
		getSystemPrompt: () => prompt,
		sessionManager: { buildSessionProjection: () => ({ messages: [] }) },
	} as unknown as Parameters<typeof composition.getEffectivePrompt>[0];
	expect(composition.getEffectivePrompt(ctx)).toBe(prompt);
});

// Allowlist changes affect native discovery independently of predicate-only declaration filtering.
test("filters and restores native discovery and declaration deltas without a Suite prompt", () => {
	// Arrange
	const { pi } = createPi();
	const composition = getPromptComposition(pi);
	let restricted = false;
	const docs = "mcp__docs__search";
	const privateTool = "mcp__private__search";
	const view = {
		isActive: () => true,
		filtersDiscoverySections: () => restricted,
		isToolAllowed: (name: string) => name === docs,
		isNamespaceVisible: (name: string) => name === "mcp__docs",
	};
	const mcp =
		"<mcp_servers>\n- mcp__docs (codemode)\n- mcp__private (tool_search)\n</mcp_servers>";
	const codemode = `<codemode>\nTools scripts can call: ${docs}, ${privateTool}\n</codemode>`;
	const first = {
		role: "system" as const,
		content: "",
		sections: { mcp_servers: mcp, codemode },
		toolsAdded: [docs, privateTool].map((name) => ({ name, description: "" })),
		timestamp: 1,
	};
	const removal = {
		role: "system" as const,
		content: "",
		toolsRemoved: [{ name: privateTool }, { name: docs }],
		timestamp: 2,
	};
	const deniedRemoval = {
		...removal,
		toolsRemoved: [{ name: privateTool }],
		timestamp: 3,
	};
	const allowedRemoval = {
		...removal,
		toolsRemoved: [{ name: docs }],
		timestamp: 4,
	};
	const messages = [
		first,
		removal,
		deniedRemoval,
		allowedRemoval,
	] as AgentMessage[];
	const ctx = {
		getSystemPrompt: () => mcp,
		sessionManager: { buildSessionProjection: () => ({ messages }) },
	} as unknown as Parameters<typeof composition.getEffectivePrompt>[0];
	composition.setToolPolicyView(view);
	// Act
	const original = composition.present(messages);
	restricted = true;
	const projected = composition.present(messages);
	const effective = composition.getEffectivePrompt(ctx);
	restricted = false;
	const restored = composition.present(messages);
	const restoredPrompt = composition.getEffectivePrompt(ctx);
	// Assert
	expect(original[0]).toMatchObject({
		sections: { mcp_servers: mcp, codemode },
		toolsAdded: [{ name: docs }],
	});
	expect(original[1]).toMatchObject({ toolsRemoved: [{ name: docs }] });
	expect(original[2]).not.toHaveProperty("toolsRemoved");
	expect(original[3]).toBe(allowedRemoval);
	expect(projected[0]).toMatchObject({ toolsAdded: [{ name: docs }] });
	expect(projected[1]).toMatchObject({ toolsRemoved: [{ name: docs }] });
	expect(projected[2]).not.toHaveProperty("toolsRemoved");
	expect(effective.match(/mcp__private\w*/g)).toBeNull();
	expect(effective.match(/<\w+>/g)).toEqual(["<mcp_servers>", "<codemode>"]);
	expect(restored).toEqual(original);
	expect(restoredPrompt.match(/^- mcp__private\b/gm)).toEqual([
		"- mcp__private",
	]);
	expect(first.toolsAdded.map(({ name }) => name)).toEqual([docs, privateTool]);
	expect(removal.toolsRemoved.map(({ name }) => name)).toEqual([
		privateTool,
		docs,
	]);
	expect(first.sections).toEqual({ mcp_servers: mcp, codemode });
});

// A historical Suite rendering may contain a second, formerly opaque discovery copy.
test("filters embedded discovery without changing the historical Suite section", () => {
	// Arrange
	const composition = getPromptComposition(createPi().pi);
	const stored =
		"<agent_suite>\n\n<mcp_servers>\n- mcp__private (codemode)\n</mcp_servers>\n</agent_suite>";
	const messages: AgentMessage[] = [
		{
			role: "system",
			content: "",
			sections: { agent_suite: stored },
			timestamp: 1,
		},
	];
	let discoveryRestricted = true;
	composition.setToolPolicyView({
		isActive: () => true,
		filtersDiscoverySections: () => discoveryRestricted,
		isNamespaceVisible: () => false,
		isToolAllowed: () => false,
	});
	// Act
	const result = getCurrentSystemMessage(composition.present(messages));
	discoveryRestricted = false;
	const restored = getCurrentSystemMessage(composition.present(messages));
	// Assert
	expect(result?.sections?.["agent_suite"]?.match(/<\w+>/g)).toBeNull();
	expect(restored?.sections?.["agent_suite"]?.match(/<\w+>/g)).toEqual([
		"<mcp_servers>",
	]);
	expect(getCurrentSystemMessage(messages)?.sections?.["agent_suite"]).toBe(
		stored,
	);
});

test("retires independently loaded composition on session shutdown", () => {
	const first = createPi();
	const second = createPi();
	second.pi.events = first.pi.events;
	const old = getPromptComposition(first.pi);
	first.handlers.get("session_shutdown")?.[0]?.({ messages: [] });
	expect(getPromptComposition(second.pi)).not.toBe(old);
});

test("installs a fresh presentation hook after extension-runtime replacement", () => {
	const first = createPi();
	const second = createPi();
	second.pi.events = first.pi.events;
	const old = getPromptComposition(first.pi);
	markPromptCompositionStale({ ...first.pi } as ExtensionAPI);
	expect(getPromptComposition(second.pi)).not.toBe(old);
	expect(second.handlers.get("context_with_system")).toHaveLength(1);
});
