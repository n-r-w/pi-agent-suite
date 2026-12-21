import { expect, test } from "bun:test";
import { join } from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	type NativeMcpReadinessResult,
	waitForNativeMcpReadiness,
} from "./native-mcp-readiness";

/** Verifies the structural test seam accepts the installed Pi SDK types. */
const observe = waitForNativeMcpReadiness satisfies (
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	patterns: readonly string[],
) => Promise<NativeMcpReadinessResult>;

/** Releases a fake namespace on demand without using an MCP connection. */
function pending(name: string) {
	const ready = Promise.withResolvers<void>();
	return { namespace: { name }, ...ready, ready: ready.promise };
}

/** Supplies a mutable isolated catalog and injectable config existence checks. */
function fixture() {
	const state = {
		tools: [] as { name: string; exposure?: string }[],
		commands: [{ sourceInfo: { path: "builtin:mcp" } }],
		pending: [] as ReturnType<typeof pending>[],
		servers: [] as {
			config: {
				enabled?: boolean;
				exposure?: string;
				toolExposure?: Record<string, string>;
			};
		}[],
		reads: 0,
		trusted: false,
	};
	const ctx = { cwd: "project-fixture", isProjectTrusted: () => state.trusted };
	const pi = {
		getAllTools: () => {
			state.reads++;
			return state.tools;
		},
		getCommands: () => state.commands,
		getPendingNamespaces: () => state.pending,
		getMcpServers: () => state.servers,
	};
	const options = {
		pollIntervalMs: 1,
		timeoutMs: 50,
		getAgentDir: () => "agent-fixture",
		existsSync: (_path: string) => false,
	};
	return { state, ctx, pi, options };
}

// Already settled policies do not inspect commands, config, or abort state.
test.each([
	["matched", ["read"]],
	["definite typo", ["reed", "mcp__docs__*"]],
])("settles without MCP inspection when policy is decided: %s", async (_scenario, patterns) => {
	// Arrange
	const { state, pi, ctx } = fixture();
	state.tools.push({ name: "read" });

	// Act
	const result = await observe(
		{
			...pi,
			getCommands: () => {
				throw new Error("unexpected command lookup");
			},
		},
		ctx,
		patterns,
		{ signal: AbortSignal.abort() },
	);

	// Assert
	expect(result).toEqual({ status: "settled" });
});

// A similarly named command without built-in provenance does not cause a wait.
test("fast-fails without builtin:mcp even if tools are missing", async () => {
	// Arrange
	const { state, pi, ctx } = fixture();
	state.commands = [{ sourceInfo: { path: "other:mcp" } }];

	// Act
	const result = await waitForNativeMcpReadiness(pi, ctx, ["mcp__docs__*"], {
		existsSync: () => {
			throw new Error("unexpected filesystem read");
		},
	});

	// Assert
	expect(result).toEqual({ status: "settled" });
	expect(state.reads).toBe(1);
});

// A pre-aborted unresolved policy does not inspect the MCP configuration.
test("returns aborted immediately for unresolved native tools", async () => {
	// Arrange
	const { state, pi, ctx } = fixture();

	// Act
	const result = await waitForNativeMcpReadiness(pi, ctx, ["mcp__docs__*"], {
		signal: AbortSignal.abort(),
		existsSync: () => {
			throw new Error("unexpected filesystem read");
		},
	});

	// Assert
	expect(result).toEqual({ status: "aborted" });
	expect(state.reads).toBe(1);
});

// An untrusted project's MCP configuration must not be inspected.
test("fast-fails with zero config and only inspects project config when trusted", async () => {
	// Arrange
	const { state, pi, ctx, options } = fixture();
	const inspected: string[] = [];
	const existsSync = (path: string) => {
		inspected.push(path);
		return false;
	};

	// Act
	const untrusted = await waitForNativeMcpReadiness(pi, ctx, ["mcp__docs__*"], {
		...options,
		existsSync,
	});
	state.trusted = true;
	const trusted = await waitForNativeMcpReadiness(pi, ctx, ["mcp__docs__*"], {
		...options,
		existsSync,
	});

	// Assert
	expect(untrusted).toEqual({ status: "settled" });
	expect(trusted).toEqual({ status: "settled" });
	expect(state.reads).toBe(2);
	expect(inspected).toEqual([
		join("agent-fixture", "mcp.json"),
		join("agent-fixture", "mcp.json"),
		join("project-fixture", ".pi", "mcp.json"),
	]);
});

// Individual settlements are sufficient; unrelated pending connections need not finish.
test("rechecks on relevant rejection and fulfillment before the next poll", async () => {
	// Arrange
	const { state, pi, ctx, options } = fixture();
	const failed = pending("mcp__docs");
	const healthy = pending("mcp__docs_backup");
	state.pending = [failed, healthy, pending("mcp__unrelated")];
	const observing = waitForNativeMcpReadiness(pi, ctx, ["mcp__docs*__search"], {
		...options,
		pollIntervalMs: 500,
	});

	// Act
	failed.reject(new Error("fake connection unavailable"));
	state.pending.shift();
	await Promise.resolve();
	state.tools.push({ name: "mcp__docs_backup__search" });
	healthy.resolve();
	state.pending.shift();

	// Assert
	expect(await observing).toEqual({ status: "settled" });
	expect(state.reads).toBeGreaterThan(2);
});

