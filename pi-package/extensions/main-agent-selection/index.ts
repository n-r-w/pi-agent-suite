import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	getAgentDir,
	type InputEventResult,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type Focusable,
	Input,
	Key,
	type Keybinding,
	type SelectItem,
	SelectList,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import { agentIdMatches } from "../../shared/agent-id";
import {
	type AgentDefinition,
	loadAgentDefinitions,
} from "../../shared/agent-registry";
import { getAgentRegistryWarningReporter } from "../../shared/agent-registry-warnings";
import {
	getAgentRuntimeComposition,
	markAgentRuntimeCompositionStale,
	type StartupDecision,
	type StartupDecisionStatus,
} from "../../shared/agent-runtime-composition";
import { writeRuntimeDiagnostic } from "../../shared/agent-runtime-diagnostics";
import {
	getSuiteExtensionDir,
	readExtensionConfigFileSync,
} from "../../shared/agent-suite-storage";
import {
	resolveThinkingLevel,
	splitModelId,
} from "../../shared/model-settings";
import { waitForNativeMcpReadiness } from "../../shared/native-mcp-readiness";
import type { ReasoningLevel } from "../../shared/reasoning-levels";
import { buildSelectedAgentContribution } from "../../shared/selected-agent-contribution";
import { isSingleLineText } from "../../shared/text-contracts";
import {
	classifyToolPolicy,
	filterAvailableToolInfos,
	formatAgentToolPolicyIssue,
	resolveToolPolicy,
} from "../../shared/tool-policy";
import { resolveWorkflowPolicy } from "../../shared/workflow-policy";
import { resolveModelSettingsWithAliasesSync } from "../model-aliases/config";
import { isChildSubagentProcess } from "./environment";

/** CLI flag that selects the main agent for one process. */
const AGENT_FLAG = "agent";
const COMMAND_NAME = "agent";

/** Command argument and selector label that clear the main-agent selection. */
const NO_AGENT_LABEL = "No agent";

/** Case-insensitive /agent argument that stores the explicit no-agent state. */
const NO_AGENT_ARGUMENT = "none";

/** Internal selector value for the explicit no-agent option. */
const NO_AGENT_VALUE = "__none__";

const SHORTCUT = Key.ctrlAlt("a");
const AGENT_SELECTION_EXTENSION_DIR = "agent-selection";
const LEGACY_STATE_DIR = join("agent-selection", "state");
const STATE_SUBDIR = "state";
const ISSUE_PREFIX = "[main-agent-selection]";
const LEGACY_CONFIG_FILE = "main-agent-selection.json";
const ENABLED_CONFIG_KEY = "enabled";
const STATE_KEYS = ["cwd", "activeAgentId"] as const;
const SELECTED_AGENT_STATE_HASH_ENCODING = "hex";

interface MainAgentSelectorTui {
	requestRender(): void;
}

interface MainAgentSelectorTheme {
	fg(color: string, text: string): string;
}

type MainAgentSelectorKeybinding = Extract<
	Keybinding,
	| "tui.select.up"
	| "tui.select.down"
	| "tui.select.confirm"
	| "tui.select.cancel"
>;

interface MainAgentSelectorKeybindings {
	matches(data: string, keybinding: MainAgentSelectorKeybinding): boolean;
}

/** Pi context subset used by selection, including project MCP trust when available. */
interface MainAgentContext {
	/** Whether selection may change the next run's loadout immediately. */
	isIdle(): boolean;
	/** Project directory for registry and persisted selection lookup. */
	readonly cwd: string;
	/** Whether warnings and the selector can use the interactive UI. */
	readonly hasUI?: boolean;
	/** Checks whether Pi may read the project MCP configuration. */
	readonly isProjectTrusted?: () => boolean;
	/** Current model as the target of an agent's thinking-only override. */
	readonly model: Model<Api> | undefined;
	/** Provides session identity and replacement handoff keys. */
	readonly sessionManager: {
		getSessionId(): string;
		getSessionFile(): string | undefined;
	};
	/** Displays notices or presents the interactive agent selector. */
	readonly ui: {
		custom?<T>(
			factory: (
				tui: MainAgentSelectorTui,
				theme: MainAgentSelectorTheme,
				keybindings: MainAgentSelectorKeybindings,
				done: (result: T) => void,
			) => Component | Promise<Component>,
		): Promise<T>;
		notify(message: string, type?: "info" | "warning" | "error"): void;
	};
	/** Resolves configured model IDs within the current session. */
	readonly modelRegistry: {
		find(provider: string, modelId: string): Model<Api> | undefined;
	};
}

interface SelectedAgentState {
	readonly cwd: string;
	readonly activeAgentId: string | null;
}

interface SessionStartEventLike {
	readonly reason?: string;
}

interface SessionShutdownEventLike {
	readonly reason?: string;
	readonly targetSessionFile?: string;
}

const SESSION_REPLACEMENT_HANDOFFS_PROPERTY =
	"__piHarnessMainAgentSelectionSessionReplacementHandoffs";

interface SessionReplacementHandoffCarrier {
	[SESSION_REPLACEMENT_HANDOFFS_PROPERTY]?: Map<string, string | null>;
}

type SessionReplacementHandoff =
	| { readonly found: false }
	| { readonly found: true; readonly activeAgentId: string | null };

/** Gate shared by input and both startup lifecycle hooks. */
interface SessionRestorationState {
	/** Settles when selection is no longer waiting on startup. */
	readonly current: Promise<void>;
	/** Releases waiting input. */
	readonly resolve: () => void;
	/** Blocks input after an unexpected restoration error. */
	failed: boolean;
}

/** Creates the gate before Pi can dispatch the first input. */
function createRestorationState(): SessionRestorationState {
	const { promise, resolve } = Promise.withResolvers<void>();
	return { current: promise, resolve, failed: false };
}

/** Owner key for denying tools while startup policy cannot yet be validated. */
const PENDING_STARTUP_OWNER = "pending-startup";

/** Fully resolved tool allowlist or the final validation issue, before applying model settings. */
type ResolvedMainAgentTools =
	| { readonly tools?: readonly string[] }
	| { readonly issue: string };

/** Prepared startup choice. Undefined keeps the contribution, while null explicitly clears it. */
interface StartupSelection {
	/** Origin of a found agent, used for restoration diagnostics. */
	readonly source: "flag" | "handoff" | "persisted";
	/** Agent to apply, or whether the existing contribution should be kept or cleared. */
	readonly agent?: AgentDefinition | null;
	/** Lookup or state error to report when the choice is still current. */
	readonly issue?: string;
}

/** Runs staged readiness and commits under the original startup attempt. */
type DiscoverStartup = (ctx: MainAgentContext) => Promise<void>;

