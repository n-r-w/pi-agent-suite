import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { env as processEnv } from "node:process";
import { fileURLToPath } from "node:url";
import type {
	AgentToolResult,
	AgentToolUpdateCallback,
} from "@earendil-works/pi-agent-core";
import type {
	Api,
	AssistantMessage,
	Context,
	Message,
	Model,
	SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { completeSimple as defaultCompleteSimple } from "@earendil-works/pi-ai/compat";
import {
	convertToLlm,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionToolContext,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { getAgentRuntimeComposition } from "../../shared/agent-runtime-composition";
import {
	readExtensionConfigFile,
	readExtensionConfigFileSync,
} from "../../shared/agent-suite-storage";
import {
	resolveAuxiliaryLlmRuntime,
	withoutSystemMessages,
} from "../../shared/auxiliary-llm";
import { createAuxiliaryLlmSessionId } from "../../shared/auxiliary-llm-session";
import type {
	BackgroundCallbackMessagePayload,
	BackgroundStartInfo,
	BackgroundTaskOutcome,
} from "../../shared/background-tasks/contracts.ts";
import { getBackgroundTaskCoordinator } from "../../shared/background-tasks/coordinator.ts";
import {
	extractResultText,
	runWithBackgroundSupport,
} from "../../shared/background-tasks/runner.ts";
import { isInteractiveTuiSession } from "../../shared/background-tasks/session-mode.ts";
import { isChildAgentProcess } from "../../shared/child-agent-environment.ts";
import {
	collectLoadedSkillRoots,
	replayContextProjection,
} from "../../shared/context-projection";
import { estimateSerializedInputTokens } from "../../shared/context-size";
import {
	appendKnowledgeBlock,
	readKnowledgeBlock,
} from "../../shared/knowledge-runtime";
import { isModelSelectorId } from "../../shared/model-settings";
import { expandHomePath } from "../../shared/path-expansion";
import {
	appendProjectContext,
	type ProjectContextFile,
} from "../../shared/project-context-prompt";
import {
	isReasoningLevel,
	REASONING_LEVELS,
	type ReasoningLevel,
} from "../../shared/reasoning-levels";
import {
	buildRetryConfig,
	createRetryableExternalError,
	isAbortError,
	type RetryConfig,
	validateRetryConfig,
	withRetry,
} from "../../shared/retry";
import { normalizeTerminalDisplayText } from "../../shared/terminal-display-text.ts";
import { truncateToolTextOutput } from "../../shared/tool-output-truncation";
import { registerPackageTool } from "../../shared/tool-presentation/registry";
import { publishUsageEvent } from "../../shared/usage-events";
import {
	renderConsultAdvisorCall,
	renderConsultAdvisorResult,
} from "./rendering";

const TOOL_NAME = "consult_advisor";
const ISSUE_PREFIX = "[consult-advisor]";
const CONSULT_ADVISOR_EXTENSION_DIR = "consult-advisor";
const CONSULT_ADVISOR_LEGACY_CONFIG_FILE = "consult-advisor.json";
const ENABLED_CONFIG_KEY = "enabled";
const RETRY_CONFIG_KEY = "retry";
const ADVISOR_CONTEXT_TOO_LARGE_ERROR = "context is too large";

/** Extension-local prompt used when config does not provide a custom advisor prompt file. */
const DEFAULT_ADVISOR_PROMPT_FILE = join(
	dirname(fileURLToPath(import.meta.url)),
	"prompts",
	"advisor.md",
);

const BASE_ADVISOR_DESCRIPTION =
	"Ask an independent advisor a focused question. The advisor knows everything you know. " +
	"Advisor CAN'T CALL TOOLS, ONLY ANSWER QUESTIONS." +
	"REMEMBER: advisor is not a replacement for your own reasoning - it is a second opinion.";

const BACKGROUND_ADVISOR_DESCRIPTION =
	`${BASE_ADVISOR_DESCRIPTION} ` +
	"Optionally set background=true to run immediately in the background, or wait_seconds to move to the background after waiting that many seconds.";

const ConsultAdvisorSyncParameters = Type.Object(
	{
		question: Type.String({
			description: "Focused question to ask the advisor",
			minLength: 1,
			maxLength: 8192,
		}),
	},
	{ additionalProperties: false },
);

const ConsultAdvisorParameters = Type.Object(
	{
		question: Type.String({
			description: "Focused question to ask the advisor",
			minLength: 1,
			maxLength: 8192,
		}),
		background: Type.Optional(
			Type.Boolean({
				description:
					"Run the advisor consultation immediately in the background and return a task handle; the final result arrives later as a callback message.",
			}),
		),
		wait_seconds: Type.Optional(
			Type.Number({
				description:
					"Foreground wait threshold in seconds before moving the consultation to the background (0 starts in the background immediately).",
			}),
		),
	},
	{ additionalProperties: false },
);

type Thinking = ReasoningLevel;

interface ConsultAdvisorDependencies {
	readonly completeSimple?: (
		model: Model<Api>,
		context: Context,
		options?: SimpleStreamOptions,
	) => Promise<AssistantMessage>;
	readonly env?: NodeJS.ProcessEnv | undefined;
}

interface ConsultAdvisorParams {
	readonly question: string;
	readonly background?: boolean | undefined;
	readonly wait_seconds?: number | undefined;
}

interface ConsultAdvisorConfig {
	readonly model?: { readonly id?: string; readonly thinking?: Thinking };
	readonly promptFile: string;
	readonly debugPayloadFile?: string;
	readonly retry: RetryConfig;
}

interface AdvisorRuntime {
	readonly model: Model<Api>;
	readonly apiKey?: string;
	readonly headers?: Record<string, string | null>;
}

interface AdvisorContextBuildOptions {
	readonly ctx: AdvisorContext;
	readonly advisorPrompt: string;
	readonly question: string;
	readonly toolCallId: string;
	readonly loadedSkillRoots: readonly string[];
	readonly contextFiles: readonly ProjectContextFile[];
}

interface AdvisorContext extends ExtensionContext {
	readonly model: Model<Api> | undefined;
}

interface ExecuteConsultAdvisorOptions {
	readonly pi: ExtensionAPI;
	readonly completeSimple: NonNullable<
		ConsultAdvisorDependencies["completeSimple"]
	>;
	readonly toolCallId: string;
	readonly params: ConsultAdvisorParams;
	readonly signal: AbortSignal | undefined;
	readonly onUpdate?: AgentToolUpdateCallback<unknown> | undefined;
	readonly ctx: AdvisorContext;
	readonly currentThinkingLevel: unknown;
	readonly loadedSkillRoots: readonly string[];
	readonly contextFiles: readonly ProjectContextFile[];
	readonly recordCost: (message: AssistantMessage) => void;
}

/** Extension entry point for advisor consultation behavior. */
export default function consultAdvisor(
	pi: ExtensionAPI,
	dependencies: ConsultAdvisorDependencies = {
		completeSimple: defaultCompleteSimple,
	},
): void {
	if (isConsultAdvisorDisabled()) {
		return;
	}
	assertAdvisorPromptFileIsAbsolute();

	const runtimeEnv = dependencies.env ?? processEnv;
	const completeSimple = dependencies.completeSimple ?? defaultCompleteSimple;
	let loadedSkillRoots: readonly string[] = [];
	let contextFiles: readonly ProjectContextFile[] = [];

	pi.on("before_agent_start", (event) => {
		loadedSkillRoots = collectLoadedSkillRoots(event);
		contextFiles = event.systemPromptOptions?.contextFiles ?? [];
	});

	getAgentRuntimeComposition(pi).setConsultAdvisorContribution({
		requiredToolName: TOOL_NAME,
		prompt:
			"Use consult_advisor for independent advice when the user or task requires a second opinion.",
	});

	const isChild = isChildAgentProcess(runtimeEnv);
	let advertisedBackground = !isChild;

	const buildDefinition = (
		includeBackground: boolean,
	): ToolDefinition<
		typeof ConsultAdvisorParameters | typeof ConsultAdvisorSyncParameters
	> => ({
		name: TOOL_NAME,
		label: "Consult advisor",
		description: includeBackground
			? BACKGROUND_ADVISOR_DESCRIPTION
			: BASE_ADVISOR_DESCRIPTION,
		parameters: includeBackground
			? ConsultAdvisorParameters
			: ConsultAdvisorSyncParameters,
		executionMode: "sequential",
		renderCall: renderConsultAdvisorCall,
		renderResult(result, renderOptions, theme, context) {
			return renderConsultAdvisorResult(result, renderOptions, theme, {
				...(context ?? {}),
			});
		},
		execute(...[toolCallId, params, signal, onUpdate, ctx]) {
			return executeAdvisorWithBackground({
				pi,
				runtimeEnv,
				completeSimple,
				toolCallId,
				params: params as ConsultAdvisorParams,
				signal,
				onUpdate,
				ctx,
				thinkingLevel: pi.getThinkingLevel(),
				loadedSkillRoots: [...loadedSkillRoots],
				contextFiles: [...contextFiles],
			});
		},
	});
	pi.on("session_start", (_event, ctx) => {
		const nextAdvertise =
			!isChild &&
			isInteractiveTuiSession(ctx) &&
			getBackgroundTaskCoordinator(pi)?.isEnabledForTool(TOOL_NAME) === true;
		if (nextAdvertise !== advertisedBackground) {
			advertisedBackground = nextAdvertise;
			registerPackageTool(pi, buildDefinition(nextAdvertise));
		}
	});
	registerPackageTool(pi, buildDefinition(advertisedBackground));
	getAgentRuntimeComposition(pi).publishBaselineToolNames([TOOL_NAME]);
}

function executeAdvisorWithBackground(input: {
	readonly pi: ExtensionAPI;
	readonly runtimeEnv: NodeJS.ProcessEnv;
	readonly completeSimple: NonNullable<
		ConsultAdvisorDependencies["completeSimple"]
	>;
	readonly toolCallId: string;
	readonly params: ConsultAdvisorParams;
	readonly signal: AbortSignal | undefined;
	readonly onUpdate: AgentToolUpdateCallback<unknown> | undefined;
	readonly ctx: ExtensionToolContext;
	readonly thinkingLevel: unknown;
	readonly loadedSkillRoots: readonly string[];
	readonly contextFiles: readonly ProjectContextFile[];
}): Promise<AgentToolResult<unknown>> {
	const label = normalizeTerminalDisplayText(input.params.question);
	return runWithBackgroundSupport({
		pi: input.pi,
		ctx: input.ctx,
		toolCallId: input.toolCallId,
		toolName: TOOL_NAME,
		label,
		signal: input.signal,
		onUpdate: input.onUpdate,
		background: input.params.background,
		waitSeconds: input.params.wait_seconds,
		env: input.runtimeEnv,
		executeTask: (taskSignal, update) =>
			executeConsultAdvisor({
				pi: input.pi,
				completeSimple: input.completeSimple,
				toolCallId: input.toolCallId,
				params: input.params,
				signal: taskSignal,
				onUpdate: update,
				ctx: input.ctx as AdvisorContext,
				currentThinkingLevel: input.thinkingLevel,
				loadedSkillRoots: input.loadedSkillRoots,
				contextFiles: input.contextFiles,
				recordCost: (message) => {
					publishUsageEvent(input.pi, "consult-advisor", message);
				},
			}),
		formatBackgroundResult: formatAdvisorBackgroundResult,
		formatCallbackMessage: formatAdvisorCallbackMessage,
	});
}

function formatAdvisorBackgroundResult(
	info: BackgroundStartInfo<unknown>,
): AgentToolResult<unknown> {
	return {
		content: [
			{
				type: "text",
				text: `Tool "${TOOL_NAME}" (${info.label}) moved to background as task ${info.taskId} (${info.reason}, elapsed ${info.elapsedMs}ms).`,
			},
		],
		details: undefined,
	};
}

function formatAdvisorCallbackMessage(
	outcome: BackgroundTaskOutcome<unknown>,
): BackgroundCallbackMessagePayload {
	const outputText =
		outcome.result !== undefined
			? extractResultText(outcome.result)
			: (outcome.error ?? "(no output)");
	const header = `[background:${outcome.taskId}] ${TOOL_NAME} (${outcome.label}) ${outcome.status} in ${outcome.durationMs}ms`;
	return {
		content: outputText.length > 0 ? `${header}\n\n${outputText}` : header,
		summary: outputText,
	};
}

/** Executes one advisor model call after strict config, prompt, and model validation. */
async function executeConsultAdvisor({
	pi,
	completeSimple,
	toolCallId,
	params,
	signal,
	onUpdate,
	ctx,
	currentThinkingLevel,
	loadedSkillRoots,
	contextFiles,
	recordCost,
}: ExecuteConsultAdvisorOptions): Promise<AgentToolResult<unknown>> {
	onUpdate?.({
		content: [{ type: "text", text: "Consulting advisor..." }],
		details: undefined,
	});
	const prepared = await prepareAdvisorExecution({
		pi,
		toolCallId,
		params,
		signal,
		ctx,
		currentThinkingLevel,
		loadedSkillRoots,
		contextFiles,
	});
	if ("error" in prepared) {
		return prepared.error;
	}

	const answer = await executeAdvisorModelWithRetry({
		completeSimple,
		runtime: prepared.runtime,
		context: prepared.context,
		options: prepared.options,
		retry: prepared.retry,
		recordCost,
	});
	if ("issue" in answer) {
		return errorResult(answer.issue);
	}
	const responseText = getAdvisorResponseText(answer);
	if (responseText.length === 0) {
		return errorResult("Advisor returned an empty response.");
	}

	const output = await truncateToolTextOutput(
		responseText,
		"pi-consult-advisor-",
	);
	return {
		content: [{ type: "text", text: output.content }],
		details: output.details,
	};
}

async function prepareAdvisorExecution(input: {
	readonly pi: ExtensionAPI;
	readonly toolCallId: string;
	readonly params: ConsultAdvisorParams;
	readonly signal: AbortSignal | undefined;
	readonly ctx: AdvisorContext;
	readonly currentThinkingLevel: unknown;
	readonly loadedSkillRoots: readonly string[];
	readonly contextFiles: readonly ProjectContextFile[];
}): Promise<
	| {
			readonly runtime: AdvisorRuntime;
			readonly context: Context;
			readonly options: SimpleStreamOptions;
			readonly retry: RetryConfig;
	  }
	| { readonly error: AgentToolResult<unknown> }
> {
	assertAdvisorSignalNotAborted(input.signal);
	const configResult = await readAdvisorConfig();
	if ("disabled" in configResult) {
		return { error: errorResult("consult-advisor is disabled.") };
	}
	if ("issue" in configResult) {
		reportIssue(input.ctx, configResult.issue);
		return { error: errorResult(configResult.issue) };
	}

	const promptResult = await readAdvisorPrompt(configResult.config.promptFile);
	if ("issue" in promptResult) {
		reportIssue(input.ctx, promptResult.issue);
		return { error: errorResult(promptResult.issue) };
	}

	const runtimeResult = await resolveAdvisorRuntime(
		input.ctx,
		configResult.config.model?.id,
		configResult.config.model?.thinking,
		parseThinking(input.currentThinkingLevel),
	);
	if ("issue" in runtimeResult) {
		reportIssue(input.ctx, runtimeResult.issue);
		return { error: errorResult(runtimeResult.issue) };
	}

	const context = await buildAdvisorContext({
		pi: input.pi,
		ctx: input.ctx,
		advisorPrompt: promptResult.prompt,
		question: input.params.question,
		toolCallId: input.toolCallId,
		loadedSkillRoots: input.loadedSkillRoots,
		contextFiles: input.contextFiles,
	});
	if (!doesAdvisorInputFitContextWindow(context, runtimeResult.runtime.model)) {
		return { error: errorResult(ADVISOR_CONTEXT_TOO_LARGE_ERROR) };
	}

	const options = buildAdvisorOptions(
		runtimeResult.thinking,
		input.signal,
		runtimeResult.runtime,
		createAuxiliaryLlmSessionId(),
	);
	if (configResult.config.debugPayloadFile !== undefined) {
		await writeDebugPayload(configResult.config.debugPayloadFile, {
			context,
			options,
		});
	}
	assertAdvisorSignalNotAborted(input.signal);
	return {
		runtime: runtimeResult.runtime,
		context,
		options,
		retry: configResult.config.retry,
	};
}

/** Returns true only for a present valid config that explicitly disables consult-advisor. */
function isConsultAdvisorDisabled(): boolean {
	const configFile = readExtensionConfigFileSync({
		extensionDir: CONSULT_ADVISOR_EXTENSION_DIR,
		legacyConfigFileName: CONSULT_ADVISOR_LEGACY_CONFIG_FILE,
	});
	if (configFile.kind !== "found") {
		return false;
	}

	try {
		const config: unknown = JSON.parse(configFile.file.content);
		return isRecord(config) && config[ENABLED_CONFIG_KEY] === false;
	} catch {
		return false;
	}
}

/** Fails startup when an enabled advisor config uses a non-absolute prompt file. */
function assertAdvisorPromptFileIsAbsolute(): void {
	const configFile = readExtensionConfigFileSync({
		extensionDir: CONSULT_ADVISOR_EXTENSION_DIR,
		legacyConfigFileName: CONSULT_ADVISOR_LEGACY_CONFIG_FILE,
	});
	if (configFile.kind !== "found") {
		return;
	}

	try {
		const config: unknown = JSON.parse(configFile.file.content);
		if (!isRecord(config) || config[ENABLED_CONFIG_KEY] === false) {
			return;
		}
		const promptFile = config["promptFile"];
		if (
			typeof promptFile === "string" &&
			!isAbsolute(expandHomePath(promptFile))
		) {
			throw new Error(`${ISSUE_PREFIX} promptFile must be an absolute path`);
		}
	} catch (error) {
		if (error instanceof Error && error.message.startsWith(ISSUE_PREFIX)) {
			throw error;
		}
	}
}

/** Reads and validates advisor config from the isolated pi agent directory. */
async function readAdvisorConfig(): Promise<
	| { readonly disabled: true }
	| { readonly config: ConsultAdvisorConfig }
	| { readonly issue: string }
> {
	const configFile = await readExtensionConfigFile({
		extensionDir: CONSULT_ADVISOR_EXTENSION_DIR,
		legacyConfigFileName: CONSULT_ADVISOR_LEGACY_CONFIG_FILE,
	});
	if (configFile.kind === "missing") {
		return { config: buildAdvisorConfig({}, "") };
	}
	if (configFile.kind === "read-error") {
		return { issue: `failed to read config: ${formatError(configFile.error)}` };
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(configFile.file.content);
	} catch (error) {
		return { issue: `failed to parse config: ${formatError(error)}` };
	}

	const config = parseAdvisorConfig(parsed, configFile.file.directory);
	if ("issue" in config || "disabled" in config) {
		return config;
	}

	return { config };
}

/** Parses strict advisor config and keeps debug payload paths relative to the active config directory. */
function parseAdvisorConfig(
	value: unknown,
	configDir: string,
):
	| ConsultAdvisorConfig
	| { readonly disabled: true }
	| { readonly issue: string } {
	const validationResult = validateAdvisorConfig(value);
	if ("issue" in validationResult) {
		return validationResult;
	}
	if (validationResult.config[ENABLED_CONFIG_KEY] === false) {
		return { disabled: true };
	}

	return buildAdvisorConfig(validationResult.config, configDir);
}

/** Validates raw advisor config before building the typed config contract. */
function validateAdvisorConfig(
	value: unknown,
): { readonly config: Record<string, unknown> } | { readonly issue: string } {
	if (!isRecord(value)) {
		return { issue: "config must be an object" };
	}
	if (
		!hasOnlyKeys(value, [
			ENABLED_CONFIG_KEY,
			"model",
			"promptFile",
			"debugPayloadFile",
			RETRY_CONFIG_KEY,
		])
	) {
		return { issue: "config contains unsupported keys" };
	}

	const enabled = value[ENABLED_CONFIG_KEY];
	if (enabled !== undefined && typeof enabled !== "boolean") {
		return { issue: `${ENABLED_CONFIG_KEY} must be a boolean` };
	}
	if (enabled !== false) {
		const modelResult = validateAdvisorModelConfig(value["model"]);
		if ("issue" in modelResult) {
			return modelResult;
		}
		const retryIssue = validateRetryConfig(value[RETRY_CONFIG_KEY], "retry");
		if (retryIssue !== undefined) {
			return { issue: retryIssue };
		}
	}

	const pathIssue = validateOptionalPathConfig(value);
	return pathIssue === undefined ? { config: value } : { issue: pathIssue };
}

/** Validates the required advisor model config object. */
function validateAdvisorModelConfig(
	model: unknown,
): { readonly model: Record<string, unknown> } | { readonly issue: string } {
	if (model === undefined) {
		return { model: {} };
	}
	if (!isRecord(model)) {
		return { issue: "model must be an object" };
	}
	if (!hasOnlyKeys(model, ["id", "thinking"])) {
		return { issue: "model contains unsupported keys" };
	}

	const { id, thinking } = model;
	if (id !== undefined && (typeof id !== "string" || id.length === 0)) {
		return { issue: "model.id must be a non-empty string" };
	}
	if (typeof id === "string" && !isModelSelectorId(id)) {
		return { issue: "model.id must be a non-empty string" };
	}
	if (thinking !== undefined && !isThinking(thinking)) {
		return {
			issue: `model.thinking must be one of ${REASONING_LEVELS.join(", ")}`,
		};
	}

	return { model };
}

/** Validates optional advisor path config fields. */
function validateOptionalPathConfig(
	config: Record<string, unknown>,
): string | undefined {
	const { promptFile, debugPayloadFile } = config;
	if (
		promptFile !== undefined &&
		(typeof promptFile !== "string" || promptFile.length === 0)
	) {
		return "promptFile must be a non-empty string";
	}
	if (
		typeof promptFile === "string" &&
		!isAbsolute(expandHomePath(promptFile))
	) {
		return "promptFile must be an absolute path";
	}
	if (
		debugPayloadFile !== undefined &&
		(typeof debugPayloadFile !== "string" || debugPayloadFile.length === 0)
	) {
		return "debugPayloadFile must be a non-empty string";
	}

	return undefined;
}

/** Builds typed advisor config after raw validation succeeds. */
function buildAdvisorConfig(
	config: Record<string, unknown>,
	configDir: string,
): ConsultAdvisorConfig {
	const rawModel = config["model"];
	const model = isRecord(rawModel)
		? {
				...(typeof rawModel["id"] === "string" ? { id: rawModel["id"] } : {}),
				...(isThinking(rawModel["thinking"])
					? { thinking: rawModel["thinking"] }
					: {}),
			}
		: undefined;
	const { promptFile, debugPayloadFile } = config;
	return {
		...(model !== undefined ? { model } : {}),
		promptFile:
			typeof promptFile === "string"
				? expandHomePath(promptFile)
				: DEFAULT_ADVISOR_PROMPT_FILE,
		...(typeof debugPayloadFile === "string"
			? { debugPayloadFile: resolveConfigPath(configDir, debugPayloadFile) }
			: {}),
		retry: buildAdvisorRetryConfig(config[RETRY_CONFIG_KEY]),
	};
}

/** Builds advisor retry defaults after retry config validation succeeds. */
function buildAdvisorRetryConfig(retry: unknown): RetryConfig {
	return buildRetryConfig(retry);
}

/** Resolves debug payload paths using the active config directory as the relative base. */
function resolveConfigPath(configDir: string, path: string): string {
	const expandedPath = expandHomePath(path);
	return isAbsolute(expandedPath)
		? expandedPath
		: join(configDir, expandedPath);
}

/** Reads the advisor system prompt and rejects empty files. */
async function readAdvisorPrompt(
	promptFile: string,
): Promise<{ readonly prompt: string } | { readonly issue: string }> {
	try {
		const prompt = await readFile(promptFile, "utf8");
		if (prompt.trim().length === 0) {
			return { issue: "advisor prompt must not be empty" };
		}
		return { prompt: prompt.trim() };
	} catch (error) {
		return { issue: `failed to read advisor prompt: ${formatError(error)}` };
	}
}

/** Builds advisor context from current branch while replaying recorded context projection state. */
async function buildAdvisorContext({
	pi,
	ctx,
	advisorPrompt,
	question,
	toolCallId,
	loadedSkillRoots,
	contextFiles,
}: AdvisorContextBuildOptions & {
	readonly pi: ExtensionAPI;
}): Promise<Context> {
	const projectedMessages = await replayContextProjection({
		branchEntries: ctx.sessionManager.getBranch(),
		cwd: ctx.cwd,
		loadedSkillRoots,
	});
	const messages = removePendingAdvisorCall(
		convertToLlm(withoutSystemMessages(projectedMessages)),
		toolCallId,
	);
	messages.push({ role: "user", content: question, timestamp: Date.now() });
	const projectSystemPrompt = formatAdvisorSystemPrompt(
		advisorPrompt,
		contextFiles,
	);
	const knowledgeBlock = await readKnowledgeBlock(pi, ctx);
	return {
		systemPrompt: appendKnowledgeBlock(projectSystemPrompt, knowledgeBlock),
		messages,
		tools: [],
	};
}

/** Returns true when the estimated advisor input fits the resolved advisor model window. */
function doesAdvisorInputFitContextWindow(
	context: Context,
	model: Model<Api>,
): boolean {
	return estimateAdvisorInputTokens(context) <= model.contextWindow;
}

/** Estimates advisor input with tokenizer-based counting before provider execution. */
function estimateAdvisorInputTokens(context: Context): number {
	return estimateSerializedInputTokens(context);
}

/** Removes consult_advisor tool calls and matching tool results from the advisor transcript. */
function removePendingAdvisorCall(
	messages: Message[],
	toolCallId: string,
): Message[] {
	const result: Message[] = [];
	for (const message of messages) {
		if (message.role === "toolResult" && message.toolCallId === toolCallId) {
			continue;
		}
		if (message.role !== "assistant") {
			result.push(message);
			continue;
		}

		const content = message.content.filter(
			(part) => part.type !== "toolCall" || part.id !== toolCallId,
		);
		if (content.length > 0) {
			result.push({ ...message, content });
		}
	}

	return result;
}

/** Resolves the advisor model and request auth through the pi model registry. */
async function resolveAdvisorRuntime(
	ctx: AdvisorContext,
	modelId: string | undefined,
	thinking: Thinking | undefined,
	fallbackThinking: Thinking | undefined,
): Promise<
	| { readonly runtime: AdvisorRuntime; readonly thinking?: Thinking }
	| { readonly issue: string }
> {
	const runtimeResult = await resolveAuxiliaryLlmRuntime(
		ctx,
		modelId,
		thinking,
		fallbackThinking,
	);
	if ("issue" in runtimeResult) {
		return {
			issue: runtimeResult.issue.startsWith("model auth unavailable: ")
				? `advisor ${runtimeResult.issue}`
				: runtimeResult.issue,
		};
	}

	return {
		runtime: runtimeResult.runtime,
		...(runtimeResult.thinking === undefined
			? {}
			: { thinking: runtimeResult.thinking }),
	};
}

/** Builds completion options while treating `off` as no reasoning option. */
function buildAdvisorOptions(
	thinking: Thinking | undefined,
	signal: AbortSignal | undefined,
	runtime: AdvisorRuntime,
	sessionId: string,
): SimpleStreamOptions {
	const options: SimpleStreamOptions = { sessionId };
	if (signal !== undefined) {
		options.signal = signal;
	}
	if (runtime.apiKey !== undefined) {
		options.apiKey = runtime.apiKey;
	}
	if (runtime.headers !== undefined) {
		options.headers = runtime.headers;
	}
	if (thinking !== undefined && thinking !== "off") {
		options.reasoning = thinking;
	}
	return options;
}

/** Writes the advisor debug payload after creating the target directory. */
async function writeDebugPayload(
	path: string,
	payload: unknown,
): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, JSON.stringify(payload, null, 2));
}

