# Technical Solution: RPC background bash

## Problem Statement

[Problem](problem.md) and [requirements](prd.md). Pi 1.11.0 RPC consumers already wait for `agent_settled`; interactive callbacks can instead wake an idle session and are unsuitable here.

## Proposed Solution

Keep RPC lifetime management local to the background-tools extension. Reuse its bash definition, native execution, settings, handle and outcome formatting. Do not widen the shared TUI eligibility predicate or use the TUI callback queue.

### Admission

- At session start use Pi mode, not UI availability or process ancestry, and existing config resolution. Root and marked child RPC use the same explicit-only schema when enabled. Leave native tool selection, active policy and child isolation intact. In a child, wrap only Pi's built-in bash; never displace an existing custom shell provider. Reject unsupported wait overrides or unavailable explicit execution before spawning. Only admit work during a live low-level run.
- Keep the existing foreground path. Route explicit RPC launches to a session-local owner. Return a unique task handle immediately. Reuse Pi's native bash timeout, truncation and process-tree cancellation. Describe the lifetime to the model in the RPC tool definition, not through global instructions.

### Execution and delivery

- Track actual shell promises and completed outcomes, not interactive task counts. Link cancellation to the active Pi signal and support explicit cleanup on session replacement or shutdown. Completion records data only; never queue or send a wakeup.
- On a successful tool-bearing `turn_end`, append already available results as model-visible `background-task-result` custom message drafts after existing proposals. Do not wait. Request continuation on a nonempty batch: Pi coalesces this with natural work, including when some tools normally terminate the turn.
- At `agent_end`, close admission and await remaining commands while Pi's low-level abort signal is still live. On cancellation kill outstanding work and discard undelivered outcomes. Normal completion keeps buffered results across Pi recovery and queued work.
- At `agent_before_settle`, synchronously append any remaining results after prior drafts and request continuation only for a nonempty batch on successful completion. Consume each batch once. Pi rechecks this boundary after continuation, including for new launches. Leave terminal model errors to Pi. On settlement discard residual state; never initiate work there.
- Wait only at the signal-bearing boundary: in Pi 1.11.0 the low-level controller is cleared before the final actionable hook. An unbounded wait there would block RPC abort. Pi suppresses continuation on an abort during that hook; already committed messages are history, not pending callbacks.

### Completion signals

Use the shared notification gate's existing deferred path for successful RPC runs. Completion sound and cmux already clear deferral at each new low-level start and recheck eligibility at non-aborted settlement. Do not publish RPC jobs as interactive tasks. An aborted Pi run always ends its managed commands, even when a package recovery later starts a different run. Preserving live commands across such interruptions would cross the settlement boundary. Native recovery that does not abort the run retains buffered results.

## Performance and Resource Considerations

Work overlaps until the low-level run ends. Joining there can delay retry or queued work until shell completion. Output uses native limits per command. A command without a timeout may hold the run until cancellation. No polling, persistent jobs or automatic time budgets.

## Rollout and Data Migration

No migration, host change or new configuration. Existing RPC consumers continue to use settlement as the final event. Roll back by reverting the package update.

## Security Considerations

No new shell privilege or tool activation. Native process-tree termination is limited to processes managed by Pi, not independently detached descendants. Keep a visible task and bash label in the content. Pi projects deferred custom messages as user-role context, not typed tool results; shell output is untrusted data.

## Overengineering and Overspecification Considerations

A small RPC owner is needed because the TUI coordinator deliberately outlives low-level runs, has optional abort and can trigger a new prompt. Reuse the shell and result contracts rather than introducing a second executor or changing all background-capable tools. Internal collection types and helper boundaries are implementation choices.

## Open Questions

None.

## References

- Pi 1.11.0: `docs/extensions.md` (actionable boundaries and signal), `dist/core/agent-session.js` (run and abort), `pi-agent-core/dist/agent.js` (controller lifetime).
- `pi-package/extensions/background-tools/`, `pi-package/shared/background-tasks/` and `pi-package/shared/child-rpc-completion.ts`.
