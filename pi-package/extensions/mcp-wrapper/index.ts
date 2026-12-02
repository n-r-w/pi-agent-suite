import { env as processEnv } from "node:process";
import type {
	AgentToolResult,
	AgentToolUpdateCallback,
} from "@earendil-works/pi-agent-core";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionToolContext,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { getAgentRuntimeComposition } from "../../shared/agent-runtime-composition.ts";
import type { BackgroundStartInfo } from "../../shared/background-tasks/contracts.ts";
import {
	getBackgroundTaskCoordinator,
	notifySessionShutdown,
} from "../../shared/background-tasks/coordinator.ts";
import {
	formatBackgroundCallbackPayload,
	runWithBackgroundSupport,
} from "../../shared/background-tasks/runner.ts";
import { isInteractiveTuiSession } from "../../shared/background-tasks/session-mode.ts";
import { isChildAgentProcess } from "../../shared/child-agent-environment.ts";
import { normalizeTerminalDisplayText } from "../../shared/terminal-display-text.ts";
import {
	registerPackageTool,
	registerPackageToolPresentation,
} from "../../shared/tool-presentation/registry.ts";
import type { Toolset } from "../../shared/toolsets/contracts.ts";
import {
	getToolsetRuntime,
	type ToolsetRuntime,
} from "../../shared/toolsets/runtime.ts";
import { McpClientManager, type ServerInstructions } from "./client-manager.ts";
import {
	type McpServerConfig,
	type McpWrapperConfigResult,
	readMcpWrapperConfig,
} from "./config.ts";
import {
	cachedServerToolList,
	computeMcpServerConfigHash,
	loadMcpWrapperCache,
	type McpWrapperMetadataCache,
	saveMcpWrapperCache,
} from "./metadata-cache.ts";
import { renderMcpToolCall, renderMcpToolResult } from "./rendering.ts";
import { mapMcpToolResult } from "./result-mapper.ts";
import { adaptMcpInputSchemaWithBackground } from "./schema-adapter.ts";
import { createSdkMcpClient } from "./sdk-client-factory.ts";
import {
	buildPiToolCatalog,
	type McpServerToolList,
	type PiToolCatalog,
	type PiToolCatalogEntry,
	type RejectedPiToolRoute,
} from "./tool-catalog.ts";

const ISSUE_PREFIX = "[mcp-wrapper]";
const MCP_TOOLSET_PROVIDER_ID = "mcp-wrapper";
const MCP_BASELINE_OWNER = "mcp-wrapper";
const STATUS_KEY_PREFIX = "mcp-";
const PROMPT_SNIPPET_MAX_LENGTH = 100;
const WORD_BOUNDARY_MIN_RATIO = 0.6;

type ValidMcpWrapperConfig = Extract<
	McpWrapperConfigResult,
	{ readonly kind: "valid" }
>["config"];

type McpManagerLike = Pick<
	McpClientManager,
	"discoverServers" | "callTool" | "closeAll"
>;
type McpManagerFactory = (config: ValidMcpWrapperConfig) => McpManagerLike;

interface McpWrapperDependencies {
	readonly readConfig?: () => Promise<McpWrapperConfigResult>;
	readonly createManager?: McpManagerFactory;
	readonly loadCache?: () => Promise<McpWrapperMetadataCache | null>;
	readonly saveCache?: (cache: McpWrapperMetadataCache) => Promise<void>;
	readonly env?: NodeJS.ProcessEnv | undefined;
}

/** Registers cached MCP tools during extension loading so restored history can use their renderers. */
export default async function mcpWrapper(
	pi: ExtensionAPI,
	dependencies: McpWrapperDependencies = {},
): Promise<void> {
	const runtimeEnv = dependencies.env ?? processEnv;
	const readConfig = dependencies.readConfig ?? readMcpWrapperConfig;
	const loadCache = dependencies.loadCache ?? loadMcpWrapperCache;
	const saveCache = dependencies.saveCache ?? saveMcpWrapperCache;
	const createManager =
		dependencies.createManager ?? createDefaultMcpClientManager;
	const registeredToolDefinitions = new Map<string, RegisteredMcpToolEntry>();
	const toolsetRuntime = getToolsetRuntime(pi);
	const state: McpRuntimeState = {
		activeManager: undefined,
		lifecycleVersion: 0,
		metadataWriteGeneration: 0,
		preloadedStateConsumed: false,
		serverInstructionRecords: [],
		catalogToolNames: [],
	};
	const queueCacheSave = createQueuedCacheSave(saveCache);

	registerMcpRefreshCommand(pi, {
		readConfig,
		createManager,
		queueCacheSave,
		invalidateBackgroundCacheWrites: () => {
			state.metadataWriteGeneration += 1;
		},
	});

	const preloadedStatePromise = preloadCachedTools({
		pi,
		runtimeEnv,
		readConfig,
		loadCache,
		getActiveManager: () => state.activeManager,
		registeredToolDefinitions,
		toolsetRuntime,
		state,
	});
	registerMcpSessionLifecycleHandlers({
		pi,
		runtimeEnv,
		state,
		preloadedStatePromise,
		readConfig,
		loadCache,
		createManager,
		queueCacheSave,
		registeredToolDefinitions,
		toolsetRuntime,
	});
	await preloadedStatePromise;
}

interface RegisteredMcpToolEntry {
	readonly definition: ToolDefinition;
	readonly includeBackgroundParams: boolean;
}

interface SessionStartContextLike
	extends Pick<ExtensionContext, "hasUI" | "mode"> {
	readonly sessionManager: ExtensionContext["sessionManager"];
	readonly ui: {
		notify(message: string, type?: "info" | "warning" | "error"): void;
		setStatus(key: string, text: string): void;
	};
}

