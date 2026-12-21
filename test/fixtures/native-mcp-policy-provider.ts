/** Scripts real Pi requests and records structured policy observables. */
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type Api,
	type AssistantMessage,
	createAssistantMessageEventStream,
	getCurrentSystemMessage,
	type Model,
	type SystemMessage,
	type ToolCall,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** A single scripted model tool call. */
export interface PolicyCall {
	name: string;
	arguments: ToolCall["arguments"];
}

/** The outgoing discovery and tool decisions for one request. */
export interface PolicyRequest {
	actor: string;
	prompt: string;
	model: string;
	sections: Record<string, string[]>;
	legacy: Record<string, string[]>;
	active: string[];
	catalog: string[];
	added: string[];
	removed: string[];
	pending: string[];
	results: { name: string; error: boolean; text: string }[];
}

/** Extracts MCP identifiers without recording or asserting system prompt prose. */
function namespaceIds(value: string): string[] {
	return [
		...new Set(
			[...value.matchAll(/\bmcp__[A-Za-z0-9_]+/g)].map(([name]) => name),
		),
	].sort();
}

/** Reads structural discovery blocks embedded in a legacy prompt section. */
function legacyDiscovery(value: string): Record<string, string[]> {
	return Object.fromEntries(
		[...value.matchAll(/<(mcp_servers|codemode)>([\s\S]*?)<\/\1>/g)].map(
			([, name, body]) => [String(name), namespaceIds(body ?? "")],
		),
	);
}

/** Captures the test input, declaration deltas, and tool outcomes reaching the model. */
function recordRequest(
	pi: ExtensionAPI,
	identity: Pick<PolicyRequest, "actor" | "model" | "prompt">,
	context: TranscriptContext,
): PolicyRequest {
	const current = getCurrentSystemMessage(context.messages);
	const system = context.messages.filter(
		(message): message is SystemMessage => message.role === "system",
	);
	return {
		...identity,
		sections: Object.fromEntries(
			Object.entries(current?.sections ?? {}).map(([key, value]) => [
				key,
				namespaceIds(value ?? ""),
			]),
		),
		legacy: Object.assign(
			{},
			...system.map(({ sections }) =>
				legacyDiscovery(sections?.["agent_suite"] ?? ""),
			),
		) as PolicyRequest["legacy"],
		active: pi.getActiveTools().sort(),
		catalog: pi
			.getAllTools()
			.map(({ name }) => name)
			.sort(),
		added: [
			...new Set(
				system.flatMap(
					({ toolsAdded }) => toolsAdded?.map(({ name }) => name) ?? [],
				),
			),
		].sort(),
		removed: [
			...new Set(
				system.flatMap(
					({ toolsRemoved }) => toolsRemoved?.map(({ name }) => name) ?? [],
				),
			),
		].sort(),
		pending: pi
			.getPendingNamespaces()
			.map(({ namespace }) => namespace.name)
			.sort(),
		results: context.messages.flatMap((message) =>
			message.role !== "toolResult"
				? []
				: [
						{
							name: message.toolName,
							error: message.isError,
							text: message.content
								.map((block) => (block.type === "text" ? block.text : ""))
								.join("\n"),
						},
					],
		),
	};
}

/** Sends either one scripted tool call or a finite stop response. */
function respond(
	model: Model<Api>,
	actor: string,
	id: string,
	call: PolicyCall | undefined,
) {
	const stream = createAssistantMessageEventStream();
	const stopReason = call ? "toolUse" : "stop";
	const answer =
		actor === "council"
			? "<status>AGREE</status><opinion>Complete</opinion>"
			: "complete";
	const result: AssistantMessage = {
		role: "assistant",
		content: call
			? [{ type: "toolCall", id, ...call }]
			: [{ type: "text", text: answer }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
	queueMicrotask(() => {
		stream.push({ type: "start", partial: result });
		stream.push({ type: "done", reason: stopReason, message: result });
		stream.end();
	});
	return stream;
}

/** Installs a finite scripted provider; it never waits on namespace readiness. */
export function registerPolicyProvider(
	pi: ExtensionAPI,
	root: string,
	actor: string,
): void {
	const plans = JSON.parse(
		readFileSync(join(root, "plans.json"), "utf8"),
	) as Record<string, PolicyCall[]>;
	let turn = "";
	let step = 0;
	pi.registerProvider("native-policy", {
		api: "openai-completions",
		apiKey: "fixture",
		baseUrl: "http://127.0.0.1:1",
		models: ["fake", "selected", "stage"].map((id) => ({
			id,
			name: id,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 4096,
		})),
		streamSimple(model, context) {
			const users = context.messages.filter(({ role }) => role === "user");
			const input = users.at(-1)?.content;
			const prompt =
				typeof input === "string"
					? input
					: (input?.find((part) => part.type === "text")?.text ?? "");
			const record = recordRequest(
				pi,
				{ actor, model: model.id, prompt },
				context,
			);
			appendFileSync(
				join(root, "requests.jsonl"),
				`${JSON.stringify(record)}\n`,
			);
			const key = `${users.length}:${prompt}`;
			if (turn !== key) {
				turn = key;
				step = 0;
			}
			const plan = plans[actor === "root" ? prompt : actor] ?? plans["default"];
			return respond(
				model,
				actor,
				`policy-${users.length}-${step}`,
				plan?.[step++],
			);
		},
	});
}
