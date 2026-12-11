# Technical solution: Model macro in Suite templates

## Problem statement

Suite needs to retain or omit Pi's model section according to its template and avoid stale identity in original Pi prompts. See [problem](problem.md) and [requirements](prd.md).

## Proposed solution

- FRQ.01: Recognize the model macro after selecting the role and workflow parts of the template. The bundled template requests the section. Suite records omission alongside its rendered template when the selected parts lack the macro; this control never reaches the provider. No configuration key is added.
- FRQ.02: Present Pi's own model section separately from the rendered Suite text, like the discovery sections. When a Suite contributor first reads an original Pi prompt, read that prompt without the model section and leave Pi's options unchanged after the read. The separate section follows model switches even when the template is not rebuilt, and prompt-budget estimates use the same presentation.
- FRQ.03: Pin the repository's Pi development packages and the package's Pi peer dependencies to 1.9.1 and regenerate the lockfiles.

Expanding the macro into the template text would fix the section's position, but would also freeze the model identity at render time or require replacing the Suite text on each switch. Keeping Pi's own section allows changes to that section without rewriting the template. The macro selects presence, not position.

## Performance and resource considerations

The prompt gets one short section when enabled. A model change does not cause Suite to regenerate the rendered template.

## Rollout and data migration

Update Pi to 1.9.1 before installing this Suite version. Existing Suite templates without the macro continue to omit model identity. No configuration or session data migration is required.

## Security considerations

The section reuses the model name, ID, and provider from Pi. It adds no credentials or user data.

## Overengineering and overspecification considerations

Reuse Pi's rendering and section updates. The prompt composition records only the template's opt-out; the change adds no second configuration mechanism or model cache.

## Open questions

None.

## References

- [Pi 1.9.1 release notes](https://pi.dev/changelog/releases/1.9.1)
- [Pi model section change](https://github.com/earendil-works/pi/pull/12969)
