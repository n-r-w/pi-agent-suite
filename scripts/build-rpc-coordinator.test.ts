import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	fixtureGitRevision,
	gitRevisionEnvironment,
} from "../test/support/git-revision-fixture.ts";
import { createTempDir } from "../test/support/temp-dir.ts";

/** Matches forbidden runtime dependencies. */
const runtimeImport = /^\s*import\b|\bimport\s*\(|\brequire\s*\(/m;

/** Exercises the public API from Node using only host primitives. */
const probe = `
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { pathToFileURL } from "node:url";
const { getOrCreateRpcBackgroundCoordinator, RPC_BACKGROUND_COORDINATOR_VERSION } = await import(pathToFileURL(process.argv[1]));
const bus = new EventEmitter();
const handlers = new Map();
const host = {
  events: { on: (key, fn) => { bus.on(key, fn); return () => bus.off(key, fn); }, emit: (key, data) => bus.emit(key, data) },
  on: (key, fn) => { handlers.set(key, fn); return () => handlers.delete(key); },
};
const owner = getOrCreateRpcBackgroundCoordinator(host);
assert.equal(owner.version, RPC_BACKGROUND_COORDINATOR_VERSION);
assert.equal(getOrCreateRpcBackgroundCoordinator({...host}), owner);
owner.selectManagedPolicy();
const ctx = { mode: "rpc", hasPendingMessages: () => false };
await handlers.get("agent_start")({}, ctx);
const ticket = owner.attach("subagent").open("a", {});
const parked = handlers.get("agent_before_settle")({ entries: [], outcome: "completed", continue: false }, ctx);
const result = { type: "custom_message", customType: "test-result", content: "result", display: true };
ticket.publish(result);
assert.deepEqual(await parked, { entries: [result], continue: true });
await handlers.get("session_shutdown")();
assert.notEqual(getOrCreateRpcBackgroundCoordinator(host), owner);
`;

test("builds reproducible, import-free ESM that runs outside the Pi package", () => {
	// Arrange: build twice using the same known Git revision.
	const temp = createTempDir("rpc-coordinator-artifact-");
	const repository = join(import.meta.dir, "..");
	try {
		const env = gitRevisionEnvironment(temp.path);
		const build = (path: string) =>
			spawnSync(
				process.execPath,
				["run", "scripts/build-rpc-coordinator.ts", "--out", path],
				{ cwd: repository, encoding: "utf8", env },
			);
		const path = join(temp.path, "standalone.js");
		const otherPath = join(temp.path, "second.mjs");
		// Act
		const result = build(path);
		expect(result.stderr).toBe("");
		expect(result.status).toBe(0);
		const output = readFileSync(path, "utf8");
		expect(build(otherPath).status).toBe(0);
		const node = spawnSync("node", ["--input-type=module", "-e", probe, path], {
			cwd: temp.path,
			encoding: "utf8",
		});
		// Assert
		expect(output).toBe(readFileSync(otherPath, "utf8"));
		expect(output).toContain(
			readFileSync(join(repository, "LICENSE"), "utf8").trim(),
		);
		expect(output).toContain(`\nSource git revision: ${fixtureGitRevision}\n`);
		expect(output).not.toMatch(runtimeImport);
		expect(node.stderr).toBe("");
		expect(node.status).toBe(0);
	} finally {
		temp.remove();
	}
});
