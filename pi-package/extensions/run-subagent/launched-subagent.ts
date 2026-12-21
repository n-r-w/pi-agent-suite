import type { Api, Model } from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { agentIdMatches } from "../../shared/agent-id";
import {
	type AgentDefinition,
	loadAgentDefinitions,
} from "../../shared/agent-registry";
import { getAgentRegistryWarningReporter } from "../../shared/agent-registry-warnings";
import { getAgentRuntimeComposition } from "../../shared/agent-runtime-composition";
import { resolveThinkingLevel } from "../../shared/model-settings";
import type { ReasoningLevel } from "../../shared/reasoning-levels";
import { buildSelectedAgentContribution } from "../../shared/selected-agent-contribution";
import { resolveWorkflowPolicy } from "../../shared/workflow-policy";
import { resolveAgentModel } from "./agent-policy";
import { errorMessage } from "./error-message";
import type { LaunchGate } from "./launch-gate";
import { classifyCurrentToolPolicy } from "./startup-tool-policy";

/** CLI flag that runs one subagent definition in a process without a Pi parent. */
export const LAUNCHED_SUBAGENT_FLAG = "subagent";

/** Policy owner that holds the standalone catalog closed during discovery. */
export const LAUNCHED_SUBAGENT_PENDING_TOOL_OWNER = "pending-startup";

/**
 * Registers flag `--subagent` and shares its value through the composition.
 * Pi shows a flag value only to the extension that registered it, so
 * main-agent-selection and system-prompt read it through the composition.
 */
export function registerLaunchedSubagentFlag(pi: ExtensionAPI): void {
	pi.registerFlag(LAUNCHED_SUBAGENT_FLAG, {
		description:
			"Run a subagent definition by ID with its prompt, model, tools, workflows, and callable subagents",
		type: "string",
	});
	getAgentRuntimeComposition(pi).setLaunchedSubagentResolver(() => {
		const value = pi.getFlag(LAUNCHED_SUBAGENT_FLAG);
		return typeof value === "string" ? value : undefined;
	});
}

/** Definition and complete policy preserved across the Pi startup barrier. */
export interface PendingLaunchedSubagent {
	/** Definition read during session start. */
	readonly agent: AgentDefinition;
	/** Original patterns to revalidate after MCP discovery. */
	readonly patterns: readonly string[];
}

/** Applies a local policy immediately or stages a native MCP policy for resource discovery. */
export async function applyLaunchedSubagent(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	gate: LaunchGate,
): Promise<PendingLaunchedSubagent | undefined> {
	const composition = getAgentRuntimeComposition(pi);
	const agentId = composition.getLaunchedSubagentId();
	if (agentId === undefined) {
		return undefined;
	}

	const agentFlag = composition.getAgentFlagId();
	if (agentFlag !== undefined) {
		gate.fail(
			ctx,
			`--agent ${agentFlag} and --subagent ${agentId} name two agents; use one flag`,
		);
		return undefined;
	}

	try {
		const found = await findLaunchedDefinition(pi, ctx, agentId);
		if ("issue" in found) {
			gate.fail(ctx, found.issue);
			return undefined;
		}
		const { agent } = found;
		const patterns = agent.tools;
		const result =
			patterns === undefined
				? undefined
				: classifyCurrentToolPolicy(pi, patterns);
		if (result?.kind === "needs_native_mcp" && patterns !== undefined) {
			return { agent, patterns };
		}
		if (result?.kind === "invalid" || result?.kind === "unmatched") {
			gate.fail(ctx, formatLaunchedSubagentIssue(agent, result.issue));
			return undefined;
		}
		await applyResolvedLaunchedSubagent(gate, {
			pi,
			ctx,
			agent,
			tools: result?.kind === "matched" ? result.tools : undefined,
		});
	} catch (error) {
		gate.fail(ctx, `--subagent ${agentId}: ${errorMessage(error)}`);
	}
	return undefined;
}

/** Formats policy failures for the standalone flag; the gate supplies the stderr prefix. */
export function formatLaunchedSubagentIssue(
	agent: AgentDefinition,
	issue: string,
): string {
	const provenance = agent.filePath ? ` (${agent.filePath})` : "";
	return `--subagent ${agent.id}${provenance}: ${issue}`;
}

/** Inputs after the standalone tool policy has been strictly resolved. */
interface ResolvedLaunchedSubagent {
	/** Pi extension API for publishing the selection. */
	readonly pi: ExtensionAPI;
	/** Session context used for model and credential lookups. */
	readonly ctx: ExtensionContext;
	/** Definition selected by the flag. */
	readonly agent: AgentDefinition;
	/** Catalog names matching the definition, or undefined for no policy. */
	readonly tools: readonly string[] | undefined;
	/** Lifetime of a launch staged for discovery. */
	readonly signal?: AbortSignal;
}

/** Applies model, thinking, and the selected definition after strict tool validation. */
export async function applyResolvedLaunchedSubagent(
	gate: LaunchGate,
	launch: ResolvedLaunchedSubagent,
): Promise<void> {
	const { ctx, agent, signal } = launch;
	let issue: string | undefined;
	try {
		issue = await applyDefinition(launch);
	} catch (error) {
		issue = errorMessage(error);
	}
	if (issue !== undefined && !signal?.aborted) {
		gate.fail(ctx, `--subagent ${agent.id}: ${issue}`);
	}
}

