# subagents-on-codex

A Claude Code mod that routes Agent-tool subagents, teammates and Dynamic Workflow `agent()` calls to the Codex CLI by default. When its accounts run out of usage, the mod tries Antigravity, GitHub Copilot CLI and the local Strata model. A model tag can also select a configured Copilot BYOK model directly. The main Claude session plans and coordinates.

The mod lives in `Xopoko/AgentProfiles` under `orchestrators/claude/subagents-on-codex`. Install it from the `agentprofiles` marketplace at the AgentProfiles repo root in Claude Code.

```text
/plugin marketplace add Xopoko/AgentProfiles
/plugin install subagents-on-codex@agentprofiles
```

## How it works

`agent.spawn` records each real subagent. The engine's own forks, such as compaction and memory, stay unchanged. Skills with `context: fork` do not emit `agent.spawn` and stay on Claude.

For a routed agent, `turn.step` starts the selected CLI in the agent's working directory. SendMessage resumes the active Codex thread, Antigravity conversation or Copilot session. If its harness is exhausted, the mod can start a fresh session on another harness. A message to a running agent waits for the current run to end. After a session restart or mod reload, the plugin can restore the agent from its report.

The plugin delivers the answer through the engine's tool for the agent, `SubagentHandback({message})` for Agent-tool subagents or `StructuredOutput(<json>)` for workflow agents with a schema. A schema error goes back to the same thread or session for correction. The engine does not pass the schema to mods, so the harness sees only the validator's errors. There are at most six correction requests per agent turn in total, including engine nudges. A workflow script can spell out the fields and allowed values in the agent's prompt to get the shape right the first time. After that, further nudges receive the last JSON if available, or a text result.

While a CLI works, the plugin streams a progress line once a minute, such as `Codex working · 12 min · 34 commands · 3 files · running: pytest -q`. These lines appear as live thinking and prevent the engine's 10-minute response-stream timeout. The heartbeat survives a hot reload of the mod, and CLI output also streams a progress line at least once a minute. Closing the response stream also closes the process stream and cancels the heartbeat.

## What the CLIs receive

Codex receives the task prompt, not the agent definition's system prompt, tool set, skills or MCP servers. Its tools and configuration come from Codex. A fork subagent receives its directive, not the parent conversation. Claude Code's permission rules and hooks do not govern commands run by Codex.

For an Agent-tool subagent, the first task is the spawn prompt. For a workflow agent, the first task uses the first turn's `turn.start` text when non-empty, falling back to the spawn prompt. This also handles workflow scripts whose SDK events contain only a placeholder prompt. The plugin strips model, effort and profile tags from the selected text before sending it to the CLI.

Incoming engine messages can resume the active CLI session. Claude's teammate messaging tools are unavailable within the CLI.

## Agent profiles

Put `[profile: <name>]` at the start of a line in an Agent, teammate or workflow `agent()` prompt. It can appear alongside model and effort tags in any order. Without a tag, the mod searches for the nearest `.agent-profile` from the agent's working directory up to the filesystem root. It uses the file's first non-empty, trimmed line that does not start with `#`. Names must match `^[a-z0-9][a-z0-9-]{0,40}$`. The default is `standard`. Invalid names trigger a toast and use `standard`.

A named profile other than `standard` requires `<name>.config.toml` in the selected Codex account's `CODEX_HOME`. The AgentProfiles renderer installs these layers. The mod passes `-p <name>` to layer the file over the account config. It drops `-c skills.include_instructions=false`, `-c mcp_servers={}` and `--disable plugins` so the profile can use its packs. The other clean-mode feature disables still apply. If the profile layer is missing, the mod toasts once for that profile and account and starts the thread as `standard`.

A follow-up uses the thread's profile. If it contains a new profile tag, the mod strips it and shows a toast. An account move starts a new thread and checks the selected profile in the new account home. Antigravity, Copilot and Local use their usual configuration. Their reports mark the selected profile as unapplied.

### Standard profile and clean mode

The `standard` profile uses a smaller context by default on new threads and resumes. The plugin turns off supported features for apps, plugins, memories, hooks, image generation, browser and computer use, goals and additional agents. It also disables skill instructions and clears the MCP server config for that run. It caches the output of `codex features list` per executable and skips missing or removed flags. If the feature list is unavailable, the skill and MCP overrides still apply.

