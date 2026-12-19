import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type {
	ChildRpcPromptDecision,
	ChildRpcRuntimeFacts,
} from "../../shared/child-rpc-completion";
import {
	readField,
	readNonEmptyString as readString,
} from "./boundary-validation";
import type { InvocationLaunchConfiguration } from "./invocation-contracts";

const ABORT_COMMAND_ID = "abort";
const ABORT_GRACE_MS = 10_000;
const TERMINATE_GRACE_MS = 5_000;
/** Release-version strings safe to use as one path segment. */
const RELEASE_VERSION_RE = /^[0-9A-Za-z._+-]+$/;

/** Builds a Pi RPC worker command with explicit package and extension loading. */
export function buildChildArgs(options: {
	readonly packagePath: string;
	readonly extensionArgs: readonly string[];
	readonly childPiSessionId: string;
	readonly childSessionDir: string;
	readonly childSessionFile?: string;
	readonly launch?: InvocationLaunchConfiguration;
}): string[] {
	const sessionArgs =
		options.childSessionFile === undefined
			? [
					"--session-dir",
					options.childSessionDir,
					"--session-id",
					options.childPiSessionId,
				]
			: [
					"--session-dir",
					options.childSessionDir,
					"--session",
					options.childSessionFile,
				];
	return [
		"--mode",
		"rpc",
		...options.extensionArgs,
		"-e",
		options.packagePath,
		...sessionArgs,
		...(options.launch === undefined
			? []
			: [
					"--model",
					options.launch.modelId,
					"--thinking",
					options.launch.thinking,
				]),
	];
}

/** A resolved child-process launch target, optionally with its managed install root. */
export interface SpawnTarget {
	readonly command: string;
	readonly args: readonly string[];
	/** Managed pi install root, exported as PI_MANAGED_INSTALL_ROOT like the pi launcher does. */
	readonly managedInstallRoot?: string;
}

/**
 * Resolves the launch target for the bare `pi` command on Windows.
 *
 * Node refuses to spawn `.cmd`/`.bat` targets without a shell since the
 * CVE-2024-27980 hardening (ENOENT), and wrapping in a shell would break the
 * `ipc` stdio channel. Spawning `pi-launcher.js` with the current Node
 * executable avoids ENOENT but still loses IPC: the launcher runs the CLI via
 * `spawnSync(..., { stdio: "inherit" })`, which does not forward the IPC
 * channel, so the child never sees `process.send` and cannot complete the
 * `subagents-ready` handshake. The managed CLI entry is therefore resolved
 * directly and spawned with the current Node executable; the launcher remains
 * only as a fallback for layouts the resolver cannot recognise.
 */
export function resolveSpawnTarget(
	command: string,
	args: readonly string[],
): SpawnTarget {
	if (process.platform !== "win32" || command !== "pi") {
		return { command, args };
	}
	const managed = resolveManagedPiCli();
	if (managed !== undefined) {
		return {
			command: process.execPath,
			args: [managed.cliPath, ...args],
			managedInstallRoot: managed.installRoot,
		};
	}
	const launcher = join(getAgentDir(), "bin", "pi-launcher.js");
	if (existsSync(launcher)) {
		return { command: process.execPath, args: [launcher, ...args] };
	}
	return { command, args };
}

/**
 * Resolves the managed pi CLI bundle entry and its install root, mirroring
 * what `pi-launcher.js` does while keeping the IPC channel intact. Returns
 * undefined for any layout defect so callers can fall back.
 */
export function resolveManagedPiCli():
	| { readonly cliPath: string; readonly installRoot: string }
	| undefined {
	try {
		const installRoot = join(getAgentDir(), "install");
		const currentVersion = readFileSync(
			join(installRoot, "current-version"),
			"utf8",
		).trim();
		if (
			!isValidReleaseVersion(currentVersion) ||
			currentVersion === "." ||
			currentVersion === ".."
		) {
			return undefined;
		}
		const packageDir = join(
			installRoot,
			"releases",
			currentVersion,
			"node_modules",
			"@earendil-works",
			"pi-coding-agent",
		);
		const manifest = JSON.parse(
			readFileSync(join(packageDir, "package.json"), "utf8"),
		) as { readonly bin?: string | { readonly pi?: string } };
		const binPath =
			typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.pi;
		if (binPath === undefined) {
			return undefined;
		}
		const cliPath = join(packageDir, binPath);
		return existsSync(cliPath) ? { cliPath, installRoot } : undefined;
	} catch {
		return undefined;
	}
}

