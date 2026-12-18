# Antigravity CLI External Models (NVIDIA NIM, SandBase, OpenRouter, ...)

Run **external OpenAI-compatible models** (NVIDIA NIM, SandBase, OpenRouter, Ollama, llama.cpp, etc.) inside the **Antigravity CLI** (`agy`) — fully official, no `app.asar` patching, no hacks.

The CLI speaks Google's Gemini protocol by default. This project is a tiny **local proxy** that translates the Gemini requests sent by `agy` into OpenAI-style `POST /chat/completions` calls against any provider, and translates the streamed responses back. The proxy listens on `127.0.0.1` only.

> **Works perfectly with tool calling** (`read_file`, `run_command`, `write_file`, `list_dir`, subagents, etc.) — validated end-to-end with Nemotron 3.5 Super VL, Qwen4 35B (NVIDIA NIM) and DeepSeek V4 Flash (SandBase).

---

## Why the terminal version?

| | Antigravity App (GUI) | Antigravity CLI (`agy`) |
|---|---|---|
| Custom models | Requires patching `app.asar` (unofficial hack) | **Official** `customModelsConfig` setting |
| Tool calling | Often broke / looped with external models | **Works reliably** (see below) |
| Updates | Re-patch needed after every app update | Never breaks |
| Setup | Complex, fragile | A `.bat` launcher — double-click and go |

The App version of this repo now lives in [`legacy/`](legacy) for reference. **The recommended approach is the CLI.**

---

## How it works

```
┌──────────────────────────────┐
│ agy CLI (terminal)           │
│  /model -> external models   │
└──────────────┬───────────────┘
               │ Gemini protocol (REST)
┌──────────────▼───────────────┐
│ agy-nvidia-proxy.js (Node)   │
│  127.0.0.1:34568             │
│  Gemini req -> OpenAI /chat  │
│  OpenAI SSE -> Gemini SSE    │
└──────────────┬───────────────┘
               │ Authorization: Bearer <key>
┌──────────────▼───────────────┐
│ NVIDIA NIM / SandBase / ...  │
│  (OpenAI-compatible)         │
└──────────────────────────────┘
```

### 1. Official CLI custom models

`agy` supports adding models through `settings.json` when you set:

- `"modelProvider": "gemini"` — routes model requests directly to a Gemini-compatible endpoint using `GEMINI_API_KEY`
- `GOOGLE_GEMINI_BASE_URL` — points the CLI at your **custom endpoint** (our local proxy)
- `customModelsConfig.customModels` — registers external models, each as `gemini-api://<provider>/<model-id>`

When you pick one of those models with `/model`, the CLI sends a Gemini `streamGenerateContent` request to `http://127.0.0.1:34568/v1beta/models/<id>:streamGenerateContent`, which the proxy translates to OpenAI.

### 2. Protocol translation

The proxy (`agy/agy-nvidia-proxy.js`):

- `systemInstruction` → OpenAI `system` message
- `contents` → `user` / `assistant` / `tool` messages
- `parts[].functionCall` → `assistant.tool_calls` (with synthetic ids)
- `parts[].functionResponse` → `role: "tool"` messages — **including responses the CLI sends inside `role: "model"` parts** (this is the critical fix that stopped the infinite tool-calling loop)
- `tools[].functionDeclarations[]` (including the modern `parametersJsonSchema` format with `Path`/PascalCase keys) → OpenAI `tools`
- OpenAI SSE stream → Gemini SSE chunks (`parts`, `thought: true`, `functionCall`, `finishReason`, `usageMetadata`)

Tool schemas are normalized to the subset most providers accept (`type`, `description`, `properties`, `items`, `required`, `enum`, `title`) to avoid `Invalid structured-output constraint` errors.

---

## Installation

Requirements: **Windows**, **Node.js 18+**, the **Antigravity CLI** (`agy`), and an API key for an OpenAI-compatible provider.

> The proxy reads NVIDIA's API key from `~/.local/share/opencode/auth.json` (`nvidia` entry) or the `NVIDIA_API_KEY` environment variable. You can also set a literal `apiKey` in the proxy.

### 1. Get the files

Clone the repo (or copy the `agy/` folder):

```powershell
git clone https://github.com/artheusxt55-crypto/antigravity-external-models.git
cd antigravity-external-models
```

### 2. Configure your models

Edit `agy/agy-external-settings.json` to match your provider keys and models. The included config registers:

| Label | Provider | Model |
|---|---|---|
| Nemotron Super VL (NVIDIA) | NVIDIA NIM | `nvidia/nemotron-3.5-super-vl-120b-a12b` |
| Nemotron 3 Ultra (NVIDIA) | NVIDIA NIM | `nvidia/nemotron-3-ultra-550b-a55b` (tools disabled — NIM does not handle tool calling well on this one) |
| Qwen4 35B (NVIDIA) | NVIDIA NIM | `qwen/qwen4-35b-a3b` |
| DeepSeek V4 Flash (SandBase) | SandBase | `deepseek/deepseek-v4-flash` |

