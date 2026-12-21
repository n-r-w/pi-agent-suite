import type { Api, Model } from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { escapeUTF8 } from "entities";
import { agentIdMatches } from "../../shared/agent-id";
import {
	type AgentDefinition,
	loadAgentDefinitions,
} from "../../shared/agent-registry";
import { getAgentRegistryWarningReporter } from "../../shared/agent-registry-warnings";
import {
	getAgentRuntimeComposition,
	type SelectedAgentRuntimeInfo,
} from "../../shared/agent-runtime-composition";
import { writeRuntimeDiagnostic } from "../../shared/agent-runtime-diagnostics";
import { resolveThinkingLevel } from "../../shared/model-settings";
import { buildWorkerNativeMcpCliArgs } from "../../shared/pi-native-mcp-cli";
import type { ReasoningLevel } from "../../shared/reasoning-levels";
import { formatAgentToolPolicyIssue } from "../../shared/tool-policy";
import { resolveWorkflowPolicy } from "../../shared/workflow-policy";
import { resolveModelSettingsWithAliasesSync } from "../model-aliases/config";
import {
	AVAILABLE_SUBAGENTS_PROMPT_CLOSING_TAG,
	AVAILABLE_SUBAGENTS_PROMPT_OPENING_TAG,
	SUBAGENT_TOOL_NAMES,
} from "./contracts";
import { renderDescriptionSections } from "./description-sections";
import type { OwnerIdentity } from "./domain";
import { readCurrentDepth } from "./entry-config";
import {
	readSubagentAgentFile,
	readSubagentAgentId,
	readSubagentToolPatterns,
} from "./environment";
import {
	type InvocationLaunchConfiguration,
	InvocationStartError,
	type NewInvocationRequest,
} from "./invocation-contracts";
import type { InvocationSupervisor } from "./invocation-supervisor";
import type { SessionCatalogQuery } from "./session-catalog";
import { classifyCurrentToolPolicy } from "./startup-tool-policy";

/** Tool family governed by the delegation depth limit. */
const SUBAGENT_TOOL_NAME_SET = new Set<string>(SUBAGENT_TOOL_NAMES);
/** Delimits shared Subagents rules inside composed system prompts. */
const SUBAGENT_TOOLS_GUIDELINES_MARKER = "<subagent_tools_guidelines>";

interface ResolveLaunchOptions {
	readonly pi: ExtensionAPI;
	readonly ctx: ExtensionContext;
	readonly agents: readonly AgentDefinition[];
	readonly supervisor: InvocationSupervisor | undefined;
	readonly request: NewInvocationRequest;
}

/** Resolves one agent's model, thinking, depth, and tool policy before spawn. */
export async function resolveLaunchConfiguration(
	options: ResolveLaunchOptions,
): Promise<InvocationLaunchConfiguration> {
	const { pi, ctx, agents, supervisor, request } = options;
	const agent = agents.find((candidate) =>
		agentIdMatches(candidate.id, request.agentId),
	);
	if (agent === undefined) {
		throw new InvocationStartError(
			"start_failed",
			`Subagent ${request.agentId} is unavailable`,
		);
	}
	const workflows = resolveWorkflowPolicy(agent.workflows);
	if (workflows.kind === "error") {
		throw new InvocationStartError("start_failed", workflows.issue);
	}
	const cliArgs = buildWorkerNativeMcpCliArgs(agent.tools);
	if (!cliArgs.ok) {
		throw new InvocationStartError(
			"start_failed",
			formatAgentToolPolicyIssue(agent.id, agent.filePath, cliArgs.issue),
		);
	}
	const resolvedModel = resolveAgentModel(agent, ctx);
	const model = resolvedModel.model;
	// Model registration and credential resolution are separate facts during OAuth file contention.
	const providerConfigured = ctx.modelRegistry.hasConfiguredAuth(model);
	const parentDepth =
		request.ownerRuntimeLeaseId === undefined
			? readProcessDepth(pi)
			: (supervisor?.findRuntimeDepth(request.ownerRuntimeLeaseId) ??
				readProcessDepth(pi));
	return {
		cwd: ctx.cwd,
		modelId: `${model.provider}/${model.id}`,
		provider: model.provider,
		thinking: resolveThinkingLevel(
			model,
			resolvedModel.thinking ?? pi.getThinkingLevel(),
		),
		...(agent.filePath === undefined ? {} : { agentFilePath: agent.filePath }),
		nativeMcpDisabled: cliArgs.nativeMcpDisabled,
		toolCliArgs: cliArgs.args,
		...(agent.tools === undefined ? {} : { toolPatterns: agent.tools }),
		...(workflows.policy === undefined
			? {}
			: { workflowIds: workflows.policy }),
		depth: parentDepth + 1,
		providerConfigured,
		checkParentAuth: async () => {
			const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
			return auth.ok ? { ok: true } : { ok: false, error: auth.error };
		},
		runtimeFacts: {
			modelProvider: model.provider,
			modelId: model.id,
			contextWindow: model.contextWindow,
		},
	};
}