// A resource tool may appear when any native namespace connects.
test("accelerates resource readiness on an arbitrary native namespace", async () => {
	// Arrange
	const { state, pi, ctx, options } = fixture();
	const server = pending("mcp__docs");
	state.pending = [server];
	const observing = waitForNativeMcpReadiness(pi, ctx, ["list_mcp_resourc*"], {
		...options,
		pollIntervalMs: 500,
	});

	// Act
	state.tools.push({ name: "list_mcp_resources" });
	state.pending = [];
	server.resolve();

	// Assert
	expect(await observing).toEqual({ status: "settled" });
});

// A late direct tool has no namespace promise and can only be found by polling.
test.each([
	"disk",
	"server",
	"tool override",
] as const)("polls for late direct tools with %s configuration", async (config) => {
	// Arrange
	const { state, pi, ctx, options } = fixture();
	state.trusted = true;
	if (config === "server") {
		state.servers = [{ config: { exposure: "direct" } }];
	}
	if (config === "tool override") {
		state.servers = [{ config: { toolExposure: { search: "direct" } } }];
	}

	// Act
	const observing = waitForNativeMcpReadiness(pi, ctx, ["mcp__docs__search"], {
		...options,
		existsSync: (path) =>
			config === "disk" && path === join("project-fixture", ".pi", "mcp.json"),
	});
	state.tools.push({ name: "mcp__docs__search", exposure: "direct" });

	// Assert
	expect(await observing).toEqual({ status: "settled" });
	expect(state.reads).toBeGreaterThan(2);
});

// Polling attaches wakeups for namespaces registered after observation starts.
test("discovers late pending namespaces and wakes on their settlement", async () => {
	// Arrange
	const { state, pi, ctx, options } = fixture();
	const discovered = Promise.withResolvers<void>();
	const abort = new AbortController();
	const server = pending("mcp__docs");
	const getPendingNamespaces = () => {
		if (state.pending.includes(server)) {
			discovered.resolve();
		}
		return state.pending;
	};

	// Act
	const observing = waitForNativeMcpReadiness(
		{ ...pi, getPendingNamespaces },
		ctx,
		["mcp__docs__search"],
		{ ...options, existsSync: () => true, signal: abort.signal },
	);
	state.pending.push(server);
	await Promise.race([discovered.promise, observing]);
	state.tools.push({ name: "mcp__docs__search" });
	server.resolve();
	await Promise.resolve();
	abort.abort();

	// Assert
	expect(await observing).toEqual({ status: "settled" });
});

// Without a disk source, currently registered default-codemode servers cannot add direct tools.
test("settles when pending namespaces finish and no direct possibility remains", async () => {
	// Arrange
	const { state, pi, ctx, options } = fixture();
	const server = pending("mcp__docs");
	state.servers = [
		{ config: {} },
		{ config: { enabled: false, exposure: "direct" } },
	];
	state.pending = [server];
	const observing = waitForNativeMcpReadiness(
		pi,
		ctx,
		["mcp__docs__search"],
		options,
	);

	// Act
	state.pending = [];
	server.reject(new Error("not available"));

	// Assert
	expect(await observing).toEqual({ status: "settled" });
});

// The deadline reports only patterns still missing from the usable catalog.
test("times out with remaining patterns and excludes hidden matches", async () => {
	// Arrange
	const { state, pi, ctx, options } = fixture();
	state.tools.push({ name: "mcp__docs__hidden", exposure: "hidden" });
	state.pending = [pending("mcp__docs")];

	// Act
	const observing = waitForNativeMcpReadiness(
		pi,
		ctx,
		["mcp__docs__OK", "mcp__docs__hidden"],
		{
			...options,
			pollIntervalMs: 500,
			timeoutMs: 5,
		},
	);
	state.tools.push({ name: "mcp__docs__OK" });

	// Assert
	expect(await observing).toEqual({
		status: "timed_out",
		patterns: ["mcp__docs__hidden"],
		issue: "timed out waiting for native MCP tools matching mcp__docs__hidden",
	});
});

// When the last match arrives between polls, the deadline recheck still succeeds.
test("rechecks before reporting a timeout", async () => {
	// Arrange
	const { state, pi, ctx, options } = fixture();
	state.pending = [pending("mcp__docs")];

	// Act
	const observing = waitForNativeMcpReadiness(pi, ctx, ["mcp__docs__search"], {
		...options,
		pollIntervalMs: 500,
		timeoutMs: 5,
	});
	state.tools.push({ name: "mcp__docs__search" });

	// Assert
	expect(await observing).toEqual({ status: "settled" });
});

// Abort stops both timer-based checks and wakeups from promises that settle later.
test("stops readiness observation after abort", async () => {
	// Arrange
	const { state, pi, ctx, options } = fixture();
	const server = pending("mcp__docs");
	state.pending = [server];
	const abort = new AbortController();
	const observing = waitForNativeMcpReadiness(pi, ctx, ["mcp__docs__*"], {
		...options,
		signal: abort.signal,
	});

	// Act
	abort.abort();
	const result = await observing;
	const readsAtAbort = state.reads;
	server.reject(new Error("late rejection"));
	await Bun.sleep(10);

	// Assert
	expect(result).toEqual({ status: "aborted" });
	expect(state.reads).toBe(readsAtAbort);
});
