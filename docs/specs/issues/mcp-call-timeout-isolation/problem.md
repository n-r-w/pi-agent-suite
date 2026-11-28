# MCP call timeout interrupts concurrent calls

## Context

Pi can execute several tools from one model response in parallel. The MCP wrapper shares one client connection for calls to the same server.

## Observed problem

When a call times out, the wrapper closes the shared connection. Other calls to that server can then fail even though they have not reached their own timeouts. The wrapper does not automatically retry requests that may already have reached the server, so their results can be lost even if the server ran them.

## Evidence and boundary

The call and timeout handlers in `pi-package/extensions/mcp-wrapper/client-manager.ts` close the shared client in v2.22.8. An isolated client reproduces the problem with both the wrapper's timer and an SDK timeout rejection. Calls to different servers use different connections and are not affected.

## Desired state

A timed-out call returns its failure without disrupting other calls that are still using the connection.
