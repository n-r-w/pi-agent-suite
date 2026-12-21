import { describe, expect, test } from "bun:test";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createTempDir } from "../../test/support/temp-dir";
import {
	type PiSpawnRuntime,
	resolvePiSpawnTarget,
	spawnPiProcess,
} from "./pi-spawn-target";

/** Builds an isolated fake Pi package directory nested under a temporary root with an existing external sibling script. */
function createPackageFixture(options?: {
	/** Raw package.json contents; omit to write the default manifest, or pass null to omit package.json. */
	readonly manifestText?: string | null;
	/** Relative CLI file to create inside the package directory; pass null to omit it. */
	readonly cliRelativePath?: string | null;
	/** Extra subdirectories to create inside the package directory. */
	readonly extraDirs?: readonly string[];
}): {
	readonly rootDir: string;
	readonly packageDir: string;
	readonly outsideScriptPath: string;
	readonly remove: () => void;
} {
	const tempDir = createTempDir("pi-spawn-target-");
	const rootDir = tempDir.path;
	const packageDir = join(rootDir, "pkg");
	const outsideScriptPath = join(rootDir, "outside.js");
	mkdirSync(packageDir, { recursive: true });
	writeFileSync(outsideScriptPath, "// outside fixture script\n");

	if (options?.manifestText !== null) {
		const manifestText =
			options?.manifestText ??
			JSON.stringify({
				name: "@earendil-works/pi-coding-agent",
				bin: { pi: "dist/bundle/cli.js" },
			});
		writeFileSync(join(packageDir, "package.json"), manifestText);
	}
	const cliRelativePath =
		options?.cliRelativePath === undefined
			? "dist/bundle/cli.js"
			: options.cliRelativePath;
	if (cliRelativePath !== null) {
		const fullCliPath = join(packageDir, cliRelativePath);
		mkdirSync(dirname(fullCliPath), { recursive: true });
		writeFileSync(fullCliPath, "// fixture cli\n");
	}
	for (const extraDir of options?.extraDirs ?? []) {
		mkdirSync(join(packageDir, extraDir), { recursive: true });
	}
	return {
		rootDir,
		packageDir,
		outsideScriptPath,
		remove: tempDir.remove,
	};
}

/** Creates an isolated runtime dependency set for spawn-target tests. */
function createRuntime(
	packageDir: string,
	overrides?: Partial<PiSpawnRuntime>,
): PiSpawnRuntime {
	return {
		platform: "win32",
		execPath: "C:\\Program Files\\nodejs\\node.exe",
		argv1: "C:\\Users\\alice\\.pi\\agent\\install\\cli.js",
		getPackageDir: () => packageDir,
		...overrides,
	};
}

