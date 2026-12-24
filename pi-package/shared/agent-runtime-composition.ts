import type { ExtensionAPI, ToolInfo } from "@earendil-works/pi-coding-agent";
import { writeRuntimeDiagnostic } from "./agent-runtime-diagnostics";
import type { ModelSettings } from "./model-settings";
import {
	getPromptComposition,
	markPromptCompositionStale,
	type PromptComposition,
} from "./prompt-composition";

import {
	filterAvailableToolInfos,
	isNativeMcpToolName,
	matchesAnyToolPattern,
	NATIVE_MCP_GATEWAY_TOOLS,
} from "./tool-policy";

/** Selected-agent metadata with resolved policy values. */
export interface SelectedAgentRuntimeInfo {
	/** Identifier from the selected agent definition. */
	readonly id: string;
	/** Tool names resolved for this selection. */
	readonly tools?: readonly string[];
	/** Workflows available to this agent. */
	readonly workflows?: readonly string[];
	/** Subagents this agent can delegate to. */
	readonly agents?: readonly string[];
}

/** An agent selection's prompt and runtime policy contribution. */
export interface SelectedAgentContribution {
	/** Additional system guidance for this selection. */
	readonly prompt: string;
	/** Tool names resolved against the startup catalog. */
	readonly tools?: readonly string[];
	/** Raw patterns that remain authoritative as the catalog changes. */
	readonly toolPatterns?: readonly string[];
	/** Metadata shown to other extension surfaces. */
	readonly agent?: SelectedAgentRuntimeInfo;
	/** Model settings contributed by this selection. */
	readonly model?: ModelSettings;
}

/** Startup outcome used to decide whether workflow synchronization may proceed. */
export type StartupDecisionStatus =
	| "ready"
	| "fatal"
	| "fallback"
	| "cancelled";

/** Result of the active startup producer. */
export interface StartupDecision {
	/** Whether startup succeeded, aborted, or fell back to the default. */
	readonly status: StartupDecisionStatus;
}

/** Defines static or dynamic guidance built after runtime tool filtering. */
interface PromptContribution {
	readonly prompt?: string;
	readonly buildPrompt?: (
		activeToolNames: readonly string[],
		cwd: string,
	) => Promise<string | undefined> | string | undefined;
	readonly requiredToolName?: string;
}

interface BeforeAgentStartEventLike {
	readonly systemPrompt?: string;
}

type ActiveToolFilter = (toolNames: readonly string[]) => readonly string[];

