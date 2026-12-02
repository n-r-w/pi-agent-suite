# Requirements: Root RPC execution

## Definitions and problem

See [terms](terms.md) and the [problem statement](problem.md).

## Goal and scope

Keep the result of an awaited subagent or a package tool call in the current RPC run. Preserve interactive TUI behavior and existing child-process behavior. Changing Pi's or the RPC client's settlement logic is out of scope.

## Functional requirements

- [x] FRQ.01: In a root RPC session, the agent can explicitly wait for a subagent within the current run. A late subagent result does not start another run.
  - Origin: PRB.01.
  - Goal: Let the agent use delegated results before the RPC client closes the request.
  - Feasibility: Confirmed. The package already supports explicit waiting and stores feedback without waking the session in print mode.
- [x] FRQ.02: In a root RPC session, package tools return their results in the foreground and do not offer package background controls.
  - Origin: PRB.02.
  - Goal: Keep the tool result in the request that starts the call.
  - Feasibility: Confirmed. The package already supports foreground-only tool calls and schemas.

No additional non-functional requirements.

## Justification

| What does not work now | Requirements that fix it |
| --- | --- |
| PRB.01: The agent relies on a callback to receive delegated results after the request closes. | FRQ.01 |
| PRB.02: The tool can return a handle and complete after the request closes. | FRQ.02 |

Each broken step has a requirement, and each requirement addresses one broken step.

## Critical scenarios

- SCN.01: Wait for delegated work in a root RPC run.
  - Requirements: FRQ.01.
  - Level: external.
  - Area: Pi RPC and the subagent extension.
  - Flow: The agent delegates work and waits. It receives the delegated result before the RPC run settles.
- SCN.02: Receive late subagent feedback in a root RPC session.
  - Requirements: FRQ.01.
  - Level: external.
  - Area: Pi RPC and the subagent extension.
  - Flow: The agent finishes its run without waiting. The delegated result enters session history without starting a new run.
- SCN.03: Run a slow package tool in a root RPC session.
  - Requirements: FRQ.02.
  - Level: external.
  - Area: Tool schemas and execution.
  - Flow: The agent sees no package background controls. A call stays active until its result is ready instead of returning a background handle.

## Open questions

None.