/** Result of applying policies and settings for one current selection. */
type SelectionOutcome =
	| "applied"
	| "workflow-policy-error"
	| "application-error"
	| "cancelled";

/** Resolves the latest interactive choice from an ID, a menu result, or an explicit clear. */
type SelectionChoice = string | AgentDefinition | null;

interface SearchableAgentSelectorOptions {
	readonly options: readonly SelectItem[];
	readonly currentAgentId: string | null;
	readonly keybindings: MainAgentSelectorKeybindings;
	readonly theme: MainAgentSelectorTheme;
	readonly onSelect: (value: string) => void;
	readonly onCancel: () => void;
}

/** Searchable selector used by the /agent menu. */
class SearchableAgentSelector implements Component, Focusable {
	private readonly options: readonly SelectItem[];
	private readonly keybindings: MainAgentSelectorKeybindings;
	private readonly searchInput = new Input();
	private readonly theme: MainAgentSelectorTheme;
	private readonly onSelect: (value: string) => void;
	private readonly onCancel: () => void;
	private selectList: SelectList;
	private filteredOptions: readonly SelectItem[];
	private selectedValue: string;
	private readonly maxVisibleOptions: number;
	private _focused = false;

	/** Creates the selector with the current agent highlighted before any search query is entered. */
	constructor(config: SearchableAgentSelectorOptions) {
		this.options = config.options;
		this.keybindings = config.keybindings;
		this.theme = config.theme;
		this.onSelect = config.onSelect;
		this.onCancel = config.onCancel;
		this.filteredOptions = config.options;
		this.selectedValue = config.currentAgentId ?? NO_AGENT_VALUE;
		this.maxVisibleOptions = Math.min(config.options.length, 10);
		this.selectList = this.createSelectList(this.filteredOptions);
		this.syncSelectedIndex();
	}

	/** Reports whether the embedded search input owns the terminal cursor. */
	get focused(): boolean {
		return this._focused;
	}

	/** Keeps the embedded search input aligned with the outer custom component focus. */
	set focused(value: boolean) {
		this._focused = value;
		this.searchInput.focused = value;
	}

	/** Renders the search input and the currently matching agent options. */
	render(width: number): string[] {
		const lines = [
			truncateToWidth(
				this.theme.fg(
					"dim",
					"Type to search agents • navigate • select • cancel",
				),
				width,
			),
			...this.searchInput.render(width),
		];
		if (this.filteredOptions.length === 0) {
			lines.push(
				truncateToWidth(
					this.theme.fg("warning", "  No matching agents"),
					width,
				),
			);
			return lines;
		}

		lines.push(...this.selectList.render(width));
		return lines;
	}

	/** Routes navigation keys to the list and text-editing keys to the search input. */
	handleInput(data: string): void {
		if (this.keybindings.matches(data, "tui.select.up")) {
			this.moveSelection(-1);
			return;
		}
		if (this.keybindings.matches(data, "tui.select.down")) {
			this.moveSelection(1);
			return;
		}
		if (this.keybindings.matches(data, "tui.select.confirm")) {
			this.confirmSelection();
			return;
		}
		if (this.keybindings.matches(data, "tui.select.cancel")) {
			this.onCancel();
			return;
		}

		const previousQuery = this.searchInput.getValue();
		this.searchInput.handleInput(data);
		if (this.searchInput.getValue() !== previousQuery) {
			this.applySearch();
		}
	}

	/** Clears cached child rendering state after theme changes. */
	invalidate(): void {
		this.searchInput.invalidate();
		this.selectList.invalidate();
	}

	/** Rebuilds the visible option list from the current case-insensitive substring query. */
	private applySearch(): void {
		const query = this.searchInput.getValue().toLowerCase();
		this.filteredOptions =
			query.length === 0
				? this.options
				: this.options.filter((option) =>
						option.label.toLowerCase().includes(query),
					);
		this.selectList = this.createSelectList(this.filteredOptions);
		this.syncSelectedIndex();
	}

	/** Keeps the same menu candidate when visible, otherwise selects the first visible option. */
	private syncSelectedIndex(): void {
		const selectedIndex = this.filteredOptions.findIndex(
			(option) => option.value === this.selectedValue,
		);
		if (selectedIndex >= 0) {
			this.selectList.setSelectedIndex(selectedIndex);
			return;
		}

		const firstOption = this.filteredOptions[0];
		if (firstOption !== undefined) {
			this.selectedValue = firstOption.value;
			this.selectList.setSelectedIndex(0);
		}
	}

	/** Moves the local menu candidate through the filtered options with wraparound. */
	private moveSelection(direction: -1 | 1): void {
		if (this.filteredOptions.length === 0) {
			return;
		}

		const currentIndex = this.filteredOptions.findIndex(
			(option) => option.value === this.selectedValue,
		);
		const startIndex = currentIndex >= 0 ? currentIndex : 0;
		const nextIndex =
			(startIndex + direction + this.filteredOptions.length) %
			this.filteredOptions.length;
		const nextOption = this.filteredOptions[nextIndex];
		if (nextOption === undefined) {
			return;
		}

		this.selectedValue = nextOption.value;
		this.selectList.setSelectedIndex(nextIndex);
	}

	/** Applies the local menu candidate when at least one option is visible. */
	private confirmSelection(): void {
		if (this.filteredOptions.length === 0) {
			return;
		}

		this.onSelect(this.selectedValue);
	}

	/** Creates a SelectList with the selector theme. */
	private createSelectList(options: readonly SelectItem[]): SelectList {
		const selectList = new SelectList([...options], this.maxVisibleOptions, {
			selectedPrefix: (text) => this.theme.fg("accent", text),
			selectedText: (text) => this.theme.fg("accent", text),
			description: (text) => this.theme.fg("muted", text),
			scrollInfo: (text) => this.theme.fg("dim", text),
			noMatch: (text) => this.theme.fg("warning", text),
		});
		return selectList;
	}
}

/** The current attempt owns preparation and can test its epoch across asynchronous calls. */
interface SelectionAttempt {
	/** Aborts a readiness wait immediately when another attempt takes over. */
	readonly signal: AbortSignal;
	/** Reports whether this attempt still owns the right to commit. */
	readonly isCurrent: () => boolean;
}

/** Serializes commits while allowing a new selection to cancel preparation immediately. */
class SelectionOperations {
	/** Generation of the most recently accepted attempt or invalidation. */
	private generation = 0;
	/** Abort handle for the most recent attempt. */
	private controller: AbortController | undefined;
	/** Tail shared by every startup and interactive commit. */
	private tail = Promise.resolve();

	/** Reads the current generation without taking over an existing attempt. */
	get epoch(): number {
		return this.generation;
	}