/** Runtime composition owner for agent-related prompt and active-tool contributions. */
export interface AgentRuntimeComposition {
	setSelectedAgentContribution(
		contribution: SelectedAgentContribution | undefined,
	): void;
	clearSelectedAgentContribution(): void;
	getSelectedAgentContribution(): SelectedAgentContribution | undefined;
	/**
	 * Registers the reader of the `--subagent` flag. Pi shows a flag value only to the
	 * extension that registered the flag, so that extension shares it through this slot.
	 */
	setLaunchedSubagentResolver(
		resolver: (() => string | undefined) | undefined,
	): void;
	/** Returns the ID that the process was launched with by `--subagent`, when present. */
	getLaunchedSubagentId(): string | undefined;
	/**
	 * Registers the reader of the `--agent` flag. The extension that owns the flag shares its
	 * value, so that run-subagent can report `--agent` together with `--subagent`.
	 */
	setAgentFlagResolver(resolver: (() => string | undefined) | undefined): void;
	/** Returns the ID that `--agent` named in this process, when present. */
	getAgentFlagId(): string | undefined;
	setSubagentsContribution(contribution: PromptContribution | undefined): void;
	/** Records tools registered during extension loading without invoking Pi action methods. */
	publishBaselineToolNames(toolNames: readonly string[]): void;
	/** Adds registered baseline tools without allowing policy filters to be bypassed. */
	addBaselineToolNames(toolNames: readonly string[]): void;
	/** Replaces one owner's registered baseline-tool contribution. */
	replaceBaselineToolNames(owner: string, toolNames: readonly string[]): void;
	/** Stages one owner's baseline replacement for a coupled reconciliation. */
	stageBaselineToolNames(owner: string, toolNames: readonly string[]): void;
	/** Applies one named restrictive allowlist to the final active-tool pipeline. */
	setRestrictiveToolNames(
		name: string,
		toolNames: readonly string[] | undefined,
	): void;
	/** Applies one named restrictive filter to every active-tool reconciliation. */
	setRestrictiveToolFilter(
		name: string,
		filter: ActiveToolFilter | undefined,
	): void;
	/** Records an extension-loading filter without calling unavailable Pi action methods. */
	publishRestrictiveToolFilter(name: string, filter: ActiveToolFilter): void;
	/** Sets or clears a live restrictive pattern owner and reconciles the active tools. */
	setRestrictiveToolPatterns(
		name: string,
		patterns: readonly string[] | undefined,
	): void;
	/** Registers a pattern owner during load, without calling Pi action methods. */
	publishRestrictiveToolPatterns(
		name: string,
		patterns: readonly string[] | undefined,
	): void;
	/** Sets or clears a pure per-tool restriction. */
	setRestrictiveToolPredicate(
		name: string,
		predicate: ((toolName: string) => boolean) | undefined,
	): void;
	/** Starts a new startup decision epoch, invalidating the previous producer. */
	allocateStartupDecisionEpoch(): number;
	/** Publishes a decision only for the current startup epoch. */
	registerStartupDecision(
		epoch: number,
		decision: Promise<StartupDecision>,
	): void;
	/** Returns the current startup decision for lifecycle consumers. */
	getPendingStartupDecision(): Promise<StartupDecision> | undefined;
	/** Tests the intersection of live policies, without running stateful filters. */
	isToolAllowed(toolName: string): boolean;
	/** Applies both pure and batch restrictions to Pi's active loadout. */
	reconcileActiveTools(): void;
	setConsultAdvisorContribution(
		contribution: PromptContribution | undefined,
	): void;
	setConveneCouncilContribution(
		contribution: PromptContribution | undefined,
	): void;
}

export const SELECTED_AGENT_CONTRIBUTION_CHANGE_EVENT =
	"pi-harness:selected-agent-contribution-change";

/** Event bus channel for synchronous cross-extension composition lookup. */
const COMPOSITION_REQUEST_CHANNEL =
	"pi-harness:agent-runtime-composition:request";

/** Shared runtime and its lifecycle state across module instances. */
interface RuntimeCompositionHolder {
	/** Sole owner of per-session runtime policy. */
	runtime: AgentRuntimeCompositionImpl;
	/** Whether the extension runtime has been retired. */
	stale: boolean;
}

/** Mutable slot passed through the event bus for request-reply. */
interface CompositionSlot {
	holder: RuntimeCompositionHolder | undefined;
}

/** Per-pi cache so each extension and each test fake keeps its own reference.
 *
 * In production, all entries point to the same shared holder (found via the
 * event bus). In tests, each fake pi gets its own isolated holder.
 */
const holderByPi = new WeakMap<ExtensionAPI, RuntimeCompositionHolder>();

interface AgentRuntimeEventBus {
	emit(
		eventName: typeof SELECTED_AGENT_CONTRIBUTION_CHANGE_EVENT,
		data: undefined,
	): void;
}

/** Returns the singleton runtime composition owner for one extension runtime.
 *
 * Pi 0.84.0 loads each extension via jiti with `moduleCache: false`, giving
 * every extension its own copy of shared modules. The event bus is the only
 * channel shared across extension instances, so the composition reference is
 * exchanged through a synchronous emit/on request-reply with a mutable slot.
 * A WeakMap keyed by pi provides per-instance caching and test isolation.
 */