/** Adds visible-answer guidance and Pi-loaded project context to the advisor prompt. */
function formatAdvisorSystemPrompt(
	advisorPrompt: string,
	contextFiles: readonly ProjectContextFile[],
): string {
	return appendProjectContext(advisorPrompt, contextFiles);
}

/** Calls the advisor model through p-retry and returns a safe issue when attempts fail. */
async function executeAdvisorModelWithRetry({
	completeSimple,
	runtime,
	context,
	options,
	retry,
	recordCost,
}: {
	readonly completeSimple: NonNullable<
		ConsultAdvisorDependencies["completeSimple"]
	>;
	readonly runtime: AdvisorRuntime;
	readonly context: Context;
	readonly options: SimpleStreamOptions;
	readonly retry: RetryConfig;
	readonly recordCost: (message: AssistantMessage) => void;
}): Promise<AssistantMessage | { readonly issue: string }> {
	try {
		return await withRetry(
			async () => {
				const answer = await completeSimple(runtime.model, context, options);
				recordCost(answer);
				if (answer.stopReason === "error") {
					throw createRetryableExternalError(
						answer.errorMessage ?? "advisor provider returned an error",
					);
				}

				return answer;
			},
			{ retry, signal: options.signal },
		);
	} catch (error) {
		if (options.signal?.aborted === true) {
			throw isAbortError(error)
				? error
				: toAdvisorAbortError(options.signal.reason);
		}
		return { issue: `Advisor request failed: ${formatError(error)}` };
	}
}

