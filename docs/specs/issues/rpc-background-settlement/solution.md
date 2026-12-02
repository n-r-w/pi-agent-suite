# Technical solution: Restrict package background execution to TUI

## Problem statement

See the [problem](problem.md) and [requirements](prd.md).

## Solution

- FRQ.01: Use the existing explicit wait and history-only feedback paths in root RPC sessions. The subagent tool policy keeps wait available, disables wait detachment, and records late feedback without waking the session.
- FRQ.02: Use one shared session check for both tool registration and execution. Enable package background parameters, controls, and detachment only in an interactive root TUI session. Keep existing child-process checks and preserve MCP parameters that belong to the server.

Pi's mode selects the behavior; the presence of a UI context still controls UI calls. Keeping the decision in the package avoids changes to Pi, RPC clients, or the queueing contract. Unlike a client-side workaround, it also applies to other RPC clients using the package. RPC hosts that previously relied on package background callbacks now receive foreground results instead.

## Overengineering and overspecification

Reuse the existing explicit wait and foreground paths. Do not add a new settlement hook, a client-specific switch, or a new configuration option.

## Open questions

None.

## References

- [Subagent behavior](../../../extensions/run-subagent.md)
- [Background tool behavior](../../../extensions/background-tools.md)
