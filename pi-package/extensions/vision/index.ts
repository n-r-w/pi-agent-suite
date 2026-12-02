import { env as processEnv } from "node:process";
import type {
	AgentToolResult,
	AgentToolUpdateCallback,
} from "@earendil-works/pi-agent-core";
import { completeSimple as defaultCompleteSimple } from "@earendil-works/pi-ai/compat";
import type {
	ExtensionAPI,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { getAgentRuntimeComposition } from "../../shared/agent-runtime-composition";
import { readSuiteConfigFile } from "../../shared/agent-suite-storage";
import type { AuxiliaryLlmCompletion } from "../../shared/auxiliary-llm";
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
import { isAbortError } from "../../shared/retry.ts";
import { normalizeTerminalDisplayText } from "../../shared/terminal-display-text.ts";
import { registerPackageTool } from "../../shared/tool-presentation/registry";
import { publishUsageEvent } from "../../shared/usage-events";
import { parseVisionConfig, type VisionConfig } from "./config";
import { describeImage, resolveVisionRuntime } from "./delegate";
import { ImageLoadError, loadImage } from "./image";
import { renderVisionCall, renderVisionResult } from "./rendering";

const TOOL_NAME = "describe_image";
const EXTENSION_DIRECTORY = "vision";
const ERROR_PREFIX_PATTERN = /^[^:]+:\s*/;

const BASE_VISION_DESCRIPTION =
	"Analyze one image file with a vision model. You cannot see images directly - read tool will not show them to you, so use describe_image instead of read for any image question. Each call is independent and does not remember earlier calls; ask everything about image in one prompt.";
const BACKGROUND_VISION_DESCRIPTION = `${BASE_VISION_DESCRIPTION} Optionally set background=true to run immediately in the background, or wait_seconds to move to the background after waiting that many seconds.`;

const TOOL_SYNC_PARAMETERS = Type.Object(
	{
		image_path: Type.String({
			minLength: 1,
			description: "Path to image file.",
		}),
		prompt: Type.String({
			minLength: 1,
			maxLength: 2048,
			description: "Question or instruction to answer about image",
		}),
	},
	{ additionalProperties: false },
);

const TOOL_PARAMETERS = Type.Object(
	{
		image_path: Type.String({
			minLength: 1,
			description: "Path to image file.",
		}),
		prompt: Type.String({
			minLength: 1,
			maxLength: 2048,
			description: "Question or instruction to answer about image",
		}),
		background: Type.Optional(
			Type.Boolean({
				description:
					"Run image analysis immediately in the background and return a task handle; the final result arrives later as a callback message.",
			}),
		),
		wait_seconds: Type.Optional(
			Type.Number({
				description:
					"Foreground wait threshold in seconds before moving image analysis to the background (0 starts in the background immediately).",
			}),
		),
	},
	{ additionalProperties: false },
);

interface VisionParams {
	readonly image_path: string;
	readonly prompt: string;
	readonly background?: boolean | undefined;
	readonly wait_seconds?: number | undefined;
}

type VisionExecutionContext = Parameters<
	NonNullable<ToolDefinition<typeof TOOL_PARAMETERS>["execute"]>
>[4];

export function isMultimodal(
	model: { readonly input?: readonly string[] } | undefined,
): boolean {
	return model?.input?.includes("image") === true;
}

export default function vision(
	pi: ExtensionAPI,
	dependencies: {
		readonly completeSimple?: AuxiliaryLlmCompletion;
		readonly readConfigFile?: typeof readSuiteConfigFile;
		readonly env?: NodeJS.ProcessEnv | undefined;
	} = {},
): void {
	const runtimeEnv = dependencies.env ?? processEnv;
	const isChild = isChildAgentProcess(runtimeEnv);
	let advertisedBackground = !isChild;
	const completeSimple = dependencies.completeSimple ?? defaultCompleteSimple;
	const readConfigFile = dependencies.readConfigFile ?? readSuiteConfigFile;
	let config = defaultConfig();
	const sync = createToolSynchronizer(pi, () => config);
	const registerVisionTool = (includeBackground: boolean): void => {
		registerPackageTool(
			pi,
			createToolDefinition({
				pi,
				runtimeEnv,
				getConfig: () => config,
				completeSimple,
				includeBackground,
			}),
		);
	};
	pi.on("session_start", async (_event, ctx) => {
		const nextAdvertise =
			!isChild &&
			isInteractiveTuiSession(ctx) &&
			getBackgroundTaskCoordinator(pi)?.isEnabledForTool(TOOL_NAME) === true;
		if (nextAdvertise !== advertisedBackground) {
			advertisedBackground = nextAdvertise;
			registerVisionTool(nextAdvertise);
		}
		config = await loadConfig(ctx.ui, readConfigFile);
		sync(ctx.model);
	});
	pi.on("model_select", (event) => sync(event.model));
	registerVisionTool(advertisedBackground);
	getAgentRuntimeComposition(pi).publishBaselineToolNames([TOOL_NAME]);
}

function createToolSynchronizer(
	pi: ExtensionAPI,
	getConfig: () => VisionConfig,
) {
	return (model: { readonly input?: readonly string[] } | undefined): void => {
		const config = getConfig();
		const available =
			config.enabled && config.model?.id !== undefined && !isMultimodal(model);
		getAgentRuntimeComposition(pi).setRestrictiveToolFilter(
			"vision-availability",
			(candidates) =>
				candidates.filter((name) => name !== TOOL_NAME || available),
		);
	};
}

function createToolDefinition(input: {
	readonly pi: ExtensionAPI;
	readonly runtimeEnv: NodeJS.ProcessEnv;
	readonly getConfig: () => VisionConfig;
	readonly completeSimple: AuxiliaryLlmCompletion;
	readonly includeBackground: boolean;
}): ToolDefinition<typeof TOOL_PARAMETERS | typeof TOOL_SYNC_PARAMETERS> {
	return {
		name: TOOL_NAME,
		label: "Describe Image",
		description: input.includeBackground
			? BACKGROUND_VISION_DESCRIPTION
			: BASE_VISION_DESCRIPTION,
		promptSnippet:
			"Analyze one image file and return a text description or answer questions about it",
		promptGuidelines: [
			"Use describe_image instead of read for any image; your model cannot view images directly.",
		],
		parameters: input.includeBackground
			? TOOL_PARAMETERS
			: TOOL_SYNC_PARAMETERS,
		executionMode: "sequential" as const,
		renderCall: renderVisionCall,
		renderResult(result, renderOptions, theme, context) {
			return renderVisionResult(result, renderOptions, theme, {
				...(context ?? {}),
			});
		},
		execute(...[toolCallId, params, signal, onUpdate, ctx]) {
			return executeVisionWithBackground({
				pi: input.pi,
				runtimeEnv: input.runtimeEnv,
				toolCallId,
				params: params as VisionParams,
				signal,
				onUpdate,
				ctx,
				config: input.getConfig(),
				completeSimple: input.completeSimple,
			});
		},
	};
}

function executeVisionWithBackground(input: {
	readonly pi: ExtensionAPI;
	readonly runtimeEnv: NodeJS.ProcessEnv;
	readonly toolCallId: string;
	readonly params: VisionParams;
	readonly signal: AbortSignal | undefined;
	readonly onUpdate: AgentToolUpdateCallback<unknown> | undefined;
	readonly ctx: VisionExecutionContext;
	readonly config: VisionConfig;
	readonly completeSimple: AuxiliaryLlmCompletion;
}): Promise<AgentToolResult<unknown>> {
	const label = normalizeTerminalDisplayText(input.params.image_path);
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
		executeTask: (taskSignal, update) => {
			update({
				content: [{ type: "text", text: "Analyzing image..." }],
				details: {},
			});
			return executeVisionCall({
				params: input.params,
				signal: taskSignal,
				ctx: input.ctx,
				config: input.config,
				completeSimple: input.completeSimple,
				pi: input.pi,
			});
		},
		formatBackgroundResult: formatVisionBackgroundResult,
		formatCallbackMessage: formatVisionCallbackMessage,
	});
}

