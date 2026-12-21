import { env as processEnv } from "node:process";
import type {
	AgentToolResult,
	AgentToolUpdateCallback,
} from "@earendil-works/pi-agent-core";
import type {
	ExtensionAPI,
	ExtensionToolContext,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { getAgentRuntimeComposition } from "../../shared/agent-runtime-composition";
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
import {
	COUNCIL_TOOL_ALLOWLIST_ENV,
	isChildAgentProcess,
} from "../../shared/child-agent-environment.ts";
import { createChildAuthStartupDiagnosticRecorder } from "../../shared/child-auth-startup-diagnostic";
import { readChildStartupConfig } from "../../shared/child-startup-config";
import { readKnowledgeBlock } from "../../shared/knowledge-runtime";
import { waitForNativeMcpReadiness } from "../../shared/native-mcp-readiness";
import { normalizeTerminalDisplayText } from "../../shared/terminal-display-text.ts";
import {
	filterAvailableToolInfos,
	isNativeMcpToolName,
} from "../../shared/tool-policy";
import { registerPackageTool } from "../../shared/tool-presentation/registry";
import { publishUsageEvent } from "../../shared/usage-events";
import { readConveneCouncilRegistrationState } from "./config";
import { TOOL_NAME } from "./constants";
import { executeConveneCouncil } from "./loop";
import { buildRuntimeGuidancePrompt } from "./prompts";
import {
	renderConveneCouncilCall,
	renderConveneCouncilResult,
} from "./rendering";
import { createRpcParticipantRunnerFactory } from "./runner";
import { resolveChildStartupPlan } from "./startup";
import type {
	ChildStartupPlan,
	ConveneCouncilDependencies,
	ConveneCouncilParams,
	CouncilContext,
	ExecuteConveneCouncilOptions,
	ParticipantRunnerFactory,
	ProjectContextFile,
} from "./types";

const BASE_COUNCIL_DESCRIPTION =
	"Convene a council of experts to solve a very complex problem. The Council knows everything you know.";
const BACKGROUND_COUNCIL_DESCRIPTION = `${BASE_COUNCIL_DESCRIPTION} Optionally set background=true to run immediately in the background, or wait_seconds to move to the background after waiting that many seconds.`;

const ConveneCouncilSyncParameters = Type.Object(
	{
		question: Type.String({
			description: "Question to discuss with the council",
			minLength: 1,
			maxLength: 8192,
		}),
	},
	{ additionalProperties: false },
);

const ConveneCouncilParameters = Type.Object(
	{
		question: Type.String({
			description: "Question to discuss with the council",
			minLength: 1,
			maxLength: 8192,
		}),
		background: Type.Optional(
			Type.Boolean({
				description:
					"Run the council immediately in the background and return a task handle; the final result arrives later as a callback message.",
			}),
		),
		wait_seconds: Type.Optional(
			Type.Number({
				description:
					"Foreground wait threshold in seconds before moving the council to the background (0 starts in the background immediately).",
			}),
		),
	},
	{ additionalProperties: false },
);

/** Extension entry point for council consultation behavior. */
export default function conveneCouncil(
	pi: ExtensionAPI,
	dependencies: ConveneCouncilDependencies = {},
): void {
	const childStartupConfig = readChildStartupConfig();
	const recordChildStartupAttempt =
		createChildAuthStartupDiagnosticRecorder(pi);
	const runtimeEnv = dependencies.env ?? processEnv;
	const encodedAllowlist = runtimeEnv[COUNCIL_TOOL_ALLOWLIST_ENV];
	if (encodedAllowlist !== undefined) {
		registerCouncilChildPolicy(pi, encodedAllowlist);
	}
	const registrationState = readConveneCouncilRegistrationState();
	if (registrationState.kind === "disabled") {
		return;
	}

	const createParticipantRunner =
		dependencies.createParticipantRunner ??
		createRpcParticipantRunnerFactory({
			childStartupConfig,
			recordChildStartupAttempt,
		});
	const resolveStartupPlan =
		dependencies.resolveStartupPlan ?? resolveChildStartupPlan;
	let contextFiles: readonly ProjectContextFile[] = [];

	pi.on("before_agent_start", (event) => {
		contextFiles = event.systemPromptOptions?.contextFiles ?? [];
	});

	if (registrationState.kind === "enabled") {
		getAgentRuntimeComposition(pi).setConveneCouncilContribution({
			requiredToolName: TOOL_NAME,
			prompt: buildRuntimeGuidancePrompt(),
		});
	}

	const isChild = isChildAgentProcess(runtimeEnv);
	let advertisedBackground = !isChild;

	const buildDefinition = (includeBackground: boolean) =>
		buildCouncilToolDefinition({
			pi,
			runtimeEnv,
			createParticipantRunner,
			resolveStartupPlan,
			getContextFiles: () => [...contextFiles],
			includeBackground,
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

/** Publishes the child ceiling during load and waits best-effort for allowed native MCP discovery. */
function registerCouncilChildPolicy(
	pi: ExtensionAPI,
	encodedAllowlist: string,
): void {
	const decodedAllowlist = decodeCouncilToolAllowlist(encodedAllowlist);
	// Active-tool actions are unavailable while Pi loads extensions.
	getAgentRuntimeComposition(pi).publishRestrictiveToolPatterns(
		"council-policy",
		decodedAllowlist,
	);
	// Wait best-effort during resources_discover so parent-validated native MCP servers
	// appear in Turn 1 discovery without introducing a child RPC failure channel.
	if (!decodedAllowlist.some(isNativeMcpToolName)) {
		return;
	}
	let activeController: AbortController | undefined;
	pi.on("session_shutdown", () => {
		activeController?.abort();
		activeController = undefined;
	});
	pi.on("resources_discover", async (_event, ctx) => {
		activeController?.abort();
		const controller = new AbortController();
		activeController = controller;
		const signal =
			ctx.signal !== undefined
				? AbortSignal.any([ctx.signal, controller.signal])
				: controller.signal;
		try {
			await waitForNativeMcpReadiness(pi, ctx, decodedAllowlist, { signal });
		} finally {
			if (activeController === controller) {
				activeController = undefined;
			}
		}
	});
}

/** Decodes the parent's tool ceiling, denying all tools on invalid input. */
function decodeCouncilToolAllowlist(encoded: string): readonly string[] {
	try {
		const parsed: unknown = JSON.parse(encoded);
		return Array.isArray(parsed) &&
			parsed.every((entry: unknown) => typeof entry === "string")
			? parsed
			: [];
	} catch {
		return [];
	}
}

/** Registers the council entry point with its submission-time snapshots. */
function buildCouncilToolDefinition(input: {
	readonly pi: ExtensionAPI;
	readonly runtimeEnv: NodeJS.ProcessEnv;
	readonly createParticipantRunner: ParticipantRunnerFactory;
	readonly resolveStartupPlan: () =>
		| ChildStartupPlan
		| { readonly issue: string };
	readonly getContextFiles: () => readonly ProjectContextFile[];
	readonly includeBackground: boolean;
}): ToolDefinition<
	typeof ConveneCouncilParameters | typeof ConveneCouncilSyncParameters
> {
	return {
		name: TOOL_NAME,
		label: "Convene council",
		description: input.includeBackground
			? BACKGROUND_COUNCIL_DESCRIPTION
			: BASE_COUNCIL_DESCRIPTION,
		parameters: input.includeBackground
			? ConveneCouncilParameters
			: ConveneCouncilSyncParameters,
		executionMode: "sequential",
		renderCall: renderConveneCouncilCall,
		renderResult(result, renderOptions, theme, context) {
			return renderConveneCouncilResult(result, renderOptions, theme, {
				...(context ?? {}),
			});
		},
		execute(...[toolCallId, params, signal, onUpdate, ctx]) {
			const availableTools = [...input.pi.getAllTools()];
			return executeCouncilWithBackground({
				pi: input.pi,
				runtimeEnv: input.runtimeEnv,
				createParticipantRunner: input.createParticipantRunner,
				resolveStartupPlan: input.resolveStartupPlan,
				toolCallId,
				params: params as ConveneCouncilParams,
				signal,
				onUpdate,
				ctx,
				contextFiles: input.getContextFiles(),
				thinkingLevel: input.pi.getThinkingLevel(),
				availableTools,
				refreshNativeMcpTools: bindNativeMcpRefresh(
					input.pi,
					ctx,
					availableTools,
				),
			});
		},
	};
}

/** Binds Pi's live MCP sources while keeping readiness checks on the frozen local catalog. */
function bindNativeMcpRefresh(
	pi: ExtensionAPI,
	ctx: ExtensionToolContext,
	availableTools: ExecuteConveneCouncilOptions["availableTools"],
): NonNullable<ExecuteConveneCouncilOptions["refreshNativeMcpTools"]> {
	return async (patterns, signal) => {
		const local = filterAvailableToolInfos(availableTools).filter(
			(tool) => !isNativeMcpToolName(tool.name),
		);
		const getLiveNativeTools = () =>
			filterAvailableToolInfos(pi.getAllTools()).filter((tool) =>
				isNativeMcpToolName(tool.name),
			);
		// A local tool changing after submission must not settle readiness prematurely.
		const readiness = await waitForNativeMcpReadiness(
			{
				getAllTools: () => [...local, ...getLiveNativeTools()],
				getCommands: () => pi.getCommands(),
				getMcpServers: () => pi.getMcpServers(),
				getPendingNamespaces: () => pi.getPendingNamespaces(),
			},
			ctx,
			patterns,
			signal === undefined ? {} : { signal },
		);
		return readiness.status === "settled"
			? { status: "settled", tools: getLiveNativeTools() }
			: readiness;
	};
}

/** Passes the same council inputs to foreground and background tasks. */
function executeCouncilWithBackground(input: {
	readonly pi: ExtensionAPI;
	readonly runtimeEnv: NodeJS.ProcessEnv;
	readonly createParticipantRunner: ParticipantRunnerFactory;
	readonly resolveStartupPlan: () =>
		| ChildStartupPlan
		| { readonly issue: string };
	readonly toolCallId: string;
	readonly params: ConveneCouncilParams;
	readonly signal: AbortSignal | undefined;
	readonly onUpdate: AgentToolUpdateCallback<unknown> | undefined;
	readonly ctx: ExtensionToolContext;
	readonly contextFiles: readonly ProjectContextFile[];
	readonly thinkingLevel: unknown;
	/** Catalog captured at tool entry. */
	readonly availableTools: ExecuteConveneCouncilOptions["availableTools"];
	readonly refreshNativeMcpTools: NonNullable<
		ExecuteConveneCouncilOptions["refreshNativeMcpTools"]
	>;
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
		executeTask: async (taskSignal, update) => {
			const knowledgeBlock = await readKnowledgeBlock(input.pi, input.ctx);
			return executeConveneCouncil({
				createParticipantRunner: input.createParticipantRunner,
				resolveStartupPlan: input.resolveStartupPlan,
				toolCallId: input.toolCallId,
				params: input.params,
				signal: taskSignal,
				ctx: input.ctx as CouncilContext,
				currentThinkingLevel: input.thinkingLevel,
				contextFiles: input.contextFiles,
				...(knowledgeBlock === null ? {} : { knowledgeBlock }),
				availableTools: input.availableTools,
				refreshNativeMcpTools: input.refreshNativeMcpTools,
				recordCost: (message) => {
					publishUsageEvent(input.pi, "convene-council", message);
				},
				onUpdate: update,
			});
		},
		formatBackgroundResult: formatCouncilBackgroundResult,
		formatCallbackMessage: formatCouncilCallbackMessage,
	});
}

function formatCouncilBackgroundResult(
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

function formatCouncilCallbackMessage(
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