	/** Starts a new attempt after dropping any previous prepare. */
	begin(): SelectionAttempt {
		this.cancel();
		const controller = new AbortController();
		this.controller = controller;
		const epoch = this.generation;
		return {
			signal: controller.signal,
			isCurrent: () => epoch === this.generation,
		};
	}

	/** Invalidates stale work and aborts ongoing readiness observation. */
	cancel(): void {
		this.generation++;
		this.controller?.abort();
		this.controller = undefined;
	}

	/** Runs one non-interleaving commit, without letting failures poison the queue. */
	commit(action: () => Promise<void>): Promise<void> {
		const result = this.tail.then(action);
		this.tail = result.catch(() => {});
		return result;
	}
}

/** Extension entry point for main-agent selection behavior. */
export default function mainAgentSelection(pi: ExtensionAPI): void {
	if (isMainAgentSelectionDisabled()) {
		writeRuntimeDiagnostic("main-agent-selection.disabled");
		return;
	}

	writeRuntimeDiagnostic("main-agent-selection.loaded");
	const composition = getAgentRuntimeComposition(pi);
	const operations = new SelectionOperations();
	const startup = new MainAgentStartup(pi, operations);
	const interactive = new InteractiveSelection(pi, operations);
	// Pi shows a flag value only to its owner, so run-subagent reads --agent through the composition.
	composition.setAgentFlagResolver(() => {
		const value = pi.getFlag(AGENT_FLAG);
		return typeof value === "string" ? value : undefined;
	});
	pi.registerFlag(AGENT_FLAG, {
		description:
			"Set main agent for this session (ephemeral, not persisted to disk)",
		type: "string",
	});

	let sessionLifecycleEpoch = 0;
	// An input arriving before the first session_start belongs to that starting session.
	let sessionActive = false;
	registerSelectionEntries(pi, interactive);
	pi.on("input", async (_event, ctx): Promise<InputEventResult> => {
		const inputEpoch = sessionLifecycleEpoch;
		if (!(await startup.allowInput())) {
			return { action: "handled" };
		}
		return admitAfterQueuedSelection(ctx, inputEpoch);
	});

	/** Rechecks queued ownership without ever carrying an input into another session. */
	async function admitAfterQueuedSelection(
		ctx: MainAgentContext,
		inputEpoch: number,
	): Promise<InputEventResult> {
		if (sessionLifecycleEpoch !== inputEpoch) {
			return { action: "handled" };
		}
		const application = interactive.applyQueued(ctx);
		if (application === undefined) {
			return { action: "continue" };
		}
		await application;
		return admitAfterQueuedSelection(ctx, inputEpoch);
	}

	pi.on("session_start", async (event, ctx) => {
		if (sessionActive) {
			sessionLifecycleEpoch++;
		}
		sessionActive = true;
		interactive.clearQueued();
		await startup.start(event, ctx);
	});
	pi.on("resources_discover", async (_event, ctx) => {
		await startup.discover(ctx);
	});
	pi.on("session_shutdown", (event, ctx) => {
		sessionLifecycleEpoch++;
		sessionActive = false;
		operations.cancel();
		interactive.clearQueued();
		handleSessionShutdown(pi, event, ctx);
	});
}

/** Registers commands independently of their asynchronous selection and persistence logic. */
function registerSelectionEntries(
	pi: ExtensionAPI,
	interactive: InteractiveSelection,
): void {
	pi.registerCommand(COMMAND_NAME, {
		description: "Select the main agent for this working directory",
		handler: async (args, ctx) => {
			if (rejectSelectionInLaunchedProcess(pi, ctx)) {
				return;
			}
			const id = args.trim();
			if (id === "") {
				await interactive.choose(ctx);
			} else {
				await interactive.select(
					id.toLowerCase() === NO_AGENT_ARGUMENT ? null : id,
					ctx,
				);
			}
		},
	});
	pi.registerShortcut(SHORTCUT, {
		description: "Select the main agent",
		handler: async (ctx) => {
			if (!rejectSelectionInLaunchedProcess(pi, ctx)) {
				await interactive.choose(ctx);
			}
		},
	});
}

/** Resolved choice that can be reapplied when the next input finds Pi idle. */
interface QueuedSelection {
	/** Agent to apply; null clears the selection. */
	readonly agent: AgentDefinition | null;
	/** Registry notices held until the choice actually commits. */
	readonly warnings: readonly string[];
}

/** Owns session-local interactive choices and persists only committed selections. */
class InteractiveSelection {
	/** Latest valid choice while Pi is busy. */
	private pending: QueuedSelection | undefined;
	/** Application shared by inputs admitted while the queued choice is being resolved. */
	private queuedApplication: Promise<void> | undefined;
	/** Latest explicit lookup or lifecycle invalidation, separate from commit ownership. */
	private requestEpoch = 0;

	/** Uses the runtime's shared attempt and commit ordering. */
	constructor(
		private readonly pi: ExtensionAPI,
		private readonly operations: SelectionOperations,
	) {}

	/** Discards choices belonging to a replaced or closed session; the lifecycle aborts the attempt. */
	clearQueued(): void {
		this.requestEpoch++;
		this.pending = undefined;
		this.queuedApplication = undefined;
	}

	/** Joins an application already in flight or starts one for the next idle input. */
	applyQueued(ctx: MainAgentContext): Promise<void> | undefined {
		if (this.queuedApplication !== undefined) {
			return this.queuedApplication;
		}
		const pending = this.pending;
		if (pending === undefined || !ctx.isIdle()) {
			return undefined;
		}
		return this.trackQueuedApplication(ctx, pending);
	}