interface HandleSessionStartOptions {
	readonly pi: ExtensionAPI;
	readonly runtimeEnv: NodeJS.ProcessEnv;
	readonly ctx: SessionStartContextLike;
	readonly readConfig: () => Promise<McpWrapperConfigResult>;
	readonly createManager: McpManagerFactory;
	readonly activateManager: (manager: McpManagerLike) => void;
	readonly getActiveManager: () => McpManagerLike | undefined;
	readonly loadCache: () => Promise<McpWrapperMetadataCache | null>;
	readonly saveCache: (cache: McpWrapperMetadataCache) => Promise<void>;
	readonly getMetadataWriteGeneration: () => number;
	readonly registeredToolDefinitions: Map<string, RegisteredMcpToolEntry>;
	readonly toolsetRuntime: ToolsetRuntime;
	readonly state: McpRuntimeState;
}

interface HandleSessionStartResult {
	readonly manager: McpManagerLike | undefined;
	readonly serverInstructionRecords: readonly ServerInstructionRecord[];
}

interface PreloadedMcpState {
	readonly configResult: McpWrapperConfigResult;
	readonly cache: McpWrapperMetadataCache | null;
}

interface McpRuntimeState {
	activeManager: McpManagerLike | undefined;
	lifecycleVersion: number;
	metadataWriteGeneration: number;
	preloadedStateConsumed: boolean;
	serverInstructionRecords: readonly ServerInstructionRecord[];
	catalogToolNames: readonly string[];
}

/** Binds session events after cached tool definitions have started loading. */
function registerMcpSessionLifecycleHandlers(options: {
	readonly pi: ExtensionAPI;
	readonly runtimeEnv: NodeJS.ProcessEnv;
	readonly state: McpRuntimeState;
	readonly preloadedStatePromise: Promise<PreloadedMcpState>;
	readonly readConfig: () => Promise<McpWrapperConfigResult>;
	readonly loadCache: () => Promise<McpWrapperMetadataCache | null>;
	readonly createManager: McpManagerFactory;
	readonly queueCacheSave: QueuedCacheSave;
	readonly registeredToolDefinitions: Map<string, RegisteredMcpToolEntry>;
	readonly toolsetRuntime: ToolsetRuntime;
}): void {
	options.pi.on("session_start", async (_event, ctx) => {
		getBackgroundTaskCoordinator(options.pi)?.handleSessionStart();
		const preloadedState = await options.preloadedStatePromise;
		const usePreloadedState = !options.state.preloadedStateConsumed;
		options.state.preloadedStateConsumed = true;
		const sessionVersion = options.state.lifecycleVersion + 1;
		options.state.lifecycleVersion = sessionVersion;
		options.state.serverInstructionRecords = [];
		await options.state.activeManager?.closeAll();
		options.state.activeManager = undefined;

		const result = await handleSessionStart({
			pi: options.pi,
			runtimeEnv: options.runtimeEnv,
			ctx,
			readConfig: usePreloadedState
				? async () => preloadedState.configResult
				: options.readConfig,
			createManager: options.createManager,
			activateManager: (manager) => {
				if (sessionVersion !== options.state.lifecycleVersion) {
					manager.closeAll().catch(() => {});
					return;
				}
				options.state.activeManager = manager;
			},
			getActiveManager: () => options.state.activeManager,
			loadCache: usePreloadedState
				? async () => preloadedState.cache
				: options.loadCache,
			saveCache: options.queueCacheSave,
			getMetadataWriteGeneration: () => options.state.metadataWriteGeneration,
			registeredToolDefinitions: options.registeredToolDefinitions,
			toolsetRuntime: options.toolsetRuntime,
			state: options.state,
		});
		if (sessionVersion !== options.state.lifecycleVersion) {
			return;
		}
		// Startup history is interpreted only after metadata publication establishes the finalized catalog.
		options.toolsetRuntime.restoreFromBranch(
			ctx.sessionManager.getBranch(),
			ctx,
		);
		options.state.activeManager = result.manager;
		options.state.serverInstructionRecords = result.serverInstructionRecords;
		persistActiveServerInstructions(
			options.pi,
			result.serverInstructionRecords,
			ctx.sessionManager.getBranch(),
		);
	});

	options.pi.on("session_compact", (_event, ctx) => {
		persistActiveServerInstructions(
			options.pi,
			options.state.serverInstructionRecords,
			ctx.sessionManager.getBranch(),
			false,
		);
	});

	options.pi.on("session_shutdown", async () => {
		options.state.lifecycleVersion += 1;
		options.state.serverInstructionRecords = [];
		getBackgroundTaskCoordinator(options.pi)?.handleSessionShutdown();
		notifySessionShutdown(options.pi);
		const manager = options.state.activeManager;
		options.state.activeManager = undefined;
		await manager?.closeAll();
	});
}

function buildMcpToolsets(
	servers: ValidMcpWrapperConfig["mcpServers"],
	serverToolLists: readonly McpServerToolList[],
	catalogTools: readonly PiToolCatalogEntry[],
	serverInstructionRecords: readonly ServerInstructionRecord[] = [],
): readonly Toolset[] {
	const loadedServerKeys = new Set(
		serverToolLists.map((serverToolList) => serverToolList.serverKey),
	);
	const toolNamesByServer = groupCatalogToolNamesByServer(catalogTools);
	const instructionsByServer = new Map(
		serverInstructionRecords.map((record) => [record.serverKey, record]),
	);

	return Object.entries(servers).flatMap(([serverKey, server]) => {
		if (server.onDemand === undefined || !loadedServerKeys.has(serverKey)) {
			return [];
		}
		const toolNames = toolNamesByServer.get(serverKey) ?? [];
		const instructions = instructionsByServer.get(serverKey);
		return [
			{
				providerId: MCP_TOOLSET_PROVIDER_ID,
				name: server.onDemand.name,
				description: server.onDemand.description,
				toolNames,
				...(instructions === undefined
					? {}
					: { activationContext: renderMcpInstructions([instructions]) }),
				// MCP metadata and definitions are already loaded; normal tool execution owns connection readiness.
				activate: async () => toolNames,
			},
		];
	});
}

