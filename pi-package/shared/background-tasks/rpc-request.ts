import type {
	AgentActivityOutcome,
	BoundaryResult,
	BoundaryState,
	CustomMessageEntryDraft,
} from "@earendil-works/pi-coding-agent";
import type {
	RpcBackgroundCategory,
	RpcBackgroundSnapshot,
	RpcBackgroundTicket,
	RpcBackgroundTicketHooks,
} from "./rpc-contracts.ts";

/** A pending key's identity and source-owned shutdown callbacks. */
interface PendingTicket {
	/** Hooks are called only by this ticket's request. */
	readonly hooks: RpcBackgroundTicketHooks;
}

/** Retains the original failure, even when the cause is undefined. */
interface DeliveryFailure {
	/** Original error raised by the source. */
	readonly cause: unknown;
	/** Whether an awaited Pi handler has already surfaced the cause. */
	reported: boolean;
}

/** One user request, spanning any number of Pi runs and recovery attempts. */
export class RpcBackgroundRequest {
	/** Latest low-level run's final outcome; reset when Pi continues. */
	outcome: AgentActivityOutcome | undefined;
	/** The first fatal fault supersedes any buffered work. */
	private failure: DeliveryFailure | undefined;
	/** Stable across run signals; aborted only when the request closes. */
	private readonly cancellation = new AbortController();
	/** One identity per pending category/key pair. */
	private readonly pending = {
		command: new Map<string, PendingTicket>(),
		subagent: new Map<string, PendingTicket>(),
	};
	/** Applied in arrival order, independently of key reuse. */
	private readonly ready: CustomMessageEntryDraft[] = [];
	/** Resource joins that outlive their tickets. */
	private readonly cleanups = new Set<Promise<void>>();
	/** The only handler waiting for request progress, if any. */
	private wake: (() => void) | undefined;
	/** Latest live Pi signal; distinct from cancellation of the entire request. */
	private runSignal: AbortSignal | undefined;
	/** Initiates native Pi cancellation without waiting for idle. */
	private abortNative: (() => void) | undefined;
	/** Detaches the old signal before a low-level continuation. */
	private unbind: (() => void) | undefined;
	/** Whether the current low-level run still admits tools. */
	private accepting = false;
	/** Only managed pre-settlement waiting is shown as parked. */
	private waiting = false;

	constructor(
		private readonly notify: (snapshot: RpcBackgroundSnapshot) => void,
	) {}

	/** Derived state, excluding drafts already ready for delivery. */
	snapshot(): RpcBackgroundSnapshot {
		return {
			waiting: this.waiting,
			commands: this.pending.command.size,
			subagents: this.pending.subagent.size,
		};
	}

	/** True after cancellation or final close. */
	get cancelled(): boolean {
		return this.cancellation.signal.aborted;
	}

	/** Whether a boundary has data or pending work to act on. */
	get hasReady(): boolean {
		return this.ready.length > 0;
	}

	/** Whether any source still owes an outcome. */
	get hasPending(): boolean {
		return this.pending.command.size + this.pending.subagent.size > 0;
	}

	/** Updates only the low-level binding; prior work still belongs to this request. */
	startRun(signal: AbortSignal | undefined, abortNative: () => void): void {
		this.unbind?.();
		this.runSignal = signal;
		this.abortNative = abortNative;
		this.outcome = undefined;
		this.accepting = true;
		if (signal) {
			const abort = () => this.cancel();
			signal.addEventListener("abort", abort, { once: true });
			this.unbind = () => signal.removeEventListener("abort", abort);
			if (signal.aborted) {
				abort();
			}
		} else {
			this.unbind = undefined;
		}
	}

	/** Closes admission until Pi starts a continuation. */
	endRun(outcome: AgentActivityOutcome | undefined): void {
		this.accepting = false;
		this.outcome = outcome;
	}

