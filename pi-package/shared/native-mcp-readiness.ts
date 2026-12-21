import { existsSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
	canPatternMatchNativeMcpResource,
	canPatternMatchPendingNamespace,
	classifyToolPolicy,
	filterAvailableToolInfos,
	isNativeMcpServerToolName,
	type ToolCatalogEntry,
} from "./tool-policy";

/** Maximum time a caller waits for unresolved native MCP patterns by default. */
export const DEFAULT_NATIVE_MCP_READINESS_TIMEOUT_MS = 10_000;

/** Polling fallback for direct tools and late namespace registrations. */
const DEFAULT_POLL_INTERVAL_MS = 50;

/** Ends observation without taking ownership of strict tool policy validation. */
export type NativeMcpReadinessResult =
	| { readonly status: "settled" }
	| {
			readonly status: "timed_out";
			readonly patterns: readonly string[];
			readonly issue: string;
	  }
	| { readonly status: "aborted" };

/** Command provenance needed to detect Pi's built-in MCP extension. */
interface ReadinessCommand {
	/** Origin of a registered command, if available. */
	readonly sourceInfo?: {
		/** Extension source identity as reported by Pi. */
		readonly path: string;
	};
}

/** Connection signal for a pending Pi tool namespace. */
interface ReadinessNamespace {
	/** Identity shared with the tools to be registered. */
	readonly namespace: {
		/** Namespace name as reported by Pi. */
		readonly name: string;
	};
	/** Settles after discovery succeeds or fails. */
	readonly ready: Promise<void>;
}

/** Exposure metadata for a server registered with Pi by an extension. */
interface ReadinessServer {
	/** Validated configuration, after Pi normalizes exposure aliases. */
	readonly config: {
		/** False when the server does not connect. */
		readonly enabled?: boolean | undefined;
		/** Default tool exposure for this server. */
		readonly exposure?: string;
		/** Per-tool exposure overrides. */
		readonly toolExposure?: Readonly<Record<string, string>>;
	};
}

/** Live Pi data sources read during discovery. */
interface ReadinessPi {
	/** Reads the current catalog, including tools marked hidden. */
	getAllTools(): readonly ToolCatalogEntry[];
	/** Reads commands with extension provenance. */
	getCommands(): readonly ReadinessCommand[];
	/** Reads extension-registered servers, excluding disk configuration. */
	getMcpServers(): readonly ReadinessServer[];
	/** Reads namespaces whose discovery attempts are still pending. */
	getPendingNamespaces(): readonly ReadinessNamespace[];
}

/** Project context used to inspect only trusted project configuration. */
interface ReadinessContext {
	/** Working directory whose project configuration Pi would consider. */
	readonly cwd: string;
	/** Reports whether Pi can read the project's MCP configuration. */
	isProjectTrusted(): boolean;
}

/** Controls timing and substitutes external inputs for isolated callers or tests. */
interface ReadinessOptions {
	/** Shared deadline for one observation. */
	readonly timeoutMs?: number;
	/** Cadence for discovering tools and pending namespaces without a settlement signal. */
	readonly pollIntervalMs?: number;
	/** Lifetime of the startup or selection attempt. */
	readonly signal?: AbortSignal;
	/** Optional override for the built-in extension provenance check. */
	readonly hasBuiltinMcp?: () => boolean;
	/** Optional override for Pi's global agent directory. */
	readonly getAgentDir?: () => string;
	/** Optional filesystem existence probe. */
	readonly existsSync?: (path: string) => boolean;
}

/** Detachable notification target so hung namespace promises do not retain the observation. */
interface ReadinessWakeup {
	/** Callback valid only while an observation is live. */
	check?: () => void;
}

/** Wakes observation on success or failure without propagating namespace rejection. */
function watchSettlement(ready: Promise<void>, wakeup: ReadinessWakeup): void {
	const onSettle = () => wakeup.check?.();
	ready.then(onSettle, onSettle);
}

/** Checks Pi 1.10.0's default codemode exposure and any explicit direct override. */
function canExposeDirectTools({ config }: ReadinessServer): boolean {
	return (
		config.enabled !== false &&
		(config.exposure === "direct" ||
			Object.values(config.toolExposure ?? {}).includes("direct"))
	);
}