/** Extracts visible text content from the advisor answer. */
function getAdvisorResponseText(message: AssistantMessage): string {
	return message.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n")
		.trim();
}

/** Creates a standard tool result for advisor execution failures. */
function errorResult(message: string): AgentToolResult<unknown> {
	return {
		content: [{ type: "text", text: message }],
		details: undefined,
		isError: true,
	};
}

/** Reports an issue scoped only to consult-advisor. */
function reportIssue(ctx: AdvisorContext, issue: string): void {
	if (ctx.hasUI === false) {
		return;
	}

	ctx.ui.notify(`${ISSUE_PREFIX} ${issue}`, "warning");
}

/** Returns true when an object contains only keys from a finite set. */
function hasOnlyKeys(
	value: Record<string, unknown>,
	allowedKeys: readonly string[],
): boolean {
	return Object.keys(value).every((key) => allowedKeys.includes(key));
}

/** Returns true when a runtime value is a non-array object. */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Returns true when a runtime value is an accepted thinking value. */
function isThinking(value: unknown): value is Thinking {
	return isReasoningLevel(value);
}

/** Parses an unknown active thinking level into an advisor reasoning value. */
function parseThinking(value: unknown): Thinking | undefined {
	return isThinking(value) ? value : undefined;
}

/** Converts unknown failures into safe diagnostics. */
function formatError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Throws an AbortError when the active advisor AbortSignal has aborted. */
function assertAdvisorSignalNotAborted(signal: AbortSignal | undefined): void {
	if (signal?.aborted === true) {
		throw toAdvisorAbortError(signal.reason);
	}
}

/** Normalizes an abort reason into an Error whose name is AbortError. */
function toAdvisorAbortError(reason: unknown): Error {
	if (isAbortError(reason)) {
		return reason as Error;
	}
	if (reason instanceof Error) {
		return new DOMException(reason.message, "AbortError");
	}
	if (typeof reason === "string" && reason.length > 0) {
		return new DOMException(reason, "AbortError");
	}
	return new DOMException("Operation aborted", "AbortError");
}
