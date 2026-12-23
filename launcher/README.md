# CLI and MCP reference

English · [Русский](README.ru.md)

Use the launcher to run a task from the terminal or expose your queue to Codex over MCP. It runs on Node.js 22 or newer with no build step or external packages. The scheme format is described in [docs/orchestration.md](../docs/orchestration.md). Common failures are covered in [docs/troubleshooting.md](../docs/troubleshooting.md). For the app as a whole, see the [root README](../README.md).

| Path | Contents |
| --- | --- |
| `core/` | Scheme read, validation, write and seeding, agent and model catalog, state (usage, resets, services, running agents), report statistics, orchestrator settings, task routing, agent versions and updates. The AgentProfiles desktop app in `app/` uses the same code. |
| `runners/` | Headless runs of Codex, Antigravity CLI (AGY), Copilot and Claude Code. Sessions continue by thread ID and move to the next executor when usage runs out. |
| `mcp.mjs` | Stdio MCP server named `orchestration` with the tools `agent_models`, `agent_read`, `agent_start`, `agent_wait`, `agent_message`, `agent_list` and `agent_stop`. |
| `cli.mjs` | Terminal commands for inspection and single runs. |

All commands below run from the repository root.

## CLI

```sh
node launcher/cli.mjs scheme
node launcher/cli.mjs status
node launcher/cli.mjs catalog
node launcher/cli.mjs history [--days N]
node launcher/cli.mjs run --task "..." [--model M] [--effort E] [--profile P] [--name N] [--read-only] [--cwd DIR]
```