	/** Publishes admission ownership before applying a choice can abort the previous owner. */
	private trackQueuedApplication(
		ctx: MainAgentContext,
		choice: QueuedSelection,
	): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		const application = promise.finally(() => {
			if (this.queuedApplication === application) {
				this.queuedApplication = undefined;
			}
		});
		this.queuedApplication = application;
		resolve(this.applyChoice(ctx, choice));
		return application;
	}

	/** Opens the selector without replacing an earlier valid choice until the user picks one. */
	async choose(ctx: MainAgentContext): Promise<void> {
		const epoch = this.operations.epoch;
		const warnings: string[] = [];
		const agents = await loadSelectableAgents(ctx, warnings);
		if (epoch !== this.operations.epoch) {
			return;
		}
		reportRegistryWarnings(this.pi, ctx, warnings);
		const id = await promptForAgent(this.pi, ctx, agents);
		if (id === undefined || epoch !== this.operations.epoch) {
			return;
		}
		const agent = id === null ? null : findAgentById(agents, id);
		if (agent !== undefined) {
			await this.select(agent, ctx);
		}
	}

	/** Resolves an explicit choice without cancelling an application for an unknown agent. */
	async select(choice: SelectionChoice, ctx: MainAgentContext): Promise<void> {
		const requestEpoch = ++this.requestEpoch;
		const warnings: string[] = [];
		const agent =
			typeof choice === "string"
				? await findSelectableAgent(ctx, choice, warnings)
				: choice;
		if (requestEpoch !== this.requestEpoch) {
			return;
		}
		if (agent === undefined) {
			reportRegistryWarnings(this.pi, ctx, warnings);
			reportIssue(ctx, `agent ${choice} was not found`);
			return;
		}

		const prepared = { agent, warnings };
		return this.queuedApplication === undefined
			? this.applyChoice(ctx, prepared)
			: this.trackQueuedApplication(ctx, prepared);
	}

	/** Takes selection ownership, waits for tools, and schedules a serialized commit. */
	private async applyChoice(
		ctx: MainAgentContext,
		prepared: QueuedSelection,
	): Promise<void> {
		const attempt = this.operations.begin();
		const { agent } = prepared;
		if (!ctx.isIdle()) {
			this.queue(ctx, prepared);
			return;
		}
		this.pending = undefined;
		const patterns = agent?.tools;
		const initial = classifyMainAgentTools(this.pi, patterns);
		const tools =
			initial.kind === "needs_native_mcp" && patterns !== undefined
				? await resolveAfterNativeMcp(this.pi, ctx, patterns, attempt)
				: finishToolClassification(initial);

		if (tools !== undefined) {
			await this.operations.commit(() =>
				this.apply(ctx, prepared, { tools, attempt }),
			);
		}
	}

	/** Replaces, rather than appends to, the next idle selection. */
	private queue(ctx: MainAgentContext, prepared: QueuedSelection): void {
		this.pending = prepared;
		ctx.ui.notify("Agent selection will apply before the next run.", "info");
	}

	/** Applies and persists only if the choice still owns selection when its commit starts. */
	private async apply(
		ctx: MainAgentContext,
		choice: QueuedSelection,
		commit: SelectionCommit,
	): Promise<void> {
		const { agent, warnings } = choice;
		const { isCurrent } = commit.attempt;
		if (!isCurrent()) {
			return;
		}
		// A run may have begun during discovery or while the previous commit finished.
		if (!ctx.isIdle()) {
			this.queue(ctx, choice);
			return;
		}
		const outcome = await applyAgentSelection(this.pi, ctx, agent, commit);
		if (!isCurrent()) {
			return;
		}
		reportRegistryWarnings(this.pi, ctx, warnings);
		if (outcome === "applied" || outcome === "application-error") {
			await writeSelectedAgentState(
				{
					cwd: normalizeCwd(ctx.cwd),
					activeAgentId: outcome === "applied" ? (agent?.id ?? null) : null,
				},
				isCurrent,
			);
		}
	}
}

/** Inputs to the irreversible part of selection, with an epoch check after each yield. */
interface SelectionCommit {
	/** Tool policy validated during prepare. */
	readonly tools: ResolvedMainAgentTools;
	/** Epoch owner for the pending model and persistence writes. */
	readonly attempt: SelectionAttempt;
}

/** Owns main-agent startup's input gate and its one deferred discovery operation. */
class MainAgentStartup {
	/** Gate for the current session, created before its first input. */
	private restoration = createRestorationState();
	/** Whether the initial input gate has already been used by a startup. */
	private hasStarted = false;
	/** Work to start only after Pi has dispatched all session_start handlers. */
	private discoverStartup: DiscoverStartup | undefined;
	/** Identity of this extension's published decision, never another extension's. */
	private decision: Promise<StartupDecision> | undefined;

	/** Creates the initial input gate before Pi reaches session_start. */
	constructor(
		private readonly pi: ExtensionAPI,
		private readonly operations: SelectionOperations,
	) {}

	/** Reports whether the session whose restoration the input joined can admit it. */
	async allowInput(): Promise<boolean> {
		const state = this.restoration;
		await state.current;
		return !state.failed;
	}

	/** Resolves startup immediately or stages readiness without starting the MCP clock. */
	async start(
		event: SessionStartEventLike,
		ctx: MainAgentContext,
	): Promise<void> {
		const attempt = this.operations.begin();
		if (this.hasStarted) {
			this.restoration = createRestorationState();
		}
		this.hasStarted = true;
		const lifecycle = this.createLifecycle(attempt);
		const warnings: string[] = [];
		const commit = async (
			choice: StartupSelection,
			tools: ResolvedMainAgentTools,
		) => {
			await this.operations.commit(async () => {
				if (!attempt.isCurrent()) {
					return;
				}
				reportRegistryWarnings(this.pi, ctx, warnings);
				if (choice.issue !== undefined) {
					reportIssue(ctx, choice.issue);
				}
				const outcome = await applyAgentSelection(this.pi, ctx, choice.agent, {
					attempt,
					tools,
				});
				if (attempt.isCurrent()) {
					reportStartupResult(this.pi, event.reason, choice, outcome);
					lifecycle.finish(outcome === "applied" ? "ready" : "fallback");
				}
			});
		};
		try {
			const choice = await prepareStartupSelection(
				this.pi,
				event,
				ctx,
				warnings,
			);
			if (!attempt.isCurrent()) {
				return;
			}
			if (choice === undefined) {
				lifecycle.finish("ready");
				return;
			}
			const patterns = choice.agent?.tools;
			const initial = classifyMainAgentTools(this.pi, patterns);
			if (initial.kind === "needs_native_mcp" && patterns !== undefined) {
				lifecycle.stage(patterns, (tools) => commit(choice, tools));
			} else {
				await commit(choice, finishToolClassification(initial));
			}
		} catch (error) {
			lifecycle.fail(error);
		}
	}

	/** Claims staged work once, leaving cancellation active during its discovery. */
	async discover(ctx: MainAgentContext): Promise<void> {
		const discover = this.discoverStartup;
		this.discoverStartup = undefined;
		await discover?.(ctx);
	}