Codex still reads project `AGENTS.md` files from the task's working directory and its project ancestors. It reads global instructions from the home it uses. By default the plugin leaves every account home's `AGENTS.md` alone. With `CODEX_SUBAGENTS_SYNC_INSTRUCTIONS=1`, before each run in an account home it copies `AGENTS.md` from the default Codex home (`CODEX_HOME` or `~/.codex`) there, marked by a first comment line, and removes the copy when the original is gone. An `AGENTS.md` without that line, written into the account home by hand, always stays as it is; an empty one keeps that home's context clean. Set `CODEX_SUBAGENTS_CLEAN=0` to use the account's normal features, skills and MCP configuration.

## Codex accounts and usage resets

Account probing and reset redemption use the mod APIs in Claude Code 2.1.336.

Set `CODEX_SUBAGENTS_ACCOUNTS` to an ordered list of signed-in Codex homes, formatted as `Main=C:\path\to\main;Second=C:\path\to\second`. Each Codex run receives the selected directory as `CODEX_HOME`. When unset, the plugin inherits the current Codex home.

New tasks start on the first available account. Before a run the plugin reads the account's usage through app-server and skips an account whose usage window is full: Codex would otherwise keep going on paid credits without a usage-limit error. A running agent's account is checked every five minutes as well. When its usage is spent and every account is out, a reset credit keeps the run going; otherwise the run stops and continues on the next account. When Codex reports an exhausted usage limit, the plugin reads that account's reset time through app-server and records it in `~/.claude/codex-subagents/accounts.json`. When the time is unavailable it waits 30 minutes. Ordinary transient rate errors stay on their original account. A fresh task retries the same prompt on the next available account. A follow-up normally resumes on its original account. If it has to move, the plugin starts a new thread with the original task, previous answer and new message, and uses that thread and account for later messages. The same applies to workflow schema corrections and nudges.

When all configured accounts are exhausted, the plugin checks earned reset credits on the accounts in `CODEX_SUBAGENTS_RESET_ACCOUNTS`, a comma-separated list that is empty by default. An empty list turns off automatic redemptions. `Main`, the default `CODEX_HOME` (`~/.codex` unless set) and every source signed in to the same ChatGPT account always require a manual reset, even if they are in the list. The default login is read again just before a reset; if it cannot be read, no reset happens. An eligible account must have an available credit and no reset attempt in the last ten minutes. The plugin records the attempt and outcome in the state file and the triggering agent's report. If no account becomes available, the mod tries the configured fallback harnesses.

## Fallback harnesses

Without `scheme.json` there is no fallback by default, as in the launcher and the limit gateway. Set `CODEX_SUBAGENTS_FALLBACK` to a comma-separated list such as `antigravity,copilot,local,claude` (the previous default order) to turn fallbacks on. An explicit `[model: …]` tag for a Claude model, the gateway's `local` or a Copilot BYOK model still runs on that harness without any fallback configured. The mod stores harness exhaustion and reset times alongside Codex account state in `~/.claude/codex-subagents/accounts.json`. If every configured option is unavailable, the agent reports reset times and lists failures whose retry time is unknown.

1. **Antigravity CLI (Gemini).** Sign in to `agy` and make it available on PATH or install it under `%LOCALAPPDATA%\agy\bin\agy.exe` on Windows. The mod uses `gemini-4-neon-{low,medium,high,xhigh}` and passes the prompt as NDJSON on stdin. The agent's explicit effort or `CODEX_SUBAGENTS_EFFORT` selects the tier. `minimal` maps to `low`, `max` and `ultra` map to `xhigh`, and `none` or an unset effort maps to `high`. A Gemini usage window at 0% or a quota failure makes this harness unavailable until the CLI's reset time, or for 30 minutes if the CLI gives no reset time. Slash commands and skill expansion are disabled in headless mode. Browser tools, MCP servers and plugins use the installed CLI's normal discovery configuration.
2. **GitHub Copilot CLI (subscription).** Install the CLI and sign in to a GitHub account with Copilot CLI access. The default model is `auto`. Override it with `CODEX_SUBAGENTS_COPILOT_MODEL`. Rate limits and premium request limits suspend this fallback until the reported reset time, or for 30 minutes when the CLI gives no time.
3. **Local Strata through Copilot BYOK.** Configure provider `strata` with `baseUrl` `http://127.0.0.1:8081/v1` and map model ID `qwen4` to `qwen4-35b-a3b` in Copilot's `providers.json`. The plugin checks `http://127.0.0.1:8081/health` for `loaded: true`. The mod never starts Strata without a scheme; a down service makes this entry unavailable. See [Starting the local service](#starting-the-local-service). Strata uses most of the GPU memory. Local agents run one at a time, including agents explicitly tagged with `strata/qwen4`. On Windows, separate Claude sessions share the same lock.