| Command | Output |
| --- | --- |
| `scheme` | The current scheme as JSON. |
| `status` | Usage, resets, services and running agents. |
| `catalog` | Installed agents and their models. |
| `history` | Report statistics for the last 7 days. `--days 0` covers all reports. |
| `analytics` | [All-time statistics](../app/README.md#all-time-analytics) for subagents, with no individual run details. |
| `run` | Starts one subagent, waits up to 1800 seconds and prints its final report. |

The commands in this table print JSON to stdout. `scheme`, `history` and `analytics` only read local files. The analytics command summarizes all available subagent reports, local measurements from older sessions and saved Decisions results. The `validation` rows count observed build and test commands by model, including failures and unknown outcomes. For older Claude Code sessions the reader looks for a unique match by project, time and session ID in local logs. The output omits tasks, answers, paths and session IDs. Without `scheme.json`, `scheme` prints the generated default scheme and does not write it. `status` probes every enabled account. It starts `codex app-server` for each ChatGPT profile, asks Claude Code for `get_usage` and runs `agy usage` and `gh api copilot_internal/user`. These checks reach provider servers. It also checks the Ollama, Strata and gateway health endpoints and may update the shared reserve snapshot in `ORCHESTRATION_HOME`. `catalog` runs each installed agent CLI with `--version`, runs `agy models` and checks the local Strata and Ollama endpoints. It never runs the `ollama` CLI. `run` launches a real agent and spends its usage.

Options for `run` accept both `--flag value` and `--flag=value`. `--task` is required. `--read-only` (alias `--read_only`) starts a reader. `--cwd` defaults to the current directory. Without `--model` the current routing mode selects the model. A `run` without `--read-only` starts a writer with the access set in the scheme. The CLI passes no Codex sandbox ceiling, so the workspace check from [workspace-write](#automatic-launch-in-workspace-write) does not apply. Global Read-only access still turns every run into a reader.

```sh
node launcher/cli.mjs history --days 30
node launcher/cli.mjs analytics
node launcher/cli.mjs run --task "Find the test script in launcher/package.json. Do not run it." --effort low --read-only
node launcher/cli.mjs run --task="List the exported functions in core/route.mjs" --effort=low --read-only --cwd=launcher
```

### Exit codes and errors

| Case | Exit code | Stream |
| --- | --- | --- |
| Success, including a `run` with status `completed`, `blocked` or `unavailable` | 0 | JSON on stdout |
| `--help` or `-h` | 0 | Usage on stdout |
| No command | 1 | Usage on stderr |
| `Unknown command: …`, `Unknown argument: …`, `Missing value for --flag`, `Option --task is required.` | 1 | Message and usage on stderr |
| `Invalid --days value: …` (negative or not a number) | 1 | Message on stderr |
| `history --days` with no value | 1 | `Unknown argument: --days` and usage on stderr |
| `run` ends with status `failed` or `cut off` | 1 | JSON on stdout |
| Uncaught error, including a `run` that cannot be routed or starts while orchestration is off | 1 | Stack trace on stderr |

Check `status` in the `run` output as well as the exit code, because `blocked` exits with 0.

### Tests

```sh
npm --prefix launcher test
```

The script runs `node --test test/*.test.mjs` inside `launcher/`.

## Environment

| Variable | Effect |
| --- | --- |
| `ORCHESTRATION_HOME` | State directory. Default `~/.orchestration`. Holds `scheme.json`, `reports/`, `teams/` and optional `benchmarks.json`. |
| `CODEX_HOME` | Codex config directory. Default `~/.codex`. |
| `AGENTPROFILES_CODEX_HOMES` | Optional absolute directory containing additional Codex homes. The initial scheme adds discovered extra profiles in the off state. |
| `CODEX_SUBAGENTS_SYNC_INSTRUCTIONS` | Set to `1` to copy the primary Codex home's `AGENTS.md` to additional Codex homes before use. Manually created files are preserved. Off by default. |
| `CLAUDE_CONFIG_DIR` | Claude Code config directory. Default `~/.claude`. |
| `COPILOT_HOME` | Copilot config directory. Default `~/.copilot`. |
| `COPILOT_PROVIDERS_CONFIG` | Copilot providers file. Default `<COPILOT_HOME>/providers.json`. |
| `ORCHESTRATION_DEPTH` | Set by the launcher for subagents. At `1` or higher the MCP server lists no tools and rejects calls, which prevents recursive delegation. |
| `CODEX_THREAD_ID` | Fallback chat ID for team state when the MCP request has no Codex turn metadata. |
| `XCODE_XCCONFIG_FILE` | If already set, the launcher keeps it and skips its own Swift sandbox override for `apple_build` runs. |

## MCP server

```sh
node launcher/mcp.mjs [--workspace-writers] [--orchestration-home /absolute/path]
```

`--orchestration-home` sets `ORCHESTRATION_HOME` for the server and requires an absolute path. `--workspace-writers` enables automatic write delegation (see [workspace-write](#automatic-launch-in-workspace-write)). The server exits with 0 on SIGINT or SIGTERM after stopping its agents.

Turning on **Run subagents from Codex** (**Subagents → Accounts → Programs**) in the AgentProfiles desktop app writes a managed block to `config.toml` in the Codex home of the Primary Agent's profile (`CODEX_HOME` or `~/.codex` by default). The app may also set the top-level `model` and `model_reasoning_effort` keys. The block looks like this sample.

```toml
# >>> orchestration (managed) >>>
[mcp_servers.orchestration]
command = "/usr/local/bin/node"
args = ["/path/to/AgentProfiles/launcher/mcp.mjs", "--workspace-writers"]
startup_timeout_sec = 20
tool_timeout_sec = 3600
tools.agent_start.approval_mode = "approve"
tools.agent_message.approval_mode = "approve"
# <<< orchestration <<<
```

The two `approval_mode` lines appear only with `--workspace-writers`. The app adds `--orchestration-home` when it knows the state directory. When the app itself runs as the Node runtime, the block sets `ELECTRON_RUN_AS_NODE=1` (on macOS through `/usr/bin/env`). Turning the toggle off removes the block. If `config.toml` already has a hand-written `[mcp_servers.orchestration]` table, the app does not duplicate it and reports an error. Remove that table to let the app manage the server.

### Changes in a running chat

The server advertises `tools.listChanged` and sends `notifications/tools/list_changed` after a change to the published guidance. Clients that cache discovery also get `settings_changed` in the next tool result. Each field replaces its previous value for that chat. A profile edit can replace just `choices`. Large catalogs include a lookup hint. Use `agent_list(checkpoint_only=true)` to restore the current guidance and shared note after compaction.

When a call includes new work chosen with stale guidance, the server replies with `started: false` before dispatching any part of it. Review the model and access, then resubmit the whole call, preserving explicit user choices. Concurrent calls may refer to an update another reply already delivered. A normal result with an update still counts as delivered. Never resubmit completed work. Wait, stop and follow-up operations keep their usual behavior.

### Tools

**Full access.** MCP shows a single launch tool, `agent_start`, only when every active card has full access. A disabled card or source does not count. An active read-only card keeps the reader available. Reconnect if the client cannot expose a newly required tool.

In a mixed queue, use `agent_start` without `read_only` for the full-access cards, even for inspections. For other cards, choose read or write access as usual. The reader catalog, read-only jobs and their fallbacks exclude full-access cards. A pinned request for a full-access model through `agent_read` fails if no ordinary card offers it. The server checks the actual sandbox at each launch and follow-up. In `agent_list(context=true)`, `access` reports `read`, `write` or `full-access`.

| Tool | Read-only hint | Required arguments | Purpose |
| --- | --- | --- | --- |
| `agent_models` | yes | none | Live model list, tags, notes and `parallel_limits`. Pass `read_only: true` for readers. |
| `agent_read` | yes | `task`, `effort` or `jobs` | Starts or continues a reader. The server forces `read_only: true`. |
| `agent_start` | no | `task`, `effort` or `jobs` | Starts or continues a writer. Also accepts `read_only: true` for readers. |
| `agent_message` | no | `id`, `message`, `effort` | Sends a follow-up to an existing session. Queued while the agent is busy. |
| `agent_wait` | yes | none | Waits for agents. `ids`, `mode` (`all` or `any`), `timeout_sec` (default 600, max 3000). |
| `agent_feedback` | no | `reviews` | Optional local ratings for sampled replies. Visible only with feedback collection on. |
| `agent_list` | yes | none | Running agents and unread results. [Search history and restore context](#finding-a-subagent-and-restoring-context). |
| `agent_stop` | no | `id` | Stops an agent, drops queued messages and marks the report `cut off`. |

Optional fields for `agent_read` and `agent_start` are `name`, `model`, `allow_model_fallback`, `matched_tags` (up to 8), `selection_reason` (up to 180 characters), `alternative_models` (up to 8), `profile`, `cwd`, `id`, `phase`, `checkpoint` (up to 480 characters) and `wait_sec` (0 to 3000). `agent_read` also takes `read_dirs`. `agent_start` and `agent_message` also take `apple_build`. Phases are `develop`, `integrate`, `review`, `test`, `fix` and `verify`.

A Codex session in `read-only` mode can call only the tools with the read-only hint. Use `agent_read` with `task`, `effort` and `cwd`, then `agent_wait` with the returned ID. Claude Code readers get `Read`, `Glob` and `Grep` with no shell and no external MCP servers. `agent_start` can also launch readers, but clients approve it as a whole tool and may ask for confirmation. When global file access is Read-only, every launch runs as a reader. Reports are saved as `<ORCHESTRATION_HOME>/reports/<id>.md`.

```json
{ "task": "Find where the scheme file is validated. Report paths and lines.", "effort": "low", "cwd": "/path/to/project", "wait_sec": 120 }
```

Agent statuses are `running`, `queued`, `completed`, `blocked`, `failed`, `cut off` and `unavailable`.

### Subagent feedback

Turn on **Settings → Subagent feedback** (`subagents.feedback: true`, off by default). The server announces tool changes. Clients that cache the tool list may need to reconnect. Turning collection off hides the tool, stops new requests and rejects stale submissions. Existing data stays in History.

On first delivery, about one in five completed nonempty replies is independently sampled, including follow-ups and inline waits. A sampled result carries a `feedback_requested` string. After checking the work, copy it into `ref`. Send up to 64 ratings in one `agent_feedback` call. For example, a review that saved time and needed a small fix might receive this rating.

```json
{"reviews":[{"ref":"20261219.a1b2c3d4.2","correctness":"partial","usefulness":"high","rework":"minor","verification":"inspection","task_type":"review"}]}
```

If the client cached a tool list without `agent_feedback`, send the same `reviews` array with `agent_wait`. With reviews, omitted or empty `ids` leave all pending results unread. Supply explicit IDs to wait for other jobs in the same call. Reconnect once if the server process predates this feature.

Provide at least one of `correctness` (correct, partial, incorrect), `usefulness` (high, some, none) and `rework` (none, minor, major, redo). Omit dimensions you cannot judge. Optional `verification` records checks, inspection or unverified. Optional `task_type` records implementation, review, research, testing or other. A useful negative finding can earn full credit. Skip uncertain replies and avoid running extra work solely for a rating.

The server validates each batch and counts each sampled turn once. Replays, unrequested refs and other threads' refs count as ignored. Aggregates use the date of the request. History groups by model, CLI and effort. The median covers rated turns with timing data. The `configuredPrimary` field identifies the configured preference, which can differ from the actual reviewer. Missing ratings, failed runs and the voluntary sample limit what can be inferred.

The local files in `<ORCHESTRATION_HOME>/feedback/` contain turn identifiers, settings, timing, check results when available and structured ratings. They omit prompts, answers, file paths and free-form comments. Collection makes no extra model calls or external submissions. The primary's tool calls are still part of the chat. Smart, routing, effort selection, classifiers and `agent_models` never consult these files.

### Effort

`effort` is required for `agent_read`, `agent_start` and `agent_message`. A call without it returns a hint before any agent starts. An effort the user names explicitly takes priority.

| Level | Use for |
| --- | --- |
| `low` | Look up a value or confirm a known fact |
| `medium` | A routine change with a clear check |
| `high` | Combine several sources or implement a related change |
| `xhigh` | A hard-to-reproduce bug or a risky design decision |
| `max` | Exceptionally hard tasks |

Weigh uncertainty and the cost of a mistake. A short follow-up after an investigation may need only `low`. When a fallback executor takes over, the level adapts to its limits. Gemini tops out at `xhigh`. A local model run through Claude Code receives no `--effort` flag.

### Model selection

In tag mode the `tools/list` response embeds separate lists of assigned models for reading and writing in the `agent_read` and `agent_start` descriptions. Their contents and order come from the scheme. Limits, CLI availability and gateway state do not change these descriptions. Codex passes `model`, `allow_model_fallback: true`, `matched_tags` and a short `selection_reason` at launch. If nothing matches, omit `model`. Before each launch the server rereads the scheme and checks that the executor is available. Order mode needs no catalog.

If a list exceeds 1500 characters of JSON, the description asks the client to call `agent_models` once. The full list keeps all notes and restrictions. Call it also when settings changed and the client cached the tool descriptions.

```json
{
  "task": "Fix the off-by-one in the date range parser and run its tests.",
  "effort": "medium",
  "model": "claude-opus-5-6",
  "allow_model_fallback": true,
  "matched_tags": ["debugging"],
  "selection_reason": "Small fix with an existing test suite.",
  "alternative_models": ["local"]
}
```

#### Smart mode

Select Smart under Subagents (`rules.selection.mode = "smart"`). The primary agent clarifies the goal from context, makes key decisions, writes unusual code and integrates changes. It delegates independent checks, reading and routine edits when they are easier to hand off and verify than to do directly. Use `wait_sec: 0` for parallel work. Nothing forces delegation of the next phase at the end of a run.

Codex chooses `effort` on every turn. Omit `model` to accept the configured default. To recommend a better fit, send `model` with `allow_model_fallback: true` (the default inside `jobs`). Pin a user request with `false`. A follow-up only needs the ID, the change to the task and a fresh effort. A local model through Claude Code has a fixed effort.

- The launch tools show model IDs and tags for their access level. When space permits, Smart adds [public comparisons](benchmarks/README.md) such as `+coding` or `-research` after the tags. Use `agent_models({"read_only":true})` or `agent_models({})` for notes, history, benchmarks and availability. The optional `publicBenchmarks` field summarizes the model once across accounts. CLI measurements stay inside each route. Older clients can still send tags, a reason and alternative models.
- After dispatch, two local classifiers independently read the first 6,000 characters of each new Smart assignment. They recognize English and Russian instructions and use the profiles assigned for the requested access. Neither changes the route, calls a model or makes a network request. Reconnect existing MCP clients to start collecting pairs.
- [v1](core/classifier.mjs) counts distinct matching tags before availability checks. [v2](core/classifier-v2.mjs) identifies the intended result first, then looks for matching profiles and checks their availability using the launcher's existing snapshot. For example, `translation` covers translation and editing, while `translation editing` is more specific. v2 distinguishes a request to prove a theorem from a request to verify a result by running tests or building the project. A missing specialty, unavailable profiles, an unclear task and a tie have separate explanations. Earlier verified checks on the same team, access level and provider route can break a tie when evidence is strong.
- **History** compares each prediction with the original recommendation or configured default before substitutions. The two rows use only runs with both measurements. Agreement counts matches among predictions. The separate non-default figure counts matches across **all** assignments where the primary chose a different model family from the configured default, including abstentions. Hover for the implicit default subset. Open a run for the individual predictions and reasons. Agreement alone cannot establish execution quality.
- Pinned requests, follow-ups, choices without a named model, missing measurements and classifier errors do not add pairs. Existing reports stay unchanged. History shows the original v1 summary when no pairs exist.
- Open History and benchmarks under a model card's tags. It counts the last 200 Codex reports from 30 days for the same model, CLI, source and access. Gemini Neon groups effort variants of one model. `n`, `blocked` and `failed` count outcomes. `p50s` is the median duration of completed calls. `done` shows completions once a level has three or more observations. These numbers say nothing about code quality or subscription spend.
- New calls count every turn. Older reports contribute only their last known outcome. Time waiting for a follow-up and time before a migration are excluded from the median. Task text, answers and file paths never enter profiles. Without data the tags, notes and card order still apply.
- The [benchmark table](core/benchmarks.mjs) lists [Terminal-Bench 4.1](https://www.tbench.ai/?efforts=all), [SWE-sweep](https://deepmind.google/models/model-cards/gemini-4-neon/) and Frontier v4 for [Claude Code](https://vulcanbench.com/benchmarks/swe-v4-opus55-v315.html) and [Antigravity](https://vulcanbench.com/benchmarks/swe-v4-gemini4-neon-v332.html). Compare only similar tasks and run conditions. Versions and limits appear on the card. A local derived model does not inherit its base model's scores.
- An optional `<ORCHESTRATION_HOME>/benchmarks.json` holds an array of your own measurements. `model`, `agent`, `source` and `url` (when set) must match the route. `effort` is the run level, `testSeconds` the median of three test runs and `editSeconds` the time for one edit with tests. Only the numbers and the level reach the client.
- When Claude is the primary agent, its mod supports tag selection and the primary role. Codex statistics are not passed to Claude.

#### Optional OpenAI Decisions comparison

Run the observer separately from MCP. From the repository root, pipe an OpenAI API key from a secret manager to `node launcher/decisions.mjs --watch` on standard input. Stop the process to stop collection. This enables **paid external requests** across Codex projects sharing the reports directory. Only start it where sharing assignments and profile notes with OpenAI is permitted. The observer skips some obvious credentials but cannot identify all sensitive data.

For each new Smart assignment with both measurements, the observer sends the first 6,000 characters, access level and eligible profiles' tags, strengths and limitations to [Decisions](https://developers.openai.com/api/docs/guides/decisions) using `gpt-6-luna`. It omits the primary choice, rationale, predictions, account details and answer. No replay of earlier launches or retries of billed calls. The primary keeps control even if the API is down.

Availability is sampled when the report first appears, so it can differ from launch time. The observer checks routing eligibility and slot limits, discounting the running job's own slot. A reported HTTP 401 or 403 excludes that source and model family for 15 minutes or until a later success. Another working source keeps the model eligible.

Run `node launcher/decisions.mjs --summary` offline or open `<ORCHESTRATION_HOME>/decisions/summary.md` for the table and `summary.json` for the full breakdown. Per-job files in the same folder hold model IDs, exclusions, confidence, request time and token counts. All three comparisons use the same successful observations, including abstentions. `nonDefaultMatches` counts agreements on non-default choices. `switches` counts suggested changes when the primary chose the default. `confident` treats confidence below 0.75 as abstention for analysis only. The pairwise counts require both classifiers to name a model. Failures are counted separately.

### Parallel jobs

Pass 1 to 64 independent tasks in `jobs` in place of several launches plus a wait. Each job needs `task` and `effort`. Only `cwd`, `wait_sec` and `checkpoint` may sit next to `jobs`. Use `agent_start` for full-access cards, edits and mixed batches. Set `read_only: true` only for jobs assigned to the reader pool. A batch of only readers can use `agent_read`.

```json
{
  "jobs": [
    {
      "task": "Run the existing Xcode tests without changing the project.",
      "effort": "low",
      "apple_build": true,
      "model": "local"
    },
    {
      "task": "Check the window position math on a secondary display.",
      "effort": "high",
      "read_only": true
    }
  ],
  "wait_sec": 300
}
```

Per-model [parallel limits](../docs/orchestration.md) cap how many subagents run at once. The primary agent may fill every allowed slot with independent work. The limits appear in the MCP instructions, in the `jobs` description and in `parallel_limits` from `agent_models`. When slots run out, only the extra jobs fail with the limit and the occupied slots. Wait for free slots and resend those jobs.

- A model inside `jobs` is a suggestion by default. Set `allow_model_fallback: false` on a job to pin it. Jobs without a model use the current routing mode.
- Do not combine `jobs` with a shared `task`, with `parts` or with a top-level `id`.
- The server validates the whole batch first, for example `Invalid jobs[1].effort`. Access, executor availability and the local agent limit are checked per job. One failed job does not cancel the others.
- Results come back in submission order. Jobs wait 300 seconds by default. `wait_sec: 0` returns IDs at once and the maximum is 3000. Afterwards call `agent_wait` for the IDs still running.

### Team continuity

For multi-step work the server suggests next phases in a `next` field. Give `develop` agents short names. For `integrate`, `test`, `fix` and `verify` pass the existing IDs with only the new requirements. Assign `review` to a different executor. The orchestrator decides what to run and the server never starts paid calls on a schedule.

One batch can continue several sessions and add a new agent, each with its own effort. A job with `id` accepts only `task`, `effort`, `phase` and `apple_build`.

```json
{
  "wait_sec": 300,
  "checkpoint": "Interval bounds agreed. Next check empty input and sorting.",
  "jobs": [
    { "id": "abc12345", "task": "Wire the modules together and handle empty input", "phase": "integrate", "effort": "medium" },
    { "id": "def67890", "task": "Add sorting tests", "phase": "test", "effort": "low" },
    { "name": "reviewer", "task": "Review the merged change for regressions", "phase": "review", "effort": "high", "read_only": true }
  ]
}
```

For a single follow-up use `agent_message`, or `agent_read` with a reader ID. Follow-ups keep their access and working directory, and passing `model`, `name`, `read_only` or `profile` with `id` is rejected. A switch to another model after a usage limit is recorded separately. Without an ID the server may reuse a finished session by its unique name for `integrate`, `test`, `fix` or `verify`. Chat, folder, access mode, profile and executor settings must all match. Name reuse turns off when the match is ambiguous.

```json
{ "id": "abc12345", "message": "Also keep the old parser export for one release.", "effort": "low" }
```

### Duplicate work and waiting

New tasks and individual jobs can set `skip_if_running: true`. The server compares the exact task, phase, effective model, account, effort and execution settings in the same team and directory. A match returns `status: "skipped"` and `duplicate_of` with the active ID. By default independent runs start separately and report `duplicate_of` on a match.

Prefer a blocking `agent_wait` to polling. Even with `full: true`, running tasks return progress only. Finished tasks retain the full answer. Writers can use `node "$AGENTPROFILES_WAIT" --pid PID` or `node "$AGENTPROFILES_WAIT" --file LOG --contains TEXT` and check the result when the wait ends. The default timeout is 60 seconds, configurable via `--timeout-ms`. A timeout exits with code 124.

### Finding a subagent and restoring context

`agent_list()` shows running agents and undelivered results. `history_count` counts prior entries left out. Listing keeps results available for the next `agent_wait()`. If you know the ID, go straight to `agent_wait({"ids":["abc12345"]})` to get or repeat its latest answer. Omitting `ids` waits for active agents and unread results. Passing `ids: []` returns immediately with no answers. Repeated IDs return one answer each.

- `agent_list({"query":"parser","limit":1})` searches IDs, names, tasks and files across the current team's history, ignoring case. Exact ID and name matches come first. Use `ids` for known IDs.
- `agent_list({"status":"completed"})` lists completed tasks. Use `status: "all"` for all history, newest first. The default page has up to 5 entries or all requested IDs. Set `limit` from 1 to 64 and pass `next_offset` as `offset` with the same filters to continue. `full: true` adds metadata only for the selected page.
- For a repeated query, add `revision: true` once. Pass its returned token as `since_revision` with the same filters and page. Apply changed rows, drop `removed_ids` from the page and use `order` when present. On `revision_reset: true`, replace the page. Tokens expire after eviction or a restart.
- For the shared note and instructions alone, use `agent_list({"checkpoint_only":true})`. For the team map, use `agent_list({"context":true})`. The map prioritizes running agents and undelivered results (`unread: true`), followed by recent work. It includes phases, files, recent checks and short summaries. Continue with agents marked `reusable: true` and send only changes.

`checkpoint` holds one shared note of up to 480 characters and each new value replaces the old one. The map is restored on the first call from the same Codex chat in the same folder. Opening it starts no models. If the client sends no valid chat ID, the map lives only in memory for the current connection.

AgentProfiles stores the note and per-agent records in `~/.orchestration/teams/<chat ID>/<folder hash>/` with file mode `0600`. Records hold the original task, the last answer, the CLI session ID, routing and the history of phases, efforts and checks. The conversation itself stays with the CLI. Continuing requires the same executor's session to still exist. A follow-up may spend tokens even when the ID survived.

On resume the server rechecks executor settings and write access. Pass `read_dirs` and `apple_build` again after a restart. Interrupted tasks and queued messages do not restart on their own. Review the changes already made and assign what remains. The server reports when the CLI saved no ID or returned a different one.

In History, lead statistics cover the whole Codex chat and subagent statistics cover reports in the selected period. Compaction is already part of the lead total. New input includes cache writes, and cache reads are shown separately. These are token counts and do not translate into remaining subscription quota. Older reports use local Codex and Claude Code logs when the ID links them exactly. Missing data is marked.

A tool denial counts as resolved when the same operation later succeeded. If a run stopped on a denial, unresolved denials are shown as such. Without evidence the outcome stays unknown, including for subagents that finished successfully.

### Automatic launch in workspace-write

With `subagents.workspaceWriters: true` and subagent mode `workspace-write`, the managed Codex block auto-approves only `agent_start` and `agent_message`. The server runs with `--workspace-writers` and reads the turn's sandbox mode from Codex metadata at every writer start and follow-up. With this flag an unknown mode blocks writes. Without it an unknown mode allows sandboxed writes. A `read-only` turn always blocks writers. If all active cards have Full access and Codex first reports `read-only` when calling `agent_start`, new tasks run as readers. Existing writer sessions cannot resume in that turn.

In `workspace-write` a writer's `cwd` must be the MCP launch directory or below it, with symlinks resolved. Under `danger-full-access` the lead can still point writers at other directories. A subagent gets full access only when the turn is `danger-full-access` and either global access is Full access or the subagent card has its own full access.

If the server runs with `--workspace-writers` but the setting is off in the scheme, writers fail with `Automatic Codex writers are disabled. Reconnect orchestration after changing settings.` Switching subagents to full access or read-only removes both auto-approvals from the config. Reconnect clients that cache server descriptions after changing this setting.

## File access and checks

### Extra read directories

`agent_read` accepts up to eight absolute paths in `read_dirs`. Each path must be an existing directory. Symlinks are resolved. The filesystem root, your home directory and its parent, `/Applications`, `/System`, `/Library`, `/private`, `/private/tmp`, `/private/var`, `/usr` and `/opt` are rejected as too broad, so name a narrower folder. A folder named only in the task text grants no access. Claude Code keeps `--restricted` with Read, Glob and Grep. AGY stays in read mode. Passing `read_dirs` to `agent_start` fails with `Use agent_read for read_dirs.`

```json
{ "task": "Check resource names in Example.app", "effort": "low", "read_dirs": ["/Applications/Example.app"] }
```

A follow-up `agent_read` with the reader's ID and a new array replaces the list. An empty array removes the extra access for the next run. Content already read stays in the session context.

### Read-only checks on macOS

Claude Code (including a local Qwen) and AGY readers can ask AgentProfiles to run `git diff HEAD`, `git diff HEAD -- <path>` and `git show HEAD:<path>`, with paths relative to the working directory. If the directory has an executable `dev`, `./dev check` and `./dev test changed --plan` are also available. For `./dev check` AgentProfiles copies the sources to a temp folder without top-level hidden entries. The test plan runs on the original tree so it sees uncommitted changes.

These checks run in a separate sandbox with no network and no project writes. Output returns to the same session and the report records commands and exit codes. One request may carry up to three commands and one turn up to six distinct commands. Arbitrary arguments and repeats of the same command are rejected. If no sandbox is available, nothing runs unrestricted.

### Antigravity CLI commands

For AGY writers in `workspace-write`, AgentProfiles passes `proceed-in-sandbox`. Sandboxed commands run without interactive approval and the `unsandboxed(*)` deny rule stays. AGY readers have no direct shell.

If AGY returns `SUCCESS` with an empty answer, the launcher uses tool denials and the streamed text after the last action. A denial with no final answer becomes `blocked`. A missing answer with no known cause becomes `failed`. The job is not retried automatically because files may already have changed. Ask for the result in the same session by ID.

### Xcode tests on macOS

For a trusted project pass `apple_build: true` to `agent_start` or `agent_message`. It lasts one Claude Code or AGY turn in `workspace-write` on macOS, so repeat it for each check. Readers reject it with `apple_build is a boolean for writers only.` The lead agent needs permission to call the MCP tool.

```json
{ "id": "abc12345", "message": "Run the unit tests again after the fix.", "effort": "low", "apple_build": true }
```

If the working directory contains a regular executable file named `dev`, the subagent may request `./dev test -d UDID Suite1 Suite2` or `./dev ui -d UDID Suite`, where `phone` or `pad` may replace the UDID. AgentProfiles runs the request in a separate sandbox with access to CoreSimulator and the Xcode test service. The build writes to `.build`, the user temp directory, simulator logs and tool caches. Only this Xcode run uses the outer sandbox for SwiftPM manifests. Dependencies must already be local because network downloads are blocked. Trust extends to the project script, its dependencies and the code under test in the simulator.

If the subagent ran such a command in its own shell and `xcrun` failed to connect to CoreSimulatorService, AgentProfiles matches the error to that exact tool call, runs the allowed check and returns fresh output to the same session. Commands from logs or free answer text are ignored. Failing tests do not trigger a rerun.

The executor's outer sandbox stays on. For that turn Claude Code gets permission for build and test commands and for writes to the macOS user temp directory. AGY uses `proceed-in-sandbox` with sandbox escape denied. A local `XCODE_XCCONFIG_FILE` in the subagent process adds `-disable-sandbox` to inherited Swift flags, so compiler subprocesses including macros run under the outer sandbox without a second Swift sandbox. A custom `XCODE_XCCONFIG_FILE` already in the environment wins and the override is skipped. Project and Xcode settings stay unchanged.

For standalone macOS unit tests the agent builds the scheme with `xcodebuild build-for-testing` and runs each built bundle with `xcrun xctest`. This needs no pseudo-terminal. The agent gets its own DerivedData folder for the turn. Rely on the final XCTest and Swift Testing counters. Tests with a host app, a simulator, UI or a custom test plan still need the scheme run, and this path produces no full `.xcresult`.

### Blocked runs

When a required step is blocked, the subagent starts its answer with `BLOCKED:` and the reason. The server also counts Claude Code tool denials. `agent_wait` then returns `status: "blocked"`, the reason in `error` and any partial work in `answer`. Check the reason before retrying. For readers, add the needed `read_dirs` and reuse the ID. For writers, send a clarification through `agent_message`. Access is never escalated automatically.

## Token economy

`subagents.economy` is off by default. Turn it on in AgentProfiles settings and reconnect MCP if the client caches tools. Economy mode shortens tool descriptions and adds `parts` and `extended` to `agent_read` and `agent_start`, `wait_sec` to `agent_message` and `full` to `agent_wait`. `wait_sec` on `agent_read` and `agent_start` is available in every mode. In **Smart** mode both schemas omit the tag-mode fields. In **In order** and **Local model** modes the economy schemas drop `matched_tags`, `selection_reason` and `alternative_models`. To pick models by priority, skip `agent_models` and `model`.

- Send a shared task once with `parts`. Each of 1 to 64 parts runs separately with the usual access and model limit checks, and answers and errors come back in part order. Set `cwd` when the client directory differs from the project.

  ```json
  { "effort": "high", "task": "Review error handling in the module. Report only confirmed defects with paths and lines.", "parts": ["auth", "sync"], "wait_sec": 120 }
  ```

- A single launch or `parts` without `wait_sec` runs in the background. With `wait_sec` the server waits up to 3000 seconds inline. A single launch returns one object and a batch returns an `agents` array. Collect the rest with `agent_wait`. A call without IDs skips answers already delivered.
- Refine a task by ID in the same chat with `agent_message` and `message`, or with `agent_read` plus `id` and `task` for readers. Send only the change. Start a new agent when access scope or tool set must change.
- Subagents are asked to stay within 60 words when the task allows. Long MCP answers are shortened and marked `truncated`. Fetch the full last result with `agent_wait({"ids":["abc12345"],"full":true})` before the next follow-up.
- Claude Code writers start with Read, Edit, Write, Glob, Grep and Bash, without external MCP servers or skills. Pass `extended: true` at launch for the usual set. Read-only restrictions still apply. Running agents keep their tools.

## Reset credits

The launcher never spends reset credits. Only the Claude Code mod does that, and only for sources with resets enabled that are outside the protected account (the home `CODEX_HOME` and the legacy Main source).

## MCP errors

Tool failures return a normal result with `isError: true` and a text message. Protocol errors use JSON-RPC codes `-32602` for a missing or unknown tool name, `-32601` for an unknown method, `-32600` for an invalid request and `-32603` for an internal error.

| Message | Cause |
| --- | --- |
| `Choose effort for this task. …` | `effort` is missing or invalid. |
| `wait_sec must be between 0 and 3000.` | `wait_sec` is out of range. |
| `Supply a shared task and 1–64 nonempty parts.` | Bad `parts` or empty `task`. |
| `Use jobs only with cwd, wait_sec and checkpoint. …` | Extra top-level fields next to `jobs`, or `jobs` on `agent_message`. |
| `Invalid jobs[N].field` | Job N failed validation, including duplicate IDs or extra fields with `id`. |
| `Cannot batch a follow-up.` | `parts` combined with `id`. |
| `A follow-up keeps its session settings. …` | Routing, name or access fields passed with `id`. |
| `checkpoint must be a short team note (up to 480 characters).` | `checkpoint` too long or not a string. |
| `Unknown work phase.` | `phase` is outside the six phases. |
| `Orchestration tools are disabled inside a subagent (ORCHESTRATION_DEPTH >= 1).` | A subagent tried to delegate. |
| `Subagent orchestration is off in AgentProfiles: …` | AgentProfiles is turned off. No new launches or follow-ups start. |
| `A Codex writer requires workspace-write. …` | Writer requested from a `read-only` Codex turn, or from an unknown mode with `--workspace-writers`. |
| `Writer cwd must be inside the current Codex workspace.` | Writer `cwd` is outside the MCP launch directory in `workspace-write`. |
| `Automatic Codex writers are disabled. …` | The server has `--workspace-writers` but the scheme setting is off. |
| `Use agent_read for read_dirs.` | `read_dirs` passed to `agent_start`. |
| `Use absolute directory paths in read_dirs.`, `Specify a narrower directory in read_dirs, …` | A relative path or a too broad directory in `read_dirs`. |
| `apple_build is a boolean for writers only.` | `apple_build` on a reader or with a non-boolean value. |
| `Supply 1–64 independent jobs.` | `jobs` is empty, not an array or longer than 64. |
| A routing error such as `Could not route task to any executor.` | No subagent in the queue can take the task right now. The message names the cause when it is known. |

While orchestration is turned off globally, `tools/list` keeps only `agent_wait`, `agent_list` and `agent_stop` so running agents can still be managed.