	/** Binds the input gate and shared decision to one owner and releases both on cancellation. */
	private createLifecycle(attempt: SelectionAttempt) {
		const composition = getAgentRuntimeComposition(this.pi);
		if (
			this.decision !== undefined &&
			composition.getPendingStartupDecision() === this.decision
		) {
			composition.allocateStartupDecisionEpoch();
		}
		this.decision = undefined;
		const state = this.restoration;
		let decision:
			| ReturnType<typeof Promise.withResolvers<StartupDecision>>
			| undefined;
		const finish = (status: StartupDecisionStatus) => {
			attempt.signal.removeEventListener("abort", cancel);
			if (decision !== undefined) {
				this.discoverStartup = undefined;
				composition.setRestrictiveToolPatterns(
					PENDING_STARTUP_OWNER,
					undefined,
				);
				decision.resolve({ status });
			}
			state.resolve();
		};
		const cancel = () => finish("cancelled");
		attempt.signal.addEventListener("abort", cancel, { once: true });
		const fail = (error: unknown) => {
			if (attempt.isCurrent()) {
				state.failed = true;
				finish("fallback");
				throw error;
			}
		};
		return {
			finish,
			fail,
			stage: (
				patterns: readonly string[],
				commit: (tools: ResolvedMainAgentTools) => Promise<void>,
			) => {
				// Pi has not yet finished session_start dispatch. Observe only in resources_discover.
				const epoch = composition.allocateStartupDecisionEpoch();
				decision = Promise.withResolvers<StartupDecision>();
				this.decision = decision.promise;
				composition.registerStartupDecision(epoch, decision.promise);
				composition.setRestrictiveToolPatterns(PENDING_STARTUP_OWNER, []);
				this.discoverStartup = async (ctx) => {
					try {
						const tools = await resolveAfterNativeMcp(
							this.pi,
							ctx,
							patterns,
							attempt,
						);
						if (tools !== undefined) {
							await commit(tools);
						}
					} catch (error) {
						fail(error);
					}
				};
			},
		};
	}
}

/** Reads the startup candidate without applying a model or changing selected-agent state. */
async function prepareStartupSelection(
	pi: ExtensionAPI,
	event: SessionStartEventLike,
	ctx: MainAgentContext,
	warnings: string[],
): Promise<StartupSelection | undefined> {
	writeRuntimeDiagnostic("main-agent-selection.session-start.started", {
		reason: event.reason ?? null,
		isChildSubagentProcess: isChildSubagentProcess(),
		cwd: ctx.cwd,
	});
	if (isChildSubagentProcess() || isLaunchedSubagentProcess(pi)) {
		return undefined;
	}

	const flag = pi.getFlag(AGENT_FLAG);
	if (typeof flag === "string") {
		if (flag.toLowerCase() === NO_AGENT_ARGUMENT) {
			return { source: "flag", agent: null };
		}
		const agent = await findSelectableAgent(ctx, flag, warnings);
		return agent === undefined
			? { source: "flag", issue: `agent ${flag} was not found` }
			: { source: "flag", agent };
	}

	const handoff = readStartupHandoff(event, ctx);
	if (handoff.found) {
		const agents =
			handoff.activeAgentId === null
				? []
				: await loadSelectableAgents(ctx, warnings);
		return resolveRestoredChoice("handoff", handoff.activeAgentId, agents);
	}
	if (!shouldRestoreSelectedMainAgent(event)) {
		writeRuntimeDiagnostic("main-agent-selection.session-start.skipped", {
			reason: event.reason ?? null,
		});
		return undefined;
	}
	return readPersistedChoice(ctx, warnings);
}

/** Consumes the matching session replacement handoff once, if present. */
function readStartupHandoff(
	event: SessionStartEventLike,
	ctx: MainAgentContext,
): SessionReplacementHandoff {
	const handoffKey = getSessionReplacementStartHandoffKey(event, ctx);
	if (handoffKey === undefined) {
		return { found: false };
	}
	const handoff = consumeSessionReplacementHandoff(handoffKey);
	writeRuntimeDiagnostic("main-agent-selection.handoff.consumed", {
		handoffKey,
		found: handoff.found,
		activeAgentId: handoff.found ? handoff.activeAgentId : null,
	});
	return handoff;
}

/** Reads the session's disk selection and scans the registry even when no ID is saved. */
async function readPersistedChoice(
	ctx: MainAgentContext,
	warnings: string[],
): Promise<StartupSelection> {
	const agents = await loadSelectableAgents(ctx, warnings);
	const cwd = normalizeCwd(ctx.cwd);
	const state = await readSelectedAgentState(cwd);
	writeRuntimeDiagnostic("main-agent-selection.restore.state-read", {
		cwd,
		stateKind: state.kind,
		activeAgentId: state.kind === "valid" ? state.state.activeAgentId : null,
		issue: state.kind === "invalid" ? state.issue : null,
	});
	if (state.kind === "invalid") {
		return { source: "persisted", agent: null, issue: state.issue };
	}
	return resolveRestoredChoice(
		"persisted",
		state.kind === "valid" ? state.state.activeAgentId : null,
		agents,
	);
}

/** Restores an ID or explicitly clears invalid persisted and handed-off choices. */
function resolveRestoredChoice(
	source: "persisted" | "handoff",
	id: string | null,
	agents: readonly AgentDefinition[],
): StartupSelection {
	if (id === null) {
		return { source, agent: null };
	}
	const agent = findAgentById(agents, id);
	return agent === undefined
		? { source, agent: null, issue: `selected agent ${id} was not found` }
		: { source, agent };
}

/** Reports the completed restoration without publishing success for a failed application. */
function reportStartupResult(
	pi: ExtensionAPI,
	reason: string | undefined,
	choice: StartupSelection,
	outcome: SelectionOutcome,
): void {
	const activeAgentId =
		getAgentRuntimeComposition(pi).getSelectedAgentContribution()?.agent?.id ??
		null;
	switch (choice.source) {
		case "flag":
			writeRuntimeDiagnostic(
				"main-agent-selection.session-start.ephemeral-applied",
				{
					agentFlag: pi.getFlag(AGENT_FLAG) ?? null,
					activeAgentId,
				},
			);
			break;
		case "handoff":
			if (outcome === "applied") {
				writeRuntimeDiagnostic(
					"main-agent-selection.session-start.handoff-restored",
					{
						reason: reason ?? null,
						activeAgentId,
					},
				);
			}
			break;
		case "persisted":
			if (outcome === "applied" && choice.agent != null) {
				writeRuntimeDiagnostic("main-agent-selection.restore.applied", {
					activeAgentId,
					activeTools: pi.getActiveTools(),
				});
			}
			writeRuntimeDiagnostic("main-agent-selection.session-start.completed", {
				reason: reason ?? null,
				activeAgentId,
				activeTools: pi.getActiveTools(),
			});
	}
}

/** Handles selected main-agent handoff capture for one pi session-shutdown event. */
function handleSessionShutdown(
	pi: ExtensionAPI,
	event: unknown,
	mainContext: MainAgentContext,
): void {
	writeRuntimeDiagnostic("main-agent-selection.session-shutdown.started", {
		reason: (event as SessionShutdownEventLike).reason ?? null,
		isChildSubagentProcess: isChildSubagentProcess(),
	});
	if (isChildSubagentProcess()) {
		return;
	}

	captureSessionReplacementMainAgent(pi, event, mainContext);
	markAgentRuntimeCompositionStale(pi);
}

/** Returns true when `--subagent` launched this process, so only its definition shapes the agent. */
function isLaunchedSubagentProcess(pi: ExtensionAPI): boolean {
	return getAgentRuntimeComposition(pi).getLaunchedSubagentId() !== undefined;
}

