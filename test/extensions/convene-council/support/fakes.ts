import { readFileSync } from "node:fs";
import type {
	Api,
	AssistantMessage,
	Context,
	Model,
	SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import {
	createEventBus,
	type ExtensionAPI,
	parseSessionEntries,
	type SessionEntry,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { ParticipantRunnerFactory } from "../../../../pi-package/extensions/convene-council/types";

export interface RegisteredHandler {
	readonly eventName: string;
	readonly handler: unknown;
}

export interface ExtensionApiFake extends ExtensionAPI {
	readonly handlers: RegisteredHandler[];
	readonly tools: ToolDefinition[];
}

export interface CompletionCall {
	readonly model: Model<Api>;
	readonly context: Context;
	readonly options: SimpleStreamOptions | undefined;
}

export interface ContextFakeOptions {
	readonly authResult?: Awaited<
		ReturnType<ContextFake["modelRegistry"]["getApiKeyAndHeaders"]>
	>;
}

export interface ContextFake {
	/** Working directory of the fake session. */
	readonly cwd: string;
	/** Whether warnings should be delivered to the fake UI. */
	readonly hasUI?: boolean;
	/** Reports that no project MCP configuration should be read by default. */
	isProjectTrusted(): boolean;
	readonly mode: "tui";
	readonly model: Model<Api> | undefined;
	readonly modelRegistry: {
		find(provider: string, modelId: string): Model<Api> | undefined;
		getApiKeyAndHeaders(model: Model<Api>): Promise<
			| {
					readonly ok: true;
					readonly apiKey?: string;
					readonly headers?: Record<string, string>;
			  }
			| { readonly ok: false; readonly error: string }
		>;
	};
	readonly sessionManager: {
		getEntries(): unknown[];
		getBranch(): SessionEntry[];
		getLeafId(): string | null;
	};
	readonly ui: {
		notify(message: string, type?: string): void;
	};
}

/** Creates the ExtensionAPI fake used by council registration and composition tests. */
export function createExtensionApiFake(): ExtensionApiFake {
	const handlers: RegisteredHandler[] = [];
	const tools: ToolDefinition[] = [];
	let activeTools: string[] = [];

	const unsupported = (methodName: string): never => {
		throw new Error(`ExtensionAPI fake does not support ${methodName}`);
	};

	return {
		handlers,
		tools,
		events: createEventBus(),
		on(eventName: string, handler: unknown): void {
			handlers.push({ eventName, handler });
		},
		registerTool(tool: ToolDefinition): void {
			tools.push(tool);
		},
		registerCommand(): void {
			unsupported("registerCommand");
		},
		registerShortcut(): void {
			unsupported("registerShortcut");
		},
		appendEntry(): void {
			unsupported("appendEntry");
		},
		getAllTools(): ToolDefinition[] {
			return [...tools];
		},
		getActiveTools(): string[] {
			return [...activeTools];
		},
		setActiveTools(toolNames: string[]): void {
			activeTools = [...toolNames];
		},
		getCommands(): never[] {
			return [];
		},
		getMcpServers(): never[] {
			return [];
		},
		getPendingNamespaces(): never[] {
			return [];
		},
		getThinkingLevel(): string {
			return "medium";
		},
		setThinkingLevel(): void {
			unsupported("setThinkingLevel");
		},
		async setModel(): Promise<boolean> {
			return unsupported("setModel");
		},
		setLabel(): void {
			unsupported("setLabel");
		},
		modelRegistry: undefined,
	} as unknown as ExtensionApiFake;
}

/** Creates a fake extension execution context with model registry and branch state. */
export function createContext(
	models: readonly Model<Api>[],
	entries: readonly SessionEntry[] = [],
	options: ContextFakeOptions = {},
): ContextFake & {
	readonly notifications: Array<{
		readonly message: string;
		readonly type: string | undefined;
	}>;
} {
	const notifications: Array<{
		readonly message: string;
		readonly type: string | undefined;
	}> = [];
	return {
		cwd: "/tmp/project",
		hasUI: true,
		isProjectTrusted: () => false,
		mode: "tui",
		notifications,
		model: models[0],
		modelRegistry: createModelRegistry(models, options.authResult),
		sessionManager: createSessionManager(entries),
		ui: { notify: (message, type) => notifications.push({ message, type }) },
	};
}

/** Creates a queued fake for participant and final-answer model responses. */
export function createCompletionQueue(
	responses: Array<AssistantMessage["content"] | Error>,
): {
	readonly calls: CompletionCall[];
	readonly completeSimple: (
		model: Model<Api>,
		context: Context,
		options?: SimpleStreamOptions,
	) => Promise<AssistantMessage>;
	readonly createParticipantRunner: ParticipantRunnerFactory;
} {
	const calls: CompletionCall[] = [];
	const completeSimple = async (
		model: Model<Api>,
		context: Context,
		options?: SimpleStreamOptions,
	): Promise<AssistantMessage> => {
		calls.push({ model, context, options });
		const next = responses.shift();
		if (next === undefined) {
			throw new Error("missing queued completion response");
		}
		if (next instanceof Error) {
			throw next;
		}
		return createAssistantMessage(model, next);
	};
	return {
		calls,
		completeSimple,
		async createParticipantRunner(options) {
			return {
				async prompt(task, signal) {
					return completeSimple(
						options.runtime.model,
						{
							systemPrompt: options.systemPrompt,
							messages: [
								...readSessionMessages(options.sessionFile),
								{ role: "user", content: task, timestamp: Date.now() },
							],
							tools: [...options.tools],
						},
						{
							...(signal === undefined ? {} : { signal }),
							...(options.runtime.thinking !== undefined &&
							options.runtime.thinking !== "off"
								? { reasoning: options.runtime.thinking }
								: {}),
						},
					);
				},
				async dispose() {},
			};
		},
	};
}

/** Reads participant-owned session messages from a temporary session file. */
function readSessionMessages(sessionFile: string): Context["messages"] {
	return parseSessionEntries(readFileSync(sessionFile, "utf8")).flatMap(
		(entry) => (entry.type === "message" ? [entry.message] : []),
	) as Context["messages"];
}

/** Creates a fake model registry for participant model resolution. */
function createModelRegistry(
	models: readonly Model<Api>[],
	authResult: ContextFakeOptions["authResult"],
): ContextFake["modelRegistry"] {
	return {
		find(provider: string, modelId: string): Model<Api> | undefined {
			return models.find(
				(model) => model.provider === provider && model.id === modelId,
			);
		},
		async getApiKeyAndHeaders() {
			return (
				authResult ?? {
					ok: true,
					apiKey: "council-api-key",
					headers: { "x-council": "enabled" },
				}
			);
		},
	};
}

/** Creates the session-manager subset used by the extension. */
function createSessionManager(
	entries: readonly SessionEntry[],
): ContextFake["sessionManager"] {
	return {
		getEntries(): unknown[] {
			return [...entries];
		},
		getBranch(): SessionEntry[] {
			return [...entries];
		},
		getLeafId(): string | null {
			return entries.at(-1)?.id ?? null;
		},
	};
}

/** Creates one assistant message returned by the fake model. */
function createAssistantMessage(
	model: Model<Api>,
	content: AssistantMessage["content"],
): AssistantMessage {
	return {
		role: "assistant",
		content,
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
		stopReason: "stop",
		timestamp: 1,
	};
}
