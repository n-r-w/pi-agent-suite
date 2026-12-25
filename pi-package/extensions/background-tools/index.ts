import { env as processEnv } from "node:process";
import type {
	BashOperations,
	ExtensionAPI,
	ExtensionContext,
	Theme,
} from "@earendil-works/pi-coding-agent";
import { isKeyRelease, matchesKey } from "@earendil-works/pi-tui";
import { getAgentRuntimeComposition } from "../../shared/agent-runtime-composition.ts";
import {
	DEFAULT_BACKGROUND_TASKS_CONFIG,
	MILLISECONDS_PER_SECOND,
	readBackgroundTasksConfig,
	resolveToolBackgroundConfig,
} from "../../shared/background-tasks/config.ts";
import {
	BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
	type BackgroundCoordinatorSnapshot,
	type BackgroundTaskCoordinator,
} from "../../shared/background-tasks/contracts.ts";
import { getOrCreateBackgroundTaskCoordinator } from "../../shared/background-tasks/coordinator.ts";
import { isInteractiveTuiSession } from "../../shared/background-tasks/session-mode.ts";
import { isChildAgentProcess } from "../../shared/child-agent-environment.ts";
import {
	acquireSessionStatusRow,
	type SessionStatusRowHandle,
} from "../../shared/session-status-panel.ts";
import { registerPackageTool } from "../../shared/tool-presentation/registry.ts";
import {
	type BashBackgroundMode,
	createBackgroundBashToolDefinition,
} from "./bash-tool.ts";
import {
	BACKGROUND_TASKS_TOOL_NAME,
	createBackgroundTasksToolDefinition,
} from "./control-tool.ts";
import { createBackgroundTaskResultRenderer } from "./message-renderer.ts";
import { RpcBashTasks } from "./rpc-bash-tasks.ts";
import { registerTasksCommand } from "./tasks-command.ts";

const BACKGROUND_STATUS_ROW_KEY = "background-tasks";
const BACKGROUND_STATUS_ROW_ORDER = 20;
const RUNNING_ICON = "⧗";

/** Optional dependencies for isolating environment and bash execution in tests. */
export interface BackgroundToolsDependencies {
	readonly env?: NodeJS.ProcessEnv | undefined;
	readonly bashOperations?: BashOperations | undefined;
}

/** Per-extension state for session configuration and presentation. */
interface ExtensionRuntimeState {
	readonly runtimeEnv: NodeJS.ProcessEnv;
	readonly dependencies: BackgroundToolsDependencies | undefined;
	/** Isolated RPC owner, independent of TUI tasks and wakeups. */
	readonly rpcTasks: RpcBashTasks;
	/** Root's shared coordinator for the existing interactive path. */
	coordinator: BackgroundTaskCoordinator | undefined;
	/** Last bash mode registered by this extension; unset before child admission. */
	bashMode: BashBackgroundMode | undefined;
	/** Active presentation row when terminal controls are enabled. */
	statusRowHandle: SessionStatusRowHandle | undefined;
	/** Releases the terminal shortcut binding. */
	terminalInputUnsubscribe: (() => void) | undefined;
	/** Releases the UI subscription and its hint timer. */
	coordinatorUnsubscribe: (() => void) | undefined;
	/** Inhibits shortcuts while an extension prompt is open. */
	activeUiPromptDepth: number;
	/** Invalidates asynchronous initialization when a session is replaced or shut down. */
	lifecycleEpoch: number;
}

/** Registers background-tools runtime lifecycle, shortcuts, status row, renderer, and bash override. */
export default function backgroundTools(
	pi: ExtensionAPI,
	dependencies?: BackgroundToolsDependencies,
): void {
	const runtimeEnv = dependencies?.env ?? processEnv;
	const isChild = isChildAgentProcess(runtimeEnv);

	pi.registerMessageRenderer(
		BACKGROUND_TASK_RESULT_CUSTOM_TYPE,
		createBackgroundTaskResultRenderer(() =>
			typeof pi.getSettings === "function" ? pi.getSettings() : undefined,
		),
	);

	const state: ExtensionRuntimeState = {
		runtimeEnv,
		dependencies,
		rpcTasks: new RpcBashTasks(),
		coordinator: isChild ? undefined : getOrCreateBackgroundTaskCoordinator(pi),
		bashMode: undefined,
		statusRowHandle: undefined,
		terminalInputUnsubscribe: undefined,
		coordinatorUnsubscribe: undefined,
		activeUiPromptDepth: 0,
		lifecycleEpoch: 0,
	};

	state.rpcTasks.bind(pi);
	pi.on("session_start", async (_event, ctx) => {
		await handleSessionStartLifecycle(pi, ctx, state, isChild);
	});
	pi.on("session_shutdown", () => {
		state.lifecycleEpoch += 1;
		state.rpcTasks.clear();
		disposeUiBindings(state);
		state.activeUiPromptDepth = 0;
		state.coordinator?.handleSessionShutdown();
		state.coordinator = undefined;
	});

	if (!isChild) {
		registerBash(pi, state, "interactive");
		registerPackageTool(
			pi,
			createBackgroundTasksToolDefinition({
				pi,
				getCoordinator: () => state.coordinator,
			}),
		);
		getAgentRuntimeComposition(pi).publishBaselineToolNames([
			BACKGROUND_TASKS_TOOL_NAME,
		]);
		registerTasksCommand(pi, () => state.coordinator);
		registerInteractiveLifecycleHandlers(pi, state);
	}
}