describe("resolvePiSpawnTarget", () => {
	test.each([
		{
			label: "object bin map",
			manifestText: JSON.stringify({ bin: { pi: "dist/bundle/cli.js" } }),
		},
		{
			label: "string bin entry",
			manifestText: JSON.stringify({ bin: "dist/bundle/cli.js" }),
		},
		{
			label: "UTF-8 BOM prefixed manifest",
			manifestText: `\uFEFF${JSON.stringify({ bin: { pi: "dist/bundle/cli.js" } })}`,
		},
	])("resolves the Pi CLI script directly on Windows from $label", ({
		manifestText,
	}) => {
		// Scenario: Windows launches of bare "pi" resolve through the active Pi package directory, including BOM-prefixed manifests accepted by Pi.
		// Arrange.
		const fixture = createPackageFixture({ manifestText });
		const inputArgs = ["--mode", "rpc", "--no-extensions"];
		const runtime = createRuntime(fixture.packageDir);

		try {
			// Act.
			const target = resolvePiSpawnTarget("pi", inputArgs, runtime);

			// Assert.
			expect(target).toEqual({
				command: runtime.execPath,
				args: [
					join(fixture.packageDir, "dist", "bundle", "cli.js"),
					"--mode",
					"rpc",
					"--no-extensions",
				],
			});
			expect(inputArgs).toEqual(["--mode", "rpc", "--no-extensions"]);
		} finally {
			fixture.remove();
		}
	});

	test("allows symlinked package roots and inward symlinks inside the package", () => {
		// Scenario: package managers such as pnpm symlink package roots, and inward links remain confined to the active package.
		// Arrange.
		const fixture = createPackageFixture();
		const linkedPackageDir = join(fixture.rootDir, "linked-pkg");
		symlinkSync(fixture.packageDir, linkedPackageDir);
		const inwardLinkPath = join(fixture.packageDir, "dist", "cli-link.js");
		symlinkSync(
			join(fixture.packageDir, "dist", "bundle", "cli.js"),
			inwardLinkPath,
		);
		writeFileSync(
			join(fixture.packageDir, "package.json"),
			JSON.stringify({ bin: { pi: "dist/cli-link.js" } }),
		);
		const runtime = createRuntime(linkedPackageDir);

		try {
			// Act.
			const target = resolvePiSpawnTarget("pi", ["--mode", "rpc"], runtime);

			// Assert.
			expect(target).toEqual({
				command: runtime.execPath,
				args: [join(linkedPackageDir, "dist", "cli-link.js"), "--mode", "rpc"],
			});
		} finally {
			fixture.remove();
		}
	});

	test.each([
		{
			label: "outward file symlink",
			setup: (fixture: ReturnType<typeof createPackageFixture>) => {
				symlinkSync(
					fixture.outsideScriptPath,
					join(fixture.packageDir, "dist", "escaped.js"),
				);
				return "dist/escaped.js";
			},
		},
		{
			label: "outward directory symlink",
			setup: (fixture: ReturnType<typeof createPackageFixture>) => {
				const externalDir = join(fixture.rootDir, "external-dist");
				mkdirSync(externalDir, { recursive: true });
				writeFileSync(join(externalDir, "cli.js"), "// external cli\n");
				symlinkSync(externalDir, join(fixture.packageDir, "linked-dist"));
				return "linked-dist/cli.js";
			},
		},
		{
			label: "broken symlink",
			setup: (fixture: ReturnType<typeof createPackageFixture>) => {
				symlinkSync(
					join(fixture.packageDir, "dist", "missing-target.js"),
					join(fixture.packageDir, "dist", "broken.js"),
				);
				return "dist/broken.js";
			},
		},
	])("rejects symlinked CLI targets that leave the package or break: $label", ({
		setup,
	}) => {
		// Scenario: symlinks whose resolved real target escapes the active package root or does not exist must fall back unchanged.
		// Arrange.
		const fixture = createPackageFixture();
		const binEntry = setup(fixture);
		writeFileSync(
			join(fixture.packageDir, "package.json"),
			JSON.stringify({ bin: { pi: binEntry } }),
		);
		const runtime = createRuntime(fixture.packageDir);

		try {
			// Act.
			const target = resolvePiSpawnTarget("pi", ["--mode", "rpc"], runtime);

			// Assert.
			expect(target).toEqual({
				command: "pi",
				args: ["--mode", "rpc"],
			});
		} finally {
			fixture.remove();
		}
	});

	test.each([
		{ label: "$bunfs virtual path", argv1: "/$bunfs/root/pi" },
		{ label: "~BUN virtual path", argv1: "B:\\~BUN\\root\\pi.exe" },
		{ label: "%7EBUN encoded virtual path", argv1: "file:///B:/%7EBUN/pi.exe" },
	])("spawns process.execPath directly on Windows for a standalone Bun binary ($label)", ({
		argv1,
	}) => {
		// Scenario: standalone compiled Pi binaries carry a copied package.json but must spawn execPath directly with no script arg.
		// Arrange.
		const fixture = createPackageFixture();
		const runtime = createRuntime(fixture.packageDir, {
			execPath: "C:\\Users\\alice\\.pi\\pi.exe",
			argv1,
		});

		try {
			// Act.
			const target = resolvePiSpawnTarget("pi", ["--mode", "rpc"], runtime);

			// Assert.
			expect(target).toEqual({
				command: "C:\\Users\\alice\\.pi\\pi.exe",
				args: ["--mode", "rpc"],
			});
		} finally {
			fixture.remove();
		}
	});

	test.each([
		{ label: "linux", platform: "linux" as const },
		{ label: "darwin", platform: "darwin" as const },
	])("leaves bare pi untouched on non-Windows platform $label even with a valid package", ({
		platform,
	}) => {
		// Scenario: Unix installs already exec the Pi binary directly and must not be rewritten.
		// Arrange.
		const fixture = createPackageFixture();
		const runtime = createRuntime(fixture.packageDir, { platform });

		try {
			// Act.
			const target = resolvePiSpawnTarget("pi", ["--mode", "rpc"], runtime);

			// Assert.
			expect(target).toEqual({
				command: "pi",
				args: ["--mode", "rpc"],
			});
		} finally {
			fixture.remove();
		}
	});

	test.each([
		"node",
		"other-cli",
		"C:\\custom\\pi.exe",
	])("leaves non-pi command %s untouched on Windows even with a valid package", (command) => {
		// Scenario: explicit custom executables and unrelated commands pass through unchanged on Windows.
		// Arrange.
		const fixture = createPackageFixture();
		const runtime = createRuntime(fixture.packageDir);

		try {
			// Act.
			const target = resolvePiSpawnTarget(command, ["--version"], runtime);

			// Assert.
			expect(target).toEqual({
				command,
				args: ["--version"],
			});
		} finally {
			fixture.remove();
		}
	});

	test.each([
		{
			label: "missing package.json",
			fixtureOptions: { manifestText: null },
		},
		{
			label: "malformed package.json",
			fixtureOptions: { manifestText: "{not-json" },
		},
		{
			label: "null package.json",
			fixtureOptions: { manifestText: "null" },
		},
		{
			label: "array package.json",
			fixtureOptions: { manifestText: "[]" },
		},
		{
			label: "missing bin field",
			fixtureOptions: { manifestText: JSON.stringify({}) },
		},
		{
			label: "non-string bin.pi",
			fixtureOptions: { manifestText: JSON.stringify({ bin: { pi: 42 } }) },
		},
		{
			label: "empty string bin",
			fixtureOptions: { manifestText: JSON.stringify({ bin: "" }) },
		},
		{
			label: "whitespace bin.pi",
			fixtureOptions: { manifestText: JSON.stringify({ bin: { pi: "   " } }) },
		},
		{
			label: "dot directory target",
			fixtureOptions: { manifestText: JSON.stringify({ bin: { pi: "." } }) },
		},
		{
			label: "subdirectory target instead of file",
			fixtureOptions: {
				manifestText: JSON.stringify({ bin: { pi: "dist" } }),
				cliRelativePath: null,
				extraDirs: ["dist"],
			},
		},
		{
			label: "parent directory traversal to existing sibling script",
			fixtureOptions: {
				manifestText: JSON.stringify({ bin: { pi: "../outside.js" } }),
			},
		},
		{
			label: "absolute Windows bin path",
			fixtureOptions: {
				manifestText: JSON.stringify({ bin: { pi: "C:\\Tools\\pi.js" } }),
			},
		},
		{
			label: "missing CLI script on disk",
			fixtureOptions: { cliRelativePath: null },
		},
	])("falls through unchanged without throwing for defective package: $label", ({
		fixtureOptions,
	}) => {
		// Scenario: malformed manifests, directory targets, path traversal to existing siblings, and missing CLI scripts fall back safely.
		// Arrange.
		const fixture = createPackageFixture(fixtureOptions);
		const runtime = createRuntime(fixture.packageDir);

		try {
			// Act.
			const target = resolvePiSpawnTarget("pi", ["--mode", "rpc"], runtime);

			// Assert.
			expect(target).toEqual({
				command: "pi",
				args: ["--mode", "rpc"],
			});
		} finally {
			fixture.remove();
		}
	});

	test("rejects an absolute bin path even when it points to the existing in-package CLI file", () => {
		// Scenario: npm bin entries must be package-relative; an absolute path pointing inside the package must still be rejected by the absolute-path guard.
		// Arrange.
		const fixture = createPackageFixture();
		const existingCliPath = join(
			fixture.packageDir,
			"dist",
			"bundle",
			"cli.js",
		);
		writeFileSync(
			join(fixture.packageDir, "package.json"),
			JSON.stringify({ bin: { pi: existingCliPath } }),
		);
		const runtime = createRuntime(fixture.packageDir);

		try {
			// Act.
			const target = resolvePiSpawnTarget("pi", ["--mode", "rpc"], runtime);

			// Assert.
			expect(target).toEqual({
				command: "pi",
				args: ["--mode", "rpc"],
			});
		} finally {
			fixture.remove();
		}
	});

	test("falls through unchanged when getPackageDir throws, returns blank, or execPath is empty", () => {
		// Scenario: host runtime lookup failures degrade safely to the original command instead of aborting with an unhandled error.
		// Arrange.
		const fixture = createPackageFixture();
		const throwingRuntime = createRuntime(fixture.packageDir, {
			getPackageDir: () => {
				throw new Error("package dir unavailable");
			},
		});
		const blankDirRuntime = createRuntime(fixture.packageDir, {
			getPackageDir: () => "   ",
		});
		const emptyExecRuntime = createRuntime(fixture.packageDir, {
			execPath: "   ",
		});

		try {
			// Act.
			const fromThrowing = resolvePiSpawnTarget(
				"pi",
				["--version"],
				throwingRuntime,
			);
			const fromBlankDir = resolvePiSpawnTarget(
				"pi",
				["--version"],
				blankDirRuntime,
			);
			const fromEmptyExec = resolvePiSpawnTarget(
				"pi",
				["--version"],
				emptyExecRuntime,
			);

			// Assert.
			expect(fromThrowing).toEqual({ command: "pi", args: ["--version"] });
			expect(fromBlankDir).toEqual({ command: "pi", args: ["--version"] });
			expect(fromEmptyExec).toEqual({ command: "pi", args: ["--version"] });
		} finally {
			fixture.remove();
		}
	});
});