function replaceRuntimeCatalog(
	options: Pick<HandleSessionStartOptions, "pi" | "toolsetRuntime" | "state">,
	toolsets: readonly Toolset[],
	toolNames: readonly string[] = [],
): void {
	const previousToolNames = options.state.catalogToolNames;
	const composition = getAgentRuntimeComposition(options.pi);
	composition.stageBaselineToolNames(MCP_BASELINE_OWNER, toolNames);
	try {
		options.toolsetRuntime.replaceProvider(MCP_TOOLSET_PROVIDER_ID, toolsets);
		options.state.catalogToolNames = [...toolNames];
	} catch (error) {
		// Baseline and activation routes are one catalog publication boundary.
		composition.stageBaselineToolNames(MCP_BASELINE_OWNER, previousToolNames);
		composition.reconcileActiveTools();
		throw error;
	}
}

interface HandleManualRefreshOptions {
	readonly ctx: ExtensionCommandContext;
	readonly readConfig: () => Promise<McpWrapperConfigResult>;
	readonly createManager: McpManagerFactory;
	readonly queueCacheSave: (cache: McpWrapperMetadataCache) => Promise<void>;
	readonly invalidateBackgroundCacheWrites: () => void;
}

type QueuedCacheSave = (cache: McpWrapperMetadataCache) => Promise<void>;

interface ServerInstructionRecord extends ServerInstructions {
	/** Accepted generated Pi tool names that make this server instruction visible when active. */
	readonly registeredPiToolNames: readonly string[];
}

/** Serializes cache writes so a later manual refresh cannot be overwritten by an older background write. */
function createQueuedCacheSave(
	saveCache: (cache: McpWrapperMetadataCache) => Promise<void>,
): QueuedCacheSave {
	let cacheWriteQueue = Promise.resolve();
	return async (cache) => {
		const write = cacheWriteQueue.then(() => saveCache(cache));
		cacheWriteQueue = write.catch(() => {});
		await write;
	};
}

/** Registers the user command that rebuilds MCP metadata cache and reloads runtime state. */
function registerMcpRefreshCommand(
	pi: ExtensionAPI,
	options: Omit<HandleManualRefreshOptions, "ctx">,
): void {
	pi.registerCommand("mcp-refresh", {
		description: "Refresh cached MCP tool metadata and reload pi runtime",
		handler: async (_args, ctx) => {
			await handleManualRefresh({ ctx, ...options });
		},
	});
}

/** Loads valid cached definitions without network access before Pi renders resumed history. */
async function preloadCachedTools(options: {
	readonly pi: ExtensionAPI;
	readonly runtimeEnv: NodeJS.ProcessEnv;
	readonly readConfig: () => Promise<McpWrapperConfigResult>;
	readonly loadCache: () => Promise<McpWrapperMetadataCache | null>;
	readonly getActiveManager: () => McpManagerLike | undefined;
	readonly registeredToolDefinitions: Map<string, RegisteredMcpToolEntry>;
	readonly toolsetRuntime: ToolsetRuntime;
	readonly state: McpRuntimeState;
}): Promise<PreloadedMcpState> {
	const configResult = await options.readConfig();
	if (
		configResult.kind === "invalid" ||
		!configResult.config.enabled ||
		Object.keys(configResult.config.mcpServers).length === 0
	) {
		return { configResult, cache: null };
	}

	const cache = await options.loadCache();
	const cachedToolLists: McpServerToolList[] = [];
	for (const [serverKey, serverConfig] of Object.entries(
		configResult.config.mcpServers,
	)) {
		const cachedServer = cache?.servers[serverKey];
		if (
			cachedServer !== undefined &&
			cachedServer.configHash === computeMcpServerConfigHash(serverConfig)
		) {
			cachedToolLists.push(cachedServerToolList(serverKey, cachedServer));
		}
	}

	// Pi renders resumed messages before session_start, so cached definitions must
	// exist now even though their execution manager becomes active during startup.
	const catalogTools = buildPiToolCatalog(cachedToolLists).tools;
	registerCatalogTools({
		pi: options.pi,
		runtimeEnv: options.runtimeEnv,
		tools: catalogTools,
		getActiveManager: options.getActiveManager,
		registeredToolDefinitions: options.registeredToolDefinitions,
		servers: configResult.config.mcpServers,
		widgetLineBudget: configResult.config.widgetLineBudget,
		includeBackgroundParams: !isChildAgentProcess(options.runtimeEnv),
	});
	const catalogToolNames = catalogTools.map((entry) => entry.definition.name);
	getAgentRuntimeComposition(options.pi).publishBaselineToolNames(
		catalogToolNames,
	);
	options.toolsetRuntime.replaceProvider(
		MCP_TOOLSET_PROVIDER_ID,
		buildMcpToolsets(
			configResult.config.mcpServers,
			cachedToolLists,
			catalogTools,
		),
	);
	options.state.catalogToolNames = catalogToolNames;

	return { configResult, cache };
}

/** Completes MCP startup after Pi binds the extension to a session UI. */
async function handleSessionStart(
	options: HandleSessionStartOptions,
): Promise<HandleSessionStartResult> {
	const configResult = await options.readConfig();
	if (configResult.kind === "invalid") {
		replaceRuntimeCatalog(options, []);
		options.ctx.ui.notify(`${ISSUE_PREFIX} ${configResult.issue}`, "warning");
		return { manager: undefined, serverInstructionRecords: [] };
	}
	if (!configResult.config.enabled) {
		replaceRuntimeCatalog(options, []);
		return { manager: undefined, serverInstructionRecords: [] };
	}
	if (Object.keys(configResult.config.mcpServers).length === 0) {
		replaceRuntimeCatalog(options, []);
		return { manager: undefined, serverInstructionRecords: [] };
	}

	const manager = options.createManager(configResult.config);
	options.activateManager(manager);
	const startup = await loadStartupMetadata(
		configResult.config.mcpServers,
		manager,
		options.loadCache,
		options.ctx.ui.notify.bind(options.ctx.ui) as (
			message: string,
			type?: "info" | "warning",
		) => void,
	);
	const startupCache = await saveStartupCache(
		configResult.config.mcpServers,
		startup,
		options,
	);
	const cachedServers = pickServers(
		configResult.config.mcpServers,
		startup.cachedServerKeys,
	);
	if (Object.keys(cachedServers).length > 0) {
		const refreshGeneration = options.getMetadataWriteGeneration();
		refreshCacheInBackground({
			manager: options.createManager(configResult.config),
			servers: cachedServers,
			startupCache,
			saveCache: options.saveCache,
			canSave: () => refreshGeneration === options.getMetadataWriteGeneration(),
			notify: options.ctx.ui.notify.bind(options.ctx.ui) as (
				message: string,
				type?: "info" | "warning",
			) => void,
		});
	}

	const catalog = buildPiToolCatalog(startup.serverToolLists);
	const serverInstructionRecords = buildActiveServerInstructions(
		startup.serverInstructions,
		configResult.config.mcpServers,
		catalog.tools,
	);
	registerStartupCatalog({
		options,
		startup,
		catalog,
		config: configResult.config,
		serverInstructionRecords,
	});

	return { manager, serverInstructionRecords };
}

