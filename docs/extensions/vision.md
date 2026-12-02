# vision

## Purpose

`vision` adds the `describe_image` tool. It lets a text-only primary model delegate analysis of one image to a configured vision model and receive a text answer.

The tool is visible only when all of the following hold: `enabled` is `true`, `model.id` is configured, and the active model is text-only (its `input` does not include `image`). When the extension is enabled but unconfigured, or when the config file is malformed, a warning is shown at session start and the tool stays hidden.

The tool accepts required `image_path` and `prompt` strings. Relative image paths resolve from the working directory. Home-prefixed image paths accept `~`, `$HOME`, or `${HOME}`, either alone or followed by `/...`. Other environment variables are not expanded. `prompt` is limited to 2048 characters. Global errors (`not_configured`, `model_not_found`, `auth_error`) abort the call. Image loading and vision-model errors return `[error: code — message]` as the text result.

The loader keeps image bytes and their MIME type together after compression. When Pi converts a PNG to JPEG, `vision` sends the JPEG bytes with `image/jpeg`. If Pi leaves the PNG unchanged or compression is disabled, the loader retains the original bytes and `image/png`.

## Configuration file

Default path:

```text
~/.pi/agent/agent-suite/vision/config.json
```

If the config file is missing, defaults are used: `enabled` is `false` and `model` is not set, so the tool stays hidden and no warning is shown.

## Full configuration example

```json
{
  "enabled": true,
  "model": {
    "id": "vision-default",
    "thinking": "high"
  },
  "compression": {
    "enabled": true,
    "jpegQuality": 85,
    "maxBytes": 4718592
  },
  "retry": {
    "enabled": true,
    "maxRetries": 3,
    "baseDelayMs": 2000
  }
}
```

## Configuration parameters

| Parameter | Required | Type or shape | Default | Meaning |
| --- | --- | --- | --- | --- |
| `enabled` | No | Boolean | `false` | Enables or disables the tool. |
| `model` | No | Object with optional `id` and `thinking` fields | Not set | Groups vision-model selection options. `model.id` must be set when the extension is enabled. |
| `model.id` | Required when enabled | Non-empty string | Not set | Selects the vision model. Accepts either `provider/model` or an alias from `model-aliases/config.json`. |
| `model.thinking` | No | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` | Alias default thinking, or provider default | Selects the thinking level. Explicit `model.thinking` overrides the alias default. If the selected model does not expose the requested level, the nearest available level is used. |
| `compression` | No | Object with optional `enabled`, `jpegQuality`, and `maxBytes` fields | Compression defaults | Controls image resizing. |
| `compression.enabled` | No | Boolean | `true` | Enables image compression before sending. |
| `compression.jpegQuality` | No | Integer from `1` to `100` | `85` | JPEG re-encode quality. |
| `compression.maxBytes` | No | Positive integer | `4718592` | Maximum base64 payload size in bytes. |
| `retry` | No | Object with optional `enabled`, `maxRetries`, and `baseDelayMs` fields | Retry defaults | Retry settings. |
| `retry.enabled` | No | Boolean | `true` | Enables retries. |
| `retry.maxRetries` | No | Non-negative integer | `3` | Maximum number of retry attempts. |
| `retry.baseDelayMs` | No | Non-negative integer | `2000` | Base retry delay in milliseconds. |

## Tool parameters

`describe_image` accepts a closed parameter object:

| Name | Required | Type or shape | Meaning |
| --- | --- | --- | --- |
| `image_path` | Yes | String | Path to the image file (relative to the working directory or home-prefixed). |
| `prompt` | Yes | String (max `2048` characters) | Question or instruction for analyzing the image. |
| `background` | No | Boolean | When `true`, runs the image analysis immediately in the background and returns a task handle. |
| `wait_seconds` | No | Non-negative finite number | Overrides the foreground wait threshold from `background-tools` before moving to the background (`0` starts immediately in the background). |

## Background execution

In interactive root TUI sessions, `describe_image` integrates with [background-tools](background-tools.md):

- While executing in the foreground, it emits an initial `"Analyzing image..."` update.
- It transitions to the background on `background: true`, `wait_seconds: 0`, expiration of the configured wait threshold (`waitTimeoutSeconds` or `tools.describe_image.waitTimeoutSeconds`), or `Ctrl+B`.
- When backgrounded, image loading or vision-model errors (`isError: true`) settle as `failed` callbacks, while caller/task aborts settle as `aborted`.
- In child, RPC, print, and JSON sessions, `describe_image` runs synchronously without background hints.