export function getAgentRuntimeComposition(
	pi: ExtensionAPI,
): AgentRuntimeComposition {
	const cached = holderByPi.get(pi);
	if (cached !== undefined && !cached.stale) {
		return cached.runtime;
	}

	/** Asks whether another extension already created the composition. */
	const slot: CompositionSlot = { holder: undefined };
	if (typeof pi.events?.emit === "function") {
		pi.events.emit(COMPOSITION_REQUEST_CHANNEL, slot);
	}
	if (slot.holder !== undefined && !slot.holder.stale) {
		holderByPi.set(pi, slot.holder);
		return slot.holder.runtime;
	}

	writeRuntimeDiagnostic("runtime-composition.created", {
		replacedStaleRuntime: slot.holder !== undefined,
	});
	const holder: RuntimeCompositionHolder = {
		runtime: new AgentRuntimeCompositionImpl(pi),
		stale: false,
	};
	holderByPi.set(pi, holder);

	/** Replies to future requests from other extensions with this holder. */
	if (typeof pi.events?.on === "function") {
		pi.events.on(COMPOSITION_REQUEST_CHANNEL, (data: unknown) => {
			(data as CompositionSlot).holder = holder;
		});
	}

	return holder.runtime;
}

/** Marks the current runtime composition stale after pi starts replacing the extension runtime. */
export function markAgentRuntimeCompositionStale(pi: ExtensionAPI): void {
	markPromptCompositionStale(pi);
	const slot: CompositionSlot = { holder: holderByPi.get(pi) };
	if (slot.holder === undefined) {
		pi.events?.emit(COMPOSITION_REQUEST_CHANNEL, slot);
	}
	const holder = slot.holder;
	if (holder === undefined || holder.stale) {
		return;
	}

	holder.stale = true;
	holder.runtime.allocateStartupDecisionEpoch();
	writeRuntimeDiagnostic("runtime-composition.stale-marked");
}

/** Owns final prompt and active-tool application for agent-related extensions. */
class AgentRuntimeCompositionImpl implements AgentRuntimeComposition {
	private selectedAgentContribution: SelectedAgentContribution | undefined;
	/** Reads the launched subagent ID from the extension that owns flag `--subagent`. */
	private launchedSubagentResolver: (() => string | undefined) | undefined;
	/** Reads the `--agent` value from the extension that owns flag `--agent`. */
	private agentFlagResolver: (() => string | undefined) | undefined;
	private subagentsContribution: PromptContribution | undefined;
	private consultAdvisorContribution: PromptContribution | undefined;
	private conveneCouncilContribution: PromptContribution | undefined;
	private baselineActiveTools: string[] | undefined;
	/** Pi’s last accepted loadout, used to identify changes made outside composition. */
	private lastAppliedActiveTools: string[] | undefined;
	private readonly pendingBaselineToolNames: string[] = [];
	private readonly retiredOwnerToolNames = new Set<string>();
	private readonly baselineToolNamesByOwner = new Map<
		string,
		readonly string[]
	>();
	/** Exact allowlists, independent except where their owner supplied a late-bound native pattern. */
	private readonly restrictiveToolNames = new Map<
		string,
		ReadonlySet<string>
	>();
	/** Live pattern allowlists, intersected across owners. */
	private readonly restrictiveToolPatterns = new Map<
		string,
		readonly string[]
	>();
	/** Pure per-tool restrictions safe to evaluate outside reconciliation. */
	private readonly restrictiveToolPredicates = new Map<
		string,
		(toolName: string) => boolean
	>();
	/** Stateful batch restrictions, evaluated only on the reconciled candidates. */
	private readonly restrictiveToolFilters = new Map<string, ActiveToolFilter>();
	/** Searchable tools activated explicitly during this session or restored by Pi. */
	private readonly sessionDynamicActiveTools = new Set<string>();
	/** Monotonic token identifying the startup producer that may publish a decision. */
	private startupDecisionEpoch = 0;
	/** Current decision promise, retained for later lifecycle consumers in the same epoch. */
	private startupDecision: Promise<StartupDecision> | undefined;

