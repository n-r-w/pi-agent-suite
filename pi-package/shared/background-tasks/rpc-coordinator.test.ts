import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type {
	BoundaryState,
	CustomMessageEntryDraft,
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { RpcBackgroundSnapshot } from "./rpc-contracts.ts";
import {
	getOrCreateRpcBackgroundCoordinator,
	RPC_BACKGROUND_COORDINATOR_CHANNEL,
} from "./rpc-coordinator.ts";

/** Stable diagnostic for failed version negotiation. */
const incompatibleController = /incompatible/i;

/** A synchronous bus and an awaited lifecycle like Pi's RPC runner. */
function fixture() {
	const bus = new EventEmitter();
	const handlers = new Map<
		string,
		Set<(event: never, ctx: ExtensionContext) => unknown>
	>();
	let signal = new AbortController().signal;
	let pending = false;
	let aborts = 0;
	const api = () =>
		({
			events: {
				on(channel: string, handler: (data: unknown) => void) {
					bus.on(channel, handler);
					return () => bus.off(channel, handler);
				},
				emit(channel: string, data: unknown) {
					bus.emit(channel, data);
				},
			},
			on(
				name: string,
				handler: (event: never, ctx: ExtensionContext) => unknown,
			) {
				const set = handlers.get(name) ?? new Set();
				handlers.set(name, set);
				set.add(handler);
				return () => set.delete(handler);
			},
		}) as unknown as ExtensionAPI;
	const emit = async (name: string, event: object = {}) => {
		const ctx = {
			mode: "rpc",
			signal,
			hasPendingMessages: () => pending,
			abort: () => {
				aborts++;
			},
		} as ExtensionContext;
		const results = [];
		for (const handler of handlers.get(name) ?? []) {
			results.push(await handler(event as never, ctx));
		}
		return results.filter((result) => result !== undefined);
	};
	return {
		api,
		bus,
		emit,
		aborts: () => aborts,
		async start(run = new AbortController()) {
			signal = run.signal;
			await emit("agent_start");
			return run;
		},
		steer() {
			pending = true;
		},
	};
}

/** A regular custom-message draft with an opaque attribution ID. */
function draft(customType: string): CustomMessageEntryDraft {
	return {
		type: "custom_message",
		customType,
		content: "result",
		display: true,
	};
}

/** Starts a completed, naturally final boundary unless overridden. */
function boundary(overrides: Partial<BoundaryState> = {}) {
	return { outcome: "completed", entries: [], continue: false, ...overrides };
}

/** Throws if the test's live source cannot open work. */
function required<T>(value: T | undefined): T {
	if (value === undefined) {
		throw new Error("Expected admission");
	}
	return value;
}

test("discovers one owner across API facades and releases discovery on shutdown", async () => {
	// Arrange
	const host = fixture();
	// Act
	const owner = getOrCreateRpcBackgroundCoordinator(host.api());
	// Assert
	expect(getOrCreateRpcBackgroundCoordinator(host.api())).toBe(owner);
	expect(host.bus.listenerCount(RPC_BACKGROUND_COORDINATOR_CHANNEL)).toBe(1);
	await host.emit("session_shutdown");
	expect(host.bus.listenerCount(RPC_BACKGROUND_COORDINATOR_CHANNEL)).toBe(0);
	expect(getOrCreateRpcBackgroundCoordinator(host.api())).not.toBe(owner);
});

test("refuses an incompatible advertised controller", () => {
	// Arrange
	const host = fixture();
	host.bus.on(RPC_BACKGROUND_COORDINATOR_CHANNEL, (slot) => {
		slot.controller = { version: 99 };
	});
	// Act and assert
	expect(() => getOrCreateRpcBackgroundCoordinator(host.api())).toThrow(
		incompatibleController,
	);
	expect(host.bus.listenerCount(RPC_BACKGROUND_COORDINATOR_CHANNEL)).toBe(1);
});

test("first arrival wakes the parked boundary while the other source remains pending", async () => {
	// Arrange
	const host = fixture();
	const owner = getOrCreateRpcBackgroundCoordinator(host.api());
	owner.selectManagedPolicy();
	const snapshots: RpcBackgroundSnapshot[] = [];
	const unsubscribe = owner.subscribe((snapshot) => snapshots.push(snapshot));
	await host.start();
	const commands = owner.attach("command");
	const first = required(commands.open("same", {}));
	const other = required(owner.attach("subagent").open("same", {}));
	expect(commands.open("same", {})).toBeUndefined();
	await host.emit("agent_end", { messages: [] });
	// Act
	const parked = host.emit("agent_before_settle", boundary());
	first.publish(draft("first"));
	first.publish(draft("duplicate"));
	// Assert
	expect(await parked).toEqual([{ entries: [draft("first")], continue: true }]);
	expect(snapshots[0]).toEqual({ waiting: false, commands: 0, subagents: 0 });
	expect(snapshots).toContainEqual({
		waiting: true,
		commands: 1,
		subagents: 1,
	});
	expect(snapshots.at(-1)).toEqual({
		waiting: false,
		commands: 0,
		subagents: 1,
	});
	unsubscribe();
	other.retire();
	expect(snapshots.at(-1)?.subagents).toBe(1);
});

test("retains arrival order across retries and reuses a completed key without losing data", async () => {
	// Arrange
	const host = fixture();
	const owner = getOrCreateRpcBackgroundCoordinator(host.api());
	owner.selectManagedPolicy();
	const source = owner.attach("subagent");
	const earlierRun = await host.start();
	required(source.open("id", {})).publish(draft("one"));
	const second = required(source.open("id", {}));
	// Act
	await host.emit("agent_end", {
		messages: [{ role: "assistant", stopReason: "error" }],
	});
	expect(
		await host.emit("agent_before_settle", boundary({ outcome: "error" })),
	).toEqual([]);
	await host.start();
	earlierRun.abort();
	second.publish(draft("two"));
	// Assert
	expect(
		await host.emit(
			"agent_before_settle",
			boundary({ entries: [draft("prior")], continue: true }),
		),
	).toEqual([
		{ entries: [draft("prior"), draft("one"), draft("two")], continue: true },
	]);
	expect(await host.emit("agent_before_settle", boundary())).toEqual([]);
});

test("a delegated observer can reopen its key after run end without admitting a stale Bash call", async () => {
	// Arrange
	const host = fixture();
	const owner = getOrCreateRpcBackgroundCoordinator(host.api());
	owner.selectManagedPolicy();
	const run = await host.start();
	const source = owner.attach("subagent");
	const initial = required(source.open("same", {}));
	await host.emit("agent_end", { messages: [] });
	// Act: an in-flight observer discovers a recheck while parked.
	const parked = host.emit("agent_before_settle", boundary());
	initial.retire();
	const followup = source.open("same", {});
	followup?.publish(draft("followup"));
	// Assert
	expect(
		owner.attach("command").open("late", { runSignal: run.signal }),
	).toBeUndefined();
	expect(await parked).toEqual([
		{ entries: [draft("followup")], continue: true },
	]);
});

test("a length stop retains ready data even with tools and prior continuation", async () => {
	// Arrange
	const host = fixture();
	const owner = getOrCreateRpcBackgroundCoordinator(host.api());
	owner.selectManagedPolicy();
	await host.start();
	required(owner.attach("command").open("one", {})).publish(draft("ready"));
	const turn = { ...boundary({ continue: true }), toolResults: [{}] };
	// Act and assert
	expect(
		await host.emit("turn_end", {
			...turn,
			message: { role: "assistant", stopReason: "length" },
		}),
	).toEqual([]);
	expect(
		await host.emit("turn_end", {
			...turn,
			message: { role: "assistant", stopReason: "stop" },
		}),
	).toEqual([{ entries: [draft("ready")], continue: true }]);
});

test("Steer wakes the parked boundary without extra inference or cancelling pending work", async () => {
	// Arrange
	const host = fixture();
	const owner = getOrCreateRpcBackgroundCoordinator(host.api());
	owner.selectManagedPolicy();
	await host.start();
	const ticket = required(owner.attach("subagent").open("one", {}));
	// Act
	const parked = host.emit("agent_before_settle", boundary());
	host.steer();
	// Assert
	expect(await parked).toEqual([]);
	expect(ticket.signal.aborted).toBe(false);
	ticket.publish(draft("after-steer"));
	expect(await host.emit("agent_before_settle", boundary())).toEqual([
		{ entries: [draft("after-steer")], continue: true },
	]);
});

test("silent retirement of the last ticket wakes without requesting inference", async () => {
	// Arrange
	const host = fixture();
	const owner = getOrCreateRpcBackgroundCoordinator(host.api());
	owner.selectManagedPolicy();
	await host.start();
	const ticket = required(owner.attach("command").open("one", {}));
	// Act
	const parked = host.emit("agent_before_settle", boundary());
	ticket.retire();
	// Assert
	expect(await parked).toEqual([]);
});

test("cancellation wins over a concurrent publication and Steer and joins cleanup", async () => {
	// Arrange: keep one cancelled ticket's cleanup blocked while its boundary wakes.
	const host = fixture();
	const owner = getOrCreateRpcBackgroundCoordinator(host.api());
	owner.selectManagedPolicy();
	await host.start();
	const cleanup = Promise.withResolvers<void>();
	let cancels = 0;
	const commands = owner.attach("command");
	const ticket = required(commands.open("one", {}));
	const pending = required(
		commands.open("two", {
			onCancel: () => {
				cancels++;
			},
			cleanup: () => cleanup.promise,
		}),
	);
	// Act
	const parked = host.emit("agent_before_settle", boundary());
	ticket.publish(draft("ready"));
	host.steer();
	owner.cancel();
	owner.cancel();
	let finished = false;
	const boundaryResult = parked.then((result) => {
		finished = true;
		return result;
	});
	await new Promise<void>((resolve) => setImmediate(resolve));
	// Assert
	expect(finished).toBe(false);
	expect(cancels).toBe(1);
	expect(pending.signal.aborted).toBe(true);
	cleanup.resolve();
	expect(await boundaryResult).toEqual([]);
	await host.emit("agent_settled", { aborted: true });
	await host.start();
	pending.publish(draft("stale"));
	expect(await host.emit("agent_before_settle", boundary())).toEqual([]);
});

test("fatal delivery aborts Pi and surfaces the original cause only once", async () => {
	// Arrange
	const host = fixture();
	const owner = getOrCreateRpcBackgroundCoordinator(host.api());
	owner.selectManagedPolicy();
	await host.start();
	const ticket = required(owner.attach("subagent").open("one", {}));
	const cause = new Error("test delivery failure");
	// Act
	const parked = host.emit("agent_before_settle", boundary());
	ticket.fail(cause);
	// Assert
	expect(host.aborts()).toBe(1);
	await expect(parked).rejects.toBe(cause);
	expect(host.aborts()).toBe(1);
	await expect(host.emit("agent_settled", { aborted: true })).resolves.toEqual(
		[],
	);
});

test("shutdown wakes and joins a parked request and invalidates its source", async () => {
	// Arrange: park the request with cleanup that cannot finish on its own.
	const host = fixture();
	const owner = getOrCreateRpcBackgroundCoordinator(host.api());
	owner.selectManagedPolicy();
	await host.start();
	const cleanup = Promise.withResolvers<void>();
	const source = owner.attach("command");
	const ticket = required(
		source.open("one", { cleanup: () => cleanup.promise }),
	);
	const parked = host.emit("agent_before_settle", boundary());
	// Act
	let shutdownDone = false;
	const shutdown = host.emit("session_shutdown").then(() => {
		shutdownDone = true;
	});
	await new Promise<void>((resolve) => setImmediate(resolve));
	// Assert
	expect(shutdownDone).toBe(false);
	expect(ticket.signal.aborted).toBe(true);
	expect(source.open("next", {})).toBeUndefined();
	expect(getOrCreateRpcBackgroundCoordinator(host.api())).not.toBe(owner);
	ticket.publish(draft("late"));
	cleanup.resolve();
	expect(await parked).toEqual([]);
	await shutdown;
});

test("host cancellation latches before the boundary and discards buffered data", async () => {
	// Arrange
	const host = fixture();
	const owner = getOrCreateRpcBackgroundCoordinator(host.api());
	owner.selectManagedPolicy();
	await host.start();
	const source = owner.attach("command");
	required(source.open("finished", {})).publish(draft("ready"));
	// Act
	owner.cancel();
	// Assert
	expect(source.open("next", {})).toBeUndefined();
	expect(
		await host.emit("agent_before_settle", boundary({ continue: true })),
	).toEqual([]);
});

test("active fatal delivery aborts Pi and sibling work before settlement, preserving the first error", async () => {
	// Arrange
	const host = fixture();
	const owner = getOrCreateRpcBackgroundCoordinator(host.api());
	owner.selectManagedPolicy();
	await host.start();
	const cleanup = Promise.withResolvers<void>();
	const cause = new Error("test delivery failure");
	const secondary = new Error("test cancellation cleanup failure");
	const sibling = required(
		owner.attach("command").open("shell", {
			onCancel: () => {
				throw secondary;
			},
		}),
	);
	const ticket = required(
		owner.attach("subagent").open("one", {
			cleanup: () => cleanup.promise,
		}),
	);
	// Act: fail during the active run; Pi skips the pre-settlement hook.
	ticket.fail(cause);
	sibling.fail(secondary);
	// Assert: abort was synchronous, but the original failure waits for cleanup.
	expect(host.aborts()).toBe(1);
	expect(sibling.signal.aborted).toBe(true);
	let reported = false;
	const settling = host
		.emit("agent_settled", { aborted: true })
		.catch((error: unknown) => {
			reported = true;
			return error;
		});
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(reported).toBe(false);
	cleanup.reject(secondary);
	await expect(settling).resolves.toBe(cause);
	await expect(host.emit("agent_settled", { aborted: true })).resolves.toEqual(
		[],
	);
	expect(host.aborts()).toBe(1);
});

test("terminal model failure cancels and joins commands only after the recovery boundary", async () => {
	// Arrange: hold command cleanup past the terminal-error recovery boundary.
	const host = fixture();
	const owner = getOrCreateRpcBackgroundCoordinator(host.api());
	owner.selectManagedPolicy();
	await host.start();
	const cleanup = Promise.withResolvers<void>();
	const ticket = required(
		owner.attach("command").open("one", { cleanup: () => cleanup.promise }),
	);
	// Act
	await host.emit("agent_end", {
		messages: [{ role: "assistant", stopReason: "error" }],
	});
	await host.emit("agent_before_settle", boundary({ outcome: "error" }));
	expect(ticket.signal.aborted).toBe(false);
	let settled = false;
	const settling = host.emit("agent_settled", { aborted: false }).then(() => {
		settled = true;
	});
	await new Promise<void>((resolve) => setImmediate(resolve));
	// Assert
	expect(ticket.signal.aborted).toBe(true);
	expect(settled).toBe(false);
	cleanup.resolve();
	await settling;
});