describe("spawnPiProcess", () => {
	test("spawns the resolved Windows target while preserving cwd, env, and IPC stdio", () => {
		// Scenario: production spawning resolves the Windows CLI target and forwards child options including IPC channel and inherited env unchanged.
		// Arrange.
		const fixture = createPackageFixture();
		const fakeChild = { pid: 42 } as ChildProcess;
		const calls: Array<{
			readonly command: string;
			readonly args: readonly string[];
			readonly cwd: unknown;
			readonly env: Record<string, string | undefined> | undefined;
			readonly stdio: unknown;
		}> = [];
		const spawnStub = (
			command: string,
			args: readonly string[],
			options: SpawnOptions,
		): ChildProcess => {
			calls.push({
				command,
				args: [...args],
				cwd: options.cwd,
				env: options.env === undefined ? undefined : { ...options.env },
				stdio: Array.isArray(options.stdio)
					? [...options.stdio]
					: options.stdio,
			});
			return fakeChild;
		};

		try {
			// Act.
			const child = spawnPiProcess(
				"pi",
				["--mode", "rpc"],
				{
					cwd: "/workspace",
					env: {
						PI_MANAGED_INSTALL_ROOT: "C:\\Users\\alice\\.pi\\agent\\install",
					},
					stdio: ["pipe", "pipe", "pipe", "ipc"],
				},
				createRuntime(fixture.packageDir, { spawn: spawnStub }),
			);

			// Assert.
			expect(child).toBe(fakeChild);
			expect(calls).toEqual([
				{
					command: "C:\\Program Files\\nodejs\\node.exe",
					args: [
						join(fixture.packageDir, "dist", "bundle", "cli.js"),
						"--mode",
						"rpc",
					],
					cwd: "/workspace",
					env: {
						PI_MANAGED_INSTALL_ROOT: "C:\\Users\\alice\\.pi\\agent\\install",
					},
					stdio: ["pipe", "pipe", "pipe", "ipc"],
				},
			]);
		} finally {
			fixture.remove();
		}
	});
});