	/** Registers a ticket before launching work, binding terminal calls by identity. */
	open(
		category: RpcBackgroundCategory,
		key: string,
		hooks: RpcBackgroundTicketHooks,
	): RpcBackgroundTicket | undefined {
		const pool = this.pending[category];
		// Source observations may renew between runs. Tool launches must belong to a live run.
		if (
			this.cancelled ||
			this.failure ||
			pool.has(key) ||
			(hooks.runSignal !== undefined &&
				(!this.accepting || hooks.runSignal !== this.runSignal))
		) {
			return undefined;
		}
		const record = { hooks };
		const take = () =>
			!this.cancelled &&
			!this.failure &&
			pool.get(key) === record &&
			pool.delete(key);
		const finish = (draft?: CustomMessageEntryDraft) => {
			if (!take()) {
				return;
			}
			if (draft) {
				this.ready.push(draft);
			}
			this.joinCleanup(record);
			this.wake?.();
			this.notify(this.snapshot());
		};
		pool.set(key, record);
		this.notify(this.snapshot());
		return {
			signal: this.cancellation.signal,
			publish: finish,
			retire: () => finish(),
			fail: (cause) => {
				if (take()) {
					this.fail(cause, record);
				}
			},
		};
	}

	/** Takes the ready batch synchronously once; later arrivals remain queued. */
	drain(event: BoundaryState): BoundaryResult | undefined {
		if (this.cancelled || this.failure || !this.hasReady) {
			return undefined;
		}
		return {
			entries: [...event.entries, ...this.ready.splice(0)],
			continue: true,
		};
	}

	/** Installs a resolver before rechecking, with local Pi-input polling only when managed. */
	async waitUntil<T>(
		done: () => boolean,
		resume: () => T | Promise<T>,
		pollMs?: number,
	): Promise<T> {
		if (done()) {
			return resume();
		}
		let timer: ReturnType<typeof setInterval> | undefined;
		const { promise, resolve, reject } = Promise.withResolvers<T>();
		const check = () => {
			if (!done()) {
				return;
			}
			// Recheck after the triggering transition, then select and drain in one section.
			queueMicrotask(() => {
				if (this.wake !== check || !done()) {
					return;
				}
				this.wake = undefined;
				clearInterval(timer);
				try {
					resolve(resume());
				} catch (error) {
					reject(error);
				}
			});
		};
		this.wake = check;
		try {
			if (pollMs !== undefined) {
				this.setWaiting(true);
				timer = setInterval(check, pollMs);
			}
			check();
			return await promise;
		} finally {
			clearInterval(timer);
			this.wake = undefined;
			this.setWaiting(false);
		}
	}

	/** Invalidates all outstanding tickets, wakes the boundary and starts cleanup. */
	cancel(): void {
		if (this.cancelled) {
			return;
		}
		this.unbind?.();
		this.cancellation.abort();
		this.ready.length = 0;
		this.wake?.();
		const tickets = [
			...this.pending.command.values(),
			...this.pending.subagent.values(),
		];
		this.pending.command.clear();
		this.pending.subagent.clear();
		for (const ticket of tickets) {
			try {
				ticket.hooks.onCancel?.();
			} catch (cause) {
				this.fail(cause);
			}
			this.joinCleanup(ticket);
		}
		this.waiting = false;
		this.notify(this.snapshot());
	}

	/** Awaits shell exit without waiting on the Pi session itself. */
	async join(): Promise<void> {
		await Promise.all(this.cleanups);
	}

	/** Sends the first fatal cause through an awaited Pi lifecycle handler exactly once. */
	reportFailure(): void {
		const failure = this.failure;
		if (failure && !failure.reported) {
			failure.reported = true;
			throw failure.cause;
		}
	}

	/** Interrupts Pi independently of error reporting at an awaited boundary. */
	private fail(cause: unknown, ticket?: PendingTicket): void {
		if (this.failure) {
			return;
		}
		// Claim the cause and native abort before source cleanup can re-enter cancellation.
		this.failure = { cause, reported: false };
		const abortNative = this.cancelled ? undefined : this.abortNative;
		if (ticket) {
			this.joinCleanup(ticket);
		}
		try {
			this.cancel();
		} finally {
			abortNative?.();
		}
	}

	/** Keeps cleanup observable without retaining already completed task resources. */
	private joinCleanup({ hooks }: PendingTicket): void {
		try {
			const result = hooks.cleanup?.();
			if (result) {
				const joined = result.then(undefined, (cause: unknown) =>
					this.fail(cause),
				);
				this.cleanups.add(joined);
				joined.then(() => this.cleanups.delete(joined));
			}
		} catch (cause) {
			this.fail(cause);
		}
	}

	/** Emits only changes to the parked flag. */
	private setWaiting(waiting: boolean): void {
		if (this.waiting !== waiting) {
			this.waiting = waiting;
			this.notify(this.snapshot());
		}
	}
}