/** Accepts only release-version strings safe to use as one path segment. */
function isValidReleaseVersion(value: string): boolean {
	return RELEASE_VERSION_RE.test(value);
}

/** Spawns the production Node child with separate RPC and IPC channels. */
export function defaultSpawnProcess(
	command: string,
	args: readonly string[],
	options: {
		readonly cwd: string;
		readonly env: NodeJS.ProcessEnv;
		readonly stdio: ["pipe", "pipe", "pipe", "ipc"];
	},
): ChildProcess {
	const target = resolveSpawnTarget(command, args);
	const env =
		target.managedInstallRoot === undefined
			? options.env
			: {
					...options.env,
					PI_MANAGED_INSTALL_ROOT: target.managedInstallRoot,
				};
	return spawn(target.command, target.args, {
		cwd: options.cwd,
		env,
		stdio: options.stdio,
	});
}

/** Resolves the package directory loaded into every supervised worker. */
export function defaultPackagePath(): string {
	return join(dirname(fileURLToPath(import.meta.url)), "../..");
}

/** Supplies empty model facts for prompt-free production channel checks. */
export function defaultRuntimeFacts(): ChildRpcRuntimeFacts {
	return {
		modelProvider: "",
		modelId: "",
		contextWindow: 0,
	};
}

/** Maps the shared completion decision to one supervisor terminal observation. */
export function terminalObservation(
	decision: Exclude<ChildRpcPromptDecision, { kind: "wait" }>,
	lastAssistantText: string,
): {
	readonly status: "success" | "failure" | "abort";
	readonly text: string;
} {
	if (decision.kind === "success") {
		return {
			status: "success",
			text: readAssistantText(decision.message) ?? lastAssistantText,
		};
	}
	return {
		status: decision.kind === "failure" ? "failure" : "abort",
		text: decision.reason,
	};
}

/** Reads the final assistant text without trusting RPC message payloads. */
export function readAssistantText(value: unknown): string | undefined {
	if (readString(value, "role") !== "assistant") {
		return undefined;
	}
	const content = readField(value, "content");
	if (!Array.isArray(content)) {
		return undefined;
	}
	const parts = content.flatMap((part) => {
		if (
			typeof part === "object" &&
			part !== null &&
			readString(part, "type") === "text"
		) {
			const text = readString(part, "text");
			return text === undefined ? [] : [text];
		}
		return [];
	});
	return parts.length === 0 ? undefined : parts.join("\n");
}

/** Escalates one worker process only when graceful RPC shutdown does not exit. */
export async function terminateProcess(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) {
		return;
	}
	if (child.stdin?.writable) {
		child.stdin.end(
			`${JSON.stringify({ id: ABORT_COMMAND_ID, type: "abort" })}\n`,
		);
	}
	if (await waitForExit(child, ABORT_GRACE_MS)) {
		return;
	}
	child.kill("SIGTERM");
	if (await waitForExit(child, TERMINATE_GRACE_MS)) {
		return;
	}
	child.kill("SIGKILL");
	if (!(await waitForExit(child, TERMINATE_GRACE_MS))) {
		throw new Error("child process remained active after SIGKILL");
	}
}

/** Waits for process close with one owned timer. */
function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
	if (child.exitCode !== null || child.signalCode !== null) {
		return Promise.resolve(true);
	}
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			child.removeListener("close", onClose);
			resolve(false);
		}, timeoutMs);
		const onClose = (): void => {
			clearTimeout(timer);
			resolve(true);
		};
		child.once("close", onClose);
	});
}

/** Applies one startup deadline without retaining its timer after settlement. */
export function withTimeout<T>(
	promise: Promise<T>,
	timeoutMs: number,
	message: string,
): Promise<T> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

/** Formats pre-acceptance exit diagnostics without raw RPC payloads. */
export function formatExitFailure(
	code: number | null,
	signal: NodeJS.Signals | null,
	stderr: string,
): string {
	let processFact = "unknown process exit";
	if (code !== null) {
		processFact = `exit code ${code}`;
	} else if (signal !== null) {
		processFact = `signal ${signal}`;
	}
	const diagnostic = stderr.trim();
	return diagnostic.length === 0
		? processFact
		: `${processFact}: ${diagnostic}`;
}