	/** Binds the shared outgoing projection and runtime enforcement hooks. */
	public constructor(private readonly pi: ExtensionAPI) {
		const promptComposition = getPromptComposition(pi);
		this.installPolicyHooks(promptComposition);
		writeRuntimeDiagnostic("runtime-composition.before-agent-start.registered");
		this.pi.on("before_agent_start", async (event, ctx) => {
			const basePrompt = promptComposition.read(event);
			writeRuntimeDiagnostic("runtime-composition.before-agent-start.started", {
				mainAgentId: this.selectedAgentContribution?.agent?.id ?? null,
				mainPromptLength: this.selectedAgentContribution?.prompt.length ?? 0,
				activeToolsBeforeFilter: this.pi.getActiveTools(),
			});
			const activeToolNames = await this.resolveActiveToolNames(ctx);
			const { cwd } = ctx;
			const selectedAgentPrompt = this.selectedAgentContribution?.prompt;
			const subagentsPrompt = await resolvePromptContribution(
				this.subagentsContribution,
				activeToolNames,
				cwd,
			);
			const consultAdvisorPrompt = await resolvePromptContribution(
				this.consultAdvisorContribution,
				activeToolNames,
				cwd,
			);
			const conveneCouncilPrompt = await resolvePromptContribution(
				this.conveneCouncilContribution,
				activeToolNames,
				cwd,
			);
			const contributionPrompts = [
				selectedAgentPrompt,
				subagentsPrompt,
				consultAdvisorPrompt,
				conveneCouncilPrompt,
			].filter((prompt) => prompt !== undefined && prompt.length > 0);
			writeRuntimeDiagnostic(
				"runtime-composition.before-agent-start.resolved",
				{
					mainAgentId: this.selectedAgentContribution?.agent?.id ?? null,
					activeTools: activeToolNames,
					basePromptLength:
						(event as BeforeAgentStartEventLike).systemPrompt?.length ?? 0,
					mainAgentPromptLength: selectedAgentPrompt?.length ?? 0,
					subagentsPromptLength: subagentsPrompt?.length ?? 0,
					consultAdvisorPromptLength: consultAdvisorPrompt?.length ?? 0,
					conveneCouncilPromptLength: conveneCouncilPrompt?.length ?? 0,
					contributionCount: contributionPrompts.length,
				},
			);
			if (contributionPrompts.length === 0) {
				return undefined;
			}

			const systemPrompt = [basePrompt, ...contributionPrompts]
				.filter(Boolean)
				.join("\n\n");
			writeRuntimeDiagnostic("runtime-composition.before-agent-start.applied", {
				mainAgentId: this.selectedAgentContribution?.agent?.id ?? null,
				finalPromptLength: systemPrompt.length,
			});
			promptComposition.publish(event, systemPrompt);
		});
	}

	public setSelectedAgentContribution(
		contribution: SelectedAgentContribution | undefined,
	): void {
		this.ensureBaselineActiveTools();

		writeRuntimeDiagnostic("runtime-composition.main-agent.set", {
			mainAgentId: contribution?.agent?.id ?? null,
			mainPromptLength: contribution?.prompt.length ?? 0,
			mainAgentTools: contribution?.agent?.tools ?? null,
			mainAgentSubagents: contribution?.agent?.agents ?? null,
			activeToolsBeforeSet: this.pi.getActiveTools(),
		});
		this.selectedAgentContribution = contribution;
		this.reconcileActiveTools();
		writeRuntimeDiagnostic("runtime-composition.main-agent.tools-applied", {
			mainAgentId: contribution?.agent?.id ?? null,
			activeToolsAfterSet: this.pi.getActiveTools(),
		});
		(this.pi.events as unknown as AgentRuntimeEventBus).emit(
			SELECTED_AGENT_CONTRIBUTION_CHANGE_EVENT,
			undefined,
		);
	}

	public clearSelectedAgentContribution(): void {
		if (this.selectedAgentContribution === undefined) {
			return;
		}

		this.setSelectedAgentContribution(undefined);
	}

	public getSelectedAgentContribution(): SelectedAgentContribution | undefined {
		return this.selectedAgentContribution;
	}

	/** Stores or clears the reader of the launched subagent ID. */
	public setLaunchedSubagentResolver(
		resolver: (() => string | undefined) | undefined,
	): void {
		this.launchedSubagentResolver = resolver;
	}

	/** Returns the launched subagent ID, or undefined when the process has none. */
	public getLaunchedSubagentId(): string | undefined {
		return this.launchedSubagentResolver?.();
	}