/** Reports and returns true when a selection entry runs in a process with a launched subagent. */
function rejectSelectionInLaunchedProcess(
	pi: ExtensionAPI,
	ctx: MainAgentContext,
): boolean {
	if (!isLaunchedSubagentProcess(pi)) {
		return false;
	}
	reportIssue(
		ctx,
		"agent selection is unavailable in a process started with --subagent",
	);
	return true;
}

/** Returns whether this session-start reason must refresh selected-agent state from disk. */
function shouldRestoreSelectedMainAgent(event: unknown): boolean {
	const reason = (event as SessionStartEventLike).reason;
	return reason === "startup" || reason === "reload" || reason === "resume";
}

/** Captures the selected agent ID before pi tears down a runtime that must preserve the current agent. */
function captureSessionReplacementMainAgent(
	pi: ExtensionAPI,
	event: unknown,
	mainContext: MainAgentContext,
): void {
	const handoffKey = getSessionReplacementShutdownHandoffKey(
		event,
		mainContext,
	);
	if (handoffKey === undefined) {
		return;
	}

	const activeAgentId =
		getAgentRuntimeComposition(pi).getSelectedAgentContribution()?.agent?.id ??
		null;
	writeRuntimeDiagnostic("main-agent-selection.handoff.captured", {
		handoffKey,
		activeAgentId,
	});
	getSessionReplacementHandoffStore().set(handoffKey, activeAgentId);
}

/** Returns true when pi replaces the runtime without changing the current main-agent selection. */
function isSessionReplacementHandoffReason(
	reason: string | undefined,
): boolean {
	return reason === "new" || reason === "fork" || reason === "resume";
}

/** Returns the handoff key used before the old runtime is destroyed. */
function getSessionReplacementShutdownHandoffKey(
	event: unknown,
	mainContext: MainAgentContext,
): string | undefined {
	const shutdownEvent = event as SessionShutdownEventLike;
	if (!isSessionReplacementHandoffReason(shutdownEvent.reason)) {
		return undefined;
	}

	return (
		shutdownEvent.targetSessionFile ??
		mainContext.sessionManager.getSessionFile() ??
		normalizeCwd(mainContext.cwd)
	);
}

/** Returns the handoff key used after the replacement runtime is bound. */
function getSessionReplacementStartHandoffKey(
	event: unknown,
	mainContext: MainAgentContext,
): string | undefined {
	const startEvent = event as SessionStartEventLike;
	if (!isSessionReplacementHandoffReason(startEvent.reason)) {
		return undefined;
	}

	return (
		mainContext.sessionManager.getSessionFile() ?? normalizeCwd(mainContext.cwd)
	);
}

/** Returns the process-wide handoff store shared by freshly loaded extension modules. */
function getSessionReplacementHandoffStore(): Map<string, string | null> {
	const carrier = globalThis as SessionReplacementHandoffCarrier;
	const existing = carrier[SESSION_REPLACEMENT_HANDOFFS_PROPERTY];
	if (existing !== undefined) {
		return existing;
	}

	const store = new Map<string, string | null>();
	carrier[SESSION_REPLACEMENT_HANDOFFS_PROPERTY] = store;
	return store;
}

/** Reads and deletes one handoff so a stale agent cannot be restored later. */
function consumeSessionReplacementHandoff(
	cwd: string,
): SessionReplacementHandoff {
	const store = getSessionReplacementHandoffStore();
	if (!store.has(cwd)) {
		return { found: false };
	}

	const activeAgentId = store.get(cwd) ?? null;
	store.delete(cwd);
	return { found: true, activeAgentId };
}

/** Returns true only for a present valid config that explicitly disables main-agent selection. */
function isMainAgentSelectionDisabled(): boolean {
	const configFile = readExtensionConfigFileSync({
		extensionDir: AGENT_SELECTION_EXTENSION_DIR,
		legacyConfigFileName: LEGACY_CONFIG_FILE,
	});
	if (configFile.kind === "missing") {
		return false;
	}
	if (configFile.kind === "read-error") {
		throw new Error(
			`${ISSUE_PREFIX} failed to read ${configFile.location.displayPath}: ${formatError(configFile.error)}`,
		);
	}

	try {
		const config: unknown = JSON.parse(configFile.file.content);
		return isRecord(config) && config[ENABLED_CONFIG_KEY] === false;
	} catch (error) {
		throw new Error(
			`${ISSUE_PREFIX} failed to parse ${configFile.file.displayPath}: ${formatError(error)}`,
		);
	}
}

/** Loads selectable definitions and defers registry warnings to the active selection. */
async function loadSelectableAgents(
	ctx: MainAgentContext,
	warnings: string[],
): Promise<AgentDefinition[]> {
	const agents = await loadAgentDefinitions(ctx.cwd, (warning) =>
		warnings.push(warning),
	);
	return agents.filter(
		(agent) => agent.type === "main" || agent.type === "both",
	);
}

/** Finds an explicit agent by the registry's normalized ID. */
async function findSelectableAgent(
	ctx: MainAgentContext,
	id: string,
	warnings: string[],
): Promise<AgentDefinition | undefined> {
	const agents = await loadSelectableAgents(ctx, warnings);
	return findAgentById(agents, id);
}

/** Looks up normalized agent IDs in either a loaded registry or an interactive menu. */
function findAgentById(
	agents: readonly AgentDefinition[],
	id: string,
): AgentDefinition | undefined {
	return agents.find((candidate) => agentIdMatches(candidate.id, id));
}

/** Delivers only warnings from a current selection through the shared session reporter. */
function reportRegistryWarnings(
	pi: ExtensionAPI,
	ctx: MainAgentContext,
	warnings: readonly string[],
): void {
	if (warnings.length === 0) {
		return;
	}
	const report = getAgentRegistryWarningReporter(pi, ctx);
	for (const warning of warnings) {
		report(warning);
	}
}

/** Prompts the user to choose an agent and maps the selected label back to an agent ID. */
async function promptForAgent(
	pi: ExtensionAPI,
	ctx: MainAgentContext,
	agents: readonly AgentDefinition[],
): Promise<string | null | undefined> {
	if (ctx.hasUI === false || ctx.ui.custom === undefined) {
		reportIssue(ctx, "agent selection UI is unavailable");
		return undefined;
	}

	const currentAgentId =
		getAgentRuntimeComposition(pi).getSelectedAgentContribution()?.agent?.id ??
		null;
	const options: SelectItem[] = [
		{ value: NO_AGENT_VALUE, label: NO_AGENT_LABEL },
		...agents.map((agent) => ({
			value: agent.id,
			label: formatAgentOption(agent),
		})),
	];
	const selected = await ctx.ui.custom<string | undefined>(
		(tui, theme, keybindings, done) => {
			const selector = new SearchableAgentSelector({
				options,
				currentAgentId,
				keybindings,
				theme,
				onSelect: (value) => done(value),
				onCancel: () => done(undefined),
			});

			return {
				get focused(): boolean {
					return selector.focused;
				},
				set focused(value: boolean) {
					selector.focused = value;
				},
				render(width: number): string[] {
					return selector.render(width);
				},
				invalidate(): void {
					selector.invalidate();
				},
				handleInput(data: string): void {
					selector.handleInput(data);
					tui.requestRender();
				},
			};
		},
	);
	if (selected === undefined) {
		return undefined;
	}

	return selected === NO_AGENT_VALUE ? null : selected;
}