4. **Claude Code itself (`claude`).** Once the entries above are out, a code-writing agent runs in the Claude Code loop on `CODEX_SUBAGENTS_CLAUDE_MODEL` (default `claude-sonnet-5-5`). A read-only agent runs there on the local model when the limit gateway serves one, and on the Claude model otherwise. The agent starts again from its task in the same working directory. Its report says `Harness: native`, and its later steps go to the same model, also after a reload. Workflow agents keep the explicit failure.

With the [limit gateway](../../../limit-gateway) on `ANTHROPIC_BASE_URL`, the gateway's local model replaces entry 3 for every agent. Without it, writers skip entry 3 when `claude` is in the order.

A follow-up, schema correction or engine nudge resumes the existing session while it is available. If it has to move, the mod starts a fresh session with the original task, the last answer and the new message. It tries the entries after the exhausted harness first, then checks earlier entries if needed.

[Microsoft FreeHand](https://github.com/microsoft/FreeHand#install) supports macOS and Linux, including the CLI under WSL2. It is not a fallback harness: under WSL2 with NAT networking, a loopback endpoint on Windows is unreachable from WSL. The chain reaches local models through Copilot BYOK.

## Subagents in the Claude Code loop

`[model: sonnet]`, `[model: opus]`, `[model: haiku]`, `[model: fable]` or a full `claude-…` ID runs the agent in this Claude Code session on that model, at the tagged effort. With the limit gateway running on `ANTHROPIC_BASE_URL`, `[model: local]` and `[model: qwen4]` run it there on the gateway's local model. The gateway picks a model that fits the free VRAM and RAM. Without the gateway and without a scheme file, `local` and `qwen4` mean Copilot's `qwen4`; with a scheme, `local` is only the gateway's model. The mod strips the tags from the prompt, labels the row `Claude ·` or `Local ·` and writes a short report.

While the `claude` fallback or the gateway is on, the orchestrator's system prompt gets a short section on these routes, built from the settings: it names only the fallbacks that are on. When a local model is in reach, it tells the orchestrator to keep larger code changes on Codex or Claude, to give local agents small, checkable tasks with complete instructions and to check their work itself.

## Claude usage limits

Every step the Claude Code loop runs on a Claude model goes through the mod: the main session's, a native agent's and one of the engine's own agents. When the subscription refuses a step because the usage for that model is spent (Fable's limit, for one), the mod sends the same step to the next model of the chain: the scheme's `claude-code` orchestrator, or `CODEX_SUBAGENTS_CLAUDE_CHAIN`. If neither defines a chain, the loop receives the refusal unchanged. The main session may move to any free model of the chain; an agent moves only to the models below its own, so it never spends the main session's usage. The refusal message stays hidden and the turn goes on; a toast names the switch. The engine reports any failed request the same way, so a one-token request to the same model checks that it is a usage limit (429) before the switch. Any other failure reaches the loop unchanged.

The spent model is saved in `~/.claude/codex-subagents/claude-limits.json`, so every session skips it for 30 minutes and then tries it again. When every model of the chain is spent, as with the five-hour limit, the step tries its own model and the refusal comes through. The Claude desktop app keeps its sessions on Anthropic's API, so the limit gateway's local model is out of reach for them; a terminal `claude` session on the gateway gets it.

## Sandbox modes

Set `CODEX_SUBAGENTS_SANDBOX` before starting the Claude session:

| Value | Codex writers | Writers routed by Copilot BYOK tags |
| --- | --- | --- |
| Unset or `workspace-write` | Codex `workspace-write` sandbox | `--allow-all-tools --sandbox` |
| `full-access`, `bypass`, `danger-full-access` | Full access, without sandbox or approvals | `--allow-all` (tools, paths and URLs) |
| `read-only` | Codex `read-only` sandbox | `--deny-tool write` with Copilot's non-interactive approval rules |
| Any other value | Fall back to `workspace-write` | Fall back to `workspace-write` |

An invalid value produces one toast per session naming the value and fallback, and a debug log entry when logging is enabled. In an AgentProfiles scheme, `bypassPermissions: true` on an executor gives that card's external CLI writers full access in `workspace-write`. Every fallback uses its own card's permission. Resuming a session checks the current setting. Global `read-only` and read-only tasks take precedence. Native Claude agents keep the parent’s permission mode. In the legacy environment-only fallback chain, writers use `--dangerously-skip-permissions` with the terminal sandbox disabled on Antigravity and `--allow-all` on Copilot and Local. Antigravity read-only agents use `--sandbox` with session deny rules for writes, shell commands, MCP calls and browser actuation. All read-only agents receive a read-only task instruction.