/** Publishes one startup catalog through normal registration and shared runtime presentation. */
function registerStartupCatalog({
	options,
	startup,
	catalog,
	config,
	serverInstructionRecords,
}: {
	readonly options: HandleSessionStartOptions;
	readonly startup: StartupMetadata;
	readonly catalog: PiToolCatalog;
	readonly config: ValidMcpWrapperConfig;
	readonly serverInstructionRecords: readonly ServerInstructionRecord[];
}): void {
	reportStatuses(options.ctx, startup, catalog.rejected);
	registerCatalogTools({
		pi: options.pi,
		runtimeEnv: options.runtimeEnv,
		tools: catalog.tools,
		getActiveManager: options.getActiveManager,
		registeredToolDefinitions: options.registeredToolDefinitions,
		servers: config.mcpServers,
		widgetLineBudget: config.widgetLineBudget,
		includeBackgroundParams:
			!isChildAgentProcess(options.runtimeEnv) &&
			isInteractiveTuiSession(options.ctx),
	});
	replaceRuntimeCatalog(
		options,
		buildMcpToolsets(
			config.mcpServers,
			startup.serverToolLists,
			catalog.tools,
			serverInstructionRecords,
		),
		catalog.tools.map((entry) => entry.definition.name),
	);
	reportStartupDiagnostics(options.ctx, {
		connectedServers: startup.discoveredServerKeys,
		cachedServers: startup.cachedServerKeys,
		registeredTools: catalog.tools.map((entry) => entry.definition.name),
		failures: startup.failures,
		rejected: catalog.rejected,
	});
}

/** Rebuilds MCP metadata from live discovery and reloads pi only after the cache is saved. */
async function handleManualRefresh(
	options: HandleManualRefreshOptions,
): Promise<void> {
	await options.ctx.waitForIdle();
	const configResult = await options.readConfig();
	if (configResult.kind === "invalid") {
		options.ctx.ui.notify(`${ISSUE_PREFIX} ${configResult.issue}`, "warning");
		return;
	}
	if (!configResult.config.enabled) {
		options.ctx.ui.notify(`${ISSUE_PREFIX} MCP wrapper is disabled`, "warning");
		return;
	}
	if (Object.keys(configResult.config.mcpServers).length === 0) {
		options.ctx.ui.notify(
			`${ISSUE_PREFIX} no MCP servers configured`,
			"warning",
		);
		return;
	}

	options.invalidateBackgroundCacheWrites();
	const manager = options.createManager(configResult.config);
	try {
		const discovery = await manager.discoverServers(
			configResult.config.mcpServers,
		);
		const cache = buildCacheFromStartup(configResult.config.mcpServers, {
			serverToolLists: discovery.serverToolLists,
			serverInstructions: discovery.serverInstructions,
			failures: discovery.failures,
			cachedServerKeys: [],
			discoveredServerKeys: discovery.serverToolLists.map(
				(serverToolList) => serverToolList.serverKey,
			),
		});
		try {
			await options.queueCacheSave(cache);
		} catch (error) {
			options.ctx.ui.notify(
				`${ISSUE_PREFIX} failed to save MCP metadata cache: ${formatError(error)}`,
				"warning",
			);
			return;
		}
		if (discovery.failures.length > 0) {
			options.ctx.ui.notify(
				`${ISSUE_PREFIX} MCP refresh completed with failures: ${discovery.failures.map((failure) => `${failure.serverKey} (${failure.issue})`).join(", ")}`,
				"warning",
			);
		}
		try {
			await options.ctx.reload();
		} catch (error) {
			options.ctx.ui.notify(
				`${ISSUE_PREFIX} failed to reload after MCP refresh: ${formatError(error)}`,
				"warning",
			);
		}
	} catch (error) {
		options.ctx.ui.notify(
			`${ISSUE_PREFIX} failed to refresh MCP metadata cache: ${formatError(error)}`,
			"warning",
		);
	} finally {
		await manager.closeAll();
	}
}

function createDefaultMcpClientManager(
	config: ValidMcpWrapperConfig,
): McpManagerLike {
	return new McpClientManager({
		createClient: createSdkMcpClient,
		timeouts: config.timeouts,
	});
}

/** Links server instructions to accepted Pi tool names for active-tool prompt filtering. */
function buildActiveServerInstructions(
	serverInstructions: readonly ServerInstructions[],
	serverConfigs: Readonly<Record<string, McpServerConfig>>,
	tools: readonly PiToolCatalogEntry[],
): readonly ServerInstructionRecord[] {
	const toolNamesByServer = groupCatalogToolNamesByServer(tools);
	const records = new Map<string, ServerInstructionRecord>();

	for (const instructions of serverInstructions) {
		const registeredPiToolNames = toolNamesByServer.get(instructions.serverKey);
		if (registeredPiToolNames === undefined) {
			continue;
		}
		const localText =
			serverConfigs[instructions.serverKey]?.additionalInstructions;
		records.set(instructions.serverKey, {
			...instructions,
			instructions: localText
				? `${instructions.instructions}\n\n${localText}`
				: instructions.instructions,
			registeredPiToolNames,
		});
	}

	const result = [...records.values()];
	for (const [serverKey, config] of Object.entries(serverConfigs)) {
		const registeredPiToolNames = toolNamesByServer.get(serverKey);
		if (
			registeredPiToolNames === undefined ||
			config.additionalInstructions === undefined ||
			records.has(serverKey)
		) {
			continue;
		}
		result.push({
			serverKey,
			instructions: config.additionalInstructions,
			registeredPiToolNames,
		});
	}
	return result;
}

