# Requirements: Pi 1.9.0 migration

See [the problem](problem.md) and [terms](terms.md).

- FRQ-01: Pin all four host-provided Pi packages to 1.9.0 in development and peer dependencies, with matching lockfiles.
- FRQ-02: When the Suite template is active, retain Pi's `codemode` and `mcp_servers` sections while excluding unrelated native sections replaced by the template.
- FRQ-03: Preserve each discovery section's historical updates and removals, and restore native sections when the package section is removed.
- FRQ-04: Use the provider-visible presented prompt for custom-compaction request-budget estimates.
- NRQ-01: Pass repository validation and inspect real Pi 1.9.0 main and child runtime prompt and tool data with isolated state.

Tests verify section projection and state transitions with synthetic values. They do not assert prompt prose.