Read-only agents use their CLI's read-only flags regardless of the mode set for writers. Copilot's `--deny-tool write` blocks write tools. Its non-interactive rules allow shell commands the CLI classifies as read-only and deny requests with no matching approval. For writers, `--sandbox` applies Copilot's OS-level sandbox to shell commands.

Sandboxed runs pass `-c sandbox_mode="workspace-write"` or `-c sandbox_mode="read-only"`, plus `-c approval_policy="never"`, on both new and resumed threads. New threads also pass `-s` with the same sandbox mode. Full access uses `--dangerously-bypass-approvals-and-sandbox`. Codex describes that flag as intended solely for externally sandboxed environments.

On Windows, when `codex features list` advertises `prefer_mxc`, every Codex start and resume passes `--enable prefer_mxc -c suppress_unstable_features_warning=true`. This lets read-only and workspace-write agents run shell commands in account homes that lack elevated sandbox setup. The warning override keeps the unstable-feature notice out of the run. The Windows flags also apply with `CODEX_SUBAGENTS_CLEAN=0`.

Network access in `workspace-write` follows Codex's own config. For example:

```toml
[sandbox_workspace_write]
network_access = true
```

### Read-only agents

Read-only is decided per agent and is sticky: once set, later messages cannot make that agent writable. An agent is read-only when any of these apply:

- Its built-in type is `Explore`, `Plan` or `claude-code-guide`.
- The parent is in plan mode at spawn, or a later resume is requested in plan mode.
- Its definition has `permissionMode: plan`.
- Its definition lists tools other than `*` and none is write-capable, or its `disallowedTools` remove every write-capable tool it would otherwise have.
- `CODEX_SUBAGENTS_SANDBOX=read-only`.
- Its restored report says `Sandbox: read-only`, or has no Sandbox field. Reports from 0.8.0 and earlier have no such field and restore read-only.

For this check, write-capable tools are `Bash`, `PowerShell`, `Edit`, `Write`, `MultiEdit` and `NotebookEdit`. Entries such as `Bash(...)` count as their base tool. The parser accepts comma-separated tools, YAML lists, quoted keys, block scalars and indented continuation lines. A frontmatter line it cannot place makes the definition read-only. These checks classify the sandbox; they do not transfer Claude's tool restrictions to Codex.

For a type without `:`, the plugin looks for `.md` files in `<session cwd>/.claude/agents/` and `<config dir>/agents/`, including one level of subfolders. It matches frontmatter `name:` or the filename. Project definitions take precedence over user definitions. The config directory is `CLAUDE_CONFIG_DIR`, or `~/.claude` when unset.

For `<plugin>:<name>`, it looks for `.md` files in `<config dir>/plugins/cache/*/<plugin>/*/agents/`, also including one level of subfolders, and prefers the most recently modified version folder. Lookups are cached by type for the session. A missing definition adds no read-only restriction.

## Worktrees

For a new non-workflow thread, the plugin checks the agent's first user messages, before any assistant message, for the engine's worktree block. It accepts the path only if `<path>/.git` exists. When the call requested isolation, the path must also be a linked worktree: its `.git` must be a `gitdir:` file, not a main checkout's `.git` directory.

If the Agent call requested `isolation: "worktree"`, the plugin requires a verified worktree before it starts a CLI. The report records a failure if the worktree is missing. The isolation request survives report restoration, and the check runs before every attempt to start a new thread or session, including later engine nudges.

Without an isolation request, the plugin uses a verified worktree if present, otherwise the spawn directory or the session directory. Workflow `agent()` isolation is not applied; those agents use the session directory. A resumed Codex thread keeps its working directory. Start a new agent to use another directory.

### Commits

Codex keeps `.git` read-only inside its `workspace-write` sandbox, in a worktree and in the main checkout alike. Sandboxed agents can change files but cannot stage or commit: `git add` fails on `.git/index.lock`. Let the orchestrator review and commit the agent's changes, or use `CODEX_SUBAGENTS_SANDBOX=full-access` if agents should commit themselves. The plugin does not widen Codex's sandbox to get around this.

## Model and reasoning effort

