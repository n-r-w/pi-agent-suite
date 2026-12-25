import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTempDir } from "../../../test/support/temp-dir.ts";
import { AGENT_SUITE_DIR_ENV } from "../agent-suite-storage.ts";
import {
	DEFAULT_BACKGROUND_TASKS_CONFIG,
	MAX_WAIT_TIMEOUT_SECONDS,
	parseBackgroundTasksConfig,
	readBackgroundTasksConfig,
	readBackgroundTasksConfigSync,
	resolveToolBackgroundConfig,
} from "./config.ts";

let tempSuiteDir: { path: string; remove: () => void } | undefined;
let previousSuiteDirEnv: string | undefined;

function writeConfigFile(content: string): void {
	if (tempSuiteDir === undefined) {
		throw new Error("tempSuiteDir not initialized");
	}
	const dir = join(tempSuiteDir.path, "background-tools");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "config.json"), content, "utf8");
}

describe("background-tasks config", () => {
	beforeEach(() => {
		previousSuiteDirEnv = process.env[AGENT_SUITE_DIR_ENV];
		tempSuiteDir = createTempDir("pi-bg-config-");
		process.env[AGENT_SUITE_DIR_ENV] = tempSuiteDir.path;
	});

	afterEach(() => {
		if (previousSuiteDirEnv === undefined) {
			delete process.env[AGENT_SUITE_DIR_ENV];
		} else {
			process.env[AGENT_SUITE_DIR_ENV] = previousSuiteDirEnv;
		}
		tempSuiteDir?.remove();
		tempSuiteDir = undefined;
	});

	test("returns defaults when config.json is missing (async and sync)", async () => {
		const asyncResult = await readBackgroundTasksConfig();
		const syncResult = readBackgroundTasksConfigSync();

		expect(asyncResult).toEqual({
			kind: "valid",
			config: DEFAULT_BACKGROUND_TASKS_CONFIG,
		});
		expect(syncResult).toEqual({
			kind: "valid",
			config: DEFAULT_BACKGROUND_TASKS_CONFIG,
		});
		expect(DEFAULT_BACKGROUND_TASKS_CONFIG).toEqual({
			enabled: true,
			waitTimeoutSeconds: 30,
			deliverAs: "steer",
			shortcut: "ctrl+b",
			shortcutHintDelaySeconds: 5,
			abortOnEscape: true,
			tools: {},
		});
	});

	test("subagent_query needs an explicit opt-in even when a timeout is configured", () => {
		// Arrange
		const config = {
			...DEFAULT_BACKGROUND_TASKS_CONFIG,
			tools: { subagent_query: { waitTimeoutSeconds: 5 } },
		};

		// Act
		const query = resolveToolBackgroundConfig(config, "subagent_query");
		const bash = resolveToolBackgroundConfig(config, "bash");

		// Assert
		expect(query).toEqual({ enabled: false, waitTimeoutSeconds: 5 });
		expect(bash.enabled).toBe(true);
	});

	test("reads valid overrides from PI_AGENT_SUITE_DIR and resolves per-tool config safely", async () => {
		writeConfigFile(
			JSON.stringify({
				enabled: true,
				waitTimeoutSeconds: 0,
				deliverAs: "steer",
				shortcut: "ctrl+g",
				shortcutHintDelaySeconds: 1.5,
				abortOnEscape: false,
				tools: {
					bash: { waitTimeoutSeconds: 5 },
					vision: { enabled: false },
				},
			}),
		);

		const asyncResult = await readBackgroundTasksConfig();
		const syncResult = readBackgroundTasksConfigSync();

		const expected = {
			enabled: true,
			waitTimeoutSeconds: 0,
			deliverAs: "steer" as const,
			shortcut: "ctrl+g" as const,
			shortcutHintDelaySeconds: 1.5,
			abortOnEscape: false,
			tools: {
				bash: { waitTimeoutSeconds: 5 },
				vision: { enabled: false },
			},
		};

		expect(asyncResult).toEqual({ kind: "valid", config: expected });
		expect(syncResult).toEqual({ kind: "valid", config: expected });

		if (asyncResult.kind !== "valid") {
			throw new Error("expected valid config");
		}

		expect(resolveToolBackgroundConfig(asyncResult.config, "bash")).toEqual({
			enabled: true,
			waitTimeoutSeconds: 5,
		});
		expect(resolveToolBackgroundConfig(asyncResult.config, "vision")).toEqual({
			enabled: false,
			waitTimeoutSeconds: 0,
		});
		expect(resolveToolBackgroundConfig(asyncResult.config, "toString")).toEqual(
			{
				enabled: true,
				waitTimeoutSeconds: 0,
			},
		);

		const globallyDisabled = parseBackgroundTasksConfig({
			enabled: false,
			tools: { bash: { enabled: true, waitTimeoutSeconds: 10 } },
		});
		expect(globallyDisabled.kind).toBe("valid");
		if (globallyDisabled.kind === "valid") {
			expect(
				resolveToolBackgroundConfig(globallyDisabled.config, "bash"),
			).toEqual({
				enabled: false,
				waitTimeoutSeconds: 10,
			});
		}
	});

	test("rejects malformed JSON and directory read errors", async () => {
		writeConfigFile("{invalid");
		const malformedAsync = await readBackgroundTasksConfig();
		const malformedSync = readBackgroundTasksConfigSync();
		expect(malformedAsync.kind).toBe("invalid");
		expect(malformedSync.kind).toBe("invalid");

		if (tempSuiteDir === undefined) {
			throw new Error("tempSuiteDir missing");
		}
		const dirAsFile = createTempDir("pi-bg-config-dir-");
		try {
			process.env[AGENT_SUITE_DIR_ENV] = dirAsFile.path;
			mkdirSync(join(dirAsFile.path, "background-tools", "config.json"), {
				recursive: true,
			});
			const readErrAsync = await readBackgroundTasksConfig();
			const readErrSync = readBackgroundTasksConfigSync();
			expect(readErrAsync.kind).toBe("invalid");
			expect(readErrSync.kind).toBe("invalid");
		} finally {
			dirAsFile.remove();
		}
	});

	test("rejects invalid config shapes, unknown keys, and out-of-range fields", () => {
		const invalidCases: unknown[] = [
			null,
			[],
			123,
			"string",
			{ extraKey: true },
			{ enabled: "true" },
			{ abortOnEscape: 1 },
			{ waitTimeoutSeconds: -1 },
			{ waitTimeoutSeconds: Number.NaN },
			{ waitTimeoutSeconds: Number.POSITIVE_INFINITY },
			{ waitTimeoutSeconds: MAX_WAIT_TIMEOUT_SECONDS + 1 },
			{ waitTimeoutSeconds: "30" },
			{ shortcutHintDelaySeconds: -1 },
			{ shortcutHintDelaySeconds: Number.POSITIVE_INFINITY },
			{ shortcutHintDelaySeconds: MAX_WAIT_TIMEOUT_SECONDS + 1 },
			{ shortcutHintDelaySeconds: "5" },
			{ deliverAs: "immediate" },
			{ deliverAs: 42 },
			{ shortcut: "" },
			{ shortcut: "   " },
			{ shortcut: 123 },
			{ tools: null },
			{ tools: [] },
			{ tools: { "": { enabled: true } } },
			{ tools: { "   ": { enabled: true } } },
			{ tools: { bash: null } },
			{ tools: { bash: { extra: 1 } } },
			{ tools: { bash: { enabled: "yes" } } },
			{ tools: { bash: { waitTimeoutSeconds: -0.1 } } },
			{
				tools: {
					bash: { waitTimeoutSeconds: MAX_WAIT_TIMEOUT_SECONDS + 1 },
				},
			},
			{ shortcut: "ctrl+ctrl+b" },
			{ shortcut: "foo+b" },
			{ shortcut: "ctrl+" },
			{ shortcut: "ctrl+unknown_key" },
			{ shortcut: "ctrl+escape" },
			{ shortcut: "ctrl+esc" },
		];

		for (const candidate of invalidCases) {
			const parsed = parseBackgroundTasksConfig(candidate);
			expect(parsed.kind).toBe("invalid");
		}

		expect(
			parseBackgroundTasksConfig({
				waitTimeoutSeconds: 0.5,
				deliverAs: "nextTurn",
				shortcut: "  ctrl+b  ",
			}),
		).toEqual({
			kind: "valid",
			config: {
				enabled: true,
				waitTimeoutSeconds: 0.5,
				deliverAs: "nextTurn",
				shortcut: "ctrl+b",
				shortcutHintDelaySeconds: 5,
				abortOnEscape: true,
				tools: {},
			},
		});
	});

	test("stores __proto__ key in tools map as own property without mutating prototype", async () => {
		writeConfigFile(
			'{"tools":{"__proto__":{"enabled":false,"waitTimeoutSeconds":5}}}',
		);

		const result = await readBackgroundTasksConfig();
		expect(result.kind).toBe("valid");
		if (result.kind !== "valid") {
			throw new Error("expected valid config");
		}

		expect(Object.getPrototypeOf(result.config.tools)).toBe(Object.prototype);
		expect(Object.hasOwn(result.config.tools, "__proto__")).toBe(true);
		expect(
			Object.getOwnPropertyDescriptor(result.config.tools, "__proto__")?.value,
		).toEqual({
			enabled: false,
			waitTimeoutSeconds: 5,
		});
		expect(resolveToolBackgroundConfig(result.config, "__proto__")).toEqual({
			enabled: false,
			waitTimeoutSeconds: 5,
		});
	});
});
