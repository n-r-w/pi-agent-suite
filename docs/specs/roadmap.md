# Roadmap

This roadmap lists specifications and issues whose implementation is not complete.

- [ ] [Repeated compaction can corrupt retained context](issues/repeated-compaction-retained-context/)
- [ ] [Agent retry drops partial response from model context](issues/agent-retry-drops-partial-response/)
- [ ] [Subagent feedback is not reconciled](issues/subagent-feedback-not-reconciled/)
- [x] [Native Pi MCP tool-policy compatibility and actionable diagnostics](issues/native-mcp-tool-policy/)
- [x] [Run background commands within an active Pi RPC turn](features/rpc-background-bash/) ([`background-tools`](../extensions/background-tools.md)). Allow orchestrators and subagents to continue working after launching `bash` with `background: true`. Before `agent_settled`, wait for all managed commands to finish and let the agent act on their results. Cancellation must stop outstanding commands without waking the agent. Never start a new turn after settlement to deliver a result. The agent decides how to launch long-lived processes independently; do not infer intent from command names or elapsed time. Preserve interactive behavior and require no Subfleet changes.

## Potential improvements

Items in this section need a decision on whether to implement them.

- [ ] [Repeated workflow stage information duplicates model context](issues/repeated-workflow-stage-context/): under this proposal, the workflow extension omits the stage goal and transition grounds from the record of a repeated entry into a known stage. FRQ-05 and FRQ-07 of [workflow format 2](features/workflow-format-v2/prd.md) require both parts in this record. In the session that the problem statement cites, stage goals, available transitions, and final-stage leave guidance in such records take 9,001 of 58,193 characters of workflow records.
