# Idea: Background bash within an RPC run

## Definitions

See [terms](terms.md).

## Context and Problem

See [problem](problem.md).

## Goal

Overlap independent work without losing results, leaking managed commands or reopening settled requests.

## Affected Scenarios

Root and child agents run shell checks, use their results or receive cancellation while commands are outstanding.

## Scope and Non-Scope

Only explicit model bash calls in RPC. This supersedes [FRQ-05](../background-tool-execution/prd.md) and the [prior RPC restriction](../../issues/rpc-background-settlement/prd.md) only for those calls. No autonomous process classification, new task controls, changes to other tools, RPC protocol commands or external host changes.

## Requirements

### Functional Requirements

- [X] FRQ.01: Orchestrators and subagents can use `bash` with `background: true` and continue working without waiting for the command.
- [X] FRQ.02: Before settlement, wait for every managed command and give the agent an opportunity to act on the results within the same RPC run. Never start a run after settlement to deliver results.
- [X] FRQ.03: Cancellation stops outstanding commands without waking the agent.
- [X] FRQ.04: The agent decides how to launch independent processes. Do not infer this intent from command names or elapsed time.
- [ ] FRQ.05 (Decided under delegated authority): Honor bash availability and global and per-tool enablement in every RPC process loading the extension. Keep normal bash synchronous, retain native timeout behavior and do not offer timed detachment.
- [ ] FRQ.06 (Decided under delegated authority): Correlate each successful, failed or timed-out result with its handle once, including commands launched while processing earlier results. An unrecovered model error remains a failure, not a reason to start a new model attempt for a command.

- [ ] FRQ.07 (Decided under delegated authority): Treat any aborted Pi run as cancellation, including an interruption followed by a separate recovery prompt. Pending results cannot cross settlement. Root completion notifications must not announce provisional success.

### Non-Functional Requirements

- [X] NRQ.01: Preserve interactive behavior and require no Subfleet changes.

## Justification of Requirements

FRQ.01 addresses PRB.01. FRQ.02, FRQ.03 and FRQ.06 address PRB.02 and protect the finality of settlement. FRQ.07 protects the same boundary for recovery and notifications. FRQ.04 and FRQ.05 preserve control over shell lifetime and permissions. NRQ.01 limits the change to Pi RPC. No roadmap items omitted.

## Critical Scenarios

- SCN.01: With bash available, a root or marked child starts a gated check in the background. The agent gets a handle and performs another action before the check is released (FRQ.01, FRQ.05).
- SCN.02: Two checks finish in reverse order, one unsuccessfully. After a provisional answer the agent can use both results, launch another check and use its result. Each handle has one result, followed by one final settlement and no later activation (FRQ.02, FRQ.06, NRQ.01).
- SCN.03: Cancel while the agent is busy or waiting for the last check. Unfinished shells stop, undelivered results do not trigger inference, and the next prompt receives no pending delivery (FRQ.03).
- SCN.04: A managed command remains managed until exit, explicit timeout or cancellation, even if its name suggests a server. A timeout is a failed result. A terminal model failure does not trigger a callback retry (FRQ.04, FRQ.06).
- SCN.05: Disabled or excluded bash cannot opt into background execution. Ordinary RPC, print and JSON calls remain synchronous. Terminal controls and callback wakeups are unchanged (FRQ.05, NRQ.01).

- SCN.06: If a provisional answer precedes a final one, eligible notification consumers announce only final success. After abort or final failure they remain silent, including when a later recovery starts another run (FRQ.07).

## Open Questions

None.

## Technical Supplement

See [solution](solution.md).

## References

[Background tools](../../../extensions/background-tools.md)