Use `[model: <slug>]` to choose an agent's model. The plugin checks the Copilot BYOK registry first, then Codex's model cache. For Codex, a model tag takes precedence over `CODEX_SUBAGENTS_MODEL` and Codex's configuration. Use the tag for CLI routing. The Agent tool's `model` parameter names a Claude model.

The orchestrator can also set per-agent effort with the Agent tool's `effort` parameter, a workflow `agent()`'s `effort` option or an `[effort: X]` tag. A workflow effort is detected only when it differs from the session's level. Use a tag when they are equal.

Put tags at the start of a line in an Agent prompt, teammate prompt, workflow prompt or SendMessage. Tags can share a line in any order or go on separate lines. Model slugs can contain letters, digits, dots, underscores and hyphens. A slash separates the Copilot provider and model ID.

```text
[model: gpt-6.1-terra] [effort: medium] [profile: research]
Review the parser for malformed input.
```

Tags in later messages update the model or effort within the same CLI. Model tags that would change the harness or replace a fallback model trigger a toast and keep the active model. Reports preserve the harness, model and effort.

The plugin checks model slugs case-insensitively against `$CODEX_HOME/models_cache.json` (default location `~/.codex/models_cache.json`). When the cache lists models, an unknown slug triggers a warning once per session and slug, and the agent uses the default model. With a missing, unreadable or empty cache, the plugin passes the slug through. Codex receives the slug with its original casing.

Per-agent effort overrides `CODEX_SUBAGENTS_EFFORT` and accepts Codex levels including `ultra`. The plugin uses the selected model's cache entry to fit effort to a supported level. It usually lowers effort, or raises it to the minimum when the request is below that minimum. With no supported levels in the cache for the effective model, it passes the requested level through. When neither the agent nor the environment supplies an effort, Codex uses its configuration.

## GitHub Copilot CLI

Install GitHub Copilot CLI and register your BYOK models in `providers.json`. The plugin reads the registry at Claude session start. It uses `COPILOT_PROVIDERS_CONFIG` if set, then `$COPILOT_HOME/providers.json`, then `~/.copilot/providers.json`. A missing or invalid registry leaves Copilot model routing unavailable for that Claude session.

For example, configure an OpenAI-compatible Ollama endpoint with a local model alias. Adjust `wireModel` to the model installed on your server. [GitHub's BYOK configuration guide](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-llm-models).

```json
{
  "providers": [
    { "name": "local", "type": "openai", "baseUrl": "http://127.0.0.1:11434/v1", "wireApi": "completions" }
  ],
  "models": [
    { "id": "qwen-local", "provider": "local", "wireModel": "qwen3:8b" }
  ]
}
```

Use `[model: qwen-local]` or `[model: local/qwen-local]`. Both tags match case-insensitively and pass `--model local/qwen-local` to the CLI. Use the qualified tag when multiple providers declare the same ID. Copilot maps `[effort: ultra]` to `max`.

Every Copilot run is non-interactive and disables custom instructions and built-in MCP servers. BYOK models can run without a GitHub login. The mod blanks the legacy `COPILOT_PROVIDER_*` overrides and `COPILOT_MODEL` so the registry and model tag control the run. It also clears `COPILOT_ALLOW_ALL` and `COPILOT_ASSISTED_APPROVAL` so permissions follow the configured sandbox mode.

The CLI takes prompts from the command line. To stay within Windows command-line limits, prompts longer than 24,000 characters are written to `~/.claude/codex-subagents/tasks/<agent id>-<n>.md`. The CLI gets a short instruction to read the file and `--add-dir` for the task directory. These files contain the full prompt and can be deleted when you no longer need them.

## Failures

If the Codex process cannot start, or an unexpected error occurs while answering a routed step, the plugin returns an explicit failure for that agent. It does not fall through to a Claude model. When the process did not start at all, the failure says to install the Codex CLI and run `codex login`, or to set `CODEX_SUBAGENTS_BIN` to the executable.

If Copilot cannot start, the failure says to install GitHub Copilot CLI or set `CODEX_SUBAGENTS_COPILOT_BIN` to the executable.

Each routed agent's report is written at spawn, before its first step. After a reload, an agent with a report is restored from it. A loop with no report was never routed by the plugin (the engine's own forks, skills with `context: fork`, agents from before the plugin was enabled) and stays on Claude. A report that exists but cannot be read, or is invalid, gives an explicit failure instead of a Claude response. A resumed agent without a report starts a new Codex thread.