	/** Stores or clears the reader of the `--agent` value. */
	public setAgentFlagResolver(
		resolver: (() => string | undefined) | undefined,
	): void {
		this.agentFlagResolver = resolver;
	}

	/** Returns the `--agent` value, or undefined when the process has none. */
	public getAgentFlagId(): string | undefined {
		return this.agentFlagResolver?.();
	}

	public setSubagentsContribution(
		contribution: PromptContribution | undefined,
	): void {
		this.subagentsContribution = contribution;
	}

	public publishBaselineToolNames(toolNames: readonly string[]): void {
		for (const name of toolNames) {
			this.retiredOwnerToolNames.delete(name);
			if (
				!this.pendingBaselineToolNames.includes(name) &&
				!this.baselineActiveTools?.includes(name)
			) {
				this.pendingBaselineToolNames.push(name);
			}
		}
	}

	public addBaselineToolNames(toolNames: readonly string[]): void {
		const baseline = this.ensureBaselineActiveTools();
		for (const name of toolNames) {
			this.retiredOwnerToolNames.delete(name);
			if (!baseline.includes(name)) {
				baseline.push(name);
			}
		}
		this.reconcileActiveTools();
	}

	public replaceBaselineToolNames(
		owner: string,
		toolNames: readonly string[],
	): void {
		const baseline = this.ensureBaselineActiveTools();
		const previousBaseline = [...baseline];
		const previousRetired = new Set(this.retiredOwnerToolNames);
		const previousContribution = this.baselineToolNamesByOwner.get(owner);
		this.stageBaselineToolNames(owner, toolNames);
		try {
			this.reconcileActiveTools();
		} catch (error) {
			// Baseline ownership and Pi's active list must describe the same catalog.
			baseline.splice(0, baseline.length, ...previousBaseline);
			this.retiredOwnerToolNames.clear();
			for (const name of previousRetired) {
				this.retiredOwnerToolNames.add(name);
			}
			if (previousContribution === undefined) {
				this.baselineToolNamesByOwner.delete(owner);
			} else {
				this.baselineToolNamesByOwner.set(owner, previousContribution);
			}
			this.reconcileActiveTools();
			throw error;
		}
	}

	public stageBaselineToolNames(
		owner: string,
		toolNames: readonly string[],
	): void {
		const baseline = this.ensureBaselineActiveTools();
		const previousContribution = this.baselineToolNamesByOwner.get(owner);
		const nextContribution = [...new Set(toolNames)];
		const namesOwnedElsewhere = new Set(
			[...this.baselineToolNamesByOwner.entries()]
				.filter(([candidateOwner]) => candidateOwner !== owner)
				.flatMap(([, names]) => names),
		);
		const removedNames = new Set(
			(previousContribution ?? []).filter(
				(name) =>
					!nextContribution.includes(name) && !namesOwnedElsewhere.has(name),
			),
		);

		baseline.splice(
			0,
			baseline.length,
			...baseline.filter((name) => !removedNames.has(name)),
		);
		for (const name of removedNames) {
			this.retiredOwnerToolNames.add(name);
		}
		for (const name of nextContribution) {
			this.retiredOwnerToolNames.delete(name);
			if (!baseline.includes(name)) {
				baseline.push(name);
			}
		}
		this.baselineToolNamesByOwner.set(owner, nextContribution);
	}

	public setRestrictiveToolNames(
		name: string,
		toolNames: readonly string[] | undefined,
	): void {
		if (toolNames === undefined) {
			this.restrictiveToolNames.delete(name);
		} else {
			this.restrictiveToolNames.set(name, new Set(toolNames));
		}
		this.reconcileActiveTools();
	}

	/** Updates the pattern owner before applying the new active loadout. */
	public setRestrictiveToolPatterns(
		name: string,
		patterns: readonly string[] | undefined,
	): void {
		this.publishRestrictiveToolPatterns(name, patterns);
		this.reconcileActiveTools();
	}

	/** Shares patterns with policy queries without reading or changing the active loadout. */
	public publishRestrictiveToolPatterns(
		name: string,
		patterns: readonly string[] | undefined,
	): void {
		if (patterns === undefined) {
			this.restrictiveToolPatterns.delete(name);
		} else {
			this.restrictiveToolPatterns.set(name, [...patterns]);
		}
	}

