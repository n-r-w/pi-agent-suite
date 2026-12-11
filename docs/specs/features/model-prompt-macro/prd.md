# Requirements: Model macro in Suite templates

## Definitions

See [terms](terms.md).

## Context and problem

See [the problem statement](problem.md).

## Goal

Support Pi 1.9.1 and let each Suite template determine whether its requests include Pi's model section.

## Affected scenarios

The main agent and subagents use the bundled template or a user template. Some sessions use a custom Pi prompt with additional Suite contributions instead of a Suite template.

## Scope and non-scope

The change covers the supported Pi version, the model macro, and outgoing system prompts. It does not change model selection, user configuration keys, or the user's own templates.

## Requirements

### Functional requirements

- [x] FRQ.01: While Suite uses a Markdown template, requests shall include Pi's model section only if the selected template uses the model macro. The bundled template shall use the macro.
  - Origin: PRB.01.
  - Goal: Let users opt out by removing the macro or using a template without it.
  - Feasibility: Confirmed. Suite already selects a template and processes its macros before sending the prompt.
- [x] FRQ.02: When a request includes the model section, it shall describe the model that receives that request. When Suite adds contributions to an original Pi prompt, it shall preserve the model section without embedding a stale copy in the contributions.
  - Origin: PRB.01 and PRB.02.
  - Goal: Keep the identity accurate through model switches.
  - Feasibility: Confirmed. Pi supplies the section for the current request and records its changes independently.
- [x] FRQ.03: The repository and the published package shall target Pi 1.9.1.
  - Origin: PRB.01 and PRB.02.
  - Goal: Run the Suite against the Pi release that supplies the section.
  - Feasibility: Confirmed. All four pinned Pi packages are available at version 1.9.1.

## Justification of requirements

| What does not work now | Requirements that fix it |
| --- | --- |
| PRB.01: Suite template requests lose Pi's model section unconditionally. | FRQ.01, FRQ.02, FRQ.03 |
| PRB.02: A custom Pi prompt augmented by Suite can contain the previous model's identity. | FRQ.02, FRQ.03 |

Sufficiency: each problem part has a requirement that fixes it. Necessity: FRQ.01 gives the template control, FRQ.02 keeps identity current, and FRQ.03 supplies the Pi behavior that both require.

## Critical scenarios

- SCN.01: A main agent and a subagent use the bundled template.
  - Requirements: FRQ.01 (bundled), FRQ.02 (template with section), FRQ.03.
  - Level: external.
  - Area: Pi CLI, Suite, provider request.
  - Flow: Each agent starts with the bundled template, switches models, and sends a request. Each request carries the section for its selected model.
- SCN.02: A user removes the macro from their own template.
  - Requirements: FRQ.01 (omit).
  - Level: external.
  - Area: Suite template, provider request.
  - Flow: The user runs an agent with a template that omits the macro. The outgoing prompt has no model section.
- SCN.03: Suite augments a custom Pi prompt.
  - Requirements: FRQ.02 (original Pi prompt).
  - Level: external.
  - Area: Pi CLI, Suite contributors, provider request.
  - Flow: An agent starts with a custom Pi prompt and project rules, then changes model before the request. The outgoing prompt retains the separate current model section and does not copy an old identity into the Suite contributions.

## Open questions

None.
