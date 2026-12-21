import { join } from "node:path";
import { completeSimple as defaultCompleteSimple } from "@earendil-works/pi-ai/compat";
import type {
	AgentEndEvent,
	AgentToolResult,
	ExtensionAPI,
	ExtensionContext,
	SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { Key } from "@earendil-works/pi-tui";
import { isAbortedAgentRun } from "../../shared/agent-end-state";
import { getAgentRegistryWarningReporter } from "../../shared/agent-registry-warnings";
import {
	type AgentRuntimeComposition,
	getAgentRuntimeComposition,
	type StartupDecision,
	type StartupDecisionStatus,
} from "../../shared/agent-runtime-composition";
import { getSuiteExtensionDir } from "../../shared/agent-suite-storage";
import type { AuxiliaryLlmCompletion } from "../../shared/auxiliary-llm";
import {
	beginAsyncCallbackBuffering,
	discardBufferedAsyncCallbacks,
	finishAsyncCallbackBuffering,
} from "../../shared/background-tasks/completion-gate";
import { getBackgroundTaskCoordinator } from "../../shared/background-tasks/coordinator";
import { isInteractiveTuiSession } from "../../shared/background-tasks/session-mode";
import { createChildAuthStartupDiagnosticRecorder } from "../../shared/child-auth-startup-diagnostic";
import {
	type ChildStartupConfig,
	readChildStartupConfig,
} from "../../shared/child-startup-config";
import { isCompactionInterruptionActive } from "../../shared/compaction-trigger-protocol";
import { readFooterConfig } from "../../shared/footer-config";
import { registerKnowledgeHierarchyClient } from "../../shared/knowledge-runtime";
import { formatAgentToolPolicyIssue } from "../../shared/tool-policy";
import {
	type PackagePresentationEventBus,
	registerPackageTool,
} from "../../shared/tool-presentation/registry";
import { publishUsageEntry } from "../../shared/usage-events";
import { requestUsageSessionTotals } from "../../shared/usage-read-broker";
import type { AgentOperationResponse } from "./agent-operation-wire";
import {
	applyChildToolPolicy,
	isAgentAvailableForCaller,
	loadCallableAgents,
	type PendingChildToolPolicy,
	publishPromptContribution,
	resolveLaunchConfiguration,
	setChildToolPolicy,
} from "./agent-policy";
import {
	attachWaitTerminalInput,
	createRootFeedbackDelivery,
	type DirectWaitToolResult,
	disposeWaitTerminalInput,
	executeRootWaitWithBackground,
	type RootFeedbackDelivery,
	runQueryWithBackgroundSupport,
	subscribeActiveSubagentCount,
	subscribeSubagentControlChannels,
	type WaitUiDetachState,
} from "./background-integration";
import { readCancellationError } from "./cancellation-reason";
import {
	parseSubagentQueryRequest,
	parseSubagentStartRequest,
	parseSubagentSteerRequest,
	parseSubagentWaitRequest,
	type SubagentFailureDetails,
	type SubagentNormalResult,
	SubagentQueryParameters,
	SubagentQuerySyncParameters,
	SubagentStartParameters,
	SubagentSteerParameters,
	SubagentToolError,
	SubagentWaitParameters,
	type SubagentWaitRequest,
	SubagentWaitSyncParameters,
} from "./contracts";
import { SubagentCoordinator } from "./coordinator";
import { renderDescriptionSections } from "./description-sections";
import type {
	JournalRecord,
	LogicalSession,
	OwnerIdentity,
	SubagentFeedback,
} from "./domain";
import {
	readConfig,
	readPrompt,
	SUBAGENTS_EXTENSION_DIR,
	type SubagentsConfig,
} from "./entry-config";
import { isChildAgentEnvironment, readSubagentAgentId } from "./environment";
import { errorMessage } from "./error-message";
import { readSubagentExtensionArgs } from "./extension-config";
import { materializeForkHierarchy } from "./fork-hierarchy";
import { InvocationSupervisor } from "./invocation-supervisor";
import { parseFeedback, parseJournalRecord } from "./journal-codec";
import {
	cancelKnowledgeRuntimeOwner,
	createWorkerKnowledgeHierarchyClient,
	handleKnowledgeRuntimeRequest,
	type KnowledgeRuntimeRequestResult,
} from "./knowledge-runtime";
import { type ExitTarget, LaunchGate } from "./launch-gate";
import {
	applyLaunchedSubagent,
	applyResolvedLaunchedSubagent,
	failLaunchWhenDisabled,
	formatLaunchedSubagentIssue,
	LAUNCHED_SUBAGENT_PENDING_TOOL_OWNER,
	type PendingLaunchedSubagent,
	registerLaunchedSubagentFlag,
} from "./launched-subagent";
import { ManagementProjectionRuntime } from "./management-screen/runtime";
import {
	createManagementRetainedState,
	createManagementScreenFactory,
	findProjectionNode,
	openManagementOverlay,
} from "./management-screen/screen";
import { installSubagentStatusIndicator } from "./management-screen/status-indicator";
import {
	type ActiveOwnerSessionWriter,
	createHistoryMessage,
	type HistoryDeliveryOptions,
	SessionStore,
	SUBAGENT_HISTORY_CUSTOM_TYPE,
	SUBAGENT_JOURNAL_CUSTOM_TYPE,
} from "./persistence";
import { projectSessionDirectory } from "./project-session-directory";
import { QueryBranchAccess } from "./query-branch-access";
import type { QueryBranchResponse } from "./query-branch-wire";
import {
	renderSubagentQueryCall,
	renderSubagentQueryResult,
} from "./query-rendering";
import {
	installWorkerRuntimeBridge,
	RootRuntimeBridge,
	type RuntimeChannelFailure,
	type WorkerRuntimeBridge,
} from "./runtime-bridge";
import {
	recoverOwnerShutdown,
	recoverRootShutdown,
	recoverRuntimeFailure,
} from "./runtime-failure";
import { RuntimeFailureRecoveryTracker } from "./runtime-recovery-tracker";
import type { RuntimeRequest } from "./runtime-wire";
import {
	renderSubagentFeedback,
	renderSubagentStartCall,
	renderSubagentStartResult,
	renderSubagentSteerCall,
	renderSubagentSteerResult,
	renderSubagentWaitCall,
	renderSubagentWaitResult,
} from "./semantic-rendering.ts";
import { SessionCatalog } from "./session-catalog";
import { SessionSnapshotLoader } from "./session-snapshot-loader";
import {
	type DiscoveredToolPolicy,
	discoverToolPolicy,
} from "./startup-tool-policy";
import { executeSubagentQuery } from "./subagent-query";
import { createToolPresentationRegistry } from "./tool-rendering.ts";
import { WaitCoordinator } from "./wait-coordinator";
import { resolveWorkingDirectory } from "./working-directory";

const EXTENSION_DESCRIPTION = readPrompt("extension-description.md");
const START_DESCRIPTION = readPrompt("start-description.md");
const STEER_DESCRIPTION = readPrompt("steer-description.md");
const WAIT_DESCRIPTION = readPrompt("wait-description.md");
const QUERY_DESCRIPTION = readPrompt("query-description.md");
const QUERY_SYSTEM_PROMPT = readPrompt("query-system.md");
const SUBAGENT_TOOL_NAME_SET = new Set([
	"subagent_start",
	"subagent_steer",
	"subagent_wait",
	"subagent_query",
]);

interface RootManagementRuntime {
	readonly projection: ManagementProjectionRuntime;
	readonly factory: Parameters<ExtensionContext["ui"]["custom"]>[0];
	dispose(): void;
}

interface RootRuntime {
	readonly owner: OwnerIdentity;
	readonly writer: ActiveOwnerSessionWriter;
	readonly store: SessionStore;
	readonly coordinator: SubagentCoordinator;
	readonly supervisor: InvocationSupervisor;
	readonly recoveries: RuntimeFailureRecoveryTracker;
	readonly queryBranches: QueryBranchAccess;
	readonly feedbackDelivery: RootFeedbackDelivery;
	readonly management?: RootManagementRuntime;
	dispose(): void;
}

/** Context of one session initialization attempt. */
interface SessionInitialization {
	/** Pi extension API for the session. */
	readonly pi: ExtensionAPI;
	/** Runtime state for this extension. */
	readonly state: RuntimeState;
	/** Starter event, retained for fork materialization. */
	readonly event: SessionStartEvent;
	/** Session context supplied by Pi. */
	readonly ctx: ExtensionContext;
	/** Lifecycle epoch that owns initialization. */
	readonly epoch: number;
}

/** A startup that must wait for Pi to finish all session_start handlers. */
interface PendingSessionStartup {
	/** Session whose runtime may be initialized after discovery. */
	readonly epoch: number;
	/** Original session event, including any fork materialization requirement. */
	readonly event: SessionStartEvent;
	/** Transported child policy or standalone launch to complete. */
	readonly target:
		| { readonly kind: "child"; readonly policy: PendingChildToolPolicy }
		| { readonly kind: "standalone"; readonly policy: PendingLaunchedSubagent };
	/** Aborts observation and prevents stale completion after a lifecycle change. */
	readonly controller: AbortController;
	/** Publishes the terminal result once. */
	readonly settle: (status: StartupDecisionStatus) => void;
	/** Launch gate completion, including runtime initialization after a successful decision. */
	readonly completion: Promise<void>;
	/** Releases the gate when this lifecycle attempt no longer needs it. */
	readonly release: () => void;
	/** Joins duplicate discovery callbacks to one observation. */
	discovery?: Promise<void>;
}

/** Mutable state owned by the extension for one Pi runtime. */
interface RuntimeState extends WaitUiDetachState {
	readonly resolveConfig: () => Promise<SubagentsConfig>;
	readonly failures: Map<string, SubagentFailureDetails>;
	readonly childStartupConfig: ChildStartupConfig;
	readonly extensionArgs: readonly string[];
	readonly recordChildStartupAttempt: ReturnType<
		typeof createChildAuthStartupDiagnosticRecorder
	>;
	/** Holds input until `--subagent` is applied and ends a process that could not apply it. */
	readonly launch: LaunchGate;
	config: SubagentsConfig | undefined;
	initialization: Promise<void> | undefined;
	readonly pendingInitializations: Set<Promise<void>>;
	/** Latest startup staged for resources_discover, if this extension owns one. */
	pendingStartup?: PendingSessionStartup;
	/** Publication owned by this extension until the next lifecycle boundary. */
	startupDecision?: {
		/** Runtime that received the decision, even if another runtime replaces it. */
		readonly composition: AgentRuntimeComposition;
		/** Promise identity used to recognize the publication at cleanup. */
		readonly decision: Promise<StartupDecision>;
	};
	lifecycleEpoch: number;
	sessionActive: boolean;
	workerBridge: WorkerRuntimeBridge | undefined;
	rootRuntime: RootRuntime | undefined;
	workerWriter: ActiveOwnerSessionWriter | undefined;
	workerStore: SessionStore | undefined;
	disposeKnowledgeHierarchyClient: (() => void) | undefined;
	promptPublished: boolean;
	hideWaitTool: boolean;
	registeredInteractiveRootMode: boolean;
	registrations?: {
		readonly start: RegisteredToolDefinition;
		readonly steer: RegisteredToolDefinition;
		readonly wait: RegisteredToolDefinition;
		readonly query: RegisteredToolDefinition;
	};
	managementRegistered: boolean;
}

type RuntimeStateResolver = () => Promise<RuntimeState>;
type RegisteredToolDefinition = Parameters<ExtensionAPI["registerTool"]>[0];
type RegisteredToolExecute = RegisteredToolDefinition["execute"];
type RegisteredToolExecuteArgs = Parameters<RegisteredToolExecute>;

/** Marks internal root cancellation so the bridge returns no public subagent failure. */
class RuntimeOperationCancellationError extends Error {}

/** Keeps one registered definition mutable until Pi completes extension loading. */
type RegisteredDescription = RegisteredToolDefinition & {
	description: string;
	parameters: unknown;
};

/** Provides isolated external effects used by subagent query execution. */
interface SubagentsDependencies {
	readonly completeSimple?: AuxiliaryLlmCompletion;
	/** Receives the nonzero exit code of a failed launch, in place of the process. */
	readonly exitTarget?: ExitTarget;
}

/** Registers stable subagent tools before session runtime performs asynchronous work. */
export default async function subagents(
	pi: ExtensionAPI,
	dependencies: SubagentsDependencies = {
		completeSimple: defaultCompleteSimple,
	},
): Promise<void> {
	let configReady: Promise<SubagentsConfig> | undefined;
	const state = createInitialSubagentState(
		pi,
		dependencies,
		() =>
			configReady ??
			Promise.reject(new Error("subagent configuration is initializing")),
	);
	const resolveState = (): Promise<RuntimeState> => resolveRuntimeState(state);
	pi.registerMessageRenderer(
		SUBAGENT_HISTORY_CUSTOM_TYPE,
		renderSubagentFeedback,
	);
	const registrations = registerInitialSubagentTools(
		pi,
		resolveState,
		dependencies.completeSimple ?? defaultCompleteSimple,
		state.registeredInteractiveRootMode,
	);
	state.registrations = registrations as NonNullable<
		RuntimeState["registrations"]
	>;
	getAgentRuntimeComposition(pi).publishBaselineToolNames([
		...SUBAGENT_TOOL_NAME_SET,
	]);
	registerLaunchedSubagentFlag(pi);
	registerLifecycleHandlers(pi, state);
	configReady = readConfig();
	const config = await configReady;
	applyLoadedToolDescriptions(registrations, config, state);
}

function createInitialSubagentState(
	pi: ExtensionAPI,
	dependencies: SubagentsDependencies,
	resolveConfig: () => Promise<SubagentsConfig>,
): RuntimeState {
	return {
		resolveConfig,
		failures: new Map(),
		childStartupConfig: readChildStartupConfig(),
		extensionArgs: readSubagentExtensionArgs(),
		recordChildStartupAttempt: createChildAuthStartupDiagnosticRecorder(pi),
		launch: new LaunchGate(dependencies.exitTarget),
		config: undefined,
		initialization: undefined,
		pendingInitializations: new Set(),
		lifecycleEpoch: 0,
		sessionActive: false,
		workerBridge: undefined,
		rootRuntime: undefined,
		workerWriter: undefined,
		workerStore: undefined,
		disposeKnowledgeHierarchyClient: undefined,
		promptPublished: false,
		hideWaitTool: false,
		registeredInteractiveRootMode: !isChildAgentEnvironment(),
		managementRegistered: false,
		activeWaitDetachers: new Set(),
		activeUiPromptDepth: 0,
		pendingCtrlBConsume: false,
		inManualShortcutDispatch: false,
		terminalInputUnsubscribe: undefined,
	};
}

function registerInitialSubagentTools(
	pi: ExtensionAPI,
	resolveState: RuntimeStateResolver,
	completeSimple: AuxiliaryLlmCompletion,
	interactiveRoot: boolean,
) {
	return {
		start: registerStartTool(
			pi,
			resolveState,
			renderDescriptionSections(START_DESCRIPTION, interactiveRoot),
		),
		steer: registerSteerTool(
			pi,
			resolveState,
			renderDescriptionSections(STEER_DESCRIPTION, interactiveRoot),
		),
		wait: registerWaitTool(
			pi,
			resolveState,
			interactiveRoot ? SubagentWaitParameters : SubagentWaitSyncParameters,
			renderDescriptionSections(WAIT_DESCRIPTION, interactiveRoot),
		),
		query: registerQueryTool(pi, resolveState, completeSimple, {
			parameters: interactiveRoot
				? SubagentQueryParameters
				: SubagentQuerySyncParameters,
			description: renderDescriptionSections(
				QUERY_DESCRIPTION,
				interactiveRoot,
			),
		}),
	};
}

function applyLoadedToolDescriptions(
	registrations: ReturnType<typeof registerInitialSubagentTools>,
	config: SubagentsConfig,
	state: RuntimeState,
): void {
	const interactiveRoot = state.registeredInteractiveRootMode;
	registrations.start.description = renderDescriptionSections(
		config.startDescription ?? START_DESCRIPTION,
		interactiveRoot,
	);
	registrations.steer.description = renderDescriptionSections(
		config.steerDescription ?? STEER_DESCRIPTION,
		interactiveRoot,
	);
	registrations.wait.description = renderDescriptionSections(
		config.waitDescription ?? WAIT_DESCRIPTION,
		interactiveRoot,
	);
	registrations.query.description = renderDescriptionSections(
		config.queryDescription ?? QUERY_DESCRIPTION,
		interactiveRoot,
	);
}

/** Resolves the runtime initialized by the current session_start event. */
async function resolveRuntimeState(state: RuntimeState): Promise<RuntimeState> {
	if (!state.sessionActive || state.initialization === undefined) {
		throw new SubagentToolError(
			"start_failed",
			"Subagent tools are unavailable",
		);
	}
	const init = state.initialization;
	const epoch = state.lifecycleEpoch;
	try {
		await init;
	} catch {
		throw new SubagentToolError(
			"start_failed",
			"Subagent tools are unavailable",
		);
	}
	if (!state.sessionActive || state.launch.failed) {
		throw new SubagentToolError(
			"start_failed",
			"Subagent tools are unavailable",
		);
	}
	if (state.lifecycleEpoch === epoch) {
		return state;
	}
	if (state.initialization === init) {
		throw new SubagentToolError(
			"start_failed",
			"Subagent tools are unavailable",
		);
	}
	return resolveRuntimeState(state);
}

/** Registers session, reconciliation, shutdown, and failed-result handlers. */
function registerLifecycleHandlers(
	pi: ExtensionAPI,
	state: RuntimeState,
): void {
	pi.on("session_start", async (event, ctx) => {
		const start = state.launch.run(
			() => handleSessionStart(pi, state, event, ctx),
			(pending) => pending?.completion,
		);
		const init = start.then((pending) => pending?.completion);
		state.initialization = init;
		trackInitialization(state, init);
		await start;
	});
	pi.on("resources_discover", async (_event, ctx) => {
		const pending = state.pendingStartup;
		if (pending === undefined) {
			return;
		}
		if (pending.discovery === undefined) {
			pending.discovery = completePendingStartup(pi, state, ctx, pending);
			trackInitialization(state, pending.discovery);
		}
		await pending.discovery;
	});
	// Only wait on launch completion when a --subagent flag or staged startup barrier is active.
	pi.on("before_agent_start", async () => {
		if (
			state.pendingStartup !== undefined ||
			getAgentRuntimeComposition(pi).getLaunchedSubagentId() !== undefined
		) {
			await state.launch.wait();
		}
	});
	// Pi can accept input before session_start settles, and a failed launch must run no agent.
	pi.on("input", async () => {
		await state.launch.wait();
		return state.launch.failed ? { action: "handled" as const } : undefined;
	});
	pi.on("message_end", (_event, ctx) => reconcileRuntime(state, ctx));
	pi.on("agent_end", (event, ctx) =>
		isCompactionInterruptionActive(pi)
			? undefined
			: handleAgentEnd(state, event, ctx),
	);
	pi.on("ui_prompt_start", () => {
		state.activeUiPromptDepth += 1;
	});
	pi.on("ui_prompt_end", () => {
		state.activeUiPromptDepth = Math.max(0, state.activeUiPromptDepth - 1);
	});
	pi.on("session_before_compact", (event) =>
		beginAsyncCallbackBuffering(pi, event.signal),
	);
	pi.on("session_compact", () => finishAsyncCallbackBuffering(pi));
	pi.on("session_compact_failed", (event) =>
		finishAsyncCallbackBuffering(pi, event.aborted),
	);
	pi.on("session_shutdown", (_event, ctx) => {
		discardBufferedAsyncCallbacks(pi);
		cancelSessionStartup(state);
		return handleSessionShutdown(state, ctx);
	});
	pi.on("tool_result", (event) => {
		if (!SUBAGENT_TOOL_NAME_SET.has(event.toolName) || !event.isError) {
			return undefined;
		}
		const failure = state.failures.get(event.toolCallId);
		if (failure === undefined) {
			return undefined;
		}
		state.failures.delete(event.toolCallId);
		return { details: failure, isError: true };
	});
}

/** Initializes either the worker adapter or the root runtime for one Pi session. */
async function handleSessionStart(
	pi: ExtensionAPI,
	state: RuntimeState,
	event: SessionStartEvent,
	ctx: ExtensionContext,
): Promise<PendingSessionStartup | undefined> {
	cancelSessionStartup(state);
	const epoch = ++state.lifecycleEpoch;
	state.sessionActive = true;
	state.rootRuntime?.dispose();
	state.rootRuntime = undefined;
	disposeWaitTerminalInput(state);
	state.activeUiPromptDepth = 0;
	state.pendingCtrlBConsume = false;
	state.inManualShortcutDispatch = false;
	getAgentRegistryWarningReporter(pi, ctx);
	const config = await state.resolveConfig();
	if (state.lifecycleEpoch !== epoch) {
		return undefined;
	}
	state.config = config;
	const composition = getAgentRuntimeComposition(pi);
	const rejectStartup = () =>
		publishStartupDecision(
			composition,
			state,
			Promise.resolve({ status: "fatal" }),
		);
	const publishLaunchFailure = () => {
		const { failed } = state.launch;
		if (failed) {
			rejectStartup();
		}
		return failed;
	};
	if (!config.enabled) {
		if (config.issue !== undefined && ctx.hasUI) {
			ctx.ui.notify(config.issue, "error");
		}
		failLaunchWhenDisabled(pi, ctx, state.launch, config.issue);
		publishLaunchFailure();
		return undefined;
	}
	state.workerBridge ??= installWorkerRuntimeBridge();
	publishSessionToolPresentation(pi, state, ctx, config);
	const session = { pi, state, event, ctx, epoch };
	let policy: PendingChildToolPolicy | undefined;
	try {
		policy = applyChildToolPolicy(pi);
	} catch (error) {
		rejectStartup();
		throw error;
	}
	if (policy !== undefined) {
		return stagePendingStartup(session, {
			kind: "child",
			policy,
		});
	}
	if (state.workerBridge === undefined) {
		const launch = await applyLaunchedSubagent(pi, ctx, state.launch);
		if (state.lifecycleEpoch !== epoch || publishLaunchFailure()) {
			return undefined;
		}
		if (launch !== undefined) {
			composition.setRestrictiveToolPatterns(
				LAUNCHED_SUBAGENT_PENDING_TOOL_OWNER,
				[],
			);
			return stagePendingStartup(session, {
				kind: "standalone",
				policy: launch,
			});
		}
	}
	await initializeSessionRuntime(session);
	return undefined;
}

/** Publishes mode- and depth-aware presentation before policy validation. */
function publishSessionToolPresentation(
	pi: ExtensionAPI,
	state: RuntimeState,
	ctx: ExtensionContext,
	config: SubagentsConfig,
): void {
	state.hideWaitTool =
		isInteractiveTuiSession(ctx) &&
		!isChildAgentEnvironment() &&
		state.workerBridge === undefined;
	syncSubagentToolDefinitionsForMode(pi, state);
	const wasPromptPublished = state.promptPublished;
	if (!wasPromptPublished) {
		publishPromptContribution(
			pi,
			config.maxDepth,
			config.extensionDescription ?? EXTENSION_DESCRIPTION,
			() => state.hideWaitTool,
		);
		state.promptPublished = true;
	} else {
		getAgentRuntimeComposition(pi).reconcileActiveTools();
	}
}

/** Tracks active initialization for shutdown without swallowing the hook's own error. */
function trackInitialization(
	state: RuntimeState,
	initialization: Promise<void>,
): void {
	const tracked = initialization.then(forget, forget);
	state.pendingInitializations.add(tracked);
	function forget(): void {
		state.pendingInitializations.delete(tracked);
	}
}

/** Registers the startup decision without beginning observation in session_start. */
function stagePendingStartup(
	{ pi, state, event, epoch }: SessionInitialization,
	target: PendingSessionStartup["target"],
): PendingSessionStartup {
	const decision = Promise.withResolvers<StartupDecision>();
	const completion = Promise.withResolvers<void>();
	const pending: PendingSessionStartup = {
		epoch,
		event,
		target,
		controller: new AbortController(),
		settle: (status) => decision.resolve({ status }),
		completion: completion.promise,
		release: () => completion.resolve(),
	};
	state.pendingStartup = pending;
	publishStartupDecision(
		getAgentRuntimeComposition(pi),
		state,
		decision.promise,
	);
	return pending;
}

/** Shares the policy outcome with workflow and retains its identity for cleanup. */
function publishStartupDecision(
	composition: AgentRuntimeComposition,
	state: RuntimeState,
	decision: Promise<StartupDecision>,
): void {
	state.startupDecision = { composition, decision };
	composition.registerStartupDecision(
		composition.allocateStartupDecisionEpoch(),
		decision,
	);
}

/** Cancels this extension's older startup without disturbing a different startup producer. */
function cancelSessionStartup(state: RuntimeState): void {
	const publication = state.startupDecision;
	if (publication === undefined) {
		return;
	}
	delete state.startupDecision;
	const { composition, decision } = publication;
	const pending = state.pendingStartup;
	if (pending !== undefined) {
		delete state.pendingStartup;
		pending.controller.abort();
		pending.settle("cancelled");
		pending.release();
		if (pending.target.kind === "standalone") {
			composition.setRestrictiveToolPatterns(
				LAUNCHED_SUBAGENT_PENDING_TOOL_OWNER,
				undefined,
			);
		}
	}
	if (composition.getPendingStartupDecision() === decision) {
		composition.allocateStartupDecisionEpoch();
	}
}

/** Completes policy validation after Pi's built-in MCP session_start has run. */
async function completePendingStartup(
	pi: ExtensionAPI,
	state: RuntimeState,
	ctx: ExtensionContext,
	pending: PendingSessionStartup,
): Promise<void> {
	const {
		target,
		epoch,
		event,
		controller: { signal },
	} = pending;
	const isCurrent = () => state.lifecycleEpoch === epoch && !signal.aborted;
	try {
		const result: DiscoveredToolPolicy = await discoverToolPolicy(
			pi,
			ctx,
			target.policy.patterns,
			signal,
		).catch((error: unknown) => ({ issue: errorMessage(error) }));
		if (!isCurrent() || "cancelled" in result) {
			pending.settle("cancelled");
			return;
		}
		if ("issue" in result) {
			pending.settle("fatal");
			if (target.kind === "child") {
				const { agentId, filePath } = target.policy;
				throw new Error(
					formatAgentToolPolicyIssue(agentId, filePath, result.issue),
				);
			}
			state.launch.fail(
				ctx,
				formatLaunchedSubagentIssue(target.policy.agent, result.issue),
			);
			return;
		}
		if (target.kind === "child") {
			setChildToolPolicy(pi, result.tools, target.policy.patterns);
		} else {
			await applyResolvedLaunchedSubagent(state.launch, {
				pi,
				ctx,
				agent: target.policy.agent,
				tools: result.tools,
				signal,
			});
			if (!isCurrent()) {
				return;
			}
			if (state.launch.failed) {
				pending.settle("fatal");
				return;
			}
		}
		pending.settle("ready");
		await initializeSessionRuntime({ pi, state, event, ctx, epoch });
	} finally {
		pending.release();
	}
}

/** Initializes the appropriate runtime only once startup policy has passed. */
async function initializeSessionRuntime(
	session: SessionInitialization,
): Promise<void> {
	const { pi, state, ctx, epoch } = session;
	if (state.workerBridge === undefined) {
		await initializeRootSession(session);
	} else {
		await initializeWorkerSession({
			pi,
			state,
			ctx,
			workerBridge: state.workerBridge,
			epoch,
		});
	}
}

/** Creates and publishes the root runtime after launch validation. */
async function initializeRootSession(
	options: SessionInitialization,
): Promise<void> {
	const { pi, state, event, ctx, epoch } = options;
	if (event.reason === "fork") {
		materializeForkHierarchy(ctx.sessionManager, (snapshot) => {
			pi.appendEntry(SUBAGENT_JOURNAL_CUSTOM_TYPE, snapshot);
		});
	}
	const runtime = await createRootRuntime(pi, ctx, state);
	if (state.lifecycleEpoch !== epoch) {
		runtime.dispose();
		runtime.store.unregisterActive(runtime.owner.ownerPiSessionId);
		return;
	}
	state.rootRuntime = runtime;
	if (!isChildAgentEnvironment()) {
		attachWaitTerminalInput(pi, ctx, state);
	}
	registerManagementEntries(pi, state, ctx);
}

async function initializeWorkerSession(options: {
	readonly pi: ExtensionAPI;
	readonly state: RuntimeState;
	readonly ctx: ExtensionContext;
	readonly workerBridge: WorkerRuntimeBridge;
	readonly epoch: number;
}): Promise<void> {
	const { pi, state, ctx, workerBridge, epoch } = options;
	const owner = ownerFromContext(ctx);
	const store = new SessionStore();
	const writer = createActiveWriter(pi, ctx, owner);
	state.workerStore = store;
	state.workerWriter = writer;
	store.registerActive(writer);
	workerBridge.activate(owner, (operation, payload) =>
		handleWorkerCommand(operation, payload, owner, store),
	);
	state.disposeKnowledgeHierarchyClient?.();
	state.disposeKnowledgeHierarchyClient = registerKnowledgeHierarchyClient(
		pi,
		createWorkerKnowledgeHierarchyClient(workerBridge),
	);
	await store.reconcileActive(writer, { recoverUndeliveredFeedback: true });
	if (state.lifecycleEpoch !== epoch) {
		state.disposeKnowledgeHierarchyClient?.();
		state.disposeKnowledgeHierarchyClient = undefined;
		store.unregisterActive(ctx.sessionManager.getSessionId());
	}
}

/** Reconciles pending feedback after Pi persists a message event. */
async function reconcileRuntime(
	state: RuntimeState,
	ctx: ExtensionContext,
): Promise<void> {
	if (state.workerWriter !== undefined && state.workerStore !== undefined) {
		await state.workerStore.reconcileActive(state.workerWriter);
		return;
	}
	if (
		state.rootRuntime !== undefined &&
		state.rootRuntime.owner.ownerPiSessionId ===
			ctx.sessionManager.getSessionId()
	) {
		await state.rootRuntime.store.reconcileActive(state.rootRuntime.writer);
	}
}

/** Stops root-owned background work when Pi aborts the active main-agent run. */
async function handleAgentEnd(
	state: RuntimeState,
	event: AgentEndEvent,
	ctx: ExtensionContext,
): Promise<void> {
	const rootRuntime = state.rootRuntime;
	if (
		state.workerBridge !== undefined ||
		rootRuntime === undefined ||
		(!isAbortedAgentRun(event) && ctx.signal?.aborted !== true)
	) {
		return;
	}
	rootRuntime.recoveries.start(() =>
		recoverRootShutdown({
			coordinator: rootRuntime.coordinator,
			store: rootRuntime.store,
			owner: rootRuntime.owner,
		}),
	);
	await rootRuntime.recoveries.drain();
}

/** Stops direct-owner work before releasing its sole session writer. */
async function handleSessionShutdown(
	state: RuntimeState,
	ctx: ExtensionContext,
): Promise<void> {
	state.sessionActive = false;
	state.initialization = undefined;
	state.lifecycleEpoch += 1;
	disposeWaitTerminalInput(state);
	state.activeUiPromptDepth = 0;
	state.pendingCtrlBConsume = false;
	state.inManualShortcutDispatch = false;
	await disposeCurrentRootRuntime(state);
	if (state.pendingInitializations.size > 0) {
		await Promise.allSettled([...state.pendingInitializations]);
		disposeWaitTerminalInput(state);
		await disposeCurrentRootRuntime(state);
	}
	if (state.workerBridge !== undefined && state.workerWriter !== undefined) {
		try {
			await state.workerBridge.request("owner_stopping", {});
		} finally {
			state.disposeKnowledgeHierarchyClient?.();
			state.disposeKnowledgeHierarchyClient = undefined;
			state.workerStore?.unregisterActive(ctx.sessionManager.getSessionId());
		}
	}
}

async function disposeCurrentRootRuntime(state: RuntimeState): Promise<void> {
	const rootRuntime = state.rootRuntime;
	if (rootRuntime === undefined) {
		return;
	}
	rootRuntime.dispose();
	// Root disposal closes recovery admission before joining closure and admitted work.
	await rootRuntime.recoveries.closeAndDrain(() =>
		recoverRootShutdown({
			coordinator: rootRuntime.coordinator,
			store: rootRuntime.store,
			owner: rootRuntime.owner,
		}),
	);
	rootRuntime.store.unregisterActive(rootRuntime.owner.ownerPiSessionId);
	if (state.rootRuntime === rootRuntime) {
		state.rootRuntime = undefined;
	}
}

async function ensureRootRuntime(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	state: RuntimeState,
): Promise<RootRuntime> {
	if (!state.sessionActive) {
		throw new SubagentToolError(
			"start_failed",
			"Subagent runtime was shut down",
		);
	}
	if (
		state.rootRuntime !== undefined &&
		!state.rootRuntime.feedbackDelivery.isDisposed()
	) {
		return state.rootRuntime;
	}
	const epoch = state.lifecycleEpoch;
	const runtime = await createRootRuntime(pi, ctx, state);
	if (!state.sessionActive || state.lifecycleEpoch !== epoch) {
		runtime.dispose();
		runtime.store.unregisterActive(runtime.owner.ownerPiSessionId);
		throw new SubagentToolError(
			"start_failed",
			"Subagent runtime was shut down during initialization",
		);
	}
	if (
		state.rootRuntime === undefined ||
		state.rootRuntime.feedbackDelivery.isDisposed()
	) {
		state.rootRuntime = runtime;
	}
	if (state.rootRuntime !== runtime) {
		runtime.dispose();
		runtime.store.unregisterActive(runtime.owner.ownerPiSessionId);
	}
	return state.rootRuntime;
}

/** Registers non-blocking new-session acceptance. */
function registerStartTool(
	pi: ExtensionAPI,
	resolveState: RuntimeStateResolver,
	description: string,
): RegisteredDescription {
	return registerTool(pi, {
		name: "subagent_start",
		label: "Start subagent",
		description,
		parameters: SubagentStartParameters,
		prepareArguments: parseSubagentStartRequest,
		renderCall: renderSubagentStartCall,
		renderResult: renderSubagentStartResult,
		execute: async (...args) => {
			const [toolCallId, rawParams, signal, , ctx] = args;
			const request = parseSubagentStartRequest(rawParams);
			return executeTool(toolCallId, resolveState, signal, async (state) => {
				if (state.workerBridge !== undefined) {
					return state.workerBridge.requestOperation(
						{
							toolName: "subagent_start",
							toolCallId,
							params: request,
						},
						signal,
					);
				}
				const rootRuntime = await ensureRootRuntime(pi, ctx, state);
				const result = await rootRuntime.coordinator.start(
					rootRuntime.owner,
					request,
					{
						...(signal === undefined ? {} : { signal }),
						operationCorrelation: { requestId: toolCallId, toolCallId },
					},
				);
				return {
					kind: "ok",
					result,
					evidence: rootRuntime.coordinator.acceptedPresentationEvidence(
						rootRuntime.owner,
						result.sessionId,
					),
				};
			});
		},
	});
}

/** Registers active steering and terminal continuation. */
function registerSteerTool(
	pi: ExtensionAPI,
	resolveState: RuntimeStateResolver,
	description: string,
): RegisteredDescription {
	return registerTool(pi, {
		name: "subagent_steer",
		label: "Steer subagent",
		description,
		parameters: SubagentSteerParameters,
		renderCall: renderSubagentSteerCall,
		renderResult: renderSubagentSteerResult,
		execute: async (...args) => {
			const [toolCallId, rawParams, signal, , ctx] = args;
			const request = parseSubagentSteerRequest(rawParams);
			return executeTool(toolCallId, resolveState, signal, async (state) => {
				if (state.workerBridge !== undefined) {
					return state.workerBridge.requestOperation(
						{
							toolName: "subagent_steer",
							toolCallId,
							params: request,
						},
						signal,
					);
				}
				const rootRuntime = await ensureRootRuntime(pi, ctx, state);
				const result = await rootRuntime.coordinator.steer(
					rootRuntime.owner,
					request,
					{
						...(signal === undefined ? {} : { signal }),
						operationCorrelation: { requestId: toolCallId, toolCallId },
					},
				);
				return {
					kind: "ok",
					result,
					evidence: rootRuntime.coordinator.acceptedPresentationEvidence(
						rootRuntime.owner,
						result.sessionId,
					),
				};
			});
		},
	});
}

/** Registers one owner-scoped wait that never changes child execution. */
function registerWaitTool(
	pi: ExtensionAPI,
	resolveState: RuntimeStateResolver,
	parameters: typeof SubagentWaitParameters | typeof SubagentWaitSyncParameters,
	description: string,
): RegisteredDescription {
	return registerTool(pi, {
		name: "subagent_wait",
		label: "Wait for subagents",
		description,
		parameters,
		renderCall: renderSubagentWaitCall,
		renderResult: renderSubagentWaitResult,
		execute: async (...args) => {
			const [toolCallId, rawParams, signal, , ctx] = args;
			const request = parseSubagentWaitRequest(rawParams);
			return executeTool(toolCallId, resolveState, signal, async (state) => {
				if (state.workerBridge !== undefined) {
					const response = await state.workerBridge.requestWait(
						{
							toolName: "subagent_wait",
							toolCallId,
							params: request,
						},
						signal,
					);
					return response;
				}
				const rootRuntime = await ensureRootRuntime(pi, ctx, state);
				if (isChildAgentEnvironment()) {
					const result = await executeRootWait({
						coordinator: rootRuntime.coordinator,
						owner: rootRuntime.owner,
						request,
						execution: { toolCallId, requestId: toolCallId },
						signal,
					});
					const evidence = rootRuntime.coordinator.takeWaitEvidence(toolCallId);
					return evidence === undefined
						? { kind: "ok", result }
						: { kind: "ok", result, evidence };
				}
				return await executeRootWaitWithBackground({
					pi,
					interactiveTui: isInteractiveTuiSession(ctx),
					state,
					coordinator: rootRuntime.coordinator,
					owner: rootRuntime.owner,
					request,
					execution: { toolCallId, requestId: toolCallId },
					signal,
				});
			});
		},
	});
}

/** Registers one saved-session query whose model request stays in the caller process. */
function registerQueryTool(
	pi: ExtensionAPI,
	resolveState: RuntimeStateResolver,
	completeSimple: AuxiliaryLlmCompletion,
	options: {
		readonly parameters:
			| typeof SubagentQueryParameters
			| typeof SubagentQuerySyncParameters;
		readonly description: string;
	},
): RegisteredDescription {
	return registerTool(pi, {
		name: "subagent_query",
		label: "Query subagent session",
		description: options.description,
		parameters: options.parameters,
		renderCall: renderSubagentQueryCall,
		renderResult: renderSubagentQueryResult,
		execute: (...args) =>
			executeQueryTool(pi, resolveState, completeSimple, args),
	});
}

/** Executes one validated query and preserves cancellation identity. */
async function executeQueryTool(
	pi: ExtensionAPI,
	resolveState: RuntimeStateResolver,
	completeSimple: AuxiliaryLlmCompletion,
	args: RegisteredToolExecuteArgs,
): Promise<AgentToolResult<unknown>> {
	const startedAt = performance.now();
	const [toolCallId, rawParams, signal, onUpdate, ctx] = args;
	const request = parseSubagentQueryRequest(rawParams);
	try {
		const state = await resolveState();
		const config = state.config;
		if (config === undefined || !config.enabled) {
			throw new SubagentToolError(
				"query_failed",
				"Subagent queries are unavailable",
			);
		}
		const modelConfig = config.query?.model;
		const runQuery = async (
			taskSignal: AbortSignal | undefined,
		): Promise<AgentToolResult<unknown>> => {
			const branchResponse = await loadQueryBranch(
				pi,
				ctx,
				state,
				request.sessionId,
			);
			if (branchResponse.kind === "failed") {
				throw new SubagentToolError(
					branchResponse.failure.code,
					branchResponse.failure.message,
				);
			}
			const result = await executeSubagentQuery({
				completeSimple,
				ctx,
				pi,
				branchEntries: branchResponse.branch,
				question: request.question,
				systemPrompt: config.query?.systemPrompt ?? QUERY_SYSTEM_PROMPT,
				currentThinkingLevel: pi.getThinkingLevel(),
				...(modelConfig === undefined ? {} : { modelConfig }),
				...(taskSignal === undefined ? {} : { signal: taskSignal }),
			});
			if (result.kind === "issue") {
				throw new SubagentToolError("query_failed", result.issue);
			}
			return {
				content: [{ type: "text", text: result.answer }],
				details: {
					answer: result.answer,
					elapsedMs: performance.now() - startedAt,
				},
			};
		};
		if (state.workerBridge !== undefined || isChildAgentEnvironment()) {
			return await runQuery(signal);
		}
		return await runQueryWithBackgroundSupport({
			pi,
			ctx,
			toolCallId,
			request,
			signal,
			onUpdate,
			runQuery,
		});
	} catch (error) {
		if (signal?.aborted) {
			const cancellation = readCancellationError(signal);
			throw error === cancellation ? error : cancellation;
		}
		if (error instanceof SubagentToolError) {
			throw error;
		}
		throw new SubagentToolError("query_failed", errorMessage(error));
	}
}

/** Loads one query branch through the caller's process-specific route. */
async function loadQueryBranch(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	state: RuntimeState,
	sessionId: number,
): Promise<QueryBranchResponse> {
	return state.workerBridge === undefined
		? loadRootQueryBranch(pi, ctx, state, sessionId)
		: state.workerBridge.request("query_branch", { sessionId });
}

/** Resolves the mode-independent root branch-access owner on first use. */
async function loadRootQueryBranch(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	state: RuntimeState,
	sessionId: number,
) {
	const rootRuntime = await ensureRootRuntime(pi, ctx, state);
	return rootRuntime.queryBranches.load(rootRuntime.owner, sessionId);
}

/** Races root feedback with one serialized exact wait cancellation transition. */
async function executeRootWait({
	coordinator,
	owner,
	request,
	execution,
	signal,
}: {
	readonly coordinator: SubagentCoordinator;
	readonly owner: OwnerIdentity;
	readonly request: SubagentWaitRequest;
	readonly execution: {
		readonly toolCallId: string;
		readonly requestId: string;
	};
	readonly signal: AbortSignal | undefined;
}): Promise<SubagentNormalResult> {
	if (signal?.aborted) {
		throw readCancellationError(signal);
	}
	const pending = coordinator.wait(owner, request, execution);
	if (signal === undefined) {
		return pending;
	}
	let cancel = (): void => undefined;
	const cancellation = new Promise<SubagentNormalResult>((resolve, reject) => {
		cancel = () => {
			// Coordinator admission, timer, and resolver end before rejection is observable.
			coordinator
				.cancelWait(owner, execution, readCancellationError(signal))
				.then(() => pending)
				.then(resolve, reject);
		};
		signal.addEventListener("abort", cancel, { once: true });
	});
	try {
		return await Promise.race([pending, cancellation]);
	} finally {
		signal.removeEventListener("abort", cancel);
	}
}

/** Registers one subagent tool without attaching execution renderers. */
function registerTool(
	pi: ExtensionAPI,
	definition: Parameters<ExtensionAPI["registerTool"]>[0],
): RegisteredDescription {
	const registeredDefinition = {
		...definition,
		executionMode: "parallel" as const,
	};
	registerPackageTool(pi, registeredDefinition);
	return registeredDefinition;
}

/** Updates registered tool descriptions and schemas when session interactivity changes. */
function syncSubagentToolDefinitionsForMode(
	pi: ExtensionAPI,
	state: RuntimeState,
): void {
	const interactiveRoot = state.hideWaitTool;
	if (state.registrations === undefined) {
		return;
	}
	const modeChanged = state.registeredInteractiveRootMode !== interactiveRoot;
	state.registeredInteractiveRootMode = interactiveRoot;
	const { start, steer, wait, query } = state.registrations;
	syncSubagentBackgroundSchemas(pi, interactiveRoot, wait, query);
	if (modeChanged) {
		for (const [tool, template] of [
			[start, state.config?.startDescription ?? START_DESCRIPTION],
			[steer, state.config?.steerDescription ?? STEER_DESCRIPTION],
			[wait, state.config?.waitDescription ?? WAIT_DESCRIPTION],
			[query, state.config?.queryDescription ?? QUERY_DESCRIPTION],
		] as const) {
			const nextDescription = renderDescriptionSections(
				template,
				interactiveRoot,
			);
			if (tool.description !== nextDescription) {
				tool.description = nextDescription;
				registerPackageTool(pi, tool);
			}
		}
	}
}

/** Publishes wait and query parameters according to each tool’s effective execution policy. */
function syncSubagentBackgroundSchemas(
	pi: ExtensionAPI,
	interactiveRoot: boolean,
	wait: RegisteredToolDefinition,
	query: RegisteredToolDefinition,
): void {
	const bg = getBackgroundTaskCoordinator(pi);
	const waitParams =
		interactiveRoot && (bg?.isEnabledForTool("subagent_wait") ?? true)
			? SubagentWaitParameters
			: SubagentWaitSyncParameters;
	const queryParams =
		interactiveRoot && bg?.isEnabledForTool("subagent_query")
			? SubagentQueryParameters
			: SubagentQuerySyncParameters;
	for (const [tool, parameters] of [
		[wait, waitParams],
		[query, queryParams],
	] as const) {
		if (tool.parameters !== parameters) {
			tool.parameters = parameters as RegisteredToolDefinition["parameters"];
			registerPackageTool(pi, tool);
		}
	}
}

/** Executes one operation and preserves stable failure details for tool_result. */
async function executeTool(
	toolCallId: string,
	resolveState: RuntimeStateResolver,
	signal: AbortSignal | undefined,
	operation: (
		state: RuntimeState,
		config: SubagentsConfig,
	) => Promise<AgentOperationResponse | DirectWaitToolResult>,
): Promise<AgentToolResult<unknown>> {
	let state: RuntimeState | undefined;
	try {
		// Execution resolves initialized state after registration has already entered Pi's tool snapshot.
		state = await resolveState();
		const config = state.config;
		if (config === undefined || !config.enabled) {
			throw new SubagentToolError(
				"start_failed",
				"Subagent tools are unavailable",
			);
		}
		const response = await operation(state, config);
		if (response.kind === "direct") {
			return response.toolResult;
		}
		if (response.kind === "failed") {
			throw new SubagentToolError(
				response.failure.code,
				response.failure.message,
			);
		}
		return {
			content: [{ type: "text", text: JSON.stringify(response.result) }],
			details:
				response.evidence === undefined
					? response.result
					: { ...response.result, ...response.evidence },
		};
	} catch (error) {
		if (signal?.aborted && error === readCancellationError(signal)) {
			throw error;
		}
		const failure =
			error instanceof SubagentToolError
				? error.details
				: new SubagentToolError("start_failed", errorMessage(error)).details;
		state?.failures.set(toolCallId, failure);
		throw new SubagentToolError(failure.code, failure.message);
	}
}

/** Supplies one immediate caller's project directory and callable agent definitions. */
interface CallerProject {
	readonly cwd: string;
	readonly agents: Awaited<ReturnType<typeof loadCallableAgents>>;
}

/** Loads each caller's project agents while preserving the root runtime's existing registry snapshot. */
async function createCallerProjectLoader(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	catalog: SessionCatalog,
): Promise<(caller: OwnerIdentity) => Promise<CallerProject>> {
	const rootCwd = ctx.cwd;
	const reportWarning = getAgentRegistryWarningReporter(pi, ctx);
	const agents = await loadCallableAgents(rootCwd, reportWarning);
	return async (caller) => {
		const physicalRootCwd = resolveWorkingDirectory(rootCwd);
		const cwd = resolveWorkingDirectory(
			catalog
				.listAll()
				.find((session) => session.childPiSessionId === caller.ownerPiSessionId)
				?.cwd ?? physicalRootCwd,
		);
		return {
			cwd,
			agents:
				cwd === physicalRootCwd
					? agents
					: await loadCallableAgents(cwd, reportWarning),
		};
	};
}

/** Creates one root coordinator, supervisor, persistence owner, and reconstruction state. */
async function createRootRuntime(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	state: Pick<
		RuntimeState,
		| "childStartupConfig"
		| "recordChildStartupAttempt"
		| "extensionArgs"
		| "rootRuntime"
	>,
): Promise<RootRuntime> {
	const owner = ownerFromContext(ctx);
	let rootRuntimeRef: RootRuntime | undefined;
	const feedbackDelivery = createRootFeedbackDelivery(
		pi,
		() => rootRuntimeRef !== undefined && state.rootRuntime === rootRuntimeRef,
	);
	const isChild = isChildAgentEnvironment();
	const deliverLive =
		!isChild && isInteractiveTuiSession(ctx)
			? feedbackDelivery.deliverLive
			: undefined;
	const writer = createActiveWriter(pi, ctx, owner, deliverLive);
	const bridge = new RootRuntimeBridge();
	let supervisor: InvocationSupervisor | undefined;
	const store = createRootSessionStore(bridge, () => supervisor);
	store.registerActive(writer);
	const catalog = new SessionCatalog();
	const loadCallerProject = await createCallerProjectLoader(pi, ctx, catalog);
	const sessionSnapshots = new SessionSnapshotLoader();
	const queryBranches = new QueryBranchAccess(catalog, sessionSnapshots);
	const recoveries = new RuntimeFailureRecoveryTracker();
	let coordinator: SubagentCoordinator | undefined;
	supervisor = createRootSupervisor({
		pi,
		ctx,
		loadCallerProject,
		bridge,
		store,
		recoveries,
		queryBranches,
		childStartupConfig: state.childStartupConfig,
		extensionArgs: state.extensionArgs,
		recordChildStartupAttempt: state.recordChildStartupAttempt,
		getCoordinator: () => requireCoordinator(coordinator),
	});
	coordinator = createRootCoordinator({
		pi,
		owner,
		loadCallerProject,
		catalog,
		supervisor,
		store,
	});
	addReconstructedSessions(catalog, await store.reconstructActive(writer));
	coordinator.registerOwner(owner);
	const runtime = await finalizeRootRuntime({
		pi,
		ctx,
		owner,
		writer,
		store,
		catalog,
		coordinator,
		supervisor,
		recoveries,
		queryBranches,
		sessionSnapshots,
		feedbackDelivery,
		isChild,
	});
	rootRuntimeRef = runtime;
	return runtime;
}

async function finalizeRootRuntime(options: {
	readonly pi: ExtensionAPI;
	readonly ctx: ExtensionContext;
	readonly owner: OwnerIdentity;
	readonly writer: ActiveOwnerSessionWriter;
	readonly store: SessionStore;
	readonly catalog: SessionCatalog;
	readonly coordinator: SubagentCoordinator;
	readonly supervisor: InvocationSupervisor;
	readonly recoveries: RuntimeFailureRecoveryTracker;
	readonly queryBranches: QueryBranchAccess;
	readonly sessionSnapshots: SessionSnapshotLoader;
	readonly feedbackDelivery: RootFeedbackDelivery;
	readonly isChild: boolean;
}): Promise<RootRuntime> {
	const management = await createRootManagementIfTui({
		pi: options.pi,
		ctx: options.ctx,
		owner: options.owner,
		catalog: options.catalog,
		coordinator: options.coordinator,
		supervisor: options.supervisor,
		sessionSnapshots: options.sessionSnapshots,
	});
	return assembleRootRuntime({
		pi: options.pi,
		owner: options.owner,
		writer: options.writer,
		store: options.store,
		catalog: options.catalog,
		coordinator: options.coordinator,
		supervisor: options.supervisor,
		recoveries: options.recoveries,
		queryBranches: options.queryBranches,
		feedbackDelivery: options.feedbackDelivery,
		isChild: options.isChild,
		management,
	});
}

function assembleRootRuntime(options: {
	readonly pi: ExtensionAPI;
	readonly owner: OwnerIdentity;
	readonly writer: ActiveOwnerSessionWriter;
	readonly store: SessionStore;
	readonly catalog: SessionCatalog;
	readonly coordinator: SubagentCoordinator;
	readonly supervisor: InvocationSupervisor;
	readonly recoveries: RuntimeFailureRecoveryTracker;
	readonly queryBranches: QueryBranchAccess;
	readonly feedbackDelivery: RootFeedbackDelivery;
	readonly isChild: boolean;
	readonly management: RootManagementRuntime | undefined;
}): RootRuntime {
	const unsubscribeActiveCount = options.isChild
		? undefined
		: subscribeActiveSubagentCount(options.pi, options.coordinator, () =>
				options.feedbackDelivery.isDisposed(),
			);
	const unsubscribeControlChannels = options.isChild
		? undefined
		: subscribeSubagentControlChannels({
				pi: options.pi,
				coordinator: options.coordinator,
				catalog: options.catalog,
				owner: options.owner,
				feedbackDelivery: options.feedbackDelivery,
				isDisposed: () => options.feedbackDelivery.isDisposed(),
			});
	return {
		owner: options.owner,
		writer: options.writer,
		store: options.store,
		coordinator: options.coordinator,
		supervisor: options.supervisor,
		recoveries: options.recoveries,
		queryBranches: options.queryBranches,
		feedbackDelivery: options.feedbackDelivery,
		...(options.management === undefined
			? {}
			: { management: options.management }),
		dispose(): void {
			options.feedbackDelivery.dispose();
			unsubscribeActiveCount?.();
			unsubscribeControlChannels?.();
			options.management?.dispose();
		},
	};
}

async function createRootManagementIfTui(options: {
	readonly pi: ExtensionAPI;
	readonly ctx: ExtensionContext;
	readonly owner: OwnerIdentity;
	readonly catalog: SessionCatalog;
	readonly coordinator: SubagentCoordinator;
	readonly supervisor: InvocationSupervisor;
	readonly sessionSnapshots: SessionSnapshotLoader;
}): Promise<RootManagementRuntime | undefined> {
	if (options.ctx.mode !== "tui") {
		return undefined;
	}
	const footerConfig = await readFooterConfig();
	return createRootManagementRuntime({
		pi: options.pi,
		ctx: options.ctx,
		presentationEvents: options.pi.events,
		owner: options.owner,
		catalog: options.catalog,
		coordinator: options.coordinator,
		supervisor: options.supervisor,
		sessionSnapshots: options.sessionSnapshots,
		showCacheHitRate:
			footerConfig.kind === "enabled" && footerConfig.config.showCacheHitRate,
	});
}

/** Creates the root supervisor while retaining the coordinator callback cycle. */
function createRootSupervisor(options: {
	readonly pi: ExtensionAPI;
	readonly ctx: ExtensionContext;
	readonly loadCallerProject: (caller: OwnerIdentity) => Promise<CallerProject>;
	readonly bridge: RootRuntimeBridge;
	readonly store: SessionStore;
	readonly recoveries: RuntimeFailureRecoveryTracker;
	readonly queryBranches: QueryBranchAccess;
	readonly childStartupConfig: ChildStartupConfig;
	readonly extensionArgs: readonly string[];
	readonly recordChildStartupAttempt: ReturnType<
		typeof createChildAuthStartupDiagnosticRecorder
	>;
	readonly getCoordinator: () => SubagentCoordinator;
}): InvocationSupervisor {
	let supervisor: InvocationSupervisor;
	supervisor = new InvocationSupervisor({
		bridge: options.bridge,
		extensionArgs: options.extensionArgs,
		childStartupConfig: options.childStartupConfig,
		recordChildStartupAttempt: options.recordChildStartupAttempt,
		rootSessionId: options.ctx.sessionManager.getSessionId(),
		sessionsDir: projectSessionDirectory(
			join(getSuiteExtensionDir(SUBAGENTS_EXTENSION_DIR), "sessions"),
			options.ctx.cwd,
		),
		resolveLaunch: async (request) => {
			const caller = await options.loadCallerProject(request.owner);
			const launch = await resolveLaunchConfiguration({
				pi: options.pi,
				ctx: options.ctx,
				agents: caller.agents,
				supervisor,
				request,
			});
			return { ...launch, cwd: caller.cwd };
		},
		onEvent: (event) => options.getCoordinator().observeInvocation(event),
		onUsageEntry: (usage) => publishUsageEntry(options.pi, usage),
		onRuntimeFailure: (failure) => {
			cancelKnowledgeRuntimeOwner(options.pi, failure.runtimeLeaseId);
			return startRuntimeFailureRecovery({
				recoveries: options.recoveries,
				coordinator: options.getCoordinator(),
				store: options.store,
				failure,
			});
		},
		onRuntimeRequest: (remoteOwner, request) =>
			handleRootRuntimeRequest({
				pi: options.pi,
				coordinator: options.getCoordinator(),
				store: options.store,
				queryBranches: options.queryBranches,
				owner: remoteOwner,
				request,
			}),
		onRuntimeModelChanged: (change) =>
			options.getCoordinator().applyRuntimeModelChange(change),
	});
	return supervisor;
}

/** Creates the sole root transition owner around the production ports. */
function createRootCoordinator(options: {
	readonly pi: ExtensionAPI;
	readonly owner: OwnerIdentity;
	readonly loadCallerProject: (caller: OwnerIdentity) => Promise<CallerProject>;
	readonly catalog: SessionCatalog;
	readonly supervisor: InvocationSupervisor;
	readonly store: SessionStore;
}): SubagentCoordinator {
	const composition = getAgentRuntimeComposition(options.pi);
	return new SubagentCoordinator({
		catalog: options.catalog,
		invocations: options.supervisor,
		waits: new WaitCoordinator(),
		store: options.store,
		clock: {
			monotonicNow: () => performance.now(),
			wallNow: () => Date.now(),
		},
		isAgentAvailable: async (caller, agentId) =>
			isAgentAvailableForCaller({
				agents: (await options.loadCallerProject(caller)).agents,
				sessionAgent: composition.getSelectedAgentContribution()?.agent,
				rootOwner: options.owner,
				caller,
				catalog: options.catalog,
				rootSelectedAgentId: readSubagentAgentId(),
				requestedAgentId: agentId,
			}),
	});
}

/** Creates one TUI-only projection, submission adapter, and stable screen factory. */
function createRootManagementRuntime(options: {
	readonly pi: ExtensionAPI;
	readonly ctx: ExtensionContext;
	readonly presentationEvents: PackagePresentationEventBus;
	readonly owner: OwnerIdentity;
	readonly catalog: SessionCatalog;
	readonly coordinator: SubagentCoordinator;
	readonly supervisor: InvocationSupervisor;
	readonly sessionSnapshots: SessionSnapshotLoader;
	readonly showCacheHitRate: boolean;
}): RootManagementRuntime {
	const projection = new ManagementProjectionRuntime({
		rootOwnerPiSessionId: options.owner.ownerPiSessionId,
		catalog: options.catalog,
		activeConversations: options.supervisor,
		readInactiveBranch: (session) =>
			options.sessionSnapshots.load(session.childSessionFile),
		onError: (error) => options.ctx.ui.notify(error.message, "error"),
	});
	const disposeStatusIndicator = installSubagentStatusIndicator(
		options.pi,
		options.ctx.ui,
		projection,
	);
	const retained = createManagementRetainedState();
	const tools = createToolPresentationRegistry(
		options.ctx.cwd,
		options.presentationEvents,
	);
	const submission = {
		async submit(stableKey: string, text: string) {
			const node = findProjectionNode(projection.getView(), stableKey);
			if (node === undefined) {
				return {
					accepted: false as const,
					error: "selected subagent session is unavailable",
				};
			}
			try {
				await options.coordinator.submitManagementMessage(node.key, text);
				return { accepted: true as const };
			} catch (error) {
				return { accepted: false as const, error: errorMessage(error) };
			}
		},
	};
	const factory = createManagementScreenFactory({
		ctx: options.ctx,
		source: projection,
		tools,
		submission,
		retained,
		showCacheHitRate: options.showCacheHitRate,
		readSessionTotals: (sessionId) =>
			requestUsageSessionTotals(options.pi, sessionId),
		abortSession: async (key) => {
			await options.coordinator.abortSessionByKey(key);
		},
	});
	return {
		projection,
		factory,
		dispose: () => {
			disposeStatusIndicator();
			projection.dispose();
		},
	};
}

/** Registers both interactive entries once and routes them to the current runtime. */
function registerManagementEntries(
	pi: ExtensionAPI,
	state: RuntimeState,
	ctx: ExtensionContext,
): void {
	if (
		ctx.mode !== "tui" ||
		state.managementRegistered ||
		state.rootRuntime?.management === undefined
	) {
		return;
	}
	state.managementRegistered = true;
	const open = async (handlerContext: ExtensionContext): Promise<void> => {
		const management = state.rootRuntime?.management;
		if (handlerContext.mode !== "tui" || management === undefined) {
			return;
		}
		await openManagementOverlay(handlerContext, management.factory);
	};
	pi.registerCommand("subagents", {
		description: "Open the Subagents management screen",
		handler: async (_args, handlerContext) => open(handlerContext),
	});
	pi.registerShortcut(Key.ctrlAlt("s"), {
		description: "Open the Subagents management screen",
		handler: open,
	});
}

/** Creates remote persistence adapters that resolve the current root supervisor lease. */
function createRootSessionStore(
	bridge: RootRuntimeBridge,
	getSupervisor: () => InvocationSupervisor | undefined,
): SessionStore {
	return new SessionStore({
		append: async (remoteOwner, record) => {
			const lease = requireRemoteLease(getSupervisor(), remoteOwner);
			await bridge.request(lease, "append_journal", record);
		},
		appendHistory: async (remoteOwner, feedback) => {
			const lease = requireRemoteLease(getSupervisor(), remoteOwner);
			await bridge.request(lease, "append_history", feedback);
		},
	});
}

/** Adds every reconstructed stable session key once despite reusable owner-local IDs. */
function addReconstructedSessions(
	catalog: SessionCatalog,
	sessions: readonly LogicalSession[],
): void {
	for (const session of sessions) {
		const alreadyRegistered = catalog
			.findByLocalId(session.key.ownerLocalSessionId)
			.some(
				(current) =>
					current.key.ownerPiSessionId === session.key.ownerPiSessionId,
			);
		if (!alreadyRegistered) {
			catalog.add(session);
		}
	}
}

/** Starts one observed fail-stop without floating its recovery rejection. */
function startRuntimeFailureRecovery({
	recoveries,
	coordinator,
	store,
	failure,
}: {
	readonly recoveries: RuntimeFailureRecoveryTracker;
	readonly coordinator: SubagentCoordinator | undefined;
	readonly store: SessionStore;
	readonly failure: RuntimeChannelFailure;
}): void {
	// Root lifecycle owns admitted recovery work even though the failure callback cannot await it.
	recoveries.start(() =>
		recoverRuntimeFailure(requireCoordinator(coordinator), store, failure),
	);
}

/** Cancels one exact nested start or steer without publishing a subagent failure. */
function cancelRootOperation(
	coordinator: SubagentCoordinator,
	request: Extract<RuntimeRequest, { readonly operation: "cancel_operation" }>,
): { readonly acknowledged: true; readonly cancellationWon: boolean } {
	const cancellationWon = coordinator.cancelOperation(
		{
			requestId: request.payload.operationRequestId,
			toolCallId: request.payload.operationToolCallId,
			runtimeLeaseId: request.runtimeLeaseId,
		},
		new RuntimeOperationCancellationError("nested operation was aborted"),
	);
	return { acknowledged: true, cancellationWon };
}

/** Cancels one exact nested wait without publishing a subagent failure. */
async function cancelRootWait(
	coordinator: SubagentCoordinator,
	owner: OwnerIdentity,
	request: Extract<RuntimeRequest, { readonly operation: "cancel_wait" }>,
): Promise<{ readonly acknowledged: true }> {
	const cancelled = await coordinator.cancelWait(
		owner,
		{
			toolCallId: request.payload.waitToolCallId,
			requestId: request.payload.waitRequestId,
			runtimeLeaseId: request.runtimeLeaseId,
		},
		new RuntimeOperationCancellationError("nested wait was aborted"),
	);
	if (!cancelled) {
		throw new Error("nested wait cancellation lost its correlation");
	}
	return { acknowledged: true };
}

/** Routes one validated worker request into the root coordination authority. */
async function handleRootRuntimeRequest({
	pi,
	coordinator,
	store,
	queryBranches,
	owner,
	request,
}: {
	readonly pi: ExtensionAPI;
	readonly coordinator: SubagentCoordinator;
	readonly store: SessionStore;
	readonly queryBranches: QueryBranchAccess;
	readonly owner: OwnerIdentity;
	readonly request: RuntimeRequest;
}): Promise<
	| AgentOperationResponse
	| QueryBranchResponse
	| KnowledgeRuntimeRequestResult
	| { readonly acknowledged: true }
> {
	if (request.operation === "owner_stopping") {
		cancelKnowledgeRuntimeOwner(pi, request.runtimeLeaseId);
		await recoverOwnerShutdown({
			coordinator,
			store,
			owner,
			stoppingRuntimeLeaseId: request.runtimeLeaseId,
		});
		return { acknowledged: true };
	}
	const knowledgeResult = await handleKnowledgeRuntimeRequest(
		pi,
		request.runtimeLeaseId,
		request,
	);
	if (knowledgeResult !== undefined) {
		return knowledgeResult;
	}
	if (request.operation === "cancel_operation") {
		return cancelRootOperation(coordinator, request);
	}
	if (request.operation === "cancel_wait") {
		return cancelRootWait(coordinator, owner, request);
	}
	if (request.operation === "query_branch") {
		return queryBranches.load(owner, request.payload.sessionId);
	}
	if (request.operation !== "agent_operation") {
		throw new Error(`worker operation ${request.operation} is not permitted`);
	}
	return handleRootAgentOperation(coordinator, store, owner, request);
}

/** Dispatches one validated worker tool operation after publishing its owner state. */
async function handleRootAgentOperation(
	coordinator: SubagentCoordinator,
	store: SessionStore,
	owner: OwnerIdentity,
	request: Extract<RuntimeRequest, { operation: "agent_operation" }>,
): Promise<AgentOperationResponse> {
	const operation = request.payload;
	store.registerRemote(owner, request.runtimeLeaseId);
	coordinator.registerOwner(owner);
	try {
		if (operation.toolName === "subagent_start") {
			const result = await coordinator.start(owner, operation.params, {
				ownerRuntimeLeaseId: request.runtimeLeaseId,
				operationCorrelation: {
					requestId: request.requestId,
					toolCallId: operation.toolCallId,
					runtimeLeaseId: request.runtimeLeaseId,
				},
			});
			return {
				kind: "ok",
				result,
				evidence: coordinator.acceptedPresentationEvidence(
					owner,
					result.sessionId,
				),
			};
		}
		if (operation.toolName === "subagent_steer") {
			const result = await coordinator.steer(owner, operation.params, {
				ownerRuntimeLeaseId: request.runtimeLeaseId,
				operationCorrelation: {
					requestId: request.requestId,
					toolCallId: operation.toolCallId,
					runtimeLeaseId: request.runtimeLeaseId,
				},
			});
			return {
				kind: "ok",
				result,
				evidence: coordinator.acceptedPresentationEvidence(
					owner,
					result.sessionId,
				),
			};
		}
		const result = await coordinator.wait(owner, operation.params, {
			toolCallId: operation.toolCallId,
			requestId: request.requestId,
			runtimeLeaseId: request.runtimeLeaseId,
		});
		const evidence = coordinator.takeWaitEvidence(operation.toolCallId);
		return evidence === undefined
			? { kind: "ok", result }
			: { kind: "ok", result, evidence };
	} catch (error) {
		return failedAgentOperation(error);
	}
}

/** Maps one coordination failure while preserving cancellation rejection. */
function failedAgentOperation(error: unknown): AgentOperationResponse {
	if (error instanceof RuntimeOperationCancellationError) {
		throw error;
	}
	const failure =
		error instanceof SubagentToolError
			? error.details
			: new SubagentToolError("start_failed", errorMessage(error)).details;
	return { kind: "failed", failure };
}

/** Applies root persistence commands through the active worker's public Pi writer. */
async function handleWorkerCommand(
	operation: RuntimeRequest["operation"],
	payload: unknown,
	owner: OwnerIdentity,
	store: SessionStore,
): Promise<{ readonly acknowledged: true }> {
	if (operation === "append_journal") {
		const record = parseJournalRecord(payload);
		if (record === undefined) {
			throw new Error("root sent an invalid journal command");
		}
		await store.append(owner, record);
		return { acknowledged: true };
	}
	if (operation === "append_history") {
		const feedback = parseFeedback(payload);
		if (feedback === undefined) {
			throw new Error("root sent an invalid history command");
		}
		await store.appendHistory(owner, feedback);
		return { acknowledged: true };
	}
	throw new Error(`root operation ${operation} is not permitted`);
}

/** Creates the sole active owner writer from public extension APIs. */
function createActiveWriter(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	owner: OwnerIdentity,
	deliverLive?: (feedback: SubagentFeedback) => void,
): ActiveOwnerSessionWriter {
	return {
		owner,
		sessionManager: ctx.sessionManager,
		appendJournal: (record: JournalRecord) => {
			pi.appendEntry(SUBAGENT_JOURNAL_CUSTOM_TYPE, record);
		},
		appendHistory: (
			feedback: SubagentFeedback,
			options?: HistoryDeliveryOptions,
		) => {
			if (options?.live === true && deliverLive !== undefined) {
				deliverLive(feedback);
				return;
			}
			const message = createHistoryMessage(feedback);
			pi.sendMessage(
				{
					customType: SUBAGENT_HISTORY_CUSTOM_TYPE,
					content: message.content,
					display: true,
					details: message.details,
				},
				{ triggerTurn: false, deliverAs: "steer" },
			);
		},
	};
}

/** Builds direct owner identity only from public session manager methods. */
function ownerFromContext(ctx: ExtensionContext): OwnerIdentity {
	return {
		ownerPiSessionId: ctx.sessionManager.getSessionId(),
		ownerSessionFile: ctx.sessionManager.getSessionFile() ?? "",
	};
}

/** Requires the initialized root coordinator inside supervisor callbacks. */
function requireCoordinator(
	coordinator: SubagentCoordinator | undefined,
): SubagentCoordinator {
	if (coordinator === undefined) {
		throw new Error("subagent coordinator is not initialized");
	}
	return coordinator;
}

/** Resolves the one active remote owner lease without fallback. */
function requireRemoteLease(
	supervisor: InvocationSupervisor | undefined,
	owner: OwnerIdentity,
): string {
	const lease = supervisor?.findRuntimeLeaseForOwner(owner.ownerPiSessionId);
	if (lease === undefined) {
		throw new Error(
			`owner ${owner.ownerPiSessionId} has no active runtime lease`,
		);
	}
	return lease;
}