function groupCatalogToolNamesByServer(
	catalogTools: readonly PiToolCatalogEntry[],
): Map<string, string[]> {
	const toolNamesByServer = new Map<string, string[]>();
	for (const entry of catalogTools) {
		const names = toolNamesByServer.get(entry.route.serverKey) ?? [];
		names.push(entry.definition.name);
		toolNamesByServer.set(entry.route.serverKey, names);
	}
	return toolNamesByServer;
}

type McpDiscoveryResult = Awaited<
	ReturnType<McpClientManager["discoverServers"]>
>;
type McpDiscoveryFailure = McpDiscoveryResult["failures"][number];
interface StartupMetadata {
	readonly serverToolLists: readonly McpServerToolList[];
	readonly serverInstructions: readonly ServerInstructions[];
	readonly failures: readonly McpDiscoveryFailure[];
	readonly cachedServerKeys: readonly string[];
	readonly discoveredServerKeys: readonly string[];
}

async function loadStartupMetadata(
	servers: Readonly<Record<string, McpServerConfig>>,
	manager: McpManagerLike,
	loadCache: () => Promise<McpWrapperMetadataCache | null>,
	notify: (message: string, type?: "info" | "warning") => void,
): Promise<StartupMetadata> {
	const cache = await loadCache();
	const cachedServerKeys: string[] = [];
	const cachedServerToolLists: McpServerToolList[] = [];
	const cachedServerInstructions: ServerInstructions[] = [];
	const missingServers: Record<string, McpServerConfig> = {};

	for (const [serverKey, serverConfig] of Object.entries(servers)) {
		const cachedServer = cache?.servers[serverKey];
		if (
			cachedServer !== undefined &&
			cachedServer.configHash === computeMcpServerConfigHash(serverConfig)
		) {
			cachedServerKeys.push(serverKey);
			cachedServerToolLists.push(cachedServerToolList(serverKey, cachedServer));
			if (
				cachedServer.instructions !== undefined &&
				cachedServer.instructions.trim().length > 0
			) {
				cachedServerInstructions.push({
					serverKey,
					instructions: cachedServer.instructions,
				});
			}
			continue;
		}

		missingServers[serverKey] = serverConfig;
	}

	const missingServerKeys = Object.keys(missingServers);
	if (missingServerKeys.length === 0) {
		return {
			serverToolLists: cachedServerToolLists,
			serverInstructions: cachedServerInstructions,
			failures: [],
			cachedServerKeys,
			discoveredServerKeys: [],
		};
	}

	notify(
		`${ISSUE_PREFIX} ${formatMissingCacheMessage(cache, missingServerKeys)}`,
		"info",
	);
	const discovery = await manager.discoverServers(missingServers);

	return {
		serverToolLists: [...cachedServerToolLists, ...discovery.serverToolLists],
		serverInstructions: [
			...cachedServerInstructions,
			...discovery.serverInstructions,
		],
		failures: discovery.failures,
		cachedServerKeys,
		discoveredServerKeys: discovery.serverToolLists.map(
			(serverToolList) => serverToolList.serverKey,
		),
	};
}

function formatMissingCacheMessage(
	cache: McpWrapperMetadataCache | null,
	missingServerKeys: readonly string[],
): string {
	const serverList = missingServerKeys.join(", ");
	if (cache === null) {
		return `MCP cache is empty. Discovering MCP tools before startup continues: ${serverList}`;
	}

	const serverWord = missingServerKeys.length === 1 ? "server" : "servers";
	return `MCP cache is missing for ${missingServerKeys.length} ${serverWord}. Discovering MCP tools before startup continues: ${serverList}`;
}

function buildCacheFromStartup(
	servers: Readonly<Record<string, McpServerConfig>>,
	startup: StartupMetadata,
): McpWrapperMetadataCache {
	const instructionsByServer = new Map(
		startup.serverInstructions.map((instructions) => [
			instructions.serverKey,
			instructions.instructions,
		]),
	);
	const cacheServers: McpWrapperMetadataCache["servers"] = Object.fromEntries(
		startup.serverToolLists.flatMap((serverToolList) => {
			const serverConfig = servers[serverToolList.serverKey];
			if (serverConfig === undefined) {
				return [];
			}
			const instructions = instructionsByServer.get(serverToolList.serverKey);
			return [
				[
					serverToolList.serverKey,
					{
						configHash: computeMcpServerConfigHash(serverConfig),
						cachedAt: Date.now(),
						tools: serverToolList.tools,
						...(instructions !== undefined && instructions.trim().length > 0
							? { instructions }
							: {}),
					},
				],
			];
		}),
	);

	return { version: 1, servers: cacheServers };
}

async function saveStartupCache(
	servers: Readonly<Record<string, McpServerConfig>>,
	startup: StartupMetadata,
	options: Pick<HandleSessionStartOptions, "ctx" | "saveCache">,
): Promise<McpWrapperMetadataCache> {
	const cache = buildCacheFromStartup(servers, startup);
	try {
		await options.saveCache(cache);
	} catch (error) {
		options.ctx.ui.notify(
			`${ISSUE_PREFIX} failed to save MCP metadata cache: ${formatError(error)}`,
			"warning",
		);
	}
	return cache;
}

function reportStatuses(
	ctx: SessionStartContextLike,
	startup: StartupMetadata,
	rejected: readonly RejectedPiToolRoute[],
): void {
	for (const failure of startup.failures) {
		ctx.ui.setStatus(
			buildStatusKey(failure.serverKey),
			`${failure.serverKey}: ${failure.issue}`,
		);
	}
	for (const item of rejected) {
		ctx.ui.setStatus(
			buildStatusKey(item.serverKey),
			`${item.serverKey}: ${item.issue}`,
		);
	}
}