If Codex exits without an answer and its errors or stderr mention authentication, the failure includes a `codex login` hint. An aborted step ends quietly rather than reporting a new failure.

## Reports and privacy

Reports are stored in `~/.claude/codex-subagents/reports/<agent id>.md`. The agent id matches the task id in engine notifications. Reports record the full task and final answer, status (`running`, `completed`, `cut off`, `failed`), working directory, harness, thread, conversation or session ID, model, effort and profile. The profile field records when a layer was missing or the harness could not apply it. Fallback reports include `Fallback: Codex exhausted`. Older reports without a Harness field restore through Codex. Reports without a Profile field restore with `standard`. A model marked `(default)` in the header follows the current session default when restored. The header also includes the effective sandbox mode and the Codex account name when assigned.

```text
- Sandbox: workspace-write
```

Possible values are `read-only`, `workspace-write` and `full access`. Header fields are single-line; carriage returns, newlines and Unicode line/paragraph separators in descriptions and paths become spaces. Restoration reads fields only from the header before `## Task`, using CR/LF line boundaries. Duplicate fields and invalid Sandbox values are rejected. Task or answer text cannot supply report metadata. The header also records the isolation request.

Reports are written at spawn, as a run starts, once its thread is known and when it ends. A cut-off report includes a command to continue the thread. They survive session restarts and rewinds. Older reports without a Sandbox field restore as read-only.

Subagent tasks and files read by Codex go to OpenAI through your Codex account. Gemini receives Antigravity prompts and tool results. Copilot sends its prompts and tool results to the selected subscription model or the configured BYOK provider. The Strata model runs on the local endpoint. The main Claude session continues to go to Anthropic, including results delivered back to it.

The Codex process inherits Claude Code's environment, with Claude Code's own session variables and Anthropic credentials set to empty: `CLAUDECODE`, `CLAUDE_PID`, the `CLAUDE_CODE_*` messaging token and socket, OAuth token and scopes, account email, account, organization and session ids, entrypoint and IDE port, and `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN`. Codex has no use for them, and a command that prints its environment would pass them to another provider. Every other variable in your environment reaches Codex, as it would reach any tool you start from a terminal.

Reports can contain private source code, paths and other sensitive text. There is no automatic clean-up. Delete unneeded report files manually; deleting a report removes the plugin's saved thread lookup for that agent.

With `CODEX_SUBAGENTS_DEBUG=1`, the plugin writes `~/.claude/codex-subagents-debug.jsonl`. Treat the debug log as sensitive too. Review reports and logs before sharing them.

## Interface

Agent-tool tasks show their harness, such as `Copilot · <description>`. Agent rows show a dim line such as `Codex · <model> · <effort> · workspace-write` or `Copilot · local/qwen-local · high · workspace-write`. With multiple Codex accounts, Agent rows show the account, such as `Codex Second · gpt-6.2-sol · high · full access`. Fallback rows use `Gemini · gemini-4-neon-high · …`, `Copilot · auto · …` or `Local · strata/qwen4 · …`. Workflow rows group agents by the same routing details, with counts such as `agents: Gemini · gemini-4-neon-high · high · full access ×5`. The three most common combinations are shown first, followed by `+N more` when needed. Until agents are linked, the row shows the session settings prefixed with `agents: default`.

Before an Agent call spawns an agent, its row estimates model, effort and sandbox from the call. After spawn, the row shows the agent's current settings. A profile other than `standard` appears after the model and effort on Agent and Workflow rows. The interface reads model and effort defaults from Codex's config when the environment leaves them unset.

## Scheme

The mod reads the orchestration scheme v2 from `$ORCHESTRATION_HOME/scheme.json` (default `~/.orchestration/scheme.json`), and never writes it. See [docs/orchestration.md](../../../../../docs/orchestration.md) for the full contract.

