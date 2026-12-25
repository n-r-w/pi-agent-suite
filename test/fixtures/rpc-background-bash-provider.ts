import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type ToolCall,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Supplies scripted turns and records only command outcome data seen by the model. */
export function rpcBackgroundBashProvider(pi: ExtensionAPI): void {
	const plan = JSON.parse(
		readFileSync("responses.json", "utf8"),
	) as ToolCall[][];
	let requests = 0;
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

	// Loaded first so the test can observe the low-level end before any wait in later handlers.
	pi.on("agent_end", () => writeFileSync("low-level-end", String(requests)));
	pi.registerProvider("rpc-background-fixture", {
		api: "openai-completions",
		baseUrl: "http://127.0.0.1:1",
		apiKey: "fixture",
		models: [
			{
				id: "fake",
				name: "Fixture",
				reasoning: false,
				input: ["text"],
				contextWindow: 8192,
				maxTokens: 256,
				cost,
			},
		],
		streamSimple(model, context) {
			const outcomes = context.messages.flatMap((message) => {
				if (message.role !== "user") {
					return [];
				}
				const text =
					typeof message.content === "string"
						? message.content
						: message.content
								.map((block) => (block.type === "text" ? block.text : ""))
								.join("\n");
				return text
					.split("\n")
					.some((line) => line.startsWith("rpc-bg-result-"))
					? [text]
					: [];
			});
			appendFileSync("model-outcomes.jsonl", `${JSON.stringify(outcomes)}\n`);
			const calls = plan[requests++] ?? [];
			const message: AssistantMessage = {
				role: "assistant",
				api: model.api,
				provider: model.provider,
				model: model.id,
				content:
					calls.length > 0 ? calls : [{ type: "text", text: "Fixture reply" }],
				stopReason: calls.length > 0 ? "toolUse" : "stop",
				timestamp: Date.now(),
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { ...cost, total: 0 },
				},
			};
			const stream = createAssistantMessageEventStream();
			stream.push({
				type: "done",
				reason: calls.length > 0 ? "toolUse" : "stop",
				message,
			});
			stream.end(message);
			return stream;
		},
	});
}
