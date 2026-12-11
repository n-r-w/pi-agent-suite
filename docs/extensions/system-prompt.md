# system-prompt

## Purpose

When Pi has no custom prompt, `system-prompt` replaces Pi's base system prompt with a Markdown template. The template can include runtime values such as the current date, working directory, tool guidelines, deferred-toolset triggers, and loaded project context. Tool names, descriptions, and parameter schemas reach the model through the provider tool payload instead of the template.

If Pi supplies a nonempty custom prompt, the extension preserves the prompt that Pi builds. This applies with both the bundled template and configured custom templates. Custom-prompt sources are CLI `--system-prompt` text or files, a trusted project's `.pi/SYSTEM.md`, and the Pi agent directory's `SYSTEM.md`. The extension also preserves council participant custom prompts. An empty custom-prompt string permits template rendering.

Before preserving a custom prompt, the ready-template handler still reconciles active tools. Runtime composition still appends the selected-agent prompt and eligible tool prompt contributions. Tool availability and these contributions remain subject to runtime policy.

## Prompt history and tool activation

The package records its completed rendering in a native pi prompt section. The shared composition boundary presents that rendering without its storage wrapper and excludes automatic native sections already replaced by the template. It retains Pi's `codemode` and `mcp_servers` discovery sections, including later updates and removals, so agents can find available tool namespaces. With a Suite template, the outgoing prompt retains Pi's `model` section only when the selected template contains `{{model}}`. If Suite instead adds contributions to an original Pi prompt, it keeps Pi's own `model` section separate from those contributions. A template that omits `{{skills}}`, for example, keeps the automatic skills block out of the outgoing prompt. Pi retains loaded-skill metadata for other extensions.

The template catalog retains each eligible toolset after activation. When the agent activates the last eligible inactive group, the runtime removes `activate_toolset` from the active tools while retaining the catalog. Pi adds the activated tools' declarations at their recorded conversation positions, and the model calls those tools directly by name.

On OpenAI models with conversation-local tool support, including `openai/gpt-6.1-sol` and `openai-codex/gpt-6.1-sol`, activation and restored tool ordering preserve earlier serialized request items and leading fields. Pi records later prompt changes in history. Other providers and models retain tool functionality but may rebuild the request prefix. After compaction, pi establishes a new cacheable context. Provider cache expiration and cache-billing behavior remain outside this guarantee.

Custom compaction and skill restoration use the same effective prompt, including retained native sections, for request-budget estimates. Skill restoration also retains current tool declarations in its estimate.

## Configuration

Default config file: `~/.pi/agent/agent-suite/system-prompt/config.json`.

Full config example:

```json
{
  "enabled": true,
  "templateFile": "/absolute/path/to/system.md"
}
```

Parameters:

| Name | Type or shape | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `enabled` | Boolean | No | `true` | Enables this extension. Set to `false` to keep pi's original system prompt. |
| `templateFile` | Absolute or home-prefixed file path string | No | Bundled system prompt template | Markdown template file used as the system prompt. Plain relative paths are rejected. |

Home-prefixed paths accept `~`, `$HOME`, or `${HOME}`, either alone or followed by `/...`. Other environment variables are not expanded.

Only these parameters are accepted.

If the config file is missing, the extension uses the bundled system prompt template. If the config file is invalid or the template file cannot be read, pi keeps its original system prompt.

## Template variables

Use variables in the template as `{{variableName}}`. Whitespace inside braces is allowed, such as `{{ date }}`.

Supported variables:

| Variable | Inserts |
| --- | --- |
| `{{date}}` | Local date in `YYYY-MM-DD` format. |
| `{{cwd}}` | Current working directory with `/` path separators. |
| `{{toolsets}}` | Eligible deferred toolsets as `<toolsets>` XML, one `<toolset name="…" description="…"/>` per entry. It is empty when none are eligible. Attribute values XML-escape `&`, `<`, `>`, `"`, and `'`. |
| `{{toolGuidelines}}` | Shared guidance for active, visible tools, followed by global guidance. The formatter renders each nonempty normalized contribution once as a bullet. |
| `{{model}}` | Pi's separate `model` section with the name, provider, and, when different from the name, ID of the model that receives the request. Pi updates the section when the model changes. The macro selects the section; its position does not move it. The bundled template includes it. Remove it from your own template to omit the section. |
| `{{appendSystemPrompt}}` | Text passed through pi append-system-prompt inputs. |
| `{{contextFiles}}` | Loaded context files inside `<project_specific_instructions>` XML-style blocks. |
| `{{skills}}` | Loaded skills as `<available_skills>` XML when the `read` tool is active, one `<skill>` with `<name>`, `<description>`, and `<location>` per entry. Skills with `disable-model-invocation` are omitted. It is empty when no skill remains. Values XML-escape `&`, `<`, `>`, `"`, and `'`. |

Unsupported variables are removed from the rendered prompt. `{{toolsets}}` is expanded only where the template contains it: a custom template that omits it receives no trigger catalog. Before values are built, active tools are reconciled; the catalog contains every loaded toolset with at least one tool allowed for the current agent, including activated toolsets. Registered tools activated by other extensions after startup remain available on later turns unless a current agent or toolset policy excludes them. Observed external deactivation is respected. Deactivation of a tool already hidden by policy cannot be observed through Pi's active-tool list; an explicit owner replacement can still retire that tool.

For `{{toolGuidelines}}`, the formatter reads each active tool's contributions from `options.toolGuidelines` in the order returned by `pi.getActiveTools()` after runtime policy reconciliation. It excludes names in `options.hiddenTools`, then appends global `options.promptGuidelines` independently of tool selection. It trims each contribution, removes empty results, and retains the first occurrence of each normalized value. Contributions from inactive or hidden tools are excluded even when Pi retains their metadata.