/** Reads the delegation depth of this process, which a launched subagent counts as a direct child. */
function readProcessDepth(pi: ExtensionAPI): number {
	return readCurrentDepth(
		getAgentRuntimeComposition(pi).getLaunchedSubagentId() !== undefined,
	);
}

/** Resolves a configured agent model or the current owner model through public registry APIs. */
export function resolveAgentModel(
	agent: AgentDefinition,
	ctx: ExtensionContext,
): {
	readonly model: Model<Api>;
	readonly thinking: ReasoningLevel | undefined;
} {
	const resolvedSettings = resolveModelSettingsWithAliasesSync(agent.model);
	if ("issue" in resolvedSettings) {
		throw new InvocationStartError("start_failed", resolvedSettings.issue);
	}
	const configured = resolvedSettings.settings.id;
	if (configured === undefined) {
		if (ctx.model === undefined) {
			throw new InvocationStartError(
				"start_failed",
				"no model is available for the child invocation",
			);
		}
		return {
			model: ctx.model,
			thinking: resolvedSettings.settings.thinking,
		};
	}
	const separator = configured.indexOf("/");
	const provider = configured.slice(0, separator);
	const id = configured.slice(separator + 1);
	const model = ctx.modelRegistry.find(provider, id);
	if (model === undefined) {
		throw new InvocationStartError(
			"start_failed",
			`agent model ${configured} is unavailable`,
		);
	}
	return {
		model,
		thinking: resolvedSettings.settings.thinking,
	};
}

/** Publishes depth-aware subagent tools and callable-agent guidance after policy filtering. */
export function publishPromptContribution(
	pi: ExtensionAPI,
	maxDepth: number,
	extensionDescription: string,
	shouldHideWaitTool?: () => boolean,
): void {
	const composition = getAgentRuntimeComposition(pi);
	composition.setSubagentsContribution({
		buildPrompt: async (activeToolNames, cwd) =>
			buildSubagentsPrompt({
				activeToolNames,
				agents: await loadCallableAgents(
					cwd,
					getAgentRegistryWarningReporter(pi),
				),
				sessionAgent: composition.getSelectedAgentContribution()?.agent,
				selectedAgentId: readSubagentAgentId(),
				depth: readProcessDepth(pi),
				maxDepth,
				extensionDescription: renderDescriptionSections(
					extensionDescription,
					shouldHideWaitTool?.() ?? false,
				),
			}),
	});
	composition.setRestrictiveToolPredicate(
		"subagent-depth",
		(name) =>
			!(SUBAGENT_TOOL_NAME_SET.has(name) && readProcessDepth(pi) >= maxDepth) &&
			!(name === "subagent_wait" && shouldHideWaitTool?.()),
	);
}

/** Carries the selected definition and the callable global subset it permits. */
interface EffectiveCallableAgentPolicy {
	readonly selectedAgent: AgentDefinition | undefined;
	readonly callableAgents: readonly AgentDefinition[];
}

