# Delivery Plan: RPC background bash

One delivery for [RPC background bash](prd.md), from tool availability to final settlement.

## Key definitions and abbreviations

See [terms](terms.md).

## Delivery Strategy

See [rollout](solution.md#rollout-and-data-migration).

## Main Changes

Enable explicit root and child RPC bash overlap, deliver results before settlement and keep completion notifications final.

## Entities and Invariants

See [execution and delivery](solution.md#execution-and-delivery).

## New Folders and Components

See [proposed solution](solution.md#proposed-solution).

## Backward Compatibility

See [admission](solution.md#admission) and [completion signals](solution.md#completion-signals).

## Order of Work

1. Establish an isolated real Pi RPC regression check with a scripted provider. Show the prior behavior fails the overlap and cancellation scenarios before changing execution.
2. Implement and unit-test the lifecycle from registration to consumption for root and child RPC, including cancellation, repeated launches and policy controls. In parallel, cover notification timing through the shared completion gate. Keep tests and edits isolated by owner.
3. Reconcile integration results, update the extension guide, roadmap and changelog, run combined validation and independently assess the integrated change. No intermediate release or standalone subsystem precedes this assessment.

### Delivery Boundaries

Steps 1 to 3 ship together: exposing a handle without delivery and cancellation would break RPC finality.

## Overengineering and Overspecification Considerations

See [solution trade-offs](solution.md#overengineering-and-overspecification-considerations). No separate RPC service, protocol extension or job persistence.

## Deliveries

### Unit UNT.01: Managed RPC bash

#### Goal

Meet [FRQ.01 to FRQ.07 and NRQ.01](prd.md#requirements).

#### Behavior

The agent gets a handle, works while the shell runs and sees each outcome before final success. Cancellation stops remaining work and does not request another response.

#### Work

Steps 1 to 3 affect background-tools, its tests, the notification gate and docs only. Reuse shared bash helpers where needed. No consumer handoff: the RPC protocol and host completion criterion stay unchanged.

#### Requirements for the performer

TypeScript, Pi tool composition and abortable event lifetimes; isolated Bun and RPC subprocess fixtures.

#### Verification

Drive a scripted provider and real Pi process without credentials or network. Prove overlap, result consumption, cancellation and settlement ordering. Use in-process tests for race boundaries, schema and config controls, failures and notifications. No checks of prompt wording.

#### Exit criteria

SCN.01 to SCN.06 covered, no late activation or stale results, package validation passes, independent findings resolved.

#### Relation

The integration fixture and production edits use different files. Run the initial subprocess checks before implementation and repeat on the combined tree. The notification and bash tests use isolated fixtures. Serialize full validation and live CLI probes.

#### Risks

- HIGH: blocking cancellation or losing late results. Exercise cancellation during the join and repeated launches before final settlement.
- HIGH: activating excluded shell access. Check policy in root and child RPC.
- MEDIUM: false success at provisional completion. Check final success, failure and cancellation separately.

## Test Strategy

Use red-green-refactor with targeted checks, then `bun run verify` and isolated Pi loading and runtime probes. Review behavior, architecture and code quality independently in parallel against the combined change. One cohesive behavior surface, no separate early assessment or visual change.

## Dependencies and Resourcing

Existing Pi 1.11.0, Bun, Node and local dependencies. One developer owns the RPC fixture, one the integrated bash path, and one the localized notification gate. Shared test helpers belong to the fixture owner. No concurrent broad validation.

## Project Definition of Done

Verified implementation, English feature documents, updated user guidance, roadmap and unreleased notes, local commit and final acceptance.

## Assumptions

Native process-tree and recovery limits are described in [solution](solution.md). Independent descendants and a new prompt after an aborted run are outside the managed lifetime. No rejected findings.

## Open Questions

None.

## Standards Deviations

None.

## References

- [Requirements and scenarios](prd.md)
- [Technical solution](solution.md)