	/** Updates one pure policy owner and applies the intersection. */
	public setRestrictiveToolPredicate(
		name: string,
		predicate: ((toolName: string) => boolean) | undefined,
	): void {
		if (predicate === undefined) {
			this.restrictiveToolPredicates.delete(name);
		} else {
			this.restrictiveToolPredicates.set(name, predicate);
		}
		this.reconcileActiveTools();
	}

	/** Invalidates older producers and clears their published decision. */
	public allocateStartupDecisionEpoch(): number {
		this.startupDecision = undefined;
		return ++this.startupDecisionEpoch;
	}

	/** Ignores producers that were superseded while preparing. */
	public registerStartupDecision(
		epoch: number,
		decision: Promise<StartupDecision>,
	): void {
		if (epoch === this.startupDecisionEpoch) {
			this.startupDecision = decision;
		}
	}

	/** Returns the promise published by the current producer, if any. */
	public getPendingStartupDecision(): Promise<StartupDecision> | undefined {
		return this.startupDecision;
	}

	/** Tests the same pure owner intersection used when reconciling active tools. */
	public isToolAllowed(toolName: string): boolean {
		const selected = this.selectedAgentContribution;
		if (
			selected?.toolPatterns !== undefined
				? !matchesAnyToolPattern(toolName, selected.toolPatterns)
				: selected?.tools !== undefined && !selected.tools.includes(toolName)
		) {
			return false;
		}
		for (const patterns of this.restrictiveToolPatterns.values()) {
			if (!matchesAnyToolPattern(toolName, patterns)) {
				return false;
			}
		}
		const native = isNativeMcpToolName(toolName);
		for (const [owner, allowed] of this.restrictiveToolNames) {
			// The paired live patterns replace only the native part of a startup name snapshot.
			if (
				!(native && this.restrictiveToolPatterns.has(owner)) &&
				!allowed.has(toolName)
			) {
				return false;
			}
		}
		for (const predicate of this.restrictiveToolPredicates.values()) {
			if (!predicate(toolName)) {
				return false;
			}
		}
		return true;
	}

	public setRestrictiveToolFilter(
		name: string,
		filter: ActiveToolFilter | undefined,
	): void {
		if (filter === undefined) {
			this.restrictiveToolFilters.delete(name);
		} else {
			this.restrictiveToolFilters.set(name, filter);
		}
		this.reconcileActiveTools();
	}

	/** Records a restriction during extension loading and reconciles it only after Pi actions become available. */
	public publishRestrictiveToolFilter(
		name: string,
		filter: ActiveToolFilter,
	): void {
		this.restrictiveToolFilters.set(name, filter);
		if (this.baselineActiveTools !== undefined) {
			this.reconcileActiveTools();
		}
	}

	/** Reconciles registered and externally activated tools without making policy-granted gateways permanent. */
	public reconcileActiveTools(): void {
		const baseline = this.ensureBaselineActiveTools();
		const current = this.pi.getActiveTools();
		const previous = this.lastAppliedActiveTools;
		const registered = new Map(
			filterAvailableToolInfos(this.pi.getAllTools()).map((tool) => [
				tool.name,
				tool,
			]),
		);
		this.observeExternalActivations(baseline, registered, current, previous);
		const candidates = this.buildToolCandidates(baseline, registered);
		const resolved = [...candidates].filter((name) => this.isToolAllowed(name));
		for (const filter of this.restrictiveToolFilters.values()) {
			intersectToolNames(resolved, filter(resolved));
		}
		if (!areStringArraysEqual(current, resolved)) {
			this.pi.setActiveTools(resolved);
		}
		this.lastAppliedActiveTools = [...this.pi.getActiveTools()];
	}

	public setConsultAdvisorContribution(
		contribution: PromptContribution | undefined,
	): void {
		this.consultAdvisorContribution = contribution;
	}

	public setConveneCouncilContribution(
		contribution: PromptContribution | undefined,
	): void {
		this.conveneCouncilContribution = contribution;
	}

