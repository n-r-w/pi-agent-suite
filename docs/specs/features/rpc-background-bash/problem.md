# Problem Statement

## Key definitions and abbreviations

See [terms](terms.md).

## Context

An RPC host can release a child as soon as Pi reports settlement. The interactive terminal can instead wake an idle agent later.

## Observed Problem

- PRM.01: RPC agents cannot overlap shell work with independent reasoning or tool calls.
  - PRB.01: An orchestrator starts a slow check. Foreground bash holds up unrelated investigation until the check finishes.
  - PRB.02: A subagent needs a shell result for its answer. An independent launch provides no guarantee the agent gets that result before its host releases it.

## Affected Audience

RPC orchestrators, subagents and their callers.

## Evidence

The [prior settlement contract](../../issues/rpc-background-settlement/prd.md) keeps package tools synchronous. Pi 1.11.0's RPC lifecycle (`docs/rpc.md` in Pi) distinguishes low-level completion from settlement.

## Impact

MEDIUM: serial waits cost time, and independent launches risk losing results.

## Current State

Root RPC rejects explicit package background execution. Child RPC uses synchronous native bash.

## Desired State

Agents can do useful work while a command runs and use its result before returning control to the caller.

## Problem Boundary

Model bash calls in Pi RPC sessions, not interactive sessions, host shell commands or process supervision outside Pi.

## Assumptions

No additional assumptions.

## Open Questions

None.
