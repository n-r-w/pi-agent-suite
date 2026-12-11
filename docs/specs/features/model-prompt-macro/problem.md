# Problem: Model identity in Suite prompts

## Key definitions and abbreviations

See [terms](terms.md).

## Context

Pi 1.9.1 adds a model section to standard and custom Pi prompts. Pi updates the section when the model changes.

## Observed problem

- PRM.01: Suite users cannot reliably control whether requests carry model identity when moving to Pi 1.9.1.
  - PRB.01: When Suite renders a Markdown template, its prompt composition discards Pi's model section. A user who wants the section cannot request Pi's model updates through the template.
  - PRB.02: When Suite appends rules to a custom Pi prompt, it can copy the initial model identity into the combined text. If the model changes before the request, the model receives the previous model's identity.

## Affected audience

Users of the bundled template, users with their own Suite template, and users who add Suite contributions to a custom Pi prompt.

## Evidence

An isolated Pi 1.9.1 run with a fake provider reproduced both cases. The outgoing system messages lacked a model section in main and child template mode. With a custom Pi prompt, project rules, and a model switch before the request, the Suite section contained the initial model's identity.

## Impact

Users cannot rely on the prompt to reflect the request model or omit model text when they do not want it.

## Current state

The released Suite requires Pi 1.9.0. Its composition retains Pi's codemode and MCP discovery sections independently of Suite's template, but does not recognize Pi 1.9.1's model section.

## Desired state

Users keep or omit model identity through their usual template edits. When it is present, it reflects the request model rather than a previous model.

## Problem boundary

Suite templates and original Pi prompts that Suite augments. Model selection and provider reasoning settings are outside this work.

## Assumptions

No unverified assumptions.

## Open questions

None.