/** Wires the root's existing interactive task lifecycle and controls. */
function registerInteractiveLifecycleHandlers(
	pi: ExtensionAPI,
	state: ExtensionRuntimeState,
): void {
	pi.on("ui_prompt_start", () => {
		state.activeUiPromptDepth += 1;
	});
	pi.on("ui_prompt_end", () => {
		state.activeUiPromptDepth = Math.max(0, state.activeUiPromptDepth - 1);
	});
	pi.on("agent_end", (event, ctx) => {
		state.coordinator?.handleAgentEnd(event, ctx);
	});
	pi.on("session_before_compact", (event) => {
		state.coordinator?.handleSessionBeforeCompact(event.signal);
	});
	pi.on("session_compact", () => {
		state.coordinator?.handleSessionCompactEnd();
	});
	pi.on("session_compact_failed", (event) => {
		state.coordinator?.handleSessionCompactEnd(event.aborted);
	});
}

/** Resolves bash admission and presentation from Pi mode and effective session configuration. */
async function handleSessionStartLifecycle(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	state: ExtensionRuntimeState,
	isChild: boolean,
): Promise<void> {
	const epoch = ++state.lifecycleEpoch;
	state.rpcTasks.clear();
	const rpc = ctx.mode === "rpc";
	if (isChild && (!rpc || !canRegisterChildBash(pi, state.bashMode))) {
		return;
	}

	disposeUiBindings(state);
	state.activeUiPromptDepth = 0;
	const activeCoordinator = isChild
		? undefined
		: getOrCreateBackgroundTaskCoordinator(pi);
	state.coordinator = activeCoordinator;
	activeCoordinator?.handleSessionStart(ctx.sessionManager);

	const configResult = await readBackgroundTasksConfig();
	if (epoch !== state.lifecycleEpoch) {
		return;
	}
	const config =
		configResult.kind === "valid"
			? configResult.config
			: {
					...DEFAULT_BACKGROUND_TASKS_CONFIG,
					enabled: false,
				};
	activeCoordinator?.setConfig(config);
	if (configResult.kind === "invalid") {
		reportConfigIssue(ctx, configResult.issue);
	}

	const interactiveTui = isInteractiveTuiSession(ctx);
	const enabledMode = rpc ? "rpc" : "interactive";
	const bashEnabled =
		(rpc || interactiveTui) &&
		resolveToolBackgroundConfig(config, "bash").enabled;
	registerBash(pi, state, bashEnabled ? enabledMode : "none");
	if (activeCoordinator) {
		const allowControls = interactiveTui && config.enabled;
		updateBackgroundTasksToolFilter(pi, allowControls);
		if (allowControls) {
			attachSessionUiBindings(pi, ctx, activeCoordinator, state);
		}
	}
}

/** Allows a child to wrap Pi's core bash or refresh its own existing registration. */
function canRegisterChildBash(
	pi: ExtensionAPI,
	registeredMode: BashBackgroundMode | undefined,
): boolean {
	const bash = pi.getAllTools().find(({ name }) => name === "bash");
	// Pi reports our override as an extension tool after first admission.
	return (
		bash !== undefined &&
		(registeredMode !== undefined ||
			(bash.sourceInfo.source === "builtin" &&
				bash.sourceInfo.path === "builtin:bash"))
	);
}

/** Keeps the interactive control tool out of other modes. */
function updateBackgroundTasksToolFilter(
	pi: ExtensionAPI,
	allowed: boolean,
): void {
	if (
		typeof (pi as { readonly getActiveTools?: unknown }).getActiveTools ===
			"function" &&
		typeof (pi as { readonly setActiveTools?: unknown }).setActiveTools ===
			"function" &&
		typeof (pi as { readonly getAllTools?: unknown }).getAllTools === "function"
	) {
		getAgentRuntimeComposition(pi).setRestrictiveToolFilter(
			"background-tools:interactive-only",
			allowed
				? undefined
				: (toolNames) =>
						toolNames.filter((name) => name !== BACKGROUND_TASKS_TOOL_NAME),
		);
	}
}