/** Registers each generated definition once and publishes its exact renderer identities. */
function registerCatalogTools(options: {
	readonly pi: ExtensionAPI;
	readonly runtimeEnv: NodeJS.ProcessEnv;
	readonly tools: readonly PiToolCatalogEntry[];
	readonly getActiveManager: () => McpManagerLike | undefined;
	readonly registeredToolDefinitions: Map<string, RegisteredMcpToolEntry>;
	readonly servers: ValidMcpWrapperConfig["mcpServers"];
	readonly widgetLineBudget: number;
	readonly includeBackgroundParams: boolean;
}): void {
	const coordinator = getBackgroundTaskCoordinator(options.pi);
	for (const entry of options.tools) {
		const includeBackgroundParams =
			options.includeBackgroundParams &&
			coordinator?.isEnabledForTool(entry.definition.name) === true;
		const existing = options.registeredToolDefinitions.get(
			entry.definition.name,
		);
		if (
			existing === undefined ||
			existing.includeBackgroundParams !== includeBackgroundParams
		) {
			const definition = buildToolDefinition({
				pi: options.pi,
				runtimeEnv: options.runtimeEnv,
				entry,
				getActiveManager: options.getActiveManager,
				servers: options.servers,
				widgetLineBudget: options.widgetLineBudget,
				includeBackgroundParams,
			});
			options.registeredToolDefinitions.set(entry.definition.name, {
				definition,
				includeBackgroundParams,
			});
			registerPackageTool(options.pi, definition);
			continue;
		}

		// Existing dynamic definitions must rejoin the event-bus publisher after
		// session replacement without registering the Pi tool a second time.
		registerPackageToolPresentation(options.pi, existing.definition);
	}
}

function pickServers(
	servers: Readonly<Record<string, McpServerConfig>>,
	serverKeys: readonly string[],
): Readonly<Record<string, McpServerConfig>> {
	return Object.fromEntries(
		serverKeys.flatMap((serverKey) => {
			const serverConfig = servers[serverKey];
			return serverConfig === undefined ? [] : [[serverKey, serverConfig]];
		}),
	);
}

function refreshCacheInBackground({
	manager,
	servers,
	startupCache,
	saveCache,
	canSave,
	notify,
}: {
	readonly manager: McpManagerLike;
	readonly servers: Readonly<Record<string, McpServerConfig>>;
	readonly startupCache: McpWrapperMetadataCache;
	readonly saveCache: (cache: McpWrapperMetadataCache) => Promise<void>;
	readonly canSave: () => boolean;
	readonly notify: (message: string, type?: "info" | "warning") => void;
}): void {
	const refreshedServerKeys = new Set(Object.keys(servers));
	if (refreshedServerKeys.size === 0) {
		return;
	}

	manager
		.discoverServers(servers)
		.then((discovery) => {
			if (!canSave()) {
				return undefined;
			}
			const refreshedCache = buildCacheFromStartup(servers, {
				serverToolLists: discovery.serverToolLists,
				serverInstructions: discovery.serverInstructions,
				failures: discovery.failures,
				cachedServerKeys: [],
				discoveredServerKeys: discovery.serverToolLists.map(
					(serverToolList) => serverToolList.serverKey,
				),
			});
			return saveCache({
				version: startupCache.version,
				servers: {
					...Object.fromEntries(
						Object.entries(startupCache.servers).filter(
							([serverKey]) => !refreshedServerKeys.has(serverKey),
						),
					),
					...refreshedCache.servers,
				},
			});
		})
		.catch((error: unknown) => {
			notify(
				`${ISSUE_PREFIX} failed to refresh MCP metadata cache: ${formatError(error)}`,
				"warning",
			);
		})
		.finally(() => manager.closeAll());
}

/** Builds a generated tool whose renderer is available before its session manager becomes active. */
function buildToolDefinition(input: {
	readonly pi: ExtensionAPI;
	readonly runtimeEnv: NodeJS.ProcessEnv;
	readonly entry: PiToolCatalogEntry;
	readonly getActiveManager: () =>
		| Pick<McpClientManager, "callTool">
		| undefined;
	readonly servers: ValidMcpWrapperConfig["mcpServers"];
	readonly widgetLineBudget: number;
	readonly includeBackgroundParams: boolean;
}): ToolDefinition {
	const adapted = adaptMcpInputSchemaWithBackground(
		input.entry.definition.parameters,
		{ includeBackgroundParams: input.includeBackgroundParams },
	);
	return {
		name: input.entry.definition.name,
		label: input.entry.definition.name,
		description: buildToolDescription(input.entry),
		promptSnippet: buildPromptSnippet(input.entry),
		parameters: adapted.parameters,
		renderCall: (args, theme, context) =>
			renderMcpToolCall(input.entry.definition.name, args, theme, {
				...context,
				ownsBackground:
					!input.includeBackgroundParams || adapted.ownsBackground,
				ownsWaitSeconds:
					!input.includeBackgroundParams || adapted.ownsWaitSeconds,
			}),
		renderResult: (result, options, theme, context) =>
			renderMcpToolResult(result, options, theme, {
				isError: context?.isError,
				widgetLineBudget: input.widgetLineBudget,
			}),
		execute(...[toolCallId, params, signal, onUpdate, ctx]) {
			return executeMcpToolWithBackground({
				pi: input.pi,
				runtimeEnv: input.runtimeEnv,
				entry: input.entry,
				adapted,
				getActiveManager: input.getActiveManager,
				servers: input.servers,
				toolCallId,
				params,
				signal,
				onUpdate,
				ctx,
			});
		},
	};
}

