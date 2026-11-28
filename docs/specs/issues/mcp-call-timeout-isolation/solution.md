# Technical solution: MCP call timeout isolation

## Problem

[One timed-out call interrupts other calls on the same connection](problem.md).

## Solution

Count active calls on each connection. The wrapper's timeout aborts only the affected request through its signal. Do not close the connection on request failure while other calls are active. When no other calls are active, retain the existing connection cleanup. If the SDK reports that the connection was already closed before sending the request, retain the existing eviction and one reconnection attempt.

## Verification

`pi-package/extensions/mcp-wrapper/client-manager.test.ts` runs pairs of concurrent calls using an isolated client, including wrapper and SDK timeout cases. It also verifies cleanup after a lone failure and one recovery attempt for an unsent request.
