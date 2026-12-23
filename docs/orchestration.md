# Routing and configuration reference

English · [Русский](orchestration.ru.md)

The desktop app, Claude Code plugin and Codex MCP server share a single file, `scheme.json`. It defines which primary agents can delegate, which workers can accept a task and which account each worker uses. This reference describes how the three components interpret that file. For setup instructions, see the [desktop guide](../app/README.md) or [CLI and MCP reference](../launcher/README.md).

[Scheme](#scheme-v2) · [Routing](#routing) · [Failures](#failure-semantics) · [Limits](#concurrency-limits) · [Usage](#usagejson) · [Reports](#reports) · [Core API](#core-api) · [MCP](#codex-mcp-server) · [Apply](#orchestrators-and-apply)

## Components

| Path | Role |
| --- | --- |
| `launcher/core/` | Shared Node ESM core with no build step. Reads, validates and writes the scheme, seeds it from existing settings, builds the agent and model catalog, reports state (usage, resets, services, running agents) and history, and applies orchestrator settings. Entry point `launcher/core/index.mjs`. |
| `launcher/mcp.mjs` | MCP server through which a Codex orchestrator launches subagents by the same scheme. |
| `orchestrators/claude/subagents-on-codex` | Claude Code plugin. Routes Agent calls, teammates and `agent()` by the scheme. Separate TypeScript implementation of the same contract. |
| `app/` | Electron and React desktop app. **Subagents** contains the queue and **Accounts** panel. **History** shows runs and statistics. The Electron main process calls the shared core. |

## Files and locking

The state directory defaults to `~/.orchestration`. Set `ORCHESTRATION_HOME` to override it.

| File | Writer | Content |
| --- | --- | --- |
| `scheme.json` | window | The scheme ([Scheme v2](#scheme-v2)) |
| `usage.json` | plugin, bridge | Exhaustion marks and reset attempts ([usage.json](#usagejson)) |
| `claude-usage.json` | plugin | Claude subscription usage when the plugin can see it |
| `reserve.json` | window | Last usage readings for the [personal reserve](#personal-reserve) |
| `model-agents.json` | plugin, bridge | Shared slots per cloud model ([Concurrency limits](#concurrency-limits)) |
| `local-agents.json` | plugin, bridge | Shared slots for local subagents |
| `reports/<id>.md` | bridge | Reports of Codex orchestrator agents ([Reports](#reports)) |
| `apply-pending.json` | window | After a failed apply, the scheme each orchestrator last applied from |
| `paused-claude.json`, `paused-*-defaults` | window | State saved by [global disable](#global-disable) |
| `benchmarks.json` | user, optional | Own measurements for smart selection, see the [Codex bridge guide](../launcher/README.md) |
| `feedback/<day>-<scope>.json` | Codex MCP server, optional | [Sampled replies and ratings](../launcher/README.md#subagent-feedback) for History, grouped by UTC day and parent thread |
| `start-local` (`start-local.exe` on Windows) | user, optional | Local model start script for `autoStartLocal` |
| `freehand/<id>/` | bridge | Per-session FreeHand directory |

The plugin still writes its own reports to `~/.claude/codex-subagents/reports`. History reads both report folders.

Every write goes to a temporary file followed by `rename`. `usage.json` changes under a lock. The lock file `usage.json.lock` is created exclusively. The core refreshes its mtime while writing, the plugin creates it once. A lock unchanged for 10 seconds counts as abandoned. Inside the lock the writer reads, modifies and writes. The window saves the scheme the same way under `scheme.json.lock`.

## Scheme v2

Complete sample, valid JSON. Identifiers and model names are placeholders.

```json
{
  "version": 2,
  "sources": [
    { "id": "openai-work", "kind": "subscription", "vendor": "openai", "name": "Work", "resets": true, "reservePercent": 10 },
    { "id": "anthropic", "kind": "subscription", "vendor": "anthropic", "name": "Claude" },
    { "id": "strata", "kind": "local", "vendor": "strata", "name": "Strata", "url": "http://127.0.0.1:8081" },
    { "id": "openrouter", "kind": "api", "vendor": "openrouter", "name": "OpenRouter", "keyEnv": "OPENROUTER_API_KEY", "off": true }
  ],
  "orchestrators": [
    { "id": "claude", "agent": "claude-code", "source": "anthropic",
      "models": [ { "model": "claude-opus-5-6" }, { "model": "claude-sonnet-5-5" } ] },
    { "id": "codex", "agent": "codex", "source": "openai-work",
      "models": [ { "model": "gpt-6.2-sol", "effort": "high" } ], "off": true }
  ],
  "subagents": {
    "enabled": true,
    "sandbox": "workspace-write",
    "localLimit": 2,
    "modelLimits": { "gpt-6.2-sol": 16 },
    "levels": [
      { "id": "l1", "executors": [
        { "id": "codex-work", "agent": "codex", "source": "openai-work", "model": "gpt-6.2-sol", "effort": "xhigh", "clean": true }
      ] },
      { "id": "l2", "executors": [
        { "id": "claude-writers", "agent": "claude-code", "source": "anthropic", "model": "claude-sonnet-5-5", "tasks": "writers" }
      ] },
      { "id": "l3", "executors": [
        { "id": "claude-local", "agent": "claude-code", "source": "strata", "model": "local", "tasks": "read-only" }
      ] }
    ]
  },
  "rules": {
    "guide": "General instructions for the orchestrator about subagents.",
    "models": [
      { "model": "gpt-6.1-terra", "effort": "medium", "when": "Read-only work such as search and summaries." },
      { "model": "gpt-6.2-sol", "effort": "high", "when": "Multi-file edits, debugging and review." }
    ]
  }
}
```

Required fields are `version` (exactly `2`) and, in each entry, `id`, `agent`, `source` and `model` where the entry type has them. Everything else is optional. Ids of sources, levels and executors must be unique. An executor must reference an existing source. Readers skip unknown keys and the window preserves them. Top-level keys are `version`, `disabled`, `sources`, `orchestrators`, `subagents` and `rules`.

Validation lives in `launcher/core/scheme.mjs` (`validateScheme`). Version handling is described under [`loadScheme`](#core-api).

## Sources

A source is where a model runs and whose usage it spends.

| Field | Values |
| --- | --- |
| `kind` | `subscription` (CLI login), `api` (key in the environment variable named by `keyEnv`, the key itself is never stored), `local` (server on this machine at `url`) |
| `vendor` | `openai`, `anthropic`, `google`, `github`, `strata`, `ollama`, `openrouter` and others |
| `name` | Display name |
| `home` | `CODEX_HOME` folder for OpenAI subscriptions. One source is one login. Must not contain `;` or line breaks. |
| `url` | Local server address |
| `keyEnv` | Name of the environment variable holding the API key |
| `resets` | `true` lets the plugin spend this account's reset credit, see below |
| `reservePercent` | Integer 0 to 100, see [personal reserve](#personal-reserve) |
| `off` | `true` disables the source. Executors on it are skipped. |

Agent and source compatibility. Both routers enforce it with reason `unsupported-source`, and the window does not offer invalid pairs.

- Codex runs only on a subscription. A Codex card on an `api` or `local` source is skipped.
- Claude Code runs on the Claude subscription (`vendor: anthropic`, `kind: subscription`). If the Claude Code orchestrator names an account, cards on another subscription are skipped. A local model runs through the limits gateway, which the plugin requires at `http://localhost[:port]` or `http://127.0.0.1[:port]` in `ANTHROPIC_BASE_URL`. Other sources, including an Anthropic API key, are skipped.

Automatic resets. With `resets: true` the plugin may spend this account's reset credit once every Codex account eligible for the task is exhausted. The bridge never spends reset credits. **The home Codex account is never reset automatically**, whatever the scheme says. Protected sources are the source whose folder is the current `CODEX_HOME` (even if renamed or missing from the list), sources with the legacy name or id `main`, and any other source signed in to the same account (matched by `chatgpt_account_id` in `auth.json`). An account that cannot be identified is also never reset. Validation rejects `resets: true` on a main source, and the window blocks the toggle for protected and unknown accounts.

AgentProfiles requests the shared five-hour and weekly limits directly from Claude Code with `get_usage`. The check works with the plugin disabled and starts no model turn. If the check fails, the window uses the plugin’s `claude-usage.json` with its original measurement time.

### Personal reserve

`reservePercent` keeps a share of the account for personal work. When the remaining usage is at or below the threshold, new tasks move on with reason `reserve-threshold`. Running tasks continue. Confirmed logins to the same account share the highest of their thresholds.

The window stores in `reserve.json` the check time, remaining usage per window, reset time and data for account matching. Readings stay valid for two minutes and expire when the window resets. With a positive reserve and no fresh reading the source is skipped with reason `reserve-unknown`. With a zero reserve an unknown remainder does not block a launch.

## Executors and levels

An executor is an agent (CLI) plus a source plus a default model. Levels group executors from top to bottom, and order inside a level also counts. Any executor may sit on any level.

The window shows executors as one card queue and writes one card per level, so queue position is priority. Cards of the same model stay adjacent. The window mirrors this order into `rules.selection.models` (by first appearance of each model) and sets `fallback` to the model of the first enabled card, so both routers follow the queue the user sees. A scheme with several executors on one level is shown in route order and split into one card per level on the first edit.

| Field | Meaning |
| --- | --- |
| `agent` | `codex`, `antigravity`, `copilot`, `freehand`, `claude-code`. `opencode` and `qwen` are recognised but unsupported and are skipped with reason `unsupported-agent`. |
| `model` | Default model when the task names none. `claude-code` on `strata` uses `local`. `config` leaves the choice to the CLI. |
| `effort` | One of `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`. Fitted to what the model supports. If the model name already carries a level (`gemini-4-neon-high`), the card effort does not change it, only a task effort can. |
| `models` | Models the executor accepts through a `[model: …]` tag. Absent means only its own `model`. Exceptions are `codex` without `model` (all account models), `claude-code` on `anthropic` (any Claude model) and `copilot` on a local source (models of its provider). |
| `tasks` | `all` (default), `writers` or `read-only` |
| `clean` | `codex` only. Clean profile without personal MCP servers and skills. |
| `bypassPermissions` | See [Access modes](#access-modes) |
| `off` | Keeps the card's place in the queue and removes it from routing |

A card on a `local` source (Strata, Ollama) runs only that source's models, and `claude-code` there runs only `local`. A model from `models` or from the request that the source cannot run is ignored for that card, and the card is skipped rather than started with it.

`subagents.enabled: false` turns routing off and subagents stay on the orchestrator's models.

Other `subagents` flags are `economy` (compact tool set and reports, see the [Codex bridge guide](../launcher/README.md)) and `workspaceWriters` (lets a Codex orchestrator in `workspace-write` start writers without approval, see the [desktop guide](../app/README.md)). Both default to off.

## Access modes

`subagents.sandbox` sets default subagent access to `workspace-write` (default), `full-access` or `read-only`.

`bypassPermissions: true` on an executor grants `full-access` to every writing model of that card while the global mode is `workspace-write`. It is off by default. `agent_read`, tasks with `read_only: true` and global `read-only` keep their restrictions. The MCP server grants full access only when Codex metadata reports `danger-full-access`. Task text and tool arguments never grant it. Tool auto-approval is configured separately. The rule is implemented in `effectiveSandbox` (`launcher/core/task-access.mjs`).

When a task moves to another card, that card's access applies. The current scheme is checked before every launch and resume. If the write mode changed, MCP asks for a new subagent and an already running process keeps going. In the Claude plugin the setting applies to external CLIs, while built-in Claude subagents keep the parent mode. OS restrictions and the CLIs' own policies still apply.

In `workspace-write` the Codex bridge starts Claude Code on macOS with Bash commands auto-approved inside the Claude sandbox. Leaving the sandbox to retry is forbidden, and the launch fails if the sandbox is unavailable. In read mode only Read, Glob and Grep remain.

`read_dirs` on readers accepts up to eight absolute directories. Root, home, its parent and system roots such as `/Applications` or `/usr` are rejected as too broad. Paths are never taken from task text.

## Concurrency limits

Constants are in `launcher/core/parallel.mjs`.

| Setting | Range | Default | Slot file |
| --- | --- | --- | --- |
| `subagents.modelLimits[<model>]` | 1 to 64 | 32 | `model-agents.json` |
| `subagents.localLimit` | 1 to 32 | 2 | `local-agents.json` |

Cloud models. The key is the model id, lower-cased, alias resolved and without the `[1m]` context suffix. It is shared across accounts and effort levels. Gemini variants with suffixes `-low`, `-medium`, `-high` and `-xhigh` share one limit. Codex and Claude Code count launches in the same file. An active subagent holds one slot. Queued messages to the same executor run sequentially. Finished sessions hold no slot. On resume or a switch to another model availability is checked again. Lowering a limit keeps running tasks and caps the next launches. MCP and the Claude Code prompt tell the primary agent the allowed parallelism, and `agent_models` returns current limits in `parallel_limits` after settings change in an open chat.

Local subagents. Orchestrators sharing one `ORCHESTRATION_HOME` take slots in `local-agents.json` under a lock. A slot is held during model start, generation and tool calls. It is renewed every 25 seconds and released 120 seconds after the last renewal if the process died. A refusal reports the limit and the current count. The primary agent retries after another task finishes.

`subagents.autoStartLocal` is off by default (legacy keys `autoStartQwen4` and `autoStartCyberfrost` are still read). It applies only to the default Strata source `http://127.0.0.1:8081`. When on and the model is not running, AgentProfiles takes a slot and then runs only the user-provided executable `<ORCHESTRATION_HOME>/start-local` (`start-local.exe` on Windows) without arguments. The core never picks scripts, tunnels or SSH. No file means no start. The script must tolerate concurrent calls and exit once the server is ready. A failed start returns the slot.

## Routing

The implementation is `planRoute`, `routeTask` and `routeNext` in `launcher/core/route.mjs`. A task arrives with a desired model (a `[model: …]` tag, a `model` parameter or nothing), an effort and a read-only flag.

### Level order without `rules.selection`

1. Executors form one list, level 1 top to bottom, then level 2 and so on. Disabled executors, executors on a disabled source and executors whose `tasks` does not fit the task drop out.
2. Named model. The first executor that offers it and whose source is not exhausted takes it and runs that model. If every such executor is exhausted, the task goes to the next eligible executor **after the first one that offered the model**, on that executor's default model.
3. No model. The first eligible executor runs its default model.
4. Usage runs out mid-task. The agent migrates to the next eligible executor. A turn that still completed with an answer counts as done even if a limit error occurred along the way.

Model aliases. `sonnet`, `opus`, `fable` and `haiku` resolve to `claude-<name>-<version>` from the catalog. `local` means the local model through the gateway, at `ANTHROPIC_BASE_URL` when it is local and `http://127.0.0.1:8796` otherwise. This address is used both for the availability probe and for starting Claude Code. `qwen4` is a Strata model.

With `rules.selection` set, candidates follow profile order instead, see [Profile selection](#profile-selection).

## Failure semantics

Per-card skip reasons appear in route previews, errors and report `Routing` events. The last three rows are final reasons of a failed route.

| Reason | Meaning |
| --- | --- |
| `executor-off` | Card is disabled |
| `source-off` | Source is disabled |
| `tasks-mismatch` | `tasks` excludes this task type |
| `unsupported-agent` | Agent is not supported (`opencode`, `qwen`) |
| `unsupported-source` | Agent cannot run on this source kind or account |
| `agent-missing` | CLI not found during selection or launch |
| `source-exhausted` | Account usage is marked exhausted |
| `model-exhausted` | This model (Claude) or quota group (Antigravity) is exhausted |
| `reserve-threshold` | Remaining usage is at or below `reservePercent` |
| `reserve-unknown` | Positive reserve with no fresh reading |
| `gateway-down` | Limits gateway for `local` does not respond |
| `source-unavailable` | Local server or service is unreachable |
| `no-eligible` | No eligible executor remains |
| `model-not-offered` | No available card offers the requested model |
| `exhausted` | Every card offering the model is exhausted |

A missing CLI does not stop the queue, the card is skipped and routing continues. On Windows the core runs an `.exe` directly or resolves the program or Node.js script behind an npm `.cmd` wrapper. An unknown wrapper yields `LaunchFailed`. Stop kills the process tree with `taskkill /T /F`.

When no executor remains, the error lists for every limited card its reset time. If the reset time is unknown, it gives the next check time in UTC instead.

## Orchestrators and apply

An orchestrator is the agent the user talks to. Several may exist and all dispatch to the same levels. The entry is found by `agent`, and with several entries of one agent the first enabled one wins.

- `claude` (`agent: claude-code`). `models` holds the main model and the fallback chain for limits. The first enabled model becomes `model` in `~/.claude/settings.json`, and the full enabled list becomes the plugin chain (formerly `CODEX_SUBAGENTS_CLAUDE_CHAIN`).
- `codex` (`agent: codex`). The first enabled compatible model and its effort become `model` and `model_reasoning_effort` in `config.toml` of the Codex orchestrator's account folder (default `~/.codex`). With `off: false` the same file gets a managed block that registers the `launcher/mcp.mjs` server. With `off: true` the block is removed and the user's model and effort stay. The core creates the active `CODEX_HOME` folder when enabling, other account folders must already exist. Codex has no model chain.

`applyOrchestrators` (`launcher/core/apply.mjs`) rewrites these files when the window saves the scheme. It touches only the listed keys and its own block between markers. A model the agent cannot run (Claude for Codex, GPT for Claude Code) never reaches its file. When Codex moves to another folder or leaves the scheme, the block is removed from the old `config.toml`. Effort removed from the first Codex model is also removed from the file. A hand-written `[mcp_servers.orchestration]` outside the markers is reported as an error and never duplicated. Claude and Codex are applied independently, so a failure in one does not affect the other. With `workspaceWriters` on, the block passes `--workspace-writers` to the server.

## Rules and selection

- `rules.guide`. Markdown instructions for the orchestrator on how to brief subagents and what to verify.
- `rules.models`. Entries `{ model, effort?, when? }` that say when to use which model and effort.

In level mode the primary agent receives the guide and the rules of available models. With profile selection on, profiles replace `rules.models` and the guide stays. Switching to level order moves `rules.selection` to `rules.savedSelection` so `rules.models` applies again. Re-enabling selection restores tags, priorities and notes.

### Profile selection

Fragment of `rules`, valid JSON.

```json
{
  "selection": {
    "mode": "lead",
    "useNotes": true,
    "fallback": "gpt-6.2-sol",
    "models": [
      { "model": "gpt-6.2-sol", "tags": ["code", "tests"], "strong": "Changes across several files" },
      { "model": "claude-opus-5-6", "tags": ["design"], "avoid": "Bulk log analysis" }
    ]
  }
}
```

| Mode | Behaviour |
| --- | --- |
| `lead` | The primary agent matches the task to tags and notes. Claude Code passes the choice through `[route-model: …]`, `[route-tags: …]` and `[route-reason: …]`. Codex picks from profiles in the `agent_read` or `agent_start` description and passes `matched_tags`, `selection_reason` and `alternative_models` in the launch call. |
| `smart` | The primary agent owns key decisions and integration. Codex accepts the default or recommends a model from compact tag profiles. Two local classifiers independently record predictions in History. The paired summary compares both with the original primary choice without changing the route. See the [Codex bridge guide](../launcher/README.md#smart-mode). |
| `local` | The already loaded Strata model receives up to 6000 characters of the task and the candidate list. Only a local address is allowed. On error or timeout selection continues from the fallback model. |
| `priority` | Profile order decides. |

Profile limits. Up to 32 free-form tags of up to 64 characters each, without line breaks, and two notes (`strong`, `avoid`) of up to 2000 characters each. `useNotes: false` keeps only tags. Model ids must be unique within `models`. Order in `models` is priority. `fallback` applies in automatic modes when nothing matches. A profile without an executor stays in the catalog and adds no launches.

- A profile under an alias (`opus`) is the profile of the model it resolves to (`claude-opus-5-6`) in both routers. If both exist, the first sets the position and tags and notes merge.
- For each model, configured executors are tried in level order. Disabled sources, unsuitable access, unavailable services and known exhausted limits are excluded. Other accounts of the same model are tried before moving to another model.
- An explicit request through `[model: …]` or `agent_start.model` keeps the model. In Codex a substitute can be allowed with `allow_model_fallback`. If no card offers the model, the plugin warns and selects as for an untagged task.

## Global disable

Top-level `disabled: true` stops routing regardless of `subagents.enabled` and the orchestrator toggles. The flag is absent by default. The window saves the change immediately and pauses background limit checks, and manual refresh stays available.

- Codex. The managed MCP block is removed from the config file. The `[agents]` section and built-in subagent settings stay. An active bridge refuses new launches and resumes but lets the current turn finish or be stopped.
- Claude Code. The `subagents-on-codex` plugin is disabled temporarily and the local `ANTHROPIC_BASE_URL` setting for the gateway on port 8796 is removed. The gateway stays up for old sessions and passes Claude requests through without changing the model. Local model requests stay local.
- Restore data. Names of disabled plugins and the gateway address go to `paused-claude.json`, orchestrator parameters to `paused-*-defaults`. Both are deleted after a successful re-enable. If the orchestrator choice is unchanged, the toggle keeps the model and reasoning level set in the CLI itself.

## usage.json

Sample, valid JSON.

```json
{
  "sources": {
    "openai-work": { "exhaustedUntil": 1797515176000, "lastResetAttempt": { "at": 1796910359755, "outcome": "reset" } }
  },
  "models": {
    "claude-opus-5-6": { "exhaustedUntil": 1797199046000, "estimated": true },
    "antigravity:gemini": { "exhaustedUntil": 1797199046000 }
  }
}
```

- Times are Unix milliseconds. Legacy bare numeric marks are still read.
- `estimated: true` marks an unknown reset time. The limit is checked again after 30 minutes. An exact mark clears `estimated` if its time is not earlier than the recorded one.
- `models` holds limits of individual Claude models and of the two independent Antigravity groups `antigravity:gemini` and `antigravity:claude-gpt`. The Claude key is the full lower-case id with aliases resolved and without `[1m]`. Keys with the suffix are still read. A Claude subscription limit marks only its model, so other models of the source remain usable. An earlier source-wide mark stays in force until its reset.
- On first run the plugin migrates `~/.claude/codex-subagents/accounts.json` and `claude-limits.json` here, mapping account names to source ids.
- A mark on any source of an account closes every source of that account (`accountSources`, meaning Codex sources with one login and subscriptions of one vendor) in both routers, including without profiles or reserve. The window shows them as exhausted.
- A Codex window whose reset has passed counts neither as used nor as a mark time. A Codex `exhaustedUntil` is lifted early when live limits show a reset, meaning every window is below 90% used and none ends at the marked time. The core reconciles on every `status()` call and before each bridge agent, the plugin every 10 minutes from the first time it sees the mark. Only a mark that was observed is lifted, so a newer mark written meanwhile by another process stays.

## Reports

Plugin report format. A heading `# <Agent> subagent <id>`, then `- Field: value` lines, then sections `## Task` and `## Answer`.

| Field | Content |
| --- | --- |
| `Executor`, `Source` | Executor and source ids |
| `Level` | Level number starting at 1 |
| `Orchestrator` | `claude` or `codex` |
| `Started`, `Finished`, `Updated` | ISO timestamps |
| `Read only` | Access of the run |
| `Routing` | Recommendation data (`selection`) and events (`events`) |

Old reports are read without reconstructing missing reasons. While running, the core and the plugin refresh `Updated` about once a minute. `status().running[].quietMs` gives milliseconds since that write. A run disappears from `running` after two hours of silence. After six hours History treats an unfinished run as `abandoned`.

A subagent answer whose first line starts with `BLOCKED:` (or a Russian equivalent) is recorded as blocked with the stated reason. Quoted errors elsewhere in the answer do not count.

## Core API

Exports of `launcher/core/index.mjs` used by the window.

- `loadScheme()` returns `{ scheme, source: 'file' | 'seed', problems, etag, readOnlyReason? }`. Without a file it returns the seed scheme with `etag: 'none'`. With `readOnlyReason` the seed scheme comes back for viewing only. Reasons are `unreadable` (broken JSON or not an object), `newer-version` (version above 2) and `unknown-version` (missing or unrecognised). `problems` holds strings or `{ message, line? }`. Empty and broken list entries are dropped and noted in `problems`.
- `saveScheme(scheme, etag, envOpts?, { force? })` returns `{ status, … }`.

  | Status | Meaning |
  | --- | --- |
  | 200 | Written and applied. Returns the written scheme and the etag of its text. An apply failure still returns 200 with `applyError`, and `apply-pending.json` keeps per agent (`byAgent`) the scheme it last applied from, so the next save compares against it. |
  | 400 | Validation failed, see `problems` |
  | 409 | The file changed. Returns the fresh scheme. |
  | 423 | File is view-only, see `readOnlyReason` |

  With `force: true` the existing file is first copied to `scheme.broken-YYYYMMDD-HHMM.json` next to it (`-1`, `-2` on collision) and the copy path is returned in `backup`. Saves are serialised under `scheme.json.lock` and the etag is checked again right before `rename`.
- `seedScheme()` builds the initial scheme from `CODEX_SUBAGENTS_*` (environment, `~/.claude/settings.json`, Windows registry), `~/.codex/config.toml` and the `Subagents` section of `~/.claude/CLAUDE.md` (rules). It contains the home Codex profile without auto-reset and the Claude source. Both orchestrators start disabled. Extra profiles come only from subfolders of an absolute path in `AGENTPROFILES_CODEX_HOMES` and are added disabled. A relative path is ignored. The Claude orchestrator is enabled only when `CODEX_SUBAGENTS_CLAUDE_CHAIN` is set. Fallback levels (`antigravity`, `copilot`, `local`, `claude`) appear only from an explicit `CODEX_SUBAGENTS_FALLBACK`, one level each in the given order. Without an explicit model an executor gets `model: "config"`.
- `catalog()` returns `{ agents, models, sources }`. Installed agents with path and version, models per agent and source, and discovered sources (`~/.codex`, `AGENTPROFILES_CODEX_HOMES` profiles, Strata and Ollama only if already listening). It never starts a server.
- `status()` returns state for the scheme and monitoring. Probes are cached for a minute and run in parallel, none waits longer than 15 seconds.

  Sample, valid JSON.

  ```json
  {
    "at": "2026-12-11T12:00:00Z",
    "sources": {
      "openai-work": { "ok": true, "plan": "Plus", "windows": [ { "name": "week", "usedPercent": 99, "resetsAt": "2026-12-17T14:46:00Z" } ], "resetCredits": 0, "exhaustedUntil": null },
      "strata": { "ok": true, "model": "qwen4-35b-a3b", "family": "qwen4", "exhaustedUntil": null }
    },
    "services": { "localStart": false, "gateway": { "up": false }, "strata": { "up": true } },
    "running": [ { "id": "a1b2", "orchestrator": "claude", "executor": "codex-work", "agent": "codex", "model": "gpt-6.2-sol", "task": "Sample task", "startedAt": "2026-12-11T11:58:00Z", "quietMs": 4000 } ]
  }
  ```

  Limit windows are `5h`, `week` and `month`. `sources[id].exhaustedUntil` is ISO 8601 or `null` for every source. With `exhaustedEstimated: true` it means the next check time. Protected sources come with `mainAccount: true`, OpenAI subscriptions with an unknown login with `accountUnknown: true`, and the window blocks auto-reset for both. `missingAgents` lists every supported agent whose program is not found. `services.claudeMod` is `{ installed, enabled, version? }`. `services.codexBridge.configured` tells whether the bridge is in the Codex orchestrator's `config.toml`. On incomplete data a source may carry `error` and `problem`.

  | `problem` | Meaning |
  | --- | --- |
  | `not-installed` | Program not installed |
  | `not-logged-in` | Login required |
  | `home-missing` | Account folder missing |
  | `key-missing` | API key missing |
  | `timeout` | Program did not answer in time |
  | `no-usage-yet` | Data appears after the first run |
  | `usage-not-reported` | Remaining usage not reported |
  | `stale` | Data is outdated |

- `previewRoutes(scheme, { status })` returns `{ at, writers, readOnly }`, the destination of the next writing task and the next reading task for the scheme on screen, saved or not. It launches, re-probes and spends nothing. A plan is `{ ok: true, executor, source, model, effort?, substituted, skipped, next }` or `{ ok: false, reason, error, skipped }`. `skipped` lists cards above the chosen one with reason and `resetsAt`, plus `estimated: true` for estimated marks. Windows the last state shows as exhausted count as limit marks, as a runner would set them before launch. Codex and Claude close the account, Antigravity closes the quota group, Copilot stays open because free models work without premium requests. `plan.next` shows who takes the same task after the chosen card's account (or Antigravity quota group) is exhausted, as `{ ok: true, executor, source, model }` or `{ ok: false, reason }`, with `takerResetsAt` as the latest known reset of its windows when known.
- `checkUpdates()` reports for `codex`, `claude-code`, `copilot` and `antigravity` `{ installed, available, via?: 'npm' | 'self', current?, latest?, note?, error? }`. npm installs compare with `npm view <package> version`, Copilot with `copilot version`, Antigravity updates itself and reports its last attempt. Cached for an hour.
- `updateAgent(id)` returns `{ ok, output?, error? }`. Runs `npm install -g <package>@latest` for npm installs and `<cli> update` otherwise, without windows, then clears catalog and update caches.
- `history({ days, offset = 0, limit = 100 })` returns a page of `recentRuns`, newest first, with `runsOffset` and `runsLimit` (1 to 500). `recentRuns[].events[].estimated: true` means `resetsAt` is the next check time. A run may carry `summary` (up to 600 characters of the final answer) and `error` (up to 400). `total` and statistics cover the whole period. They count agents per day, executor, agent and model, plus completed and failed runs, duration, migrations and limit resets. `activeIds` lists running runs of the period (without abandoned ones) so the window does not count them twice. Days follow the machine's local calendar. A run that never found an executor counts as `unassigned`. A reset counts on outcome `reset`, and in old reports also without an outcome.

## Codex MCP server

`launcher/mcp.mjs` serves the Codex orchestrator. Its managed block in `config.toml` is set and removed by the "Run subagents from Codex" toggle, under **Subagents → Accounts → Programs**. Child agents get `ORCHESTRATION_DEPTH=1`, and the server exposes no tools to them. The server description includes `rules.guide` and the model selection rules.

MCP omits `agent_read` and `read_only` only when every active card has full access. With a mix of permissions, the primary agent uses `agent_start` without `read_only` for full-access cards, including for searches and reviews. Other cards keep the usual read/write choice. The reader catalog and fallback routes exclude full-access cards in this mode. Disabled cards and sources do not count, while an active card dedicated to reading keeps both tools available. Each launch checks the actual caller and selected card again.

| Tool | Parameters | Purpose |
| --- | --- | --- |
| `agent_models` | `read_only?` | Refreshes the model list and `parallel_limits`. Optional for normal launches. |
| `agent_read` | `task, effort, cwd?, model?, id?, read_dirs?` | Read-only work. `id` continues a reader. |
| `agent_start` | `task, effort, apple_build?, name?, model?, profile?, read_only?, cwd?, allow_model_fallback?, alternative_models?, matched_tags?, selection_reason?` | Starts an agent in the background by the route and immediately reports who took it on which model |
| `agent_wait` | `ids?, mode?: all\|any, timeout_sec?` | Without IDs, waits for running agents and skips answers already delivered. |
| `agent_message` | `id, message, effort, apple_build?` | Continues the same agent |
| `agent_list` | `ids?, query?, status?, limit?, offset?, context?, full?` | Running agents and unread results. [Search history and restore context](../launcher/README.md#finding-a-subagent-and-restoring-context). |
| `agent_stop` | `id` | Cancels the agent and discards queued messages |

- Batches. `agent_read` and `agent_start` also accept `{ jobs, cwd?, wait_sec? }` with up to 64 jobs, each with its own task and effort. The default wait is 300 seconds and `wait_sec: 0` returns ids only. Mark readers in a mixed batch with `read_only: true`. A `checkpoint` of up to 480 characters records shared team decisions.
- Economy mode (`subagents.economy`). Adds `parts` (1 to 64 suffixes to one shared task), `extended` (full Claude tool set), `wait_sec` up to 3000 and `full` on `agent_wait`. Long answers are shortened with `truncated`.
- Queued messages. Messages queued before a failed turn run first on resume, in send order. Each queued message keeps its own effort, applied at the start of its turn. The agent's answer is the answer of the last turn, even if empty.
- Writers. With `workspaceWriters` a Codex orchestrator in `workspace-write` may start writers whose `cwd` lies inside the current workspace. In `read-only` use `agent_read`.

Examples, reasoning-level guidance and team continuation rules are in the [Codex bridge guide](../launcher/README.md).

## FreeHand on macOS

Select the FreeHand executor with the Strata source at `http://127.0.0.1:8081`. FreeHand CLI must be installed. The catalog takes the local model id from `~/.freehand/config.json` for `openai-chat` at this address with path `/v1`. Before each call the executor checks the id against `/health`. Qwen 4 has id `qwen4-35b-a3b` through FreeHand and `local` through Claude Code, so smart mode keeps separate statistics while both routes share one local limit. FreeHand needs no Claude gateway.

Each FreeHand session gets its own directory `~/.orchestration/freehand/<id>`. In `read-only` and `workspace-write` it runs through `sandbox-exec`. Read mode lets commands read the project and explicitly added directories. `workspace-write` confines changes to the working folder. Network access is denied except outbound connections to `localhost:8081` in both modes. In `full-access` FreeHand runs directly with the same session directory. Qwen 4 gets `--effort low` by default, and a continued session may change it. Metrics count the counter increase per call.

For autonomous macOS tests in `workspace-write` pass `apple_build: true`. For the run FreeHand gets a separate DerivedData and access to build tool temporary files. No write access to other projects is added. The flag has no effect in read mode.
