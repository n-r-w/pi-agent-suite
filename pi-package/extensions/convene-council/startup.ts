import { argv as processArgv, env as processEnv } from "node:process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	COUNCIL_TOOL_ALLOWLIST_ENV,
	withChildAgentProcessMarker,
} from "../../shared/child-agent-environment";
import { buildCouncilNativeMcpCliArgs } from "../../shared/pi-native-mcp-cli";
import {
	filterAvailableToolInfos,
	resolveToolPolicy,
} from "../../shared/tool-policy";
import type {
	ChildStartupPlan,
	ConveneCouncilConfig,
	ParticipantRuntime,
} from "./types";

const EXTENSION_ARGS = new Set(["--extension", "-e"]);
const NO_EXTENSIONS_ARGS = new Set(["--no-extensions", "-ne"]);
const REPRODUCIBLE_ENV_KEYS = [
	"PI_PACKAGE_DIR",
	"PI_CODING_AGENT_DIR",
] as const;
const DISABLED_CHILD_RESOURCE_ARGS = [
	"--no-context-files",
	"--no-skills",
	"--no-prompt-templates",
	"--no-themes",
] as const;
/** Participants use this tool to read their context package. */
const REQUIRED_READ_TOOL_NAME = "read";

/** Contains child process arguments for one participant session. */
export interface ChildParticipantStartup {
	readonly args: readonly string[];
	readonly env: Record<string, string>;
}

/** Resolves startup inputs that can be reproduced by a child pi CLI process. */
export function resolveChildStartupPlan(
	options: {
		readonly argv?: readonly string[];
		readonly env?: NodeJS.ProcessEnv;
	} = {},
): ChildStartupPlan | { readonly issue: string } {
	const argv = options.argv ?? processArgv.slice(2);
	const extensionArgs = collectExtensionArgs(argv);
	if (extensionArgs === undefined) {
		return { issue: "child startup cannot reproduce parent extension loading" };
	}
	const env = collectReproducibleEnvironment(options.env ?? processEnv);
	return { extensionArgs, env };
}

/** Builds the full child pi argument list for one participant process. */
export function buildChildParticipantStartup(options: {
	readonly plan: ChildStartupPlan;
	readonly config: ConveneCouncilConfig;
	readonly pi: Pick<ExtensionAPI, "getAllTools">;
	readonly runtime: ParticipantRuntime;
	readonly sessionFile: string;
	readonly sessionDir: string;
	readonly systemPrompt: string;
}): ChildParticipantStartup | { readonly issue: string } {
	const toolPlan = resolveCouncilToolArgs(options.config, options.pi);
	if ("issue" in toolPlan) {
		return toolPlan;
	}

	return buildChildParticipantStartupFromToolArgs({
		plan: options.plan,
		runtime: options.runtime,
		sessionFile: options.sessionFile,
		sessionDir: options.sessionDir,
		systemPrompt: options.systemPrompt,
		toolPlan,
	});
}

/** Builds participant startup from the parent-validated tool plan. */
export function buildChildParticipantStartupFromToolArgs(options: {
	readonly plan: ChildStartupPlan;
	readonly runtime: ParticipantRuntime;
	readonly sessionFile: string;
	readonly sessionDir: string;
	readonly systemPrompt: string;
	readonly toolPlan: ParticipantToolPlan;
}): ChildParticipantStartup {
	return {
		env: withChildAgentProcessMarker({
			...options.plan.env,
			[COUNCIL_TOOL_ALLOWLIST_ENV]: JSON.stringify(
				options.toolPlan.allowedTools,
			),
		}),
		args: [
			"--mode",
			"rpc",
			"--session",
			options.sessionFile,
			"--session-dir",
			options.sessionDir,
			"--model",
			`${options.runtime.model.provider}/${options.runtime.model.id}`,
			"--thinking",
			options.runtime.thinking ?? "off",
			"--system-prompt",
			options.systemPrompt,
			...DISABLED_CHILD_RESOURCE_ARGS,
			...options.plan.extensionArgs,
			...options.toolPlan.args,
		],
	};
}

/** One parent-validated tool ceiling for participant metadata, CLI isolation, and runtime policy. */
export interface ParticipantToolPlan {
	/** Exact usable tool names, including the mandatory read tool. */
	readonly allowedTools: readonly string[];
	/** Pi CLI flags implementing native catalog isolation. */
	readonly args: readonly string[];
	/** Whether the launch disables Pi's built-in MCP extension. */
	readonly nativeMcpDisabled: boolean;
}

/** Resolves configured council tools against the usable Pi catalog. */
export function resolveCouncilToolArgs(
	config: ConveneCouncilConfig,
	pi: Pick<ExtensionAPI, "getAllTools">,
): ParticipantToolPlan | { readonly issue: string } {
	return resolveCouncilToolArgsForNames(
		config,
		filterAvailableToolInfos(pi.getAllTools()).map((tool) => tool.name),
	);
}

/** Resolves a participant tool plan from names in an already filtered catalog. */
export function resolveCouncilToolArgsForNames(
	config: ConveneCouncilConfig,
	availableToolNames: readonly string[],
): ParticipantToolPlan | { readonly issue: string } {
	if (!availableToolNames.includes(REQUIRED_READ_TOOL_NAME)) {
		return { issue: "required tool read is unavailable" };
	}

	const resolved = resolveToolPolicy(config.tools ?? [], availableToolNames);
	if ("issue" in resolved) {
		return resolved;
	}
	const allowedTools = [
		REQUIRED_READ_TOOL_NAME,
		...resolved.tools.filter((tool) => tool !== REQUIRED_READ_TOOL_NAME),
	];
	const cli = buildCouncilNativeMcpCliArgs(allowedTools);
	return cli.ok
		? { allowedTools, args: cli.args, nativeMcpDisabled: cli.nativeMcpDisabled }
		: { issue: cli.issue };
}

/** Collects parent extension flags that can be passed directly to child pi. */
function collectExtensionArgs(
	argv: readonly string[],
): readonly string[] | undefined {
	const args: string[] = [];
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === undefined) {
			continue;
		}
		if (EXTENSION_ARGS.has(arg)) {
			const value = argv[index + 1];
			if (value === undefined || value.startsWith("-")) {
				return undefined;
			}
			args.push(arg, value);
			index += 1;
			continue;
		}
		if (NO_EXTENSIONS_ARGS.has(arg)) {
			args.push(arg);
		}
	}
	return args;
}

/** Propagates only documented Pi startup environment inputs. */
function collectReproducibleEnvironment(
	env: NodeJS.ProcessEnv,
): Record<string, string> {
	const result: Record<string, string> = {};
	for (const key of REPRODUCIBLE_ENV_KEYS) {
		const value = env[key];
		if (value !== undefined) {
			result[key] = value;
		}
	}
	return result;
}