function executeMcpToolWithBackground(input: {
	readonly pi: ExtensionAPI;
	readonly runtimeEnv: NodeJS.ProcessEnv;
	readonly entry: PiToolCatalogEntry;
	readonly adapted: ReturnType<typeof adaptMcpInputSchemaWithBackground>;
	readonly getActiveManager: () =>
		| Pick<McpClientManager, "callTool">
		| undefined;
	readonly servers: ValidMcpWrapperConfig["mcpServers"];
	readonly toolCallId: string;
	readonly params: unknown;
	readonly signal: AbortSignal | undefined;
	readonly onUpdate: AgentToolUpdateCallback<unknown> | undefined;
	readonly ctx: ExtensionToolContext;
}): Promise<AgentToolResult<unknown>> {
	const serverConfig = input.servers[input.entry.route.serverKey];
	if (serverConfig === undefined) {
		return Promise.reject(
			new Error(`missing MCP server config for ${input.entry.route.serverKey}`),
		);
	}
	const manager = input.getActiveManager();
	if (manager === undefined) {
		return Promise.reject(new Error("MCP manager is not active"));
	}

	const extracted = extractMcpCallArgs(input.params, input.adapted);
	const label = formatMcpTaskLabel(
		input.entry.definition.name,
		extracted.forwardedArgs,
	);
	return runWithBackgroundSupport({
		pi: input.pi,
		ctx: input.ctx,
		toolCallId: input.toolCallId,
		toolName: input.entry.definition.name,
		label,
		signal: input.signal,
		onUpdate: input.onUpdate,
		background: extracted.background,
		waitSeconds: extracted.waitSeconds,
		env: input.runtimeEnv,
		executeTask: async (taskSignal, update) => {
			update({
				content: [
					{
						type: "text",
						text: `Calling ${input.entry.definition.name}...`,
					},
				],
				details: { rawResult: undefined, isError: false },
			});
			const result = await manager.callTool(
				input.entry.route,
				serverConfig,
				extracted.forwardedArgs,
				taskSignal,
			);
			return mapMcpToolResult(result as Parameters<typeof mapMcpToolResult>[0]);
		},
		formatBackgroundResult: formatMcpBackgroundResult,
		formatCallbackMessage: (outcome) =>
			formatBackgroundCallbackPayload(outcome, "(no output)"),
	});
}

function extractMcpCallArgs(
	params: unknown,
	adapted: ReturnType<typeof adaptMcpInputSchemaWithBackground>,
): {
	readonly background: boolean | undefined;
	readonly waitSeconds: number | undefined;
	readonly forwardedArgs: Record<string, unknown>;
} {
	if (!isRecord(params)) {
		return {
			background: undefined,
			waitSeconds: undefined,
			forwardedArgs: {},
		};
	}
	const rawBackground = params["background"];
	const rawWaitSeconds = params["wait_seconds"];
	const background =
		!adapted.ownsBackground && typeof rawBackground === "boolean"
			? rawBackground
			: undefined;
	const waitSeconds =
		!adapted.ownsWaitSeconds && typeof rawWaitSeconds === "number"
			? rawWaitSeconds
			: undefined;
	const forwardedArgs: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(params)) {
		if (key === "background" && !adapted.ownsBackground) {
			continue;
		}
		if (key === "wait_seconds" && !adapted.ownsWaitSeconds) {
			continue;
		}
		Object.defineProperty(forwardedArgs, key, {
			value,
			enumerable: true,
			writable: true,
			configurable: true,
		});
	}
	return { background, waitSeconds, forwardedArgs };
}

function formatMcpTaskLabel(
	toolName: string,
	args: Record<string, unknown>,
): string {
	const serialized = JSON.stringify(args) ?? "";
	const raw =
		serialized.length > 0 && serialized !== "{}"
			? `${toolName} ${serialized}`
			: toolName;
	return normalizeTerminalDisplayText(raw);
}

function formatMcpBackgroundResult(
	info: BackgroundStartInfo<unknown>,
): AgentToolResult<unknown> {
	return {
		content: [
			{
				type: "text",
				text: `Tool "${info.toolName}" (${info.label}) moved to background as task ${info.taskId} (${info.reason}, elapsed ${info.elapsedMs}ms).`,
			},
		],
		details: { rawResult: undefined, isError: false },
	};
}

function renderMcpInstructions(
	serverInstructions: readonly ServerInstructions[],
): string {
	return [
		"<mcp_instructions>",
		...serverInstructions.map(renderMcpServerInstruction),
		"</mcp_instructions>",
	].join("\n");
}

function renderMcpServerInstruction(instructions: ServerInstructions): string {
	return `  <server name="${escapeMcpInstructionAttribute(instructions.serverKey)}">\n${escapeMcpInstructionText(instructions.instructions)}\n  </server>`;
}

/** Persists instructions for servers whose generated tools are active after startup restoration. */
function persistActiveServerInstructions(
	pi: ExtensionAPI,
	records: readonly ServerInstructionRecord[],
	branch: readonly unknown[],
	triggerTurn?: boolean,
): void {
	const activeToolNames = new Set(pi.getActiveTools());
	const visible = records.filter((record) =>
		record.registeredPiToolNames.some((name) => activeToolNames.has(name)),
	);
	const content =
		visible.length === 0
			? "<mcp_instructions />"
			: renderMcpInstructions(visible);
	if (hasCurrentMcpInstructions(branch, visible)) {
		return;
	}
	pi.sendMessage(
		{
			customType: "mcp-instructions",
			content,
			display: false,
			details: {
				version: 1,
				serverKeys: visible.map(({ serverKey }) => serverKey),
			},
		},
		{
			deliverAs: "steer",
			...(triggerTurn === undefined ? {} : { triggerTurn }),
		},
	);
}

/** Checks instruction coverage in replacements and successful activation results after the latest context boundary. */
function hasCurrentMcpInstructions(
	branch: readonly unknown[],
	records: readonly ServerInstructionRecord[],
): boolean {
	const expectedBlocks = new Set(records.map(renderMcpServerInstruction));
	const currentBlocks = readEffectiveMcpInstructionBlocks(branch);
	return (
		currentBlocks.size === expectedBlocks.size &&
		[...expectedBlocks].every((block) => currentBlocks.has(block))
	);
}

interface McpInstructionCarrier {
	readonly kind: "activation" | "replacement";
	readonly content: string;
}

