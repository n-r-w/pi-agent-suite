# RPC background bash terms

- RPC run: the work accepted for one Pi prompt up to its terminal `agent_settled`, including internal continuations.
- Model turn: one model response and its tool executions.
- Low-level run: the sequence of model turns between Pi's `agent_start` and `agent_end`.
- Managed command: a model bash tool call explicitly launched with `background: true` in an active RPC run.
- Independent process: a process intentionally launched outside the managed shell lifetime.