/** Applies already-validated tools only after workflow and model settings are accepted. */
async function applyAgentSelection(
	pi: ExtensionAPI,
	ctx: MainAgentContext,
	agent: AgentDefinition | null | undefined,
	{ tools, attempt: { isCurrent } }: SelectionCommit,
): Promise<SelectionOutcome> {
	if (agent === undefined) {
		return "applied";
	}
	if (agent === null) {
		clearMainAgentSelection(pi);
		return "applied";
	}
	writeRuntimeDiagnostic("main-agent-selection.apply.started", {
		agentId: agent.id,
		promptLength: agent.prompt.length,
		configuredTools: agent.tools ?? null,
		configuredWorkflows: agent.workflows ?? null,
		configuredSubagents: agent.agents ?? null,
		availableTools: filterAvailableToolInfos(pi.getAllTools()).map(
			(tool) => tool.name,
		),
	});
	if ("issue" in tools) {
		clearMainAgentSelection(pi);
		reportIssue(
			ctx,
			formatAgentToolPolicyIssue(agent.id, agent.filePath, tools.issue),
		);
		return "application-error";
	}
	const workflows = resolveWorkflowPolicy(agent.workflows);
	if (workflows.kind === "error") {
		reportIssue(ctx, workflows.issue);
		return "workflow-policy-error";
	}

	const resolvedThinking = resolveConfiguredThinking(ctx, agent);
	if ("issue" in resolvedThinking) {
		clearMainAgentSelection(pi);
		reportIssue(ctx, resolvedThinking.issue);
		return "application-error";
	}

	const modelIssue = await applyConfiguredModel(pi, ctx, agent).catch(
		(error: unknown) => {
			if (isCurrent()) {
				throw error;
			}
		},
	);
	// Pi's setter cannot be interrupted after invocation, but no stale settings or state follow it.
	if (!isCurrent()) {
		return "cancelled";
	}
	if (modelIssue !== undefined) {
		clearMainAgentSelection(pi);
		reportIssue(ctx, modelIssue);
		return "application-error";
	}

	const appliedThinkingIssue = applyConfiguredThinking(
		pi,
		resolvedThinking.thinking,
	);
	if (appliedThinkingIssue !== undefined) {
		clearMainAgentSelection(pi);
		reportIssue(ctx, appliedThinkingIssue);
		return "application-error";
	}

	writeRuntimeDiagnostic("main-agent-selection.apply.resolved", {
		agentId: agent.id,
		resolvedTools: tools.tools ?? null,
		resolvedWorkflows: workflows.policy ?? null,
		configuredSubagents: agent.agents ?? null,
	});
	getAgentRuntimeComposition(pi).setSelectedAgentContribution(
		buildSelectedAgentContribution(agent, {
			...tools,
			workflows: workflows.policy,
		}),
	);
	return "applied";
}

/** Resolves configured thinking against the model that would receive it. */
function resolveConfiguredThinking(
	ctx: MainAgentContext,
	agent: AgentDefinition,
): { readonly issue: string } | { readonly thinking?: ReasoningLevel } {
	const resolvedSettings = resolveModelSettingsWithAliasesSync(agent.model);
	if ("issue" in resolvedSettings) {
		return resolvedSettings;
	}
	const thinking = resolvedSettings.settings.thinking;
	if (thinking === undefined) {
		return {};
	}
	const model =
		resolvedSettings.settings.id === undefined
			? ctx.model
			: resolveModel(ctx, resolvedSettings.settings.id);
	if (model === undefined) {
		return {
			issue:
				resolvedSettings.settings.id === undefined
					? "current model is unavailable"
					: `model ${resolvedSettings.settings.id} was not found`,
		};
	}
	try {
		return { thinking: resolveThinkingLevel(model, thinking) };
	} catch (error) {
		return { issue: error instanceof Error ? error.message : String(error) };
	}
}

