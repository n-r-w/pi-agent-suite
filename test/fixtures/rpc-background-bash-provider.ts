import {
	appendFileSync,
	existsSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import {
	type AssistantMessage,
	type Context,
	createAssistantMessageEventStream,
	type ToolCall,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Fixture input: a model turn with tool calls, or an explicit provider failure. */
export type RpcBackgroundModelTurn =
	| ToolCall[]
	| "retryable-error"
	| "terminal-error";

/** Provider errors have distinct native retry dispositions. */
const errors = {
	"retryable-error": "503 Service Unavailable",
	"terminal-error": "400 Bad Request",
};

/** No real provider usage is billed by the fixture. */
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** Bounds the terminal failure gate when the test can no longer release it. */
const gateTimeoutMs = 5_000;

/** Captures the presence of fixture outputs and accepted user messages at inference. */
function recordInput({ messages }: Context): void {
	const users = messages.filter((message) => message.role === "user");
	const outcomes = users.flatMap(({ content }) => {
		const text =
			typeof content === "string"
				? content
				: content
						.map((block) => (block.type === "text" ? block.text : ""))
						.join("\n");
		return text.split("\n").some((line) => line.startsWith("rpc-bg-result-"))
			? [text]
			: [];
	});
	appendFileSync(
		"model-outcomes.jsonl",
		`${JSON.stringify({ outcomes, users: users.length })}\n`,
	);
}

/** Makes terminal failure wait for the test to observe a live shell. */
function waitForErrorGate(signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve) => {
		const finish = () => {
			clearInterval(poll);
			clearTimeout(deadline);
			signal?.removeEventListener("abort", finish);
			resolve();
		};
		const check = () => {
			if (signal?.aborted || existsSync("terminal-error.release")) {
				finish();
			}
		};
		const poll = setInterval(check, 10);
		const deadline = setTimeout(finish, gateTimeoutMs);
		signal?.addEventListener("abort", finish, { once: true });
		check();
	});
}

/** Emits one scripted inference, optionally gating the terminal error on the host. */
function scriptedStream(
	source: Pick<AssistantMessage, "api" | "provider" | "model">,
	turn: RpcBackgroundModelTurn,
	signal: AbortSignal | undefined,
) {
	const calls = Array.isArray(turn) ? turn : [];
	const errorMessage = Array.isArray(turn) ? undefined : errors[turn];
	const reason = calls.length > 0 ? "toolUse" : "stop";
	const assistant: AssistantMessage = {
		role: "assistant",
		...source,
		content:
			calls.length > 0 ? calls : [{ type: "text", text: "Fixture reply" }],
		stopReason: errorMessage ? "error" : reason,
		...(errorMessage ? { errorMessage } : {}),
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
	const respond = () => {
		if (errorMessage) {
			stream.push({ type: "error", reason: "error", error: assistant });
		} else {
			stream.push({ type: "done", reason, message: assistant });
		}
		stream.end(assistant);
	};
	if (turn === "terminal-error") {
		waitForErrorGate(signal).then(respond);
	} else {
		respond();
	}
	return stream;
}

/** Supplies scripted turns and records command outcome data and user-input counts. */
export function rpcBackgroundBashProvider(pi: ExtensionAPI): void {
	const plan = JSON.parse(
		readFileSync("responses.json", "utf8"),
	) as RpcBackgroundModelTurn[];
	let requests = 0;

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
		streamSimple(model, context, options) {
			recordInput(context);
			return scriptedStream(
				{ api: model.api, provider: model.provider, model: model.id },
				plan[requests++] ?? [],
				options?.signal,
			);
		},
	});
}
