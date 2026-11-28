# MCP call timeout isolation

## Requirements

- FRQ-01: When one MCP tool call times out while another call to the same server is in progress, report the timeout for the failed call and allow the other call to finish.
- FRQ-02: Do not retry a request after a timeout. Preserve the existing single recovery attempt for a request that the SDK could not send because the connection was already closed.

## Critical scenario

Start two tool calls on the same server connection. Cause the first to time out before the second completes. The caller receives the first call's timeout and the second call's normal result. Repeat with a wrapper timeout and an SDK timeout.