/** Carries one runtime authorization decision through the shared policy resolver. */
interface AgentAvailabilityOptions {
	readonly agents: readonly AgentDefinition[];
	readonly sessionAgent: SelectedAgentRuntimeInfo | undefined;
	readonly rootOwner: OwnerIdentity;
	readonly caller: OwnerIdentity;
	readonly catalog: SessionCatalogQuery;
	readonly rootSelectedAgentId: string | undefined;
	readonly requestedAgentId: string;
}

/** Resolves the selected caller policy and its globally defined callable subset. */
export function resolveEffectiveCallableAgentPolicy(
	agents: readonly AgentDefinition[],
	sessionAgent: SelectedAgentRuntimeInfo | undefined,
	selectedAgentId: string | undefined,
): EffectiveCallableAgentPolicy {
	const selectedAgent =
		selectedAgentId === undefined
			? undefined
			: agents.find((agent) => agentIdMatches(agent.id, selectedAgentId));
	const allowedAgentIds = (selectedAgent ?? sessionAgent)?.agents;
	const callableAgents =
		allowedAgentIds === undefined
			? agents
			: agents.filter((agent) =>
					allowedAgentIds.some((id) => agentIdMatches(id, agent.id)),
				);
	return { selectedAgent, callableAgents };
}

/** Checks one requested agent against the direct caller's effective policy. */
export function isAgentAvailableForCaller(
	options: AgentAvailabilityOptions,
): boolean {
	const selectedAgentId = resolveCallerSelectedAgentId(
		options.rootOwner,
		options.caller,
		options.catalog,
		options.rootSelectedAgentId,
	);
	if (
		options.caller.ownerPiSessionId !== options.rootOwner.ownerPiSessionId &&
		selectedAgentId === undefined
	) {
		return false;
	}
	return resolveEffectiveCallableAgentPolicy(
		options.agents,
		options.sessionAgent,
		selectedAgentId,
	).callableAgents.some((agent) =>
		agentIdMatches(agent.id, options.requestedAgentId),
	);
}

/** Resolves the selected agent that defines one direct caller's nested policy. */
export function resolveCallerSelectedAgentId(
	rootOwner: OwnerIdentity,
	caller: OwnerIdentity,
	catalog: SessionCatalogQuery,
	rootSelectedAgentId: string | undefined,
): string | undefined {
	if (caller.ownerPiSessionId === rootOwner.ownerPiSessionId) {
		return rootSelectedAgentId;
	}
	const pendingOwners: OwnerIdentity[] = [rootOwner];
	const visitedOwnerIds = new Set<string>();
	while (pendingOwners.length > 0) {
		const directOwner = pendingOwners.shift();
		if (
			directOwner === undefined ||
			visitedOwnerIds.has(directOwner.ownerPiSessionId)
		) {
			continue;
		}
		visitedOwnerIds.add(directOwner.ownerPiSessionId);
		for (const session of catalog.list(directOwner)) {
			if (session.childPiSessionId === caller.ownerPiSessionId) {
				return session.agentId;
			}
			pendingOwners.push({
				ownerPiSessionId: session.childPiSessionId,
				ownerSessionFile: session.childSessionFile,
			});
		}
	}
	return undefined;
}

interface BuildSubagentsPromptOptions {
	readonly activeToolNames: readonly string[];
	readonly agents: readonly AgentDefinition[];
	readonly sessionAgent: SelectedAgentRuntimeInfo | undefined;
	readonly selectedAgentId: string | undefined;
	readonly depth: number;
	readonly maxDepth: number;
	readonly extensionDescription: string;
}

