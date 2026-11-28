import type {
	AgentToolResult,
	AgentToolUpdateCallback,
} from "@earendil-works/pi-agent-core";
import {
	type BashOperations,
	type BashToolDetails,
	type BashToolInput,
	createBashToolDefinition,
	type ExtensionAPI,
	type ExtensionToolContext,
	type Theme,
	type ToolDefinition,
	type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { type Component, Container, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type {
	BackgroundStartInfo,
	BackgroundTaskOutcome,
} from "../../shared/background-tasks/contracts.ts";
import {
	extractResultText,
	runWithBackgroundSupport,
} from "../../shared/background-tasks/runner.ts";
import { normalizeTerminalDisplayText } from "../../shared/terminal-display-text.ts";

type BaseBashDefinition = ReturnType<typeof createBashToolDefinition>;
type BaseBashRenderContext = Parameters<
	NonNullable<BaseBashDefinition["renderCall"]>
>[2];
type BaseBashResultContext = Parameters<
	NonNullable<BaseBashDefinition["renderResult"]>
>[3];
type BaseBashRenderState = BaseBashRenderContext["state"];

/** Options for creating the background-aware bash tool override. */
export interface BackgroundBashToolOptions {
	readonly pi: ExtensionAPI;
	readonly env?: NodeJS.ProcessEnv | undefined;
	readonly bashOperations?: BashOperations | undefined;
	readonly advertiseBackground?: boolean | undefined;
}

/** Creates the background-capable bash tool definition preserving Pi built-in semantics. */
export function createBackgroundBashToolDefinition(
	options: BackgroundBashToolOptions,
): ToolDefinition {
	const advertiseBackground = options.advertiseBackground ?? true;
	const baseDefinition = createBashToolDefinition(process.cwd());
	const extendedBashSchema = advertiseBackground
		? buildBashParametersSchema(baseDefinition)
		: baseDefinition.parameters;
	const outputSchema = advertiseBackground
		? buildBashOutputSchema(baseDefinition)
		: baseDefinition.outputSchema;

	const definition: ToolDefinition<
		typeof extendedBashSchema,
		BashToolDetails | undefined,
		BaseBashRenderState
	> = {
		name: baseDefinition.name,
		defaultActive: false,
		label: baseDefinition.label,
		description: advertiseBackground
			? `${baseDefinition.description} Optionally set background=true to run immediately in the background, or wait_seconds to move to the background after waiting that many seconds.`
			: baseDefinition.description,
		...(baseDefinition.promptSnippet === undefined
			? {}
			: { promptSnippet: baseDefinition.promptSnippet }),
		...(baseDefinition.promptGuidelines === undefined
			? {}
			: { promptGuidelines: baseDefinition.promptGuidelines }),
		parameters: extendedBashSchema,
		...(outputSchema === undefined ? {} : { outputSchema }),
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		async execute(...[toolCallId, params, signal, onUpdate, ctx]) {
			return executeBashCall({
				options,
				baseDefinition,
				toolCallId,
				params,
				signal,
				onUpdate,
				ctx,
			});
		},
		renderCall(args, theme, context) {
			return renderBashBackgroundCall(
				baseDefinition,
				args,
				theme,
				context as BaseBashRenderContext | undefined,
			);
		},
		renderResult(result, renderOptions, theme, context) {
			return renderBashBackgroundResult({
				baseDefinition,
				result,
				renderOptions,
				theme,
				context: context as BaseBashResultContext | undefined,
			});
		},
	};
	return definition as unknown as ToolDefinition;
}

function executeBashCall(input: {
	readonly options: BackgroundBashToolOptions;
	readonly baseDefinition: ReturnType<typeof createBashToolDefinition>;
	readonly toolCallId: string;
	readonly params: BashToolInput & {
		readonly background?: boolean | undefined;
		readonly wait_seconds?: number | undefined;
	};
	readonly signal: AbortSignal | undefined;
	readonly onUpdate:
		| AgentToolUpdateCallback<BashToolDetails | undefined>
		| undefined;
	readonly ctx: ExtensionToolContext;
}): Promise<AgentToolResult<BashToolDetails | undefined>> {
	const { options, baseDefinition, toolCallId, params, signal, onUpdate, ctx } =
		input;
	validateWaitSeconds(params.wait_seconds);
	const settings =
		typeof options.pi.getSettings === "function"
			? options.pi.getSettings()
			: undefined;
	const delegate = createBashToolDefinition(ctx?.cwd || process.cwd(), {
		...(settings?.shellCommandPrefix === undefined
			? {}
			: { commandPrefix: settings.shellCommandPrefix }),
		...(settings?.shellPath === undefined
			? {}
			: { shellPath: settings.shellPath }),
		...(options.bashOperations === undefined
			? {}
			: { operations: options.bashOperations }),
	});

	return runWithBackgroundSupport<BashToolDetails | undefined>({
		pi: options.pi,
		ctx,
		toolCallId,
		toolName: baseDefinition.name,
		label: normalizeTerminalDisplayText(params.command),
		signal,
		onUpdate,
		background: params.background,
		waitSeconds: params.wait_seconds,
		env: options.env,
		executeTask: (taskSignal, update) =>
			delegate.execute(
				toolCallId,
				{
					command: params.command,
					...(params.timeout === undefined ? {} : { timeout: params.timeout }),
				},
				taskSignal,
				update,
				ctx,
			),
		formatBackgroundResult: formatBashBackgroundResult,
		formatCallbackMessage: formatBashCallbackMessage,
	});
}

function renderBashBackgroundResult(input: {
	readonly baseDefinition: BaseBashDefinition;
	readonly result: AgentToolResult<BashToolDetails | undefined>;
	readonly renderOptions: ToolRenderResultOptions;
	readonly theme: Theme;
	readonly context: BaseBashResultContext | undefined;
}): Component {
	const { baseDefinition, result, renderOptions, theme, context } = input;
	const safeLastComponent =
		context?.lastComponent instanceof Container
			? context.lastComponent
			: undefined;
	const safeContext = {
		...(context ?? {}),
		state: context?.state ?? {},
		lastComponent: safeLastComponent,
	} as BaseBashResultContext;
	return (
		baseDefinition.renderResult?.(result, renderOptions, theme, safeContext) ??
		new Container()
	);
}

function buildBashParametersSchema(
	baseDefinition: ReturnType<typeof createBashToolDefinition>,
) {
	const baseType = baseDefinition.parameters;
	return Type.Object({
		...baseType.properties,
		background: Type.Optional(
			Type.Boolean({
				description:
					"Run the command immediately in the background and return a task handle; the final result arrives later as a callback message.",
			}),
		),
		wait_seconds: Type.Optional(
			Type.Number({
				description:
					"Foreground wait threshold in seconds before moving the command to the background (0 starts in the background immediately).",
			}),
		),
	});
}

function buildBashOutputSchema(
	baseDefinition: ReturnType<typeof createBashToolDefinition>,
) {
	const baseOutput = baseDefinition.outputSchema;
	const baseProps = (
		baseOutput as unknown as {
			readonly properties?: Record<string, unknown>;
		}
	)?.properties;
	return Type.Object({
		output:
			(baseProps?.["output"] as ReturnType<typeof Type.String> | undefined) ??
			Type.String(),
		truncated:
			(baseProps?.["truncated"] as
				| ReturnType<typeof Type.Boolean>
				| undefined) ?? Type.Boolean(),
		full_output_path: Type.Optional(Type.String()),
		full_output_error: Type.Optional(Type.String()),
		exit_code: Type.Optional(Type.Number()),
		wall_time_seconds: Type.Optional(Type.Number()),
		backgrounded: Type.Optional(Type.Boolean()),
		task_id: Type.Optional(Type.String()),
	});
}

function validateWaitSeconds(waitSeconds: number | undefined): void {
	if (waitSeconds === undefined) {
		return;
	}
	if (!Number.isFinite(waitSeconds) || waitSeconds < 0) {
		throw new Error(
			"Invalid wait_seconds: must be a non-negative finite number of seconds",
		);
	}
}

/** Reports the background transition and any output already received. */
function formatBashBackgroundResult(
	info: BackgroundStartInfo<BashToolDetails | undefined>,
): AgentToolResult<BashToolDetails | undefined> {
	const partialText =
		info.lastPartialResult !== undefined
			? extractResultText(info.lastPartialResult)
			: "";
	const partialDetails = info.lastPartialResult?.details;
	const truncated = Boolean(partialDetails?.truncation?.truncated);
	const summaryLines = [
		info.reason === "explicit"
			? `Bash command started in background as task ${info.taskId}`
			: `Bash command moved to background as task ${info.taskId} (${info.reason}, elapsed ${info.elapsedMs}ms)`,
	];
	if (partialText.length > 0) {
		summaryLines.push(`Partial output so far:\n${partialText}`);
	}
	return {
		content: [{ type: "text", text: summaryLines.join("\n\n") }],
		details: partialDetails,
		structuredContent: {
			output: partialText,
			truncated,
			...(partialDetails?.fullOutputPath === undefined
				? {}
				: { full_output_path: partialDetails.fullOutputPath }),
			...(partialDetails?.fullOutputError === undefined
				? {}
				: { full_output_error: partialDetails.fullOutputError }),
			backgrounded: true,
			task_id: info.taskId,
		},
	};
}

function formatBashCallbackMessage(
	outcome: BackgroundTaskOutcome<BashToolDetails | undefined>,
): { readonly content: string; readonly summary?: string | undefined } {
	const outputText =
		outcome.result !== undefined
			? extractResultText(outcome.result)
			: (outcome.error ?? "(no output)");
	const header = `[background:${outcome.taskId}] bash (${outcome.label}) ${outcome.status} in ${outcome.durationMs}ms`;
	const content = outputText.length > 0 ? `${header}\n\n${outputText}` : header;
	return {
		content,
		summary: outputText,
	};
}

function renderBashBackgroundCall(
	baseDefinition: BaseBashDefinition,
	args: unknown,
	theme: Theme,
	context: BaseBashRenderContext | undefined,
): Component {
	const sanitized = sanitizeShellCallArgs(args);
	const reusableText = extractReusableText(context?.lastComponent);
	const safeContext = {
		...(context ?? {}),
		state: context?.state ?? {},
		lastComponent: reusableText,
	} as BaseBashRenderContext;
	const callComponent =
		baseDefinition.renderCall?.(
			sanitized as BashToolInput,
			theme,
			safeContext,
		) ?? new Text("", 0, 0);

	const badge = buildBackgroundBadge(args);
	if (badge === undefined) {
		return callComponent;
	}

	const container =
		context?.lastComponent instanceof Container
			? context.lastComponent
			: new Container();
	container.clear();
	container.addChild(callComponent);
	container.addChild(new Text(theme.fg("muted", badge), 0, 0));
	container.invalidate();
	return container;
}

function extractReusableText(
	lastComponent: Component | undefined,
): Text | undefined {
	if (lastComponent instanceof Text) {
		return lastComponent;
	}
	if (lastComponent instanceof Container) {
		const firstChild = lastComponent.children[0];
		if (firstChild instanceof Text) {
			return firstChild;
		}
	}
	return undefined;
}

function sanitizeShellCallArgs(args: unknown): {
	readonly command?: unknown;
	readonly timeout?: number | undefined;
} {
	if (!isRecord(args)) {
		return {};
	}
	const rawCommand = args["command"];
	const rawTimeout = args["timeout"];
	return {
		...(rawCommand === null || rawCommand === undefined
			? {}
			: { command: rawCommand }),
		...(typeof rawTimeout === "number" && Number.isFinite(rawTimeout)
			? { timeout: rawTimeout }
			: {}),
	};
}

function buildBackgroundBadge(args: unknown): string | undefined {
	if (!isRecord(args)) {
		return undefined;
	}
	const explicitBackground = args["background"] === true;
	const waitSeconds = args["wait_seconds"];
	const hasValidWait =
		typeof waitSeconds === "number" &&
		Number.isFinite(waitSeconds) &&
		waitSeconds >= 0;

	if (explicitBackground || (hasValidWait && waitSeconds === 0)) {
		return " [background]";
	}
	if (hasValidWait) {
		return ` (wait ${waitSeconds}s)`;
	}
	return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