/** Replaces the bash definition without changing Pi's active tool selection. */
function registerBash(
	pi: ExtensionAPI,
	state: ExtensionRuntimeState,
	mode: BashBackgroundMode,
): void {
	if (mode === state.bashMode) {
		return;
	}
	registerPackageTool(
		pi,
		createBackgroundBashToolDefinition({
			pi,
			env: state.runtimeEnv,
			bashOperations: state.dependencies?.bashOperations,
			backgroundMode: mode,
			launchRpcBash: (options) => state.rpcTasks.launch(options),
		}),
	);
	state.bashMode = mode;
}

function attachSessionUiBindings(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	activeCoordinator: BackgroundTaskCoordinator,
	state: ExtensionRuntimeState,
): void {
	state.statusRowHandle = acquireSessionStatusRow(pi, ctx.ui, {
		key: BACKGROUND_STATUS_ROW_KEY,
		order: BACKGROUND_STATUS_ROW_ORDER,
	});
	const { shortcut, shortcutHintDelaySeconds } = activeCoordinator.getConfig();
	const shortcutLabel = formatShortcutLabel(shortcut);
	const hintDelayMs = Math.ceil(
		shortcutHintDelaySeconds * MILLISECONDS_PER_SECOND,
	);
	let hintTimer: ReturnType<typeof setTimeout> | undefined;
	const publishStatus = (snapshot: BackgroundCoordinatorSnapshot): void => {
		clearTimeout(hintTimer);
		hintTimer = undefined;
		let oldestForegroundStart = Infinity;
		for (const task of snapshot.tasks) {
			if (task.phase === "foreground") {
				oldestForegroundStart = Math.min(oldestForegroundStart, task.startedAt);
			}
		}
		const foregroundAge = Math.max(0, Date.now() - oldestForegroundStart);
		const showHint =
			snapshot.foregroundCount > 0 && foregroundAge >= hintDelayMs;
		state.statusRowHandle?.set(
			buildStatusRowRenderer(
				snapshot.backgroundCount,
				showHint ? shortcutLabel : undefined,
			),
		);
		if (snapshot.foregroundCount > 0 && !showHint) {
			hintTimer = setTimeout(
				() => publishStatus(activeCoordinator.getSnapshot()),
				hintDelayMs - foregroundAge,
			);
		}
	};
	publishStatus(activeCoordinator.getSnapshot());
	const unsubscribe = activeCoordinator.subscribe(publishStatus);
	state.coordinatorUnsubscribe = () => {
		unsubscribe();
		clearTimeout(hintTimer);
	};

	if (typeof ctx.ui.onTerminalInput === "function") {
		state.terminalInputUnsubscribe = ctx.ui.onTerminalInput((data) => {
			if (
				state.activeUiPromptDepth > 0 ||
				isKeyRelease(data) ||
				!matchesKey(data, activeCoordinator.getConfig().shortcut) ||
				!activeCoordinator.hasForegroundBackgroundableTasks()
			) {
				return undefined;
			}
			const moved = activeCoordinator.backgroundActiveForegroundTasks();
			return moved > 0 ? { consume: true } : undefined;
		});
	}
}

function disposeUiBindings(state: ExtensionRuntimeState): void {
	state.coordinatorUnsubscribe?.();
	state.coordinatorUnsubscribe = undefined;
	state.terminalInputUnsubscribe?.();
	state.terminalInputUnsubscribe = undefined;
	state.statusRowHandle?.dispose();
	state.statusRowHandle = undefined;
}

/** Renders the background count and the shortcut hint when either is visible. */
function buildStatusRowRenderer(
	backgroundCount: number,
	shortcutLabel: string | undefined,
): ((theme: Theme, width: number) => string) | undefined {
	if (backgroundCount === 0 && shortcutLabel === undefined) {
		return undefined;
	}
	return (theme) => {
		const parts: string[] = [];
		if (backgroundCount > 0) {
			parts.push(
				`${theme.fg("dim", "Background: ")}${theme.fg("accent", RUNNING_ICON)}${theme.fg("dim", ` ${backgroundCount} running`)}`,
			);
		}
		if (shortcutLabel !== undefined) {
			parts.push(theme.fg("dim", `Press ${shortcutLabel} for background`));
		}
		return parts.join(theme.fg("dim", " · "));
	};
}

function formatShortcutLabel(shortcut: string): string {
	return shortcut
		.split("+")
		.map((part) => {
			if (part.length === 0) {
				return part;
			}
			return part.charAt(0).toUpperCase() + part.slice(1);
		})
		.join("+");
}

function reportConfigIssue(ctx: ExtensionContext, issue: string): void {
	if (ctx.hasUI && typeof ctx.ui?.notify === "function") {
		ctx.ui.notify(`[background-tools] ${issue}`, "warning");
	}
}
