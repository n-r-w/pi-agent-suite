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
import { createBackgroundBashToolDefinition } from "./bash-tool.ts";
import {
	BACKGROUND_TASKS_TOOL_NAME,
	createBackgroundTasksToolDefinition,
} from "./control-tool.ts";
import { createBackgroundTaskResultRenderer } from "./message-renderer.ts";
import { registerTasksCommand } from "./tasks-command.ts";

const BACKGROUND_STATUS_ROW_KEY = "background-tasks";
const BACKGROUND_STATUS_ROW_ORDER = 20;
const RUNNING_ICON = "⧗";

/** Optional dependencies for isolating environment and bash execution in tests. */
export interface BackgroundToolsDependencies {
	readonly env?: NodeJS.ProcessEnv | undefined;
	readonly bashOperations?: BashOperations | undefined;
}

interface ExtensionRuntimeState {
	readonly runtimeEnv: NodeJS.ProcessEnv;
	readonly dependencies: BackgroundToolsDependencies | undefined;
	coordinator: BackgroundTaskCoordinator | undefined;
	configLoadedValid: boolean;
	advertisedBashBackground: boolean;
	statusRowHandle: SessionStatusRowHandle | undefined;
	terminalInputUnsubscribe: (() => void) | undefined;
	coordinatorUnsubscribe: (() => void) | undefined;
	activeUiPromptDepth: number;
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
		coordinator: isChild ? undefined : getOrCreateBackgroundTaskCoordinator(pi),
		configLoadedValid: true,
		advertisedBashBackground: true,
		statusRowHandle: undefined,
		terminalInputUnsubscribe: undefined,
		coordinatorUnsubscribe: undefined,
		activeUiPromptDepth: 0,
		lifecycleEpoch: 0,
	};

	if (!isChild) {
		registerPackageTool(
			pi,
			createBackgroundBashToolDefinition({
				pi,
				env: runtimeEnv,
				bashOperations: dependencies?.bashOperations,
				advertiseBackground: true,
			}),
		);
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
		registerBackgroundLifecycleHandlers(pi, state);
	}
}

function registerBackgroundLifecycleHandlers(
	pi: ExtensionAPI,
	state: ExtensionRuntimeState,
): void {
	pi.on("session_start", async (_event, ctx) => {
		await handleSessionStartLifecycle(pi, ctx, state);
	});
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
	pi.on("session_shutdown", () => {
		state.lifecycleEpoch += 1;
		disposeUiBindings(state);
		state.activeUiPromptDepth = 0;
		state.coordinator?.handleSessionShutdown();
		state.coordinator = undefined;
	});
}

async function handleSessionStartLifecycle(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	state: ExtensionRuntimeState,
): Promise<void> {
	const epoch = ++state.lifecycleEpoch;
	disposeUiBindings(state);
	state.activeUiPromptDepth = 0;
	const activeCoordinator = getOrCreateBackgroundTaskCoordinator(pi);
	state.coordinator = activeCoordinator;
	activeCoordinator.handleSessionStart(ctx.sessionManager);

	const configResult = await readBackgroundTasksConfig();
	if (
		epoch !== state.lifecycleEpoch ||
		state.coordinator !== activeCoordinator
	) {
		return;
	}
	if (configResult.kind === "invalid") {
		state.configLoadedValid = false;
		activeCoordinator.setConfig({
			...DEFAULT_BACKGROUND_TASKS_CONFIG,
			enabled: false,
		});
		reportConfigIssue(ctx, configResult.issue);
	} else {
		state.configLoadedValid = true;
		activeCoordinator.setConfig(configResult.config);
	}

	const interactiveTui = isInteractiveTuiSession(ctx);
	const nextAdvertiseBashBackground =
		interactiveTui &&
		state.configLoadedValid &&
		activeCoordinator.isEnabledForTool("bash");
	if (nextAdvertiseBashBackground !== state.advertisedBashBackground) {
		state.advertisedBashBackground = nextAdvertiseBashBackground;
		registerPackageTool(
			pi,
			createBackgroundBashToolDefinition({
				pi,
				env: state.runtimeEnv,
				bashOperations: state.dependencies?.bashOperations,
				advertiseBackground: nextAdvertiseBashBackground,
			}),
		);
	}

	if (
		typeof (pi as { readonly getActiveTools?: unknown }).getActiveTools ===
			"function" &&
		typeof (pi as { readonly setActiveTools?: unknown }).setActiveTools ===
			"function" &&
		typeof (pi as { readonly getAllTools?: unknown }).getAllTools === "function"
	) {
		const allowBackgroundTasksTool =
			interactiveTui &&
			state.configLoadedValid &&
			activeCoordinator.getConfig().enabled;
		getAgentRuntimeComposition(pi).setRestrictiveToolFilter(
			"background-tools:interactive-only",
			allowBackgroundTasksTool
				? undefined
				: (toolNames) =>
						toolNames.filter((name) => name !== BACKGROUND_TASKS_TOOL_NAME),
		);
	}

	if (
		!interactiveTui ||
		!state.configLoadedValid ||
		!activeCoordinator.getConfig().enabled
	) {
		return;
	}
	attachSessionUiBindings(pi, ctx, activeCoordinator, state);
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