- **What the mod reads:** `sources` (accounts, endpoints, `resets`, `reservePercent`, `off`), `subagents` (`enabled`, `sandbox`, ordered `levels` of executors with `agent`, `source`, `model`, `effort`, `models`, `tasks`, `clean`, `off`), the `claude-code` orchestrator's account and model chain, and `rules` (`guide`, `models` and optional `selection`).
- **When it is read:** at `session.start`, when composing subagent guidance, before each new subagent spawn and before the Claude chain moves a refused step to another model. Already-routed agents keep the scheme they were spawned with for the current session.
- **Claude as a leader:** setting `off: true` on its orchestrator entry uses ordinary Claude Code delegation and turns off this mod's routing guidance for new tasks.
- **Precedence:** a valid `scheme.json` is the source of truth for everything it covers; the matching `CODEX_SUBAGENTS_*` variables are ignored. `CODEX_SUBAGENTS=off` (kill switch), `CODEX_SUBAGENTS_DEBUG`, binary paths (`CODEX_SUBAGENTS_BIN`, `CODEX_SUBAGENTS_COPILOT_BIN`), `CODEX_SUBAGENTS_PROGRESS_MS`, `CODEX_SUBAGENTS_SYNC_INSTRUCTIONS` and `ANTHROPIC_BASE_URL` are still honoured, and `CODEX_SUBAGENTS_CLAUDE_CHAIN` is used when no `claude-code` orchestrator is declared in the scheme. A missing file silently uses the environment variables; invalid JSON, a wrong `version` or invalid fields show one toast per distinct file content and fall back to the environment for the whole file.
- **Cards and sources:** a card on a local source runs only that source's models: Claude Code there runs the gateway's `local`, Copilot runs its own provider's models, and other entries of the card's `models` list are ignored. A Codex card on an `api` or `local` source is skipped. A card's effort does not change a Gemini model whose id ends in an effort (`gemini-4-neon-high`); only the agent's own effort picks another variant. Native Claude runs only on the leader's signed-in Claude account, and on read-only routes only for a built-in read-only agent or plan mode, because Claude sets its permissions before routing. A native card whose account or model is spent, or whose source has a reserve, is checked along the levels like any other card. Without a scheme file a spent model still moves to the next model of the leader's chain. A running agent changes its model only to one its own card runs.
- **Shared state:** source exhaustion, Codex reset attempts and spent Claude models are shared through `$ORCHESTRATION_HOME/usage.json` under an exclusive `usage.json.lock` (stale after 10 seconds) using atomic renames. A mark on one source blocks every source of the same account: Codex sources with the same ChatGPT account ID or named as one login by the reserve snapshot, and subscriptions of one vendor (Anthropic, Google, GitHub), as the core router groups them. On first run without `usage.json`, existing `~/.claude/codex-subagents/accounts.json` and `claude-limits.json` are imported automatically. Claude subscription rate-limit windows (`5h`, `week`) reported by the session are written atomically to `$ORCHESTRATION_HOME/claude-usage.json` when they change.

### Starting the local service

Autostart is off unless `subagents.autoStartLocal` is `true`. When that key is absent, the legacy `autoStartQwen4` and then `autoStartCyberfrost` are read; an explicit `autoStartLocal: false` wins. It applies only to a `strata` source at the standard loopback address `http://127.0.0.1:8081` (or `localhost`, with an optional `/v1`).

When a local agent is admitted and the health check fails, the mod runs your own program `$ORCHESTRATION_HOME/start-local` (`start-local.exe` on Windows) by its absolute path, without arguments and without a shell, then waits up to five minutes for `/health` to report `loaded: true`. The mod ships no start script. Without the file, it works with an already running service. Outside Windows the program runs only if it is a regular executable file directly in the orchestration home, and both belong to you or root and are not writable by group or others; otherwise it is skipped with a toast.

A Codex card with `model: "config"` runs the Codex CLI's configured default without `-m` and accepts no tagged model.

### Model selection

Without `rules.selection`, the mod follows the existing level and model rules. In `lead` mode, Claude uses the task, free-form model tags and optional strengths and limitations to select a preferred model. It sends `[route-model: <id>]` and can include `[route-tags: tag1, tag2]` and `[route-reason: <short reason>]`. The order breaks ties. In `priority` mode, the mod follows the configured order. In `local` mode, it sends the task and model preferences to an enabled Strata endpoint on loopback. If either automatic selection mode yields no model, the mod uses the configured default and then the available models in order. A profile keyed by a Claude alias (`opus`) is the profile of its model (`claude-opus-5-5`): the first of them keeps its place and the other adds its tags and notes. Any model id the scheme accepts works, `qwen3:32b` and `claude-opus-5-5[1m]` included; a malformed profile is skipped alone. All tags and notes of a profile reach the model selection.

An explicit `[model: <id>]` with model selection enabled restricts a new subagent to that model. When an account is unavailable, the mod tries other eligible accounts for the model before considering alternatives allowed by the selection mode. A positive subscription reserve stops new subagents from using an account when a quota window reaches the threshold or current usage cannot be verified. Codex homes signed into the same account share the highest configured reserve. The report records the requested model, selected account and fallback reasons as available.