	/** Whether an explicit allowlist narrows discovery from Pi's default view. */
	private hasAllowlistPolicy(): boolean {
		return (
			this.selectedAgentContribution?.toolPatterns !== undefined ||
			this.selectedAgentContribution?.tools !== undefined ||
			this.restrictiveToolPatterns.size > 0 ||
			this.restrictiveToolNames.size > 0
		);
	}

	/** Binds policy projection, lifecycle reconciliation, and execution guards. */
	private installPolicyHooks(promptComposition: PromptComposition): void {
		promptComposition.setToolPolicyView({
			isActive: () =>
				this.hasAllowlistPolicy() || this.restrictiveToolPredicates.size > 0,
			filtersDiscoverySections: () => this.hasAllowlistPolicy(),
			isToolAllowed: (name) => this.isToolAllowed(name),
			isNamespaceVisible: (namespace) =>
				filterAvailableToolInfos(this.pi.getAllTools()).some(
					(tool) =>
						tool.namespace?.name === namespace && this.isToolAllowed(tool.name),
				),
		});
		this.pi.on("agent_start", () => this.reconcileActiveTools());
		this.pi.on("turn_start", () => this.reconcileActiveTools());
		this.pi.on("tool_execution_end", () => this.reconcileActiveTools());
		this.pi.on("tool_call", ({ toolName }) => {
			if (!this.isToolAllowed(toolName)) {
				return { block: true, reason: toolPolicyDenial(toolName) };
			}
			return undefined;
		});
		this.pi.on("message_end", (event) => {
			const message = event?.message;
			if (
				message?.role !== "toolResult" ||
				!message.isError ||
				!isNativeMcpToolName(message.toolName)
			) {
				return undefined;
			}
			const [content] = message.content;
			// A top-level lookup for an inactive tool fails before Pi emits tool_call.
			if (
				message.content.length === 1 &&
				content?.type === "text" &&
				isInactiveToolLookupError(message.toolName, content.text) &&
				!this.isToolAllowed(message.toolName) &&
				this.pi.getAllTools().some(({ name }) => name === message.toolName)
			) {
				return {
					message: {
						...message,
						content: [
							{ type: "text", text: toolPolicyDenial(message.toolName) },
						],
					},
				};
			}
			return undefined;
		});
	}

	/** Adopts external activations while preserving the original baseline under temporary restrictions. */
	private observeExternalActivations(
		baseline: string[],
		registered: ReadonlyMap<string, ToolInfo>,
		current: readonly string[],
		previous: readonly string[] | undefined,
	): void {
		// Only observed changes since our last write are external intent. Policy-hidden
		// baseline tools are absent from both lists and must remain restorable.
		const removed = new Set(
			previous?.filter((name) => !current.includes(name)),
		);
		baseline.splice(
			0,
			baseline.length,
			...baseline.filter(
				(name) =>
					!removed.has(name) && registered.get(name)?.exposure !== "deferred",
			),
		);
		for (const name of this.sessionDynamicActiveTools) {
			if (removed.has(name) || !registered.has(name)) {
				this.sessionDynamicActiveTools.delete(name);
			}
		}
		const added = current.filter(
			(name) =>
				!previous?.includes(name) && !this.retiredOwnerToolNames.has(name),
		);
		for (const name of added) {
			const tool = registered.get(name);
			if (!tool) {
				continue;
			}
			if (isSearchableExposure(tool.exposure)) {
				// Pi leaves exposure unchanged when search loads a tool or restores its declaration.
				if (this.isToolAllowed(name)) {
					this.sessionDynamicActiveTools.add(name);
				}
			} else if (previous !== undefined && !baseline.includes(name)) {
				baseline.push(name);
			}
		}
	}

