import type {
	AgentBeforeSettleEvent,
	AgentEndEvent,
	BoundaryResult,
	ExtensionAPI,
	ExtensionContext,
	TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { findLastAssistantMessage } from "../agent-end-state.ts";
import type {
	RpcBackgroundCategory,
	RpcBackgroundCoordinator,
	RpcBackgroundSnapshot,
	RpcBackgroundSource,
} from "./rpc-contracts.ts";
import { RpcBackgroundRequest } from "./rpc-request.ts";

/** Stable synchronous discovery channel shared by source and bundled consumers. */
export const RPC_BACKGROUND_COORDINATOR_CHANNEL =
	"pi-agent-suite:background-tasks:rpc:request";

/** Version of the controller and its mutable discovery slot. */
export const RPC_BACKGROUND_COORDINATOR_VERSION = 1;

/** The one local poll interval, used only while waiting for accepted Pi input. */
const PENDING_INPUT_POLL_MS = 50;

/** Current progress before any request starts. */
const EMPTY_SNAPSHOT: RpcBackgroundSnapshot = {
	waiting: false,
	commands: 0,
	subagents: 0,
};

/** The event bus mutates the same slot before emit returns. */
interface DiscoverySlot {
	/** Unknown until positively negotiated by the querying factory. */
	controller: unknown;
}

/** Negotiates the structural interface across independently loaded bundles. */
function isCompatible(
	controller: unknown,
): controller is RpcBackgroundCoordinator {
	return (
		typeof controller === "object" &&
		controller !== null &&
		(controller as Partial<RpcBackgroundCoordinator>).version ===
			RPC_BACKGROUND_COORDINATOR_VERSION &&
		"attach" in controller &&
		typeof controller.attach === "function" &&
		"selectManagedPolicy" in controller &&
		typeof controller.selectManagedPolicy === "function" &&
		"subscribe" in controller &&
		typeof controller.subscribe === "function" &&
		"cancel" in controller &&
		typeof controller.cancel === "function"
	);
}

/** Discovers the existing owner or synchronously installs the session's only owner. */
export function getOrCreateRpcBackgroundCoordinator(
	pi: ExtensionAPI,
): RpcBackgroundCoordinator {
	const slot: DiscoverySlot = { controller: undefined };
	pi.events.emit(RPC_BACKGROUND_COORDINATOR_CHANNEL, slot);
	if (slot.controller !== undefined) {
		if (!isCompatible(slot.controller)) {
			throw new Error("Incompatible RPC background coordinator");
		}
		return slot.controller;
	}
	const owner = new SessionCoordinator();
	owner.bind(pi);
	return owner;
}

/** Owns all RPC boundaries for a Pi session, independent of the interactive coordinator. */
class SessionCoordinator implements RpcBackgroundCoordinator {
	/** Version advertised to other extensions. */
	readonly version = RPC_BACKGROUND_COORDINATOR_VERSION;
	/** Current request, never keyed by a low-level run's signal. */
	private request: RpcBackgroundRequest | undefined;
	/** Managed sessions opt in; standalone RPC always uses the existing join. */
	private managed = false;
	/** Set once the first request opens so scheduling cannot change mid-session. */
	private started = false;
	/** No work or subscriptions can be attached to a retired owner. */
	private disposed = false;
	/** Pi handler and bus subscriptions for this owner only. */
	private readonly unsubscribe: (() => void)[] = [];
	/** Status listeners are scoped to this Pi session. */
	private readonly listeners = new Set<
		(snapshot: RpcBackgroundSnapshot) => void
	>();
	/** Last emitted progress, for change-only notifications. */
	private snapshot = EMPTY_SNAPSHOT;

	/** Publishes discovery synchronously and installs exactly one handler per boundary. */
	bind(pi: ExtensionAPI): void {
		this.unsubscribe.push(
			pi.events.on(RPC_BACKGROUND_COORDINATOR_CHANNEL, (slot) => {
				if (
					!this.disposed &&
					typeof slot === "object" &&
					slot !== null &&
					"controller" in slot &&
					slot.controller === undefined
				) {
					slot.controller = this;
				}
			}),
			pi.on("agent_start", (_event, ctx) => {
				if (ctx.mode !== "rpc" || this.disposed) {
					return;
				}
				this.started = true;
				this.request ??= new RpcBackgroundRequest((snapshot) =>
					this.publish(snapshot),
				);
				this.request.startRun(ctx.signal);
			}),
			pi.on("turn_end", (event, ctx) => this.onTurnEnd(event, ctx)),
			pi.on("agent_end", (event) => this.onRunEnd(event)),
			pi.on("agent_before_settle", (event, ctx) =>
				this.beforeSettle(event, ctx),
			),
			pi.on("agent_settled", () => this.closeRequest()),
			pi.on("session_shutdown", () => this.dispose()),
		);
	}

	/** Selects first-ready scheduling before any requested work. */
	selectManagedPolicy(): void {
		if (this.disposed || (this.started && !this.managed)) {
			throw new Error("Select managed RPC scheduling before requests start");
		}
		this.managed = true;
	}

	/** Attaches a category without registering another lifecycle handler. */
	attach(category: RpcBackgroundCategory): RpcBackgroundSource {
		return { open: (key, hooks) => this.request?.open(category, key, hooks) };
	}

	/** Immediately supplies progress, then reports only changes. */
	subscribe(listener: (snapshot: RpcBackgroundSnapshot) => void): () => void {
		if (!this.disposed) {
			this.listeners.add(listener);
		}
		listener(this.snapshot);
		return () => this.listeners.delete(listener);
	}

	/** Wakes a parked request without awaiting Pi idle or a source cleanup. */
	cancel(): void {
		this.request?.cancel();
	}

	/** Delivers only when Pi can continue safely; managed length recovery takes priority. */
	private onTurnEnd(
		event: TurnEndEvent,
		ctx: ExtensionContext,
	): BoundaryResult | undefined {
		if (event.outcome !== "completed") {
			return undefined;
		}
		if (
			this.managed &&
			event.message.role === "assistant" &&
			event.message.stopReason === "length"
		) {
			return undefined;
		}
		if (
			event.toolResults.length ||
			(this.managed && (event.continue || ctx.hasPendingMessages()))
		) {
			return this.request?.drain(event);
		}
		return undefined;
	}

	/** Records run outcome; the non-managed policy alone joins at the abortable boundary. */
	private async onRunEnd(event: AgentEndEvent): Promise<void> {
		const request = this.request;
		if (!request) {
			return;
		}
		const reason = findLastAssistantMessage(event)?.stopReason;
		const failed = reason === "aborted" || reason === "error";
		request.endRun(failed ? reason : "completed");
		if (this.managed) {
			return;
		}
		if (reason === "aborted") {
			request.cancel();
		}
		await request.waitUntil(
			() =>
				!request.hasPending ||
				request.cancelled ||
				request.failure !== undefined,
			() => {
				if (request.failure) {
					request.cancel();
				}
				return request.join();
			},
		);
	}

	/** Lets Pi recover first, then waits for the first useful trigger rather than all sources. */
	private async beforeSettle(
		event: AgentBeforeSettleEvent,
		ctx: ExtensionContext,
	): Promise<BoundaryResult | undefined> {
		const request = this.request;
		if (!request) {
			return undefined;
		}
		const canDeliver =
			event.outcome === "completed" &&
			(!this.managed ||
				(request.outcome !== "error" && request.outcome !== "aborted"));
		const resume = () => this.finishBoundary(request, event, ctx, canDeliver);
		if (this.managed && canDeliver && !event.continue) {
			return request.waitUntil(
				() =>
					request.cancelled ||
					request.failure !== undefined ||
					request.hasReady ||
					!request.hasPending ||
					ctx.hasPendingMessages(),
				resume,
				PENDING_INPUT_POLL_MS,
			);
		}
		return resume();
	}

	/** Performs the final synchronous selection before returning a boundary proposal. */
	private async finishBoundary(
		request: RpcBackgroundRequest,
		event: AgentBeforeSettleEvent,
		ctx: ExtensionContext,
		canDeliver: boolean,
	): Promise<BoundaryResult | undefined> {
		if (request.cancelled || request.failure) {
			if (request.failure && !request.cancelled) {
				ctx.abort();
			}
			request.cancel();
			await request.join();
			request.reportFailure();
			return undefined;
		}
		return canDeliver ? request.drain(event) : undefined;
	}

	/** Settlement confirms recovery has ended; cancel any commands still owned by the request. */
	private async closeRequest(): Promise<void> {
		const request = this.request;
		if (!request) {
			return;
		}
		this.request = undefined;
		request.cancel();
		await request.join();
		request.reportFailure();
	}

	/** Invalidates discovery before cancellation or other awaited teardown. */
	private async dispose(): Promise<void> {
		if (this.disposed) {
			return;
		}
		this.disposed = true;
		for (const unsubscribe of this.unsubscribe.splice(0)) {
			unsubscribe();
		}
		try {
			await this.closeRequest();
		} finally {
			this.listeners.clear();
		}
	}

	/** Does not emit redundant counts for cleanup-only operations. */
	private publish(next: RpcBackgroundSnapshot): void {
		const last = this.snapshot;
		if (
			next.waiting === last.waiting &&
			next.commands === last.commands &&
			next.subagents === last.subagents
		) {
			return;
		}
		this.snapshot = next;
		for (const listener of this.listeners) {
			listener(next);
		}
	}
}