/** Applies configured thinking and rejects Pi's silent capability clamping. */
function applyConfiguredThinking(
	pi: ExtensionAPI,
	thinking: ReasoningLevel | undefined,
): string | undefined {
	if (thinking === undefined) {
		return undefined;
	}
	try {
		pi.setThinkingLevel(thinking);
		if (pi.getThinkingLevel() !== thinking) {
			return `thinking level ${thinking} could not be applied`;
		}
		return undefined;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/** Applies one optional configured model and returns a precise failure issue. */
async function applyConfiguredModel(
	pi: ExtensionAPI,
	ctx: MainAgentContext,
	agent: AgentDefinition,
): Promise<string | undefined> {
	const resolvedSettings = resolveModelSettingsWithAliasesSync(agent.model);
	if ("issue" in resolvedSettings) {
		return resolvedSettings.issue;
	}
	if (resolvedSettings.settings.id === undefined) {
		return undefined;
	}
	const model = resolveModel(ctx, resolvedSettings.settings.id);
	if (model === undefined) {
		return `model ${resolvedSettings.settings.id} was not found`;
	}
	return (await pi.setModel(model))
		? undefined
		: `model ${resolvedSettings.settings.id} could not be applied`;
}

/** Classifies the live usable catalog; an omitted list does not impose a restriction. */
function classifyMainAgentTools(
	pi: ExtensionAPI,
	patterns: readonly string[] | undefined,
) {
	return patterns === undefined
		? { kind: "unrestricted" as const }
		: classifyToolPolicy(
				patterns,
				filterAvailableToolInfos(pi.getAllTools()).map((tool) => tool.name),
			);
}

/** Converts remaining matches or strict misses to the final commit input. */
function finishToolClassification(
	classification: ReturnType<typeof classifyMainAgentTools>,
): ResolvedMainAgentTools {
	switch (classification.kind) {
		case "unrestricted":
			return {};
		case "matched":
			return { tools: classification.tools };
		case "needs_native_mcp":
			return resolveToolPolicy(classification.patterns, []);
		case "invalid":
		case "unmatched":
			return { issue: classification.issue };
	}
}

/** Waits under the shared MCP deadline, then validates the entire policy against the live catalog. */
async function resolveAfterNativeMcp(
	pi: ExtensionAPI,
	ctx: MainAgentContext,
	patterns: readonly string[],
	{ signal, isCurrent }: SelectionAttempt,
): Promise<ResolvedMainAgentTools | undefined> {
	const readiness = await waitForNativeMcpReadiness(
		pi,
		{
			cwd: ctx.cwd,
			isProjectTrusted: () => ctx.isProjectTrusted?.() ?? false,
		},
		patterns,
		{ signal },
	).catch((error: unknown) => {
		if (isCurrent()) {
			throw error;
		}
		return { status: "aborted" as const };
	});
	if (!isCurrent() || readiness.status === "aborted") {
		return undefined;
	}
	if (readiness.status === "timed_out") {
		return { issue: readiness.issue };
	}
	return finishToolClassification(classifyMainAgentTools(pi, patterns));
}

/** Resolves provider/model IDs through the session model registry. */
function resolveModel(
	ctx: MainAgentContext,
	modelId: string,
): Model<Api> | undefined {
	const { provider, id } = splitModelId(modelId);
	return ctx.modelRegistry.find(provider, id);
}

/** Formats one visible selection option while keeping the agent ID recoverable. */
function formatAgentOption(agent: AgentDefinition): string {
	return `${agent.id} — ${agent.description}`;
}

/** Clears selected runtime contribution after failed selection so stale agents cannot stay active. */
function clearMainAgentSelection(pi: ExtensionAPI): void {
	getAgentRuntimeComposition(pi).clearSelectedAgentContribution();
}

/** Reads selected-agent state for the current working directory. */
async function readSelectedAgentState(
	cwd: string,
): Promise<
	| { readonly kind: "missing" }
	| { readonly kind: "valid"; readonly state: SelectedAgentState }
	| { readonly kind: "invalid"; readonly issue: string }
> {
	const stateFile = await readSelectedAgentStateFile(cwd);
	if (stateFile.kind === "missing") {
		return { kind: "missing" };
	}
	if (stateFile.kind === "invalid") {
		return stateFile;
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(stateFile.content);
	} catch (error) {
		return {
			kind: "invalid",
			issue: `failed to parse selected-agent state: ${formatError(error)}`,
		};
	}

	const state = parseSelectedAgentState(parsed);
	if (state.kind === "invalid") {
		return state;
	}
	if (state.state.cwd !== cwd) {
		return {
			kind: "invalid",
			issue:
				"selected-agent state cwd does not match current working directory",
		};
	}

	return state;
}

/** Parses strict selected-agent state with only cwd and activeAgentId fields. */
function parseSelectedAgentState(
	state: unknown,
):
	| { readonly kind: "valid"; readonly state: SelectedAgentState }
	| { readonly kind: "invalid"; readonly issue: string } {
	if (!isRecord(state) || !hasOnlyKeys(state, STATE_KEYS)) {
		return {
			kind: "invalid",
			issue: "selected-agent state must contain only cwd and activeAgentId",
		};
	}

	const cwd = state[STATE_KEYS[0]];
	const activeAgentId = state[STATE_KEYS[1]];
	if (typeof cwd !== "string") {
		return {
			kind: "invalid",
			issue: "selected-agent state cwd must be a string",
		};
	}
	if (!(isSingleLineText(activeAgentId) || activeAgentId === null)) {
		return {
			kind: "invalid",
			issue:
				"selected-agent state activeAgentId must be a single-line string or null",
		};
	}

	return {
		kind: "valid",
		state: {
			cwd,
			activeAgentId:
				activeAgentId === null ? null : activeAgentId.normalize("NFC"),
		},
	};
}

/** Persists selected-agent state without runtime model, thinking, or tool data. */
async function writeSelectedAgentState(
	state: SelectedAgentState,
	isCurrent: () => boolean,
): Promise<void> {
	const stateDir = selectedAgentStateDir();
	await mkdir(stateDir, { recursive: true });
	// Directory creation can yield before the state write has actually started.
	if (!isCurrent()) {
		return;
	}
	await writeFile(
		selectedAgentStatePath(state.cwd),
		JSON.stringify(state, null, 2),
	);
}

/** Reads selected-agent state from suite storage and falls back to legacy storage only when suite state is absent. */
async function readSelectedAgentStateFile(
	cwd: string,
): Promise<
	| { readonly kind: "missing" }
	| { readonly kind: "valid"; readonly content: string }
	| { readonly kind: "invalid"; readonly issue: string }
> {
	try {
		return {
			kind: "valid",
			content: await readFile(selectedAgentStatePath(cwd), "utf8"),
		};
	} catch (error) {
		if (!isFileNotFoundError(error)) {
			return {
				kind: "invalid",
				issue: `failed to read selected-agent state: ${formatError(error)}`,
			};
		}
	}

	try {
		return {
			kind: "valid",
			content: await readFile(legacySelectedAgentStatePath(cwd), "utf8"),
		};
	} catch (error) {
		if (isFileNotFoundError(error)) {
			return { kind: "missing" };
		}

		return {
			kind: "invalid",
			issue: `failed to read selected-agent state: ${formatError(error)}`,
		};
	}
}

/** Returns the suite-owned selected-agent state directory. */
function selectedAgentStateDir(): string {
	return join(
		getSuiteExtensionDir(AGENT_SELECTION_EXTENSION_DIR),
		STATE_SUBDIR,
	);
}

/** Returns the deterministic selected-agent state path for one normalized working directory. */
function selectedAgentStatePath(cwd: string): string {
	return join(
		selectedAgentStateDir(),
		`${selectedAgentStateFileName(cwd)}.json`,
	);
}

/** Returns the legacy selected-agent state path for one normalized working directory. */
function legacySelectedAgentStatePath(cwd: string): string {
	return join(
		getAgentDir(),
		LEGACY_STATE_DIR,
		`${selectedAgentStateFileName(cwd)}.json`,
	);
}

/** Returns the fixed-length selected-agent state file name for one normalized working directory. */
function selectedAgentStateFileName(cwd: string): string {
	return createHash("sha256")
		.update(cwd)
		.digest(SELECTED_AGENT_STATE_HASH_ENCODING);
}

/** Normalizes working-directory identity before state reads and writes. */
function normalizeCwd(cwd: string): string {
	return resolve(cwd);
}

/** Reports a visible issue scoped only to main-agent-selection. */
function reportIssue(ctx: MainAgentContext, issue: string): void {
	if (ctx.hasUI === false) {
		process.stderr.write(`${ISSUE_PREFIX} ${issue}\n`);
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

/** Converts unknown failures into safe diagnostics for state issue messages. */
function formatError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Returns true when a filesystem error represents a missing state file. */
function isFileNotFoundError(error: unknown): boolean {
	if (!isRecord(error)) {
		return false;
	}

	const { code } = error;
	return code === "ENOENT";
}