function readCurrentMcpInstructionCarriers(
	branch: readonly unknown[],
): McpInstructionCarrier[] {
	const carriers: McpInstructionCarrier[] = [];
	for (let index = branch.length - 1; index >= 0; index -= 1) {
		const entry = branch[index];
		if (!isRecord(entry)) {
			continue;
		}
		if (entry["type"] === "compaction" || entry["type"] === "branch_summary") {
			break;
		}
		const carrier = readMcpInstructionCarrier(entry);
		if (carrier !== undefined) {
			carriers.push(carrier);
		}
	}
	return carriers;
}

function readEffectiveMcpInstructionBlocks(
	branch: readonly unknown[],
): Set<string> {
	const blocks = new Set<string>();
	for (const carrier of readCurrentMcpInstructionCarriers(branch)) {
		for (const block of extractMcpInstructionBlocks(carrier.content)) {
			blocks.add(block);
		}
		if (carrier.kind === "replacement") {
			break;
		}
	}
	return blocks;
}

function extractMcpInstructionBlocks(content: string): readonly string[] {
	return (
		content.match(/ {2}<server name="[^"]*">\n[\s\S]*?\n {2}<\/server>/g) ?? []
	);
}

function readMcpInstructionCarrier(
	entry: Record<string, unknown>,
): McpInstructionCarrier | undefined {
	if (
		entry["type"] === "custom_message" &&
		entry["customType"] === "mcp-instructions" &&
		typeof entry["content"] === "string"
	) {
		return { kind: "replacement", content: entry["content"] };
	}
	if (entry["type"] !== "message") {
		return undefined;
	}
	const message = entry["message"];
	if (
		!isRecord(message) ||
		message["role"] !== "toolResult" ||
		message["toolName"] !== "activate_toolset" ||
		message["isError"] !== false ||
		!Array.isArray(message["content"])
	) {
		return undefined;
	}
	const content = message["content"]
		.filter(
			(part): part is { readonly type: "text"; readonly text: string } =>
				isRecord(part) &&
				part["type"] === "text" &&
				typeof part["text"] === "string",
		)
		.map(({ text }) => text)
		.join("\n");
	return content.includes("<mcp_instructions")
		? { kind: "activation", content }
		: undefined;
}

function escapeMcpInstructionText(value: string): string {
	return value.replaceAll("<", "&lt;");
}

function escapeMcpInstructionAttribute(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll('"', "&quot;")
		.replaceAll("<", "&lt;");
}

function buildToolDescription(entry: PiToolCatalogEntry): string {
	const serverName = JSON.stringify(entry.route.serverKey);
	const description = entry.definition.description?.trim();
	if (description === undefined || description.length === 0) {
		return `Tool from MCP server ${serverName}.`;
	}

	return `Tool from MCP server ${serverName}: ${description}`;
}

function buildPromptSnippet(entry: PiToolCatalogEntry): string {
	return truncateAtWord(
		buildToolDescription(entry).replaceAll(/\s+/g, " "),
		PROMPT_SNIPPET_MAX_LENGTH,
	);
}

function truncateAtWord(text: string, targetLength: number): string {
	if (text.length <= targetLength) {
		return text;
	}

	const truncated = text.slice(0, targetLength);
	const lastSpace = truncated.lastIndexOf(" ");
	if (lastSpace > targetLength * WORD_BOUNDARY_MIN_RATIO) {
		return `${truncated.slice(0, lastSpace)}...`;
	}

	return `${truncated}...`;
}

interface StartupDiagnostics {
	readonly connectedServers: readonly string[];
	readonly cachedServers: readonly string[];
	readonly registeredTools: readonly string[];
	readonly failures: readonly {
		readonly serverKey: string;
		readonly issue: string;
	}[];
	readonly rejected: readonly RejectedPiToolRoute[];
}

function reportStartupDiagnostics(
	ctx: {
		readonly ui: { notify(message: string, type?: "info" | "warning"): void };
	},
	diagnostics: StartupDiagnostics,
): void {
	const message = formatStartupDiagnostics(diagnostics);
	if (message === undefined) {
		return;
	}

	ctx.ui.notify(
		`${ISSUE_PREFIX} MCPs: ${message}`,
		diagnostics.failures.length > 0 || diagnostics.rejected.length > 0
			? "warning"
			: "info",
	);
}

function formatStartupDiagnostics(
	diagnostics: StartupDiagnostics,
): string | undefined {
	const parts: string[] = [];
	if (diagnostics.connectedServers.length > 0) {
		parts.push(`connected: ${diagnostics.connectedServers.join(", ")}`);
	}
	if (diagnostics.cachedServers.length > 0) {
		parts.push(`cached: ${diagnostics.cachedServers.join(", ")}`);
	}
	if (diagnostics.registeredTools.length > 0) {
		parts.push(`tools: ${diagnostics.registeredTools.join(", ")}`);
	}
	if (diagnostics.failures.length > 0) {
		parts.push(
			`failed: ${diagnostics.failures
				.map((failure) => `${failure.serverKey} (${failure.issue})`)
				.join(", ")}`,
		);
	}
	if (diagnostics.rejected.length > 0) {
		parts.push(
			`rejected: ${diagnostics.rejected.map(formatRejectedTool).join(", ")}`,
		);
	}

	return parts.length === 0 ? undefined : parts.join("; ");
}

function formatRejectedTool(rejected: RejectedPiToolRoute): string {
	return rejected.kind === "tool"
		? `${rejected.serverKey}/${rejected.mcpToolName} (${rejected.issue})`
		: `${rejected.serverKey} (${rejected.issue})`;
}

function formatError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function buildStatusKey(serverKey: string): string {
	const statusKey = serverKey
		.toLowerCase()
		.replaceAll(/[^a-z0-9_-]+/g, "-")
		.replaceAll(/^-+|-+$/g, "")
		.replaceAll(/-+/g, "-");
	return `${STATUS_KEY_PREFIX}${statusKey.length > 0 ? statusKey : "server"}`;
}
