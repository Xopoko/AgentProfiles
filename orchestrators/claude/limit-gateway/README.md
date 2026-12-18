# limit-gateway

A local gateway between Claude Code and the Anthropic API. When a Claude model hits its usage limit, the orchestrator keeps working on another Claude model, and optionally on a local model. Subagents can also run on a local model inside Claude Code itself, without a separate CLI.

Python 3 standard library only. It runs on macOS, Linux and Windows and needs no particular paths, tools or models. With no config file it forwards Claude requests as received. Only explicit local model names go to the local server. Process startup and GPU probing are opt-in.

## What it does

- Passes Claude requests through unchanged, including subscription sign-in.
- If you configure `claudeChain`, the gateway retries usage limits (429) with the next model in your list. It remembers the exhausted model until the reset time in the response, or for `exhaustedMinutes` (30) if the response has none.
- When every Claude model is out, it returns the 429 to Claude Code. With `localFallback: true` it sends the request to the local model instead.
- A request for model `local`, `qwen4` (`localAliases`) or `local/…` goes straight to the local model. The `subagents-on-codex` mod uses this to run subagents tagged `[model: local]`.

## Configuration

The gateway reads `config.json` next to `gateway.py`. To use another file, set `LIMIT_GATEWAY_CONFIG` to its path. `~` is expanded. All keys are optional:

| Key | Default | Meaning |
| --- | --- | --- |
| `listen` | `127.0.0.1:8796` | Address the gateway listens on. |
| `upstream` | `https://api.anthropic.com` | Anthropic API base URL. |
| `claudeChain` | `[]` | Models to try, in order, after the requested model runs out. |
| `exhaustedMinutes` | `30` | How long a model counts as exhausted when the response has no reset time. |
| `localFallback` | `false` | Send Claude requests to the local model once the whole chain is out. |
| `localAliases` | `["local", "qwen4"]` | Model names that go straight to the local model. |
| `log` | `~/.claude/limit-gateway/gateway.log` | Gateway log. Respects `CLAUDE_CONFIG_DIR`. |
| `orchestrationScheme` | `"auto"` | AgentProfiles integration, see below. |
| `local` | `{}` | Local model server, see below. |

### Local model (optional)

By default the gateway uses only a server that is already listening on `local.port` (8080). The server must speak the Anthropic Messages API, as llama.cpp's `llama-server` does, and may sit behind an SSH tunnel. If nothing answers on that port, local requests fail with 529 and the gateway starts nothing.

| `local` key | Default | Meaning |
| --- | --- | --- |
| `port` | `8080` | Port of the local server on 127.0.0.1. |
| `requiredAlias` | `null` | Exact model id the server must report in `/v1/models`. The gateway checks it before every request and returns an error if the server is down or serves another model. |
| `maxTokens` | `32768` | Upper limit on `max_tokens` sent to the local model. |
| `autoStart` | `false` | Start `llama-server` from `catalog` when nothing answers on `port`. |
| `server` | `llama-server` | Executable to start: a path or a name on `PATH`. |
| `catalog` | `[]` | Models to choose from, in order: `{"alias", "sizeGiB", "args": ["-m", "~/models/x.gguf"]}`. |
| `common` | `["-fa", "on", "--jinja"]` | Extra arguments for every catalog entry. |
| `ctx`, `parallel`, `startSeconds` | `131072`, `2`, `600` | Context size, parallel slots, start timeout. |
| `reserveMiB` | `{"busy": 8192, "idle": 1024}` | VRAM left free for other programs, passed to `--fit-target`. |
| `gpuHeavy` | `[]` | Process names (e.g. `UnrealEditor.exe`) that switch the reserve to `busy` while they run. |
| `ramGiB` | `null` | Free RAM to assume instead of measuring it. |
| `log` | `~/.claude/limit-gateway/llama-server.log` | llama-server output. |

With `autoStart`, the gateway measures free RAM and free VRAM before it starts a model. VRAM comes from `nvidia-smi` and counts as 0 if that tool is missing. It then starts the first catalog entry whose files exist and whose `sizeGiB` fits in RAM plus the VRAM left after the reserve. `llama-server --fit` decides which layers and MoE experts go on the GPU.

Example for an external server on a forwarded port, with no local fallback:

```json
{
  "claudeChain": ["claude-fable-5-2", "claude-opus-5-5"],
  "local": { "port": 8081, "requiredAlias": "qwen4-35b-a3b" }
}
```

Example that starts llama-server on demand and falls back to it:

```json
{
  "localFallback": true,
  "local": {
    "autoStart": true,
    "server": "~/llama.cpp/build/bin/llama-server",
    "gpuHeavy": ["UnrealEditor"],
    "catalog": [
      { "alias": "qwen4-35b-a3b", "sizeGiB": 44, "args": ["-m", "~/models/Qwen4-35B-A3B-IQ4_XS.gguf"] },
      { "alias": "small", "sizeGiB": 20, "args": ["-m", "~/models/small-Q4_K_M.gguf"] }
    ]
  }
}
```

### AgentProfiles scheme (optional)

Claude Code processes keep the base URL they started with, even after AgentProfiles is switched off or the lead moves to Codex. With `orchestrationScheme: "auto"` the gateway reads `$ORCHESTRATION_HOME/scheme.json` (default `~/.orchestration/scheme.json`). If that scheme is disabled, Codex is an active lead, or the Claude Code lead is switched off, the gateway forwards Claude requests unchanged and skips model switching. Explicit local requests still go to the local model. A missing scheme file changes nothing. Set the key to a file path to read another scheme, or to `null` to ignore schemes.

## Running

```sh
python3 gateway.py
```

On Windows, `start-gateway.ps1` starts it hidden unless it already answers on its port. It uses `pythonw`/`python` from `PATH` or the `py` launcher; pass `-Python <path>` to choose one.

Health: `GET http://127.0.0.1:8796/gateway/health` reports how many requests went to Anthropic, how many moved to another Claude model, how many went to the local model, and which models are exhausted. If a response stream breaks, the gateway logs `stream cut` and closes the connection so Claude Code retries at once.

To route Claude Code through the gateway, set `ANTHROPIC_BASE_URL=http://127.0.0.1:8796`, for example in the `env` block of `~/.claude/settings.json`. Terminal `claude` sessions use it. The Claude desktop app ignores it. While the variable is set, the gateway must stay up, or terminal sessions cannot reach the API. Start it at login with your OS service manager (launchd, systemd, a Windows Startup shortcut). To disconnect, remove the variable and restart the sessions.

For a built-in Claude Code subagent on the local model, set `agent: "claude-code"`, `model: "local"` and `models: ["local", "qwen4"]` on its scheme card. Then `[model: local]` and `[model: qwen4]` tags run the local model through Claude Code's tools.

## Tests

```sh
cd orchestrators/claude/limit-gateway && python3 -m unittest test_gateway
```
