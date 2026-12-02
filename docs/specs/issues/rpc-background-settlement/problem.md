# Problem: Background work outlives a root RPC run

## Key definitions and abbreviations

See [terms](terms.md).

## Context

An RPC client such as Subfleet uses settlement to finish its request. Pi provides a UI context in RPC mode so the client can handle notifications and dialogs.

## Observed problem

- PRM.01: A root RPC client can finish a request before the work needed for the answer returns.
  - PRB.01: After the agent delegates work, the package hides `subagent_wait` and expects a later completion callback to resume the agent. The RPC client can close the request while the subagent is still running.
  - PRB.02: A long-running package tool can return a background task handle instead of its result. The RPC client can close the request before the result arrives.

## Affected audience and impact

RPC clients and their users can receive an interim answer rather than the result requested.

## Evidence and current state

In one Subfleet session, the first run ended with verification pending after `subagent_start`, without a call to `subagent_wait`. Subfleet recorded the run as completed while the verifier remained active. A later `subagent_query` in the same RPC session accepted `background: true` and returned a task handle. The package uses the presence of a UI context to select background behavior, even though RPC mode supplies one.

## Desired state

The agent can receive a needed subagent result in the current RPC run, and long-running tool calls return their results without leaving that run.

## Problem boundary

Root RPC sessions using the package. Pi's settlement contract, interactive TUI behavior, and network failures from model calls are outside this issue.

## Assumptions and open questions

None.
