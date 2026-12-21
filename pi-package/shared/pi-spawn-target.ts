import {
	type ChildProcess,
	type SpawnOptions,
	spawn,
} from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, posix, relative, resolve, sep, win32 } from "node:path";
import { getPackageDir } from "@earendil-works/pi-coding-agent";

/** Bare CLI command rewritten on Windows to avoid `.cmd` shims and keep Node IPC intact. */
const DEFAULT_PI_COMMAND = "pi";

/** Markers present in Bun's virtual filesystem entrypoint for standalone compiled binaries. */
const BUN_VIRTUAL_PATH_MARKERS = ["$bunfs", "~BUN", "%7EBUN"] as const;

/** Resolved executable and argument vector for spawning a child Pi process. */
export interface PiSpawnTarget {
	/** Executable path or command name passed to `child_process.spawn`. */
	readonly command: string;
	/** Full argument list passed to `child_process.spawn`. */
	readonly args: readonly string[];
}

/** Runtime facts and optional process spawner used to resolve and launch Pi cleanly in tests. */
export interface PiSpawnRuntime {
	/** Active operating system platform identifier. */
	readonly platform: NodeJS.Platform;
	/** Executable path of the current host process. */
	readonly execPath: string;
	/** Entry script argument, carrying Bun's virtual path when running a compiled binary. */
	readonly argv1: string | undefined;
	/** Resolves the active `@earendil-works/pi-coding-agent` package directory. */
	readonly getPackageDir: () => string;
	/** Underlying child-process spawner invoked by `spawnPiProcess`. */
	readonly spawn?: (
		command: string,
		args: readonly string[],
		options: SpawnOptions,
	) => ChildProcess;
}

/**
 * Resolves bare `pi` launches on Windows to a directly spawnable executable.
 *
 * On Windows shim-based installations (managed and package-manager installs that
 * expose `.cmd`/`.ps1` shims rather than a direct `.exe`), spawning bare `"pi"`
 * without a shell fails with `ENOENT`. Wrapping the launch in `shell: true` or
 * spawning `pi-launcher.js` (`spawnSync`) breaks the Node IPC channel required
 * by supervised workers. Resolving from the active Pi package directory works
 * across managed installs, custom `PI_CODING_AGENT_DIR` profiles, global
 * package-manager installs, and standalone compiled binaries.
 */
export function resolvePiSpawnTarget(
	command: string,
	args: readonly string[],
	runtime?: Partial<PiSpawnRuntime>,
): PiSpawnTarget {
	const platform = runtime?.platform ?? process.platform;
	if (platform !== "win32" || command !== DEFAULT_PI_COMMAND) {
		return { command, args };
	}

	const execPath = runtime?.execPath ?? process.execPath;
	if (execPath.trim().length === 0) {
		return { command, args };
	}

	const argv1 =
		runtime !== undefined && "argv1" in runtime
			? runtime.argv1
			: process.argv[1];
	// Standalone compiled Pi binaries ship a copied package.json next to pi.exe;
	// spawn the compiled binary directly instead of passing a JS file as an argument.
	if (isBunVirtualEntryPath(argv1)) {
		return { command: execPath, args: [...args] };
	}

	const resolvePackageDir = runtime?.getPackageDir ?? getPackageDir;
	const cliPath = resolvePiCliFromPackageDir(resolvePackageDir);
	if (cliPath === undefined) {
		return { command, args };
	}

	return {
		command: execPath,
		args: [cliPath, ...args],
	};
}

/** Spawns a child Pi process after resolving bare `pi` launches safely on Windows. */
export function spawnPiProcess(
	command: string,
	args: readonly string[],
	options: SpawnOptions,
	runtime?: Partial<PiSpawnRuntime>,
): ChildProcess {
	const target = resolvePiSpawnTarget(command, args, runtime);
	const spawnChild = runtime?.spawn ?? spawn;
	return spawnChild(target.command, [...target.args], options);
}

/** Returns true when `argv[1]` points into Bun's embedded virtual filesystem. */
function isBunVirtualEntryPath(argv1: string | undefined): boolean {
	if (argv1 === undefined) {
		return false;
	}
	return BUN_VIRTUAL_PATH_MARKERS.some((marker) => argv1.includes(marker));
}

/** Resolves and validates the `pi` CLI file declared in the active package manifest. */
function resolvePiCliFromPackageDir(
	resolvePackageDir: () => string,
): string | undefined {
	try {
		const packageDir = resolvePackageDir();
		if (packageDir.trim().length === 0) {
			return undefined;
		}
		const resolvedPackageDir = resolve(packageDir);
		const rawManifest = readFileSync(
			resolve(resolvedPackageDir, "package.json"),
			"utf8",
		);
		// Match Pi's own manifest reader by tolerating a leading UTF-8 BOM.
		const manifest = JSON.parse(
			rawManifest.startsWith("\uFEFF") ? rawManifest.slice(1) : rawManifest,
		) as unknown;
		const binPath = readPiBinPath(manifest);
		if (binPath === undefined) {
			return undefined;
		}
		const trimmedBin = binPath.trim();
		if (
			trimmedBin.length === 0 ||
			posix.isAbsolute(trimmedBin) ||
			win32.isAbsolute(trimmedBin)
		) {
			return undefined;
		}

		// Reject both lexical traversal and symlinks/junctions resolving outside the package root.
		const cliPath = resolve(resolvedPackageDir, trimmedBin);
		if (!isInsideDirectory(resolvedPackageDir, cliPath)) {
			return undefined;
		}
		const realPackageDir = realpathSync(resolvedPackageDir);
		const realCliPath = realpathSync(cliPath);
		if (!isInsideDirectory(realPackageDir, realCliPath)) {
			return undefined;
		}

		return statSync(realCliPath).isFile() ? cliPath : undefined;
	} catch {
		return undefined;
	}
}

/** Returns true when `candidatePath` stays strictly inside `rootDir`. */
function isInsideDirectory(rootDir: string, candidatePath: string): boolean {
	const relativePath = relative(rootDir, candidatePath);
	return (
		relativePath.length > 0 &&
		relativePath !== ".." &&
		!relativePath.startsWith(`..${sep}`) &&
		!isAbsolute(relativePath)
	);
}

/** Extracts the `pi` CLI entry from a parsed `package.json` `bin` field. */
function readPiBinPath(manifest: unknown): string | undefined {
	if (!isPlainRecord(manifest)) {
		return undefined;
	}
	const bin = manifest["bin"];
	if (typeof bin === "string") {
		return bin;
	}
	if (!isPlainRecord(bin)) {
		return undefined;
	}
	const piBin = bin["pi"];
	return typeof piBin === "string" ? piBin : undefined;
}

/** Narrowing guard for non-null, non-array JSON objects. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