`smart` mode selects models exactly as `lead` does and adds Primary Agent guidance: Claude stays responsible for the result, keeps key decisions and complex edits, and delegates verifiable work after weighing the risk. The mod gives Claude no Codex model statistics.

## Environment variables

When a valid `scheme.json` is present, it takes precedence over the routing variables below; `CODEX_SUBAGENTS=off`, `ORCHESTRATION_HOME`, debug, binary paths and progress interval still apply.

| Variable | Effect |
| --- | --- |
| `ORCHESTRATION_HOME` | Directory containing `scheme.json`, `usage.json` and `claude-usage.json`. Defaults to `~/.orchestration`. |
| `CODEX_SUBAGENTS` | Set to `off` to disable routing and use Claude subagents again (overrides `subagents.enabled`). |
| `CODEX_SUBAGENTS_SYNC_INSTRUCTIONS` | Set to `1` to copy the default Codex home's `AGENTS.md` into account homes before each run. Off by default; homes are not changed. Honoured with a scheme too. |
| `CODEX_SUBAGENTS_CLEAN` | Set to `0` to disable Codex clean-mode overrides. On by default. |
| `CODEX_SUBAGENTS_ACCOUNTS` | Ordered `Name=path;Name=path` list of signed-in Codex homes. |
| `CODEX_SUBAGENTS_RESET_ACCOUNTS` | Comma-separated account names eligible for automatic earned resets. Disabled by default. |
| `CODEX_SUBAGENTS_MODEL` | Default Codex model for agents without a `[model: <slug>]` tag. Unset or `config`: use Codex's configuration without passing `-m`. |
| `CODEX_SUBAGENTS_EFFORT` | Default effort for agents without their own level. Unset or `config`: use Codex's configuration without an effort override. |
| `CODEX_SUBAGENTS_SANDBOX` | Unset or `workspace-write`: sandbox writing agents. `full-access`, `bypass`, `danger-full-access`: full access for writing agents. `read-only`: all agents read-only. Other values: warn once and fall back to `workspace-write`. |
| `CODEX_SUBAGENTS_BIN` | Path to the Codex executable. On Windows, the plugin can find the native `codex.exe` shipped by npm. |
| `CODEX_SUBAGENTS_FALLBACK` | Ordered fallback list from `antigravity`, `copilot`, `local`, `claude`. Unset or empty: no fallback. |
| `CODEX_SUBAGENTS_CLAUDE_MODEL` | Claude model for code-writing agents past the CLI fallbacks. Defaults to `claude-sonnet-5-5`. |
| `CODEX_SUBAGENTS_CLAUDE_CHAIN` | Comma-separated Claude models a step moves along when the usage for its model is spent. An unset variable supplies no additional models. `off` turns the switch off. Works with `CODEX_SUBAGENTS=off` too. |
| `ANTHROPIC_BASE_URL` | When it points at a running limit gateway on localhost, `[model: local]` and the read-only fallback use the gateway's local model. |
| `CODEX_SUBAGENTS_COPILOT_MODEL` | Subscription model for the Copilot fallback. Defaults to `auto`. |
| `CODEX_SUBAGENTS_COPILOT_BIN` | Path to the GitHub Copilot CLI executable. On Windows, the plugin selects the native `copilot.exe` from `where.exe copilot`. |
| `COPILOT_PROVIDERS_CONFIG` | Path to the Copilot BYOK registry. |
| `COPILOT_HOME` | Copilot CLI home directory. The plugin looks for `providers.json` here when no file path is set explicitly. |
| `CODEX_SUBAGENTS_PROGRESS_MS` | Least time between progress lines streamed from CLI output. Defaults to `60000`. |
| `CODEX_SUBAGENTS_DEBUG` | Set to `1` to write `~/.claude/codex-subagents-debug.jsonl`. |

## Limits

- Codex receives the task, not Claude's conversation, agent system prompt, tools, skills or MCP servers. Teammate messaging tools are not bridged.
- Skills with `context: fork` stay on Claude.
- Workflow `agent()` worktree isolation is not applied.
- A message to a running agent waits for the current run. The CLI process lives only as long as the Claude session.
- A workflow effort equal to the session's effort is not detected as an override. Use an `[effort: X]` tag.
- A Codex thread keeps its working directory across messages.
- Progress and “files changed” lists use the CLI's own data. Codex reports file-change events and Copilot provides a file list in its final result.

## License

[MIT](LICENSE). The plugin was named `codex-subagents` before 0.9.0.