/** Fails the launch of a process whose run-subagent configuration is disabled, because it cannot apply the definition. */
export function failLaunchWhenDisabled(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	gate: LaunchGate,
	configurationIssue: string | undefined,
): void {
	const agentId = getAgentRuntimeComposition(pi).getLaunchedSubagentId();
	if (agentId === undefined) {
		return;
	}
	const cause =
		configurationIssue === undefined ? "" : `: ${configurationIssue}`;
	gate.fail(
		ctx,
		`--subagent ${agentId}: run-subagent is disabled by its configuration${cause}`,
	);
}

/** Finds the definition of a launched subagent, or names why the ID cannot run. */
async function findLaunchedDefinition(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	agentId: string,
): Promise<{ readonly agent: AgentDefinition } | { readonly issue: string }> {
	const reportWarning = getAgentRegistryWarningReporter(pi, ctx);
	const warnings: string[] = [];
	const definitions = await loadAgentDefinitions(ctx.cwd, (warning) => {
		warnings.push(warning);
		reportWarning(warning);
	});
	const agent = definitions.find((candidate) =>
		agentIdMatches(candidate.id, agentId),
	);
	if (agent === undefined) {
		// The registry skips an invalid file, so its warning is the reason that no definition has the ID.
		const skipped = warnings.filter((warning) =>
			warning.includes(`${agentId}.md`),
		);
		const cause = skipped.length === 0 ? "" : `: ${skipped.join("; ")}`;
		return {
			issue: `--subagent ${agentId}: no valid agent definition has this ID${cause}`,
		};
	}
	if (agent.type === "main") {
		return {
			issue: `--subagent ${agentId}: the definition has type main; --subagent runs only type subagent or both`,
		};
	}
	return { agent };
}

/** Applies resolved tools and workflows with model and thinking settings. */
async function applyDefinition({
	pi,
	ctx,
	agent,
	tools,
	signal,
}: ResolvedLaunchedSubagent): Promise<string | undefined> {
	const workflows = resolveWorkflowPolicy(agent.workflows);
	if (workflows.kind === "error") {
		return workflows.issue;
	}

	// Model and thinking follow the rules that run-subagent applies to a child.
	const target = resolveModelAndThinking(pi, ctx, agent);
	if ("issue" in target) {
		return target.issue;
	}
	const { model, thinking } = target;
	const credentialIssue = await findCredentialIssue(ctx, model);
	if (signal?.aborted) {
		return undefined;
	}
	if (credentialIssue !== undefined) {
		return credentialIssue;
	}
	if (!isSameModel(ctx.model, model) && !(await pi.setModel(model))) {
		return `model ${model.provider}/${model.id} could not be applied`;
	}
	if (signal?.aborted) {
		return undefined;
	}
	if (pi.getThinkingLevel() !== thinking) {
		pi.setThinkingLevel(thinking);
		if (pi.getThinkingLevel() !== thinking) {
			return `thinking level ${thinking} could not be applied`;
		}
	}

	const composition = getAgentRuntimeComposition(pi);
	if (signal !== undefined) {
		composition.setRestrictiveToolPatterns(
			LAUNCHED_SUBAGENT_PENDING_TOOL_OWNER,
			undefined,
		);
	}
	composition.setSelectedAgentContribution(
		buildSelectedAgentContribution(agent, {
			...(tools === undefined ? {} : { tools }),
			workflows: workflows.policy,
		}),
	);
	return undefined;
}

/** Resolves the model and the thinking level of a child before any change of the session. */
function resolveModelAndThinking(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	agent: AgentDefinition,
):
	| { readonly model: Model<Api>; readonly thinking: ReasoningLevel }
	| { readonly issue: string } {
	try {
		const resolved = resolveAgentModel(agent, ctx);
		return {
			model: resolved.model,
			thinking: resolveThinkingLevel(
				resolved.model,
				resolved.thinking ?? pi.getThinkingLevel(),
			),
		};
	} catch (error) {
		return { issue: errorMessage(error) };
	}
}

/**
 * Returns why Pi cannot resolve usable credentials for the model, or undefined when it can.
 * Pi accepts a model without credentials until the first prompt, and a credential command that fails
 * surfaces only at the first request, so the launch resolves the provider credentials itself.
 */
async function findCredentialIssue(
	ctx: ExtensionContext,
	model: Model<Api>,
): Promise<string | undefined> {
	const name = `${model.provider}/${model.id}`;
	try {
		const auth = await ctx.modelRegistry.getProviderAuth(model.provider);
		return auth === undefined ? `model ${name} has no credentials` : undefined;
	} catch (error) {
		return `credentials for model ${name} cannot be resolved: ${errorMessage(error)}`;
	}
}

/** Compares models by provider and ID, as Pi identifies them. */
function isSameModel(
	current: ExtensionContext["model"],
	model: { readonly provider: string; readonly id: string },
): boolean {
	return current?.provider === model.provider && current.id === model.id;
}