function formatVisionBackgroundResult(
	info: BackgroundStartInfo<unknown>,
): AgentToolResult<unknown> {
	return {
		content: [
			{
				type: "text",
				text: `Tool "${TOOL_NAME}" (${info.label}) moved to background as task ${info.taskId} (${info.reason}, elapsed ${info.elapsedMs}ms).`,
			},
		],
		details: {},
	};
}

function formatVisionCallbackMessage(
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

async function executeVisionCall(options: {
	readonly params: VisionParams;
	readonly signal: AbortSignal | undefined;
	readonly ctx: VisionExecutionContext;
	readonly config: VisionConfig;
	readonly completeSimple: AuxiliaryLlmCompletion;
	readonly pi: ExtensionAPI;
}) {
	if (isMultimodal(options.ctx.model)) {
		return toolResult("Use read tool for image analysis.");
	}
	if (options.config.model?.id === undefined) {
		throw new Error("not_configured: model.id must be configured");
	}
	const resolved = await resolveVisionRuntime(
		options.ctx,
		options.config.model.id,
		options.config.model.thinking,
	);
	try {
		const image = await loadImage(options.params.image_path, {
			cwd: options.ctx.cwd,
			compression: options.config.compression,
		});
		return toolResult(
			await describeImage({
				runtime: resolved.runtime,
				thinking: resolved.thinking,
				image,
				prompt: options.params.prompt,
				retry: options.config.retry,
				signal: options.signal,
				completeSimple: options.completeSimple,
				onComplete: (message) =>
					publishUsageEvent(options.pi, "vision", message),
			}),
		);
	} catch (error) {
		if (isAbortError(error) || options.signal?.aborted === true) {
			throw error;
		}
		const { code, message } = formatImageError(error);
		return toolResult(`[error: ${code} — ${message}]`, true);
	}
}

async function loadConfig(
	ui: { notify(message: string, level: "warning"): void } | undefined,
	readConfigFile: typeof readSuiteConfigFile,
): Promise<VisionConfig> {
	const file = await readConfigFile(EXTENSION_DIRECTORY);
	const parsed =
		file.kind === "found"
			? parseJsonConfig(file.file.content)
			: parseVisionConfig({});
	if (parsed.kind === "invalid") {
		ui?.notify(`[vision] ${parsed.issue}`, "warning");
		return defaultConfig();
	}
	if (parsed.config.enabled && parsed.config.model?.id === undefined) {
		ui?.notify("[vision] model.id must be configured", "warning");
	}
	return parsed.config;
}

function toolResult(text: string, isError = false) {
	return {
		content: [{ type: "text" as const, text }],
		details: {},
		...(isError ? { isError: true } : {}),
	};
}

function formatImageError(error: unknown): {
	readonly code: string;
	readonly message: string;
} {
	if (error instanceof ImageLoadError) {
		return { code: error.code, message: error.message };
	}
	if (error instanceof Error) {
		const [code] = error.message.split(":");
		return {
			code: code ?? "error",
			message: error.message.replace(ERROR_PREFIX_PATTERN, ""),
		};
	}
	return { code: "error", message: String(error) };
}

function parseJsonConfig(content: string) {
	try {
		return parseVisionConfig(JSON.parse(content));
	} catch {
		return { kind: "invalid" as const, issue: "config contains invalid JSON" };
	}
}

function defaultConfig(): VisionConfig {
	const result = parseVisionConfig({});
	if (result.kind === "invalid") {
		throw new Error(result.issue);
	}
	return result.config;
}