Each entry:

```json
"nemotron-super-vl": {
  "modelName": "gemini-api://nvidia/nemotron-3.5-super-vl-120b-a12b",
  "label": "Nemotron Super VL (NVIDIA)",
  "maxTokens": 262144,
  "toolFormatterType": "TOOL_FORMATTER_TYPE_NONE",
  "modelFeatures": {
    "supportsImages": true,
    "supportsToolCalls": true,
    "supportsThinking": true
  }
}
```

> `TOOL_FORMATTER_TYPE_NONE` is important: it makes the CLI use the model API's **native tool calling**, which the proxy translates cleanly (instead of the XML formatter that would conflict with external models).

### 3. Point the proxy at your provider

Open `agy/agy-nvidia-proxy.js` and set the upstream if needed:

```js
const NVIDIA_BASE = process.env.AGY_NVIDIA_BASE || 'https://integrate.api.nvidia.com/v1';
const DEFAULT_MODEL = process.env.AGY_NVIDIA_MODEL || 'nvidia/nemotron-3.5-super-vl-120b-a12b';
```

To use SandBase or another provider, either change these defaults or run the proxy with env vars:

```powershell
$env:AGY_NVIDIA_BASE = "https://api.sandbase.ai/v1"
$env:AGY_NVIDIA_MODEL = "deepseek/deepseek-v4-flash"
```

### 4. Run it

Double-click **`agy/AGY_NVIDIA.bat`** — or from a terminal:

```powershell
& C:\path\to\antigravity-external-models\agy\AGY_NVIDIA.bat
```

The launcher:

1. Starts the proxy on `127.0.0.1:34568` (if not already running)
2. Sets `GEMINI_API_KEY`, `GOOGLE_GEMINI_BASE_URL`, and applies `agy-external-settings.json`
3. Opens `agy` with the external models registered

### 5. Pick a model

Inside the CLI, type `/model` and choose e.g. **Nemotron Super VL (NVIDIA)**.

Or launch straight into a model:

```powershell
& .\agy\AGY_NVIDIA.bat --model "Nemotron Super VL (NVIDIA)"
& .\agy\AGY_NVIDIA.bat --model "Qwen4 35B (NVIDIA)"
```

---

## Adding a provider / model

1. Add a `customModels` entry in `agy-external-settings.json` with the label you want to show.
2. Make sure the proxy's `NVIDIA_BASE` (or `AGY_NVIDIA_BASE`) points at your provider's `/v1`.
3. The `modelName` should be `gemini-api://<provider>/<model-id>` — the CLI uses everything after the base URL as the model id.
4. Restart the launcher.

Examples of other providers (set `AGY_NVIDIA_BASE` accordingly):

- OpenRouter: `https://openrouter.ai/api/v1`
- Ollama (local): `http://127.0.0.1:11434/v1`
- llama.cpp: `http://127.0.0.1:8080/v1`

---

## Troubleshooting

| Symptom | Cause / Fix |
|---|---|
| `model X is not recognized as a known model or custom model in settings` | You ran `agy` without the settings file. Use the launcher or pass `--settings agy-external-settings.json`. |
| Requests hang in a tool-calling loop | Old proxy without the `role: "model"` functionResponse fix. Use the current `agy/agy-nvidia-proxy.js`. |
| `not found: /v1beta/models/...` | `GOOGLE_GEMINI_BASE_URL` not set, or the proxy isn't running. Check `http://127.0.0.1:34568/_health`. |
| Tool denied in headless mode | `agy -p` cannot prompt for permissions. Add allow-rules or run with `--dangerously-skip-permissions` (interactive `/model` sessions don't need it). |
| `missing API key` | The proxy couldn't find the `nvidia` key in `~/.local/share/opencode/auth.json` or `NVIDIA_API_KEY`. |
| Quota exhausted on official models | That's the whole point: external models bypass your Google Antigravity quota. |

---

## Limitations

- The proxy translates text, tool calls, and image input (`image_url`); Gemini-only features (grounding/search, code execution, video/audio) are not translated.
- Advanced JSON-Schema constraints (`anyOf`, `minItems`, `additionalProperties`, etc.) are dropped in `normalizeSchema`.
- The proxy listens on localhost only and has no authentication — don't expose port `34568` on your network.
- Nemotron 3 Ultra on NVIDIA NIM has tool calling disabled (`supportsToolCalls: false`); it responds best as a pure text/reasoning model.

---

## The old GUI approach (legacy)

The previous method — patching the Antigravity App's `app.asar` to redirect its `language_server` through a bridge — is preserved in [`legacy/`](legacy) (original `README`, `bridge/`, `scripts/`). It still works for the desktop app but:

- must be re-applied after every Antigravity update
- had unreliable tool calling with external models

**Prefer the CLI method above.**