	/** Adds reversible dynamic activations and gateways to the usable baseline. */
	private buildToolCandidates(
		baseline: readonly string[],
		registered: ReadonlyMap<string, ToolInfo>,
	): Set<string> {
		const candidates = new Set(
			baseline.filter((name) => {
				const tool = registered.get(name);
				return tool && !isSearchableExposure(tool.exposure);
			}),
		);
		for (const name of this.sessionDynamicActiveTools) {
			candidates.add(name);
		}
		const gatewayPatterns = this.selectedAgentContribution?.toolPatterns ?? [];
		const childPatterns =
			this.restrictiveToolPatterns.get("child-policy") ?? [];
		for (const name of NATIVE_MCP_GATEWAY_TOOLS) {
			if (
				registered.has(name) &&
				(matchesAnyToolPattern(name, gatewayPatterns) ||
					matchesAnyToolPattern(name, childPatterns))
			) {
				candidates.add(name);
			}
		}
		return candidates;
	}

	/** Captures Pi state lazily because action methods are unavailable during extension loading. */
	private ensureBaselineActiveTools(): string[] {
		if (this.baselineActiveTools === undefined) {
			this.baselineActiveTools = [...this.pi.getActiveTools()];
		}
		const baseline = this.baselineActiveTools;
		for (const name of this.pendingBaselineToolNames) {
			if (!baseline.includes(name)) {
				baseline.push(name);
			}
		}
		this.pendingBaselineToolNames.length = 0;
		return baseline;
	}

	/** Resolves every named restriction before composing tool-dependent prompts. */
	private resolveActiveToolNames(_ctx: unknown): readonly string[] {
		this.reconcileActiveTools();
		return this.pi.getActiveTools();
	}
}

/** Indirect exposures that Pi can activate explicitly through tool search. */
function isSearchableExposure(exposure: ToolInfo["exposure"]): boolean {
	return exposure === "codemode" || exposure === "deferred";
}

/** Shared denial reported for both blocked execution and inactive tool lookups. */
function toolPolicyDenial(toolName: string): string {
	return `tool ${toolName} is not allowed by the active agent tool policy`;
}

/** First-character and continuation patterns matching Pi's codemode identifier normalization. */
const CODEMODE_IDENTIFIER_START = /^[A-Za-z_$]$/;
const CODEMODE_IDENTIFIER_PART = /^[A-Za-z0-9_$]$/;

/** Matches Pi's codemode script identifier normalization for a registered tool name. */
function toCodemodeIdentifier(name: string): string {
	let identifier = "";
	for (const char of name) {
		const valid =
			identifier === ""
				? CODEMODE_IDENTIFIER_START.test(char)
				: CODEMODE_IDENTIFIER_PART.test(char);
		identifier += valid ? char : "_";
	}
	return identifier === "" ? "_" : identifier;
}

/** Recognizes Pi's pre-execution error texts for an inactive tool lookup. */
function isInactiveToolLookupError(toolName: string, text: string): boolean {
	return (
		text === `Tool ${toolName} not found` ||
		text ===
			`Tool ${toolName} is not available as a direct tool call: call it from a codemode script, as \`await tools.${toCodemodeIdentifier(toolName)}(args)\``
	);
}

/** Resolves static and dynamic prompt contributions at agent-start time. */
async function resolvePromptContribution(
	contribution: PromptContribution | undefined,
	activeToolNames: readonly string[],
	cwd: string,
): Promise<string | undefined> {
	if (contribution?.requiredToolName !== undefined) {
		const isToolActive = activeToolNames.includes(
			contribution.requiredToolName,
		);
		if (!isToolActive) {
			return undefined;
		}
	}

	return (
		contribution?.buildPrompt?.(activeToolNames, cwd) ?? contribution?.prompt
	);
}

/** Keeps candidate order and limits batch filters to removing existing tools. */
function intersectToolNames(
	candidates: string[],
	requestedNames: readonly string[],
): void {
	const requested = new Set(requestedNames);
	for (let index = candidates.length - 1; index >= 0; index -= 1) {
		const candidate = candidates[index];
		if (candidate !== undefined && !requested.has(candidate)) {
			candidates.splice(index, 1);
		}
	}
}

/** Compares ordered tool-name lists to avoid redundant active-tool writes. */
function areStringArraysEqual(
	left: readonly string[],
	right: readonly string[],
): boolean {
	if (left.length !== right.length) {
		return false;
	}

	return left.every((value, index) => value === right[index]);
}
