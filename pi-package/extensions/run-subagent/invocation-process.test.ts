import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { InvocationLaunchConfiguration } from "./invocation-contracts";
import {
	buildChildArgs,
	defaultRuntimeFacts,
	formatExitFailure,
	readAssistantText,
	resolveManagedPiCli,
	resolveSpawnTarget,
	terminalObservation,
	terminateProcess,
	withTimeout,
} from "./invocation-process";

/** Builds an isolated fake managed-install layout under one temporary agent directory. */
function createManagedInstallFixture(options?: {
	readonly version?: string;
	readonly skipVersionFile?: boolean;
	/** Manifest override; omit `bin` entirely with `{}` to test a missing bin field. */
	readonly manifest?: Record<string, unknown>;
	readonly cliFile?: string | null;
	readonly launcher?: boolean;
}): {
	readonly agentDir: string;
	readonly remove: () => void;
} {
	const agentDir = join(
		tmpdir(),
		`pi-spawn-fixture-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	const version = options?.version ?? "1.10.0";
	const packageDir = join(
		agentDir,
		"install",
		"releases",
		version,
		"node_modules",
		"@earendil-works",
		"pi-coding-agent",
	);
	mkdirSync(join(packageDir, "dist", "bundle"), { recursive: true });
	if (options?.skipVersionFile !== true) {
		writeFileSync(join(agentDir, "install", "current-version"), `${version}\n`);
	}
	const manifest = options?.manifest ?? { bin: { pi: "dist/bundle/cli.js" } };
	writeFileSync(join(packageDir, "package.json"), JSON.stringify(manifest));
	const cliFile =
		options?.cliFile === undefined ? "dist/bundle/cli.js" : options.cliFile;
	if (cliFile !== null) {
		writeFileSync(join(packageDir, cliFile), "// fixture cli\n");
	}
	if (options?.launcher === true) {
		mkdirSync(join(agentDir, "bin"), { recursive: true });
		writeFileSync(
			join(agentDir, "bin", "pi-launcher.js"),
			"// fixture launcher\n",
		);
	}
	return {
		agentDir,
		remove: () => rmSync(agentDir, { recursive: true, force: true }),
	};
}

/** Creates a child process that exits at a controlled shutdown stage. */
function createShutdownChild(exitAt: "abort" | "term" | "kill" | "stubborn"): {
	readonly child: ChildProcess;
	readonly writes: string[];
	readonly signals: string[];
} {
	const child = new EventEmitter();
	const stdin = new EventEmitter();
	const writes: string[] = [];
	const signals: string[] = [];
	Object.assign(stdin, {
		writable: true,
		end: (value: string) => {
			writes.push(value);
			if (exitAt === "abort") {
				queueMicrotask(() => child.emit("close", 0, null));
			}
		},
	});
	Object.assign(child, {
		stdin,
		exitCode: null,
		signalCode: null,
		kill: (signal: string) => {
			signals.push(signal);
			if (
				(exitAt === "term" && signal === "SIGTERM") ||
				(exitAt === "kill" && signal === "SIGKILL")
			) {
				queueMicrotask(() => child.emit("close", null, signal));
			}
			return true;
		},
	});
	return { child: child as ChildProcess, writes, signals };
}

describe("invocation process helpers", () => {
	test.each([
		{ extensionArgs: ["--no-extensions"] },
		{
			extensionArgs: [
				"--no-extensions",
				"-e",
				"builtin:codemode",
				"-e",
				"/custom.ts",
			],
		},
	])("applies extension selection while always loading the package %#", ({
		extensionArgs,
	}) => {
		expect(
			buildChildArgs({
				packagePath: "/package",
				extensionArgs,
				childPiSessionId: "child-id",
				childSessionDir: "/sessions",
			}),
		).toEqual([
			"--mode",
			"rpc",
			...extensionArgs,
			"-e",
			"/package",
			"--session-dir",
			"/sessions",
			"--session-id",
			"child-id",
		]);
	});

	test("builds new and resumed worker arguments with explicit launch policy", () => {
		// Purpose: normal extension discovery must preserve exactly one session selection mode.
		// Input and expected output: new and resumed launches share package, model, and thinking arguments.
		// Edge case: prompt-free launch omits model policy while a resumed launch omits a new session ID.
		// Dependencies: pure production argument builder.
		const launch: InvocationLaunchConfiguration = {
			cwd: "/tmp",
			modelId: "openai/test-model",
			provider: "openai",
			thinking: "off",
			depth: 1,
			providerConfigured: true,
			checkParentAuth: async () => ({ ok: true }),
			runtimeFacts: defaultRuntimeFacts(),
		};

		expect({
			created: buildChildArgs({
				packagePath: "/package",
				extensionArgs: [],
				childPiSessionId: "child-id",
				childSessionDir: "/sessions",
				launch,
			}),
			resumed: buildChildArgs({
				packagePath: "/package",
				extensionArgs: [],
				childPiSessionId: "ignored-id",
				childSessionDir: "/sessions",
				childSessionFile: "/sessions/child.jsonl",
				launch,
			}),
			promptFree: buildChildArgs({
				packagePath: "/package",
				extensionArgs: [],
				childPiSessionId: "child-id",
				childSessionDir: "/sessions",
			}),
		}).toEqual({
			created: [
				"--mode",
				"rpc",
				"-e",
				"/package",
				"--session-dir",
				"/sessions",
				"--session-id",
				"child-id",
				"--model",
				"openai/test-model",
				"--thinking",
				"off",
			],
			resumed: [
				"--mode",
				"rpc",
				"-e",
				"/package",
				"--session-dir",
				"/sessions",
				"--session",
				"/sessions/child.jsonl",
				"--model",
				"openai/test-model",
				"--thinking",
				"off",
			],
			promptFree: [
				"--mode",
				"rpc",
				"-e",
				"/package",
				"--session-dir",
				"/sessions",
				"--session-id",
				"child-id",
			],
		});
	});

	test("maps shared completion and assistant text boundaries", () => {
		// Purpose: supervisor terminal events must use one shared completion decision mapping.
		// Input and expected output: success, failure, and abort decisions become the corresponding observations.
		// Edge case: malformed content is ignored and stderr exit diagnostics remain bounded.
		// Dependencies: pure production completion and boundary helpers.
		const message: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "text", text: "first" },
				{ type: "text", text: "second" },
			],
			api: "openai-responses",
			provider: "openai",
			model: "test-model",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					total: 0,
				},
			},
			stopReason: "stop",
			timestamp: 1,
		};

		expect({
			success: terminalObservation({ kind: "success", message }, "fallback"),
			failure: terminalObservation(
				{ kind: "failure", reason: "provider failed" },
				"",
			),
			abort: terminalObservation({ kind: "abort", reason: "cancelled" }, ""),
			text: readAssistantText(message),
			malformed: readAssistantText({ content: [{ type: "image", text: "x" }] }),
			exit: formatExitFailure(9, null, "stderr detail"),
		}).toEqual({
			success: { status: "success", text: "first\nsecond" },
			failure: { status: "failure", text: "provider failed" },
			abort: { status: "abort", text: "cancelled" },
			text: "first\nsecond",
			malformed: undefined,
			exit: "exit code 9: stderr detail",
		});
	});

	test("rejects termination when the child remains active after SIGKILL", async () => {
		// Purpose: writer release must never follow a teardown that did not observe process closure.
		// Input and expected output: a stubborn child receives abort, TERM, and KILL before termination rejects.
		// Edge case: exitCode and signalCode remain null after every grace deadline.
		// Dependencies: production termination escalation and a controlled child that never emits close.
		// Arrange.
		const stubborn = createShutdownChild("stubborn");

		// Act.
		let error = "";
		try {
			await terminateProcess(stubborn.child);
		} catch (caught) {
			error = caught instanceof Error ? caught.message : String(caught);
		}

		// Assert.
		expect({ error, signals: stubborn.signals }).toEqual({
			error: "child process remained active after SIGKILL",
			signals: ["SIGTERM", "SIGKILL"],
		});
	}, 25_000);

	test("owns timeout settlement and graceful shutdown", async () => {
		// Purpose: process and timer cleanup must settle through bounded owned resources.
		// Input and expected output: resolved work clears its timer and a child exits after the RPC abort command.
		// Edge case: a never-settling operation rejects at its deadline without retaining the timer.
		// Dependencies: controlled evented child and production timeout and teardown helpers.
		const abort = createShutdownChild("abort");
		await terminateProcess(abort.child);
		const resolved = await withTimeout(Promise.resolve("done"), 100, "late");
		let timedOut = false;
		try {
			await withTimeout(new Promise<never>(() => undefined), 0, "deadline");
		} catch (error) {
			timedOut = error instanceof Error && error.message === "deadline";
		}

		expect({
			resolved,
			timedOut,
			abortWrites: abort.writes,
			abortSignals: abort.signals,
		}).toEqual({
			resolved: "done",
			timedOut: true,
			abortWrites: ['{"id":"abort","type":"abort"}\n'],
			abortSignals: [],
		});
	});
});

/** Env var that redirects getAgentDir(); set per test to point at fixture layouts. */
const AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";

describe("windows spawn target resolution", () => {
	const originalPlatform = process.platform;
	let previousAgentDirEnv: string | undefined;

	beforeEach(() => {
		previousAgentDirEnv = process.env[AGENT_DIR_ENV];
	});

	afterEach(() => {
		Object.defineProperty(process, "platform", {
			configurable: true,
			value: originalPlatform,
		});
		if (previousAgentDirEnv === undefined) {
			delete process.env[AGENT_DIR_ENV];
		} else {
			process.env[AGENT_DIR_ENV] = previousAgentDirEnv;
		}
	});

	function useFixture(
		fixture: ReturnType<typeof createManagedInstallFixture>,
	): void {
		process.env[AGENT_DIR_ENV] = fixture.agentDir;
	}

	test("resolves the managed CLI entry and install root from a valid layout", () => {
		// Purpose: the Windows launcher chain must be replaceable by a direct CLI entry that keeps IPC.
		// Input and expected output: a complete fake managed install resolves to its cli.js and install root.
		// Edge case: none — this is the happy path every managed Windows install follows.
		// Dependencies: fixture layout only; no real user files or processes.
		const fixture = createManagedInstallFixture();
		try {
			useFixture(fixture);
			expect(resolveManagedPiCli()).toEqual({
				cliPath: join(
					fixture.agentDir,
					"install",
					"releases",
					"1.10.0",
					"node_modules",
					"@earendil-works",
					"pi-coding-agent",
					"dist",
					"bundle",
					"cli.js",
				),
				installRoot: join(fixture.agentDir, "install"),
			});
		} finally {
			fixture.remove();
		}
	});

	test.each([
		{ name: "missing version file", fixture: { skipVersionFile: true } },
		{ name: "traversal version", fixture: { version: "../evil" } },
		{ name: "missing bin field", fixture: { manifest: {} } },
		{ name: "missing CLI file", fixture: { cliFile: null } },
	])("returns undefined for a defective layout: $name", ({ fixture }) => {
		// Purpose: any layout defect must fall through to the launcher fallback instead of throwing.
		// Input and expected output: each defective layout resolves to undefined.
		// Edge case: a traversal version is rejected by the release-version guard, not the filesystem.
		// Dependencies: fixture layouts only.
		const created = createManagedInstallFixture(fixture);
		try {
			useFixture(created);
			expect(resolveManagedPiCli()).toBeUndefined();
		} finally {
			created.remove();
		}
	});

	test("spawns the managed CLI directly with the install root on Windows", () => {
		// Purpose: the child must be a Node process running the CLI entry so the IPC channel survives.
		// Input and expected output: win32 + bare "pi" resolves to process.execPath plus cli.js and PI_MANAGED_INSTALL_ROOT source.
		// Edge case: arguments are preserved after the resolved entry point.
		// Dependencies: fixture layout and a faked platform; no real spawn happens here.
		const fixture = createManagedInstallFixture();
		try {
			useFixture(fixture);
			Object.defineProperty(process, "platform", {
				configurable: true,
				value: "win32",
			});
			expect(resolveSpawnTarget("pi", ["--mode", "rpc"])).toEqual({
				command: process.execPath,
				args: [
					join(
						fixture.agentDir,
						"install",
						"releases",
						"1.10.0",
						"node_modules",
						"@earendil-works",
						"pi-coding-agent",
						"dist",
						"bundle",
						"cli.js",
					),
					"--mode",
					"rpc",
				],
				managedInstallRoot: join(fixture.agentDir, "install"),
			});
		} finally {
			fixture.remove();
		}
	});

	test("falls back to the launcher when the managed layout is unusable", () => {
		// Purpose: an unresolvable install must still avoid ENOENT via the launcher, accepting lost IPC.
		// Input and expected output: win32 + bare "pi" with only a launcher file resolves to the launcher script.
		// Edge case: no managedInstallRoot is exported because the launcher derives its own.
		// Dependencies: fixture layout with a deleted current-version file.
		const fixture = createManagedInstallFixture({ launcher: true });
		rmSync(join(fixture.agentDir, "install", "current-version"), {
			force: true,
		});
		try {
			useFixture(fixture);
			Object.defineProperty(process, "platform", {
				configurable: true,
				value: "win32",
			});
			expect(resolveSpawnTarget("pi", ["--version"])).toEqual({
				command: process.execPath,
				args: [join(fixture.agentDir, "bin", "pi-launcher.js"), "--version"],
			});
		} finally {
			fixture.remove();
		}
	});

	test("passes non-Windows and non-pi commands through unchanged", () => {
		// Purpose: the resolution must never rewrite Unix launches or unrelated commands.
		// Input and expected output: an empty-agent-dir win32 launch of "pi" and any launch of another command both return the original pair untouched.
		// Edge case: the empty agent directory guarantees no managed install or launcher can match on real Windows too.
		// Dependencies: one empty fixture directory; the platform is faked to win32 so the branch is exercised everywhere.
		const empty = createManagedInstallFixture({
			manifest: {},
			cliFile: null,
			skipVersionFile: true,
		});
		try {
			useFixture(empty);
			Object.defineProperty(process, "platform", {
				configurable: true,
				value: "win32",
			});
			expect(resolveSpawnTarget("pi", ["--version"])).toEqual({
				command: "pi",
				args: ["--version"],
			});
		} finally {
			empty.remove();
		}
		expect(resolveSpawnTarget("other-cli", ["x"])).toEqual({
			command: "other-cli",
			args: ["x"],
		});
	});
});