For example, if two active, visible tools contribute `" SHARED_MARKER "` and `"SHARED_MARKER"`, and the global guidelines contain `" GLOBAL_MARKER "`, `{{toolGuidelines}}` renders `- SHARED_MARKER` followed by `- GLOBAL_MARKER` on separate lines.

## Role sections

Use `{{#mainAgent}}...{{/mainAgent}}` for main-agent text and `{{#childAgent}}...{{/childAgent}}` for child-agent text. The extension includes text outside sections for both process kinds. It includes the matching role's sections and omits the other role's sections. Sections may repeat and appear inline. Whitespace inside the braces is allowed, as with variables.

The extension chooses the process kind for each agent run, before it renders the template. The process is a child agent in either of these cases:

- `PI_AGENT_SUITE_CHILD_AGENT_PROCESS` equals `1`. The extension reads the variable once when it loads, and both `run-subagent` and `convene-council` set this shared marker for their children.
- The process was started with `pi --subagent <id>`. `run-subagent` registers this flag and reports its value to the extension. A launched subagent has no Pi parent and no marker, so other extensions treat it as a root process, but it receives the child-agent sections.

In every other case, including an absent variable and an absent flag, the extension treats the process as a main agent. Custom prompts take precedence over role selection.

For example, the extension renders `C{{#mainAgent}}M{{/mainAgent}}{{#childAgent}}S{{/childAgent}}` as `CM` in a main process and `CS` in a child process.

If a line contains only one section marker and optional spaces or tabs, the extension removes the entire line, including its LF or CRLF line break. It also removes a final marker-only line without a line break. For example, `A\r\n {{#mainAgent}}\r\nM\r\n{{/mainAgent}}\r\nZ` renders as `A\r\nM\r\nZ` in a main process. The extension preserves inline surrounding text and the bytes of selected text.

The extension selects sections before substituting variables. Therefore, section markers in inserted runtime values remain literal text. For example, if `cwd` contains `/tmp/{{#childAgent}}x{{/childAgent}}`, the extension inserts that entire value for `{{cwd}}` in either process kind. Templates without section markers retain their variable-rendering behavior.

When loading the template, the extension validates all sections. If it finds an unmatched opening or closing marker, a mismatched closing marker, a nested section, or an unknown section kind, it rejects the template. A workflow section inside a role section is the only allowed nesting. For example, `{{#mainAgent}}M{{/childAgent}}`, `{{#workflowAgent}}{{#mainAgent}}M{{/mainAgent}}{{/workflowAgent}}`, and `{{#mainAgent}}{{#workflowAgent}}X{{/mainAgent}}{{/workflowAgent}}` are invalid. The extension uses its startup warning path to report the issue and retains Pi's original prompt. For ordinary unsupported variables, it uses the warning path and removes those variables during rendering.

## Workflow sections

Use `{{#workflowAgent}}...{{/workflowAgent}}` for text that only an agent that can start workflows receives, such as rules that name workflows. The extension includes this text when `workflow_activate` is among the active tools after it reconciles them for the agent run. The [workflow](workflow.md) extension offers `workflow_activate` when the workflow policy of the agent allows at least one catalog workflow. An agent with `workflows: []` therefore receives no workflow-section text in a new session and after `/agent` selects it in a running session.

A workflow section may stand outside role sections or inside one role section. Inside a role section, the text requires both conditions: the matching process kind and the active `workflow_activate`. Workflow sections follow the same rules as role sections for repetition, inline use, marker-only lines, and selection before variable substitution.

For example, the extension renders `C{{#workflowAgent}}W{{/workflowAgent}}{{#mainAgent}}M{{#workflowAgent}}X{{/workflowAgent}}{{/mainAgent}}` as follows:

| Agent | Rendered text |
| --- | --- |
| Main agent with `workflow_activate` | `CWMX` |
| Main agent without `workflow_activate` | `CM` |
| Child agent with `workflow_activate` | `CW` |
| Child agent without `workflow_activate` | `C` |

A session restored with an active workflow under an agent with `workflows: []` keeps `workflow_transition` and `workflow_exit` without `workflow_activate`, so it receives no workflow-section text.

## Bundled rule groups

For sessions without a custom prompt, both process kinds receive the system, safety, execution-limit, skill, toolset, and tool-guideline blocks, plus append-system-prompt text and project context. The execution-limit block forbids the agent to count remaining tokens and to base a decision on a number of tokens.

Main agents also receive the role block and the conversation rules. The role block asks the agent to bring its own analysis, view, and recommendation to the user. The conversation rules are goal guard, scope control, formatting, and user communication. The agent asks a question by the question template only when the discussion of its subject is finished and the next step needs a fixed choice, and asks other questions as plain sentences. Scope-control rule 3 requires a separate finding for every defect outside the task found by the main agent or another agent. This includes pre-existing defects and defects without an effect on the task.

The main agent reports each finding in the first message ending its turn. Each finding describes the initiating action, actual and expected behavior, file, triggering condition, proposed fix, and each unchecked fact. The main agent takes facts from the named code. Reproduction, fix design, and modification require user approval.

The extension omits the role block, scope control, and the conversation rules from child-agent prompts.

## Template example

```md
You are an expert coding assistant.

{{#mainAgent}}
Work with the user to clarify their goal and complete the agreed task.
{{/mainAgent}}

{{#childAgent}}
Complete the assigned task and report the result to the caller.
{{/childAgent}}

Available toolsets:
{{toolsets}}

Tool guidelines:
{{toolGuidelines}}

Additional instructions:
{{appendSystemPrompt}}

Project context:
{{contextFiles}}

{{skills}}

Current date: {{date}}
Current working directory: {{cwd}}

{{model}}
```