/** Builds guidance only from runtime-read subagent identifiers and policy facts. */
function buildSubagentsPrompt(
	options: BuildSubagentsPromptOptions,
): string | undefined {
	const {
		activeToolNames,
		agents,
		sessionAgent,
		selectedAgentId,
		depth,
		maxDepth,
		extensionDescription,
	} = options;
	const policy = resolveEffectiveCallableAgentPolicy(
		agents,
		sessionAgent,
		selectedAgentId,
	);
	const promptParts = policy.selectedAgent?.prompt
		? [policy.selectedAgent.prompt]
		: [];
	const activeSubagentTools = activeToolNames.filter((name) =>
		SUBAGENT_TOOL_NAME_SET.has(name),
	);
	if (activeSubagentTools.length === 0) {
		return promptParts.length === 0 ? undefined : promptParts.join("\n\n");
	}
	promptParts.push(
		[
			SUBAGENT_TOOLS_GUIDELINES_MARKER,
			extensionDescription,
			SUBAGENT_TOOLS_GUIDELINES_MARKER.replace("<", "</"),
		].join("\n"),
	);
	const hasCallableAgentGuidance =
		activeSubagentTools.includes("subagent_start") && depth < maxDepth;
	if (hasCallableAgentGuidance) {
		promptParts.push(
			[
				AVAILABLE_SUBAGENTS_PROMPT_OPENING_TAG,
				...policy.callableAgents.map(
					(agent) =>
						`<agent id="${escapeUTF8(agent.id)}">\n${escapeUTF8(agent.description)}\n</agent>`,
				),
				AVAILABLE_SUBAGENTS_PROMPT_CLOSING_TAG,
			].join("\n"),
		);
	}
	writeRuntimeDiagnostic("subagents.prompt.build.applied", {
		selectedAgentId: policy.selectedAgent?.id ?? null,
		depth,
		maxDepth,
		activeSubagentTools,
		callableAgentIds: hasCallableAgentGuidance
			? policy.callableAgents.map((agent) => agent.id)
			: [],
	});
	return promptParts.join("\n\n");
}

/** Transported agent identity and full policy for a worker waiting on MCP discovery. */
export interface PendingChildToolPolicy {
	/** Agent ID chosen by the parent. */
	readonly agentId: string;
	/** Path of the specific definition selected by the parent. */
	readonly filePath: string | undefined;
	/** Original patterns, including those already satisfied during session start. */
	readonly patterns: readonly string[];
}

/** Applies a resolved child policy; empty names and patterns deny all tools. */
export function setChildToolPolicy(
	pi: ExtensionAPI,
	names: readonly string[],
	patterns: readonly string[],
): void {
	const composition = getAgentRuntimeComposition(pi);
	composition.setRestrictiveToolNames("child-policy", names);
	composition.setRestrictiveToolPatterns("child-policy", patterns);
}

/** Applies the transported policy immediately or stages an unresolved native MCP policy. */
export function applyChildToolPolicy(
	pi: ExtensionAPI,
): PendingChildToolPolicy | undefined {
	const agentId = readSubagentAgentId() ?? "<unknown>";
	const filePath = readSubagentAgentFile();
	const policy = readSubagentToolPatterns();
	if ("issue" in policy) {
		setChildToolPolicy(pi, [], []);
		throw new Error(
			formatAgentToolPolicyIssue(agentId, filePath, policy.issue),
		);
	}
	if (policy.patterns === undefined) {
		return undefined;
	}

	const result = classifyCurrentToolPolicy(pi, policy.patterns);
	if (result.kind === "matched") {
		setChildToolPolicy(pi, result.tools, policy.patterns);
		return undefined;
	}

	setChildToolPolicy(pi, [], []);
	if (result.kind === "needs_native_mcp") {
		return { agentId, filePath, patterns: policy.patterns };
	}
	throw new Error(formatAgentToolPolicyIssue(agentId, filePath, result.issue));
}

/** Loads only definitions that can act as callable subagents. */
export async function loadCallableAgents(
	cwd: string,
	reportWarning: (warning: string) => void,
): Promise<AgentDefinition[]> {
	return (await loadAgentDefinitions(cwd, reportWarning)).filter(
		(agent) => agent.type === "subagent" || agent.type === "both",
	);
}