/** Waits only on unresolved native MCP patterns, leaving final validation to the caller. */
export async function waitForNativeMcpReadiness(
	pi: ReadinessPi,
	ctx: ReadinessContext,
	patterns: readonly string[],
	options: ReadinessOptions = {},
): Promise<NativeMcpReadinessResult> {
	const classify = () =>
		classifyToolPolicy(
			patterns,
			filterAvailableToolInfos(pi.getAllTools()).map((tool) => tool.name),
		);
	if (classify().kind !== "needs_native_mcp") {
		return { status: "settled" };
	}
	const { signal } = options;
	if (signal?.aborted) {
		return { status: "aborted" };
	}
	const hasBuiltinMcp =
		options.hasBuiltinMcp ??
		(() =>
			pi
				.getCommands()
				.some((command) => command.sourceInfo?.path === "builtin:mcp"));
	if (!hasBuiltinMcp()) {
		return { status: "settled" };
	}

	const hasDiskConfig = hasMcpConfigFile(ctx, options);
	if (
		!hasDiskConfig &&
		pi.getMcpServers().length === 0 &&
		getNativePendingNamespaces(pi).length === 0
	) {
		return { status: "settled" };
	}

	const watched = new WeakSet<Promise<void>>();
	const status = await observeReadiness((wakeup) => {
		const current = classify();
		if (current.kind !== "needs_native_mcp") {
			return true;
		}
		const pending = getNativePendingNamespaces(pi);
		if (
			pending.length === 0 &&
			!hasDiskConfig &&
			!pi.getMcpServers().some(canExposeDirectTools)
		) {
			return true;
		}
		watchRelevantNamespaces(pending, current.patterns, watched, wakeup);
		return false;
	}, options);
	if (status !== "timed_out") {
		return { status };
	}
	const final = classify();
	if (final.kind !== "needs_native_mcp") {
		return { status: "settled" };
	}
	return {
		status: "timed_out",
		patterns: final.patterns,
		issue: `timed out waiting for native MCP tools matching ${final.patterns.join(", ")}`,
	};
}

/** Checks config presence without reimplementing Pi's trusted configuration merge. */
function hasMcpConfigFile(
	ctx: ReadinessContext,
	options: ReadinessOptions,
): boolean {
	const fileExists = options.existsSync ?? existsSync;
	const agentDir = options.getAgentDir ?? getAgentDir;
	return (
		fileExists(join(agentDir(), "mcp.json")) ||
		(ctx.isProjectTrusted() && fileExists(join(ctx.cwd, ".pi", "mcp.json")))
	);
}

/** Limits namespace observation to Pi's native MCP names. */
function getNativePendingNamespaces(pi: ReadinessPi): ReadinessNamespace[] {
	return pi
		.getPendingNamespaces()
		.filter(({ namespace }) => isNativeMcpServerToolName(namespace.name));
}

/** Attaches at most one wakeup per relevant connection attempt. */
function watchRelevantNamespaces(
	pending: readonly ReadinessNamespace[],
	patterns: readonly string[],
	watched: WeakSet<Promise<void>>,
	wakeup: ReadinessWakeup,
): void {
	const needsResources = patterns.some(canPatternMatchNativeMcpResource);
	for (const { namespace, ready } of pending) {
		if (
			!watched.has(ready) &&
			(needsResources ||
				patterns.some((pattern) =>
					canPatternMatchPendingNamespace(pattern, namespace.name),
				))
		) {
			watched.add(ready);
			watchSettlement(ready, wakeup);
		}
	}
}

/** Runs readiness checks under one deadline and releases every observation hook on exit. */
async function observeReadiness(
	isSettled: (wakeup: ReadinessWakeup) => boolean,
	options: ReadinessOptions,
): Promise<NativeMcpReadinessResult["status"]> {
	const { signal } = options;
	const wakeup: ReadinessWakeup = {};
	let onAbort: (() => void) | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let interval: ReturnType<typeof setInterval> | undefined;
	try {
		return await new Promise<NativeMcpReadinessResult["status"]>(
			(resolve, reject) => {
				const check = () => {
					try {
						if (isSettled(wakeup)) {
							resolve("settled");
						}
					} catch (error) {
						reject(error);
					}
				};
				wakeup.check = check;
				onAbort = () => resolve("aborted");
				signal?.addEventListener("abort", onAbort, { once: true });
				if (signal?.aborted) {
					onAbort();
					return;
				}
				timer = setTimeout(
					() => resolve("timed_out"),
					options.timeoutMs ?? DEFAULT_NATIVE_MCP_READINESS_TIMEOUT_MS,
				);
				interval = setInterval(
					check,
					options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
				);
				check();
			},
		);
	} finally {
		delete wakeup.check;
		clearTimeout(timer);
		clearInterval(interval);
		if (onAbort) {
			signal?.removeEventListener("abort", onAbort);
		}
	}
}
