# Changelog

## Unreleased

- Resolve the `opus` alias to `claude-opus-5-6` in routing, model profiles and concurrency limits.

- **Breaking for local autostart:** the mod no longer runs the bundled app helper or `%LOCALAPPDATA%\Programs\llama.cpp\qwen4-server.ps1`. With `subagents.autoStartLocal` (or the legacy `autoStartQwen4`/`autoStartCyberfrost`) set to `true` and Strata on `127.0.0.1:8081`, it runs the user's own `$ORCHESTRATION_HOME/start-local` (`start-local.exe` on Windows) without arguments or a shell, after an ownership and permission check outside Windows. Without the file, an already running service is used.
- Protect the default `CODEX_HOME` and every source on its ChatGPT account from automatic resets, like `Main`, and re-read the default login just before a reset. Remove the hard-coded `account-2` home fallback.
- A Codex card with `model: "config"` runs the CLI default without `-m`.
- **Breaking:** copy the default `AGENTS.md` into account homes only with `CODEX_SUBAGENTS_SYNC_INSTRUCTIONS=1`. By default no home is changed and existing copies stay as they are.
- **Breaking:** the plugin no longer assumes a fallback harness or a Claude model chain. Configure them in `scheme.json` or through the environment. Set `CODEX_SUBAGENTS_FALLBACK=antigravity,copilot,local,claude` and `CODEX_SUBAGENTS_CLAUDE_CHAIN=claude-fable-5-2,claude-opus-5-6,claude-sonnet-5-5` for the previous behaviour. Explicit `[model: …]` tags still route directly.
- Slot-limit and local start errors are now in English.
- Point install, issue and security links at `Xopoko/AgentProfiles` and document the move from the standalone `subagents-on-codex` marketplace.

- Share per-model concurrency limits with AgentProfiles across Codex and Claude Code. Show the authorized limits in the main agent’s instructions and return the configured limit when all slots are busy.

- Allow full access for writers on individual CLI cards. Check the card’s permission again on resume and fallback.

- Accept `rules.selection.mode: "smart"`: models are chosen as in `lead`, with short Primary Agent guidance on responsibility, delegation and risk.

## 0.22.1 — 2026-12-13

- Close the report of an agent that runs in the Claude Code loop when its turn ends. Such an agent hands its result back through a tool call, so its last step left the report running, and History later counted the run as interrupted. The report now keeps the hand-back its spawner got or the structured result as JSON, and ends completed, cut off after an interrupt, or failed with the refusal or API error as the reason. A resumed agent's report reopens before its first request. An agent the mod lost to a reload is restored from its report first, unless routing is off.
- Keep the reason in the report of an agent that moved to the Claude Code loop. Every later write of its report dropped it, so History did not count the move.

## 0.22.0 — 2026-12-13

- Resume native routing after reloads, keep reports current during tool calls and reject incompatible Claude subscriptions.
- Preserve exact Claude reset times and publish the latest measurement even when usage stays the same.
- Keep the scheme's sandbox and routing switch when a card is broken. Skip bad entries, use the first enabled Claude leader and stop routing on unreadable or unsupported schemes.
- Move on after a missing CLI or a confirmed Claude limit, including a refusal after work has started. Reports explain skipped Claude accounts, unavailable gateways and read-only restrictions.
- Refresh running reports and Claude usage. Keep the longer account limit, flag estimated resets and recognize compound delays and clock times. Share marks by current login and read older Claude model keys.
- Match the core's effort and alias choices, recheck the local gateway and restore Copilot models with Ollama tags.

## 0.21.0 — 2026-12-13

- Route like the core router in level mode too. Native Claude runs only on the leader's Claude account and, for a read-only task, only where Claude itself restricts writes. A spent Claude model, a spent account or a reserve on a native card no longer starts Claude directly, also from a workflow's first message: the task goes on along the levels instead of to the leader's chain. Without a scheme file a spent model still moves down the chain.
- After a skipped Copilot or Gemini card, Codex runs its own model instead of the skipped card's. A running agent changes its model only to one its own card runs.
- A card on a local source runs only that source's models: Copilot on Strata takes no other provider's models, Claude Code there runs only `local`. With a scheme, `[model: local]` no longer means Strata's `qwen4`. A Codex card on an `api` or `local` source is skipped.
- A mark on one source blocks every source of the same account: Codex homes with one login and subscriptions of one vendor, as in the core router. The reset check counts those as spent.
- Model profiles accept every id the scheme does (`qwen3:32b`, `claude-opus-5-5[1m]`); a bad profile is skipped instead of dropping the whole scheme. An alias profile (`opus`) merges into its model's profile. All 32 tags and full notes reach the model selection.
- A card's effort no longer replaces the effort in a Gemini model id such as `gemini-4-neon-high`; a task effort still picks the variant.
- Codex's exact `usage_limit_reached` on stderr moves the agent on even when its JSON error is generic.
- Workflow rows count agents that run in the Claude Code loop.

## 0.20.2 — 2026-12-13

- A scheme card with a set model runs only that model; its `models` list allows more. Before, a Codex card took any model of its account by tag, so a stale `[model: …]` ran a model that was on no card.
- A tagged model that no card on the scheme runs warns once and is replaced by the scheme's choice instead of failing the task. Reports record it as `model-not-on-scheme`.

## 0.20.1 — 2026-12-12

- Keep the scheme’s file access setting when switching to Antigravity or Copilot.
- Prefer assigned accounts for explicit model requests and ignore Codex quota windows after reset.
- Track Gemini and Claude/GPT limits independently in Antigravity.
- Probe Strata at the correct health endpoint for URLs ending in `/v1`.
- Preserve routing details for long task descriptions and tags.

## 0.20.0 — 2026-12-12

- Choose subagent models by free-form tags and optional notes in Claude Code or on a local Strata model. The configured model order can also be used directly.
- Try compatible accounts for the chosen model before moving to another model. An explicit model request stays on that model.
- Skip exhausted accounts and protect the configured subscription reserve, including across Codex homes signed into one account.
- Record model choices, accounts and fallback reasons in agent reports.

## 0.19.1 — 2026-12-12

- Drop a Codex source's exhaustion mark once its live limits show an early reset: every window under 90% and none ending at the marked time. The first sight of a mark starts its clock and live limits are read every ten minutes after, so routing past a spent account still opens no app-server each time. Before, a reset ahead of schedule left both accounts skipped until the old mark ran out.

## 0.19.0 — 2026-12-11

- Route subagents by orchestration scheme v2 (`$ORCHESTRATION_HOME/scheme.json`, default `~/.orchestration/scheme.json`), replacing the 0.18.0 v1 settings file. Any supported agent (`codex`, `antigravity`, `copilot`, `claude-code`) can stand on any level; unsupported agents such as `opencode` are skipped with a single debug event and no toast. Missing or invalid scheme files fall back to the existing environment behaviour (synthesised into the same internal scheme), with one toast per distinct invalid content, while `CODEX_SUBAGENTS=off` remains a kill switch.
- Follow the v2 routing contract: filter executors by `off`, source `off`, `tasks` (`all` | `writers` | `read-only`) and gateway availability for `local`; route named models (`[model: …]` and aliases) to the first non-exhausted offering executor and substitute the next eligible executor after the first offering one on exhaustion; pass `--model` directly to Antigravity; keep Codex probes, usage watch and earned resets keyed by source ID with `Main` — and any Codex home sharing Main's ChatGPT account ID in `auth.json` (falling back to an account manager's `account-2` home), or with unreadable `auth.json` — always guarded from resets even when `resets: true` is set.
- Read the Claude limit chain from the `claude-code` orchestrator's enabled `models` in `scheme.json` (falling back to `CODEX_SUBAGENTS_CLAUDE_CHAIN` when absent), and compose the `prompt.compose` section from the mod's tag syntax, `rules.guide` and `rules.models` filtered to models offered by enabled executors.
- Move shared usage state to `$ORCHESTRATION_HOME/usage.json` under an exclusive `usage.json.lock` (stale after 10 s) with atomic renames, migrating `~/.claude/codex-subagents/accounts.json` and `claude-limits.json` on first run. Write Claude subscription rate-limit windows (`5h`, `week`) from `session.measure` / `$.session.usage()` atomically to `$ORCHESTRATION_HOME/claude-usage.json` when they change.
- Add `- Executor:`, `- Source:`, `- Level:`, `- Orchestrator: claude` and `- Started:` fields to CLI and native agent reports while continuing to restore older reports without them.

## 0.18.0 — 2026-12-11

- Read settings from `<config dir>/codex-subagents/config.json` (`CLAUDE_CONFIG_DIR` or `~/.claude`), overriding matching environment variables while keeping omitted keys from the environment. Ignore entries marked `"off": true`, ignore invalid files or individual bad keys with a single toast per distinct content, and treat a missing file silently.
- Re-read the settings file before each new agent spawn and before the Claude chain moves a refused step to another model, so changes take effect without restarting the session while already-routed agents keep their original harness, account, model and sandbox.
- Turn Codex off when `codex.accounts` is present with an empty list or every account marked `"off": true`: untagged agents go straight to the fallback chain without probing or launching Codex, and reports and failure messages state that Codex is turned off in the settings.

## 0.17.0 — 2026-12-09

- Copy the default Codex home's `AGENTS.md` into an account home before each run there, so subagents in separate account homes get the global instructions. A copy carries a marker line and follows the original; an `AGENTS.md` written into the home by hand stays.
- Move an agent only down the Claude chain when its model's usage is spent, so a Sonnet agent no longer moves up to Fable and spends the main session's usage. The main session still moves to any free model.
- Show the "install the CLI / `codex login`" hint only when the harness process did not start. A missing worktree, an unreadable report or a Strata failure no longer suggests reinstalling Codex.
- Build the orchestrator's system prompt section from the settings: it names only the fallbacks that are on, mentions the Claude fallback only when `claude` is in `CODEX_SUBAGENTS_FALLBACK`, and no longer contradicts itself about code changes on the local model.

## 0.16.0 — 2026-12-08

- Keep the main session and Claude agents going when the subscription's usage for their model is spent: the step moves to the next model of `CODEX_SUBAGENTS_CLAUDE_CHAIN` (Fable 5.2, Opus 5.5, Sonnet 5.5), with the refusal hidden and a toast naming the switch. A one-token probe tells a usage limit from other failures. Spent models are shared by sessions through `~/.claude/codex-subagents/claude-limits.json` and tried again after 30 minutes. This works in the Claude desktop app, which keeps its sessions off a custom `ANTHROPIC_BASE_URL`.

## 0.15.0 — 2026-12-08

- Skip a Codex account whose usage window is full before starting on it, and check a running account every five minutes. Codex keeps going on paid credits without a usage-limit error, so a spent account used to drain credits. When every account is spent, a reset credit keeps the run going; otherwise the run moves on.
- Run subagents in the Claude Code loop: `[model: sonnet]` and other Claude models, and `[model: local]` or `[model: qwen4]` on the limit gateway's local model when `ANTHROPIC_BASE_URL` points at it. The routing survives reloads through a short report.
- Add the `claude` fallback after the CLI fallbacks, on by default: code-writing agents run on `CODEX_SUBAGENTS_CLAUDE_MODEL` (Sonnet 5.5), read-only agents on the gateway's local model. Add a system prompt section telling the orchestrator how to brief and check local agents.

## 0.14.1 — 2026-12-08

- Keep running agents alive across a hot reload of the mod. The minute heartbeat now re-arms `clock.after` instead of `clock.every`, which stops at a reload while the old run goes on, so the engine used to cut every running agent off ten minutes after a plugin install or update. Harness output also streams a progress line at least once a minute (`CODEX_SUBAGENTS_PROGRESS_MS`), so an active run stays alive even without ticks.

## 0.14.0 — 2026-12-08

- Enable Codex's advertised `prefer_mxc` feature on Windows starts and resumes, including with clean mode off. This lets sandboxed shell commands run in account homes without elevated sandbox setup. Suppress the unstable-feature warning.
- Select AgentProfiles layers with `[profile: <name>]` or the nearest `.agent-profile`. Keep the profile on resumes, check it again on account changes and show it in reports and rows. Allow the profile's plugins, skills and MCP configuration while retaining the other clean-mode feature disables.
- Install the mod from the `agentprofiles` marketplace in `Xopoko/AgentProfiles`.

## 0.13.0 — 2026-12-08

- Fall back to Antigravity Gemini Neon, GitHub Copilot CLI and local Strata BYOK when Codex accounts are exhausted and no reset succeeds. Configure the order with `CODEX_SUBAGENTS_FALLBACK` and the subscription model with `CODEX_SUBAGENTS_COPILOT_MODEL`.
- Persist harness exhaustion and carry the original task and last answer into new sessions when follow-ups have to move. Keep workflow schema corrections and nudges working across harnesses, and show active routing in reports and rows.
- Start Windows Strata on demand and queue local agents. Disable custom instructions and built-in MCP servers on all Copilot runs.

## 0.12.0 — 2026-12-07

- Start and resume Codex agents with a smaller context. Disable supported optional features, skill instructions and MCP servers by default. Set `CODEX_SUBAGENTS_CLEAN=0` to opt out.
- Route Codex agents through ordered account homes. Keep exhaustion across reloads, move follow-ups to a new thread when changing accounts and show the account in reports and agent rows.
- Check earned reset credits when all accounts are exhausted. The default reset account is Second. Main requires a manual reset.

## 0.11.2 — 2026-12-07

- Allow six StructuredOutput correction requests per agent turn instead of three. The correction request says that the schema is not visible and that the validator reports only some errors, and asks for exact field names, allowed values and single strings.

## 0.11.1 — 2026-12-07

- Show Workflow agent counts by harness, model and effort. Refresh the counts when routing changes and mark the session settings as default until agents are linked.

## 0.11.0 — 2026-12-06

- Route agents tagged with a configured BYOK model to GitHub Copilot CLI. Use `[model: <id>]` for a unique ID or `[model: <provider>/<id>]` to select its provider. Untagged agents still use Codex.
- Keep Copilot sessions across messages and report restores. Show the CLI in Agent labels and keep each agent on the same CLI after its first run.
- Apply Copilot permission flags for each sandbox mode, map `ultra` to `max` and store oversized prompts in task files. Set `CODEX_SUBAGENTS_COPILOT_BIN` to override the executable.

## 0.10.0 — 2026-12-06

- Choose a per-agent Codex model with `[model: <slug>]` in Agent and workflow prompts or later messages. Model and effort tags can share a line. Each Agent row shows its effective model, and reports preserve an explicit choice across restores.
- Validate model tags against Codex's cache when available, warn once per unknown slug and use the default model. Fit effort to the chosen model's supported levels.

## 0.9.1 — 2026-11-16

- **Security:** Keep Claude Code's session variables and Anthropic credentials out of the Codex process. `CLAUDECODE`, `CLAUDE_PID`, the `CLAUDE_CODE_*` messaging token and socket, OAuth token and scopes, account email and ids, session ids, entrypoint and IDE port, `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` are set to empty. Before, a Codex agent inherited them, and a command that printed its environment could send them to OpenAI. Other variables pass through unchanged.

## 0.9.0 — 2026-11-16

- **Breaking:** Rename the project, plugin and marketplace from `codex-subagents` to `subagents-on-codex`. Existing users must uninstall `codex-subagents@codex-subagents`, remove the old marketplace and install from `Xopoko/subagents-on-codex`. Environment variables, report paths and debug log paths keep their existing names.
- **Breaking:** Writing agents now default to Codex's `workspace-write` sandbox with no approval prompts. Full access requires `CODEX_SUBAGENTS_SANDBOX=full-access` (aliases: `bypass`, `danger-full-access`). `read-only` forces all agents read-only. Invalid values warn once per session, log the fallback and use `workspace-write`. Codex keeps `.git` read-only in this sandbox, so sandboxed agents no longer commit; the orchestrator does, or full access is set.
- **Breaking:** Unset model and effort now use Codex's configuration instead of pinning `gpt-6.1-sol` and `high`. `config` still selects Codex's configuration. Per-agent effort still overrides the default. Effort fitting uses the resolved model's cache entry; without one, levels pass unchanged.
- **Breaking:** Restoring a report without a Sandbox field, including reports from 0.8.0 and earlier, makes that agent read-only.
- Keep read-only status sticky across resumes. Check built-in types, parent plan mode at spawn and resume, agent definition permission mode and tool restrictions, forced read-only mode and restored reports. Resolve definition restrictions before the agent starts. Cache definition lookups by type, with project definitions taking precedence and plugin definitions selected from the most recently modified version folder.
- Record Agent worktree isolation requests and keep them in reports. Before every new Codex thread, require a linked worktree named in the agent's initial messages; without one, fail instead of running Codex in the main checkout.
- Use the first turn's text for workflow agents when available, falling back to their spawn prompt. Strip effort tags from the selected prompt. Agent-tool agents keep using their spawn prompt.
- Return explicit agent failures when Codex cannot start, a saved report cannot be read, or an unexpected routing error occurs, instead of falling through to Claude. Include installation, `codex login` or executable-path guidance. Aborted steps end quietly.
- Write each agent's report at spawn, so a reload can always restore it. Loops with no report (engine forks, skills with `context: fork`) stay on Claude.
- Close the inner Codex generator when delivery ends early, allowing heartbeat and process-stream cleanup. Remove delivery outcomes once read.
- Limit StructuredOutput correction requests to three per agent turn, including engine nudges. Once exhausted, reuse the last JSON or end with text without another Codex run.
- Add the effective Sandbox mode and the isolation request to report headers. Make header fields single-line (including Unicode line separators), restore metadata only from the header before `## Task`, and reject duplicate fields and invalid Sandbox values.
- Show the spawned agent's actual sandbox and effort on its Agent row, refreshed when they change; keep an estimate before spawn.
- Add behaviour tests (`claude plugin test plugins/subagents-on-codex`).
- Prepare public installation, safety, privacy and migration documentation. Include the MIT license in the installed plugin folder.

## 0.8.0 — 2026-11-14

- Let the orchestrator choose per-agent reasoning effort through the Agent tool, workflow `agent()` options or an `[effort: X]` tag in prompts and messages.
- Fit effort to levels supported by the model and preserve it in reports for restoration.

## 0.7.0 — 2026-11-14

- Restore an existing agent's Codex thread, directory and task from its report after a session restart or mod reload. Later messages continue that thread instead of starting over.

## 0.6.0 — 2026-11-14

- Save each agent's task, status, working directory, Codex thread id and final answer in `~/.claude/codex-subagents/reports/<agent id>.md`.
- Write reports as runs start and finish. Mark a run completed only after Codex sends `turn.completed`, and provide continuation instructions for cut-off runs.

## 0.5.0 — 2026-11-14

- Stream a progress heartbeat once a minute while Codex runs. This prevents the engine's 10-minute response-stream silence timeout while the process and session keep running.

## 0.4.0 — 2026-11-14

- Make full access the default for writing agents, with `CODEX_SUBAGENTS_SANDBOX=workspace-write` available to retain the sandbox. Read-only agents stay read-only.
- Run Agent calls requesting worktree isolation in the engine-created worktree, using its environment block.

## 0.3.0 — 2026-11-14

- Default subagents to `gpt-6.1-sol` with `high` reasoning effort.
- Add `CODEX_SUBAGENTS_MODEL` and `CODEX_SUBAGENTS_EFFORT` overrides; `config` selects Codex's own configuration.

## 0.2.0 — 2026-11-14

- Label Agent-tool tasks `Codex · <description>`.
- Show Codex model, reasoning effort and sandbox beneath Agent and Workflow rows, using Codex's config for display.

## 0.1.0 — 2026-11-14

- Initial release as `codex-subagents`: route Agent-tool subagents, teammates and Dynamic Workflow agents through `codex exec --json`, with later messages continuing the Codex thread.
- Keep the main Claude session unchanged. Deliver results through SubagentHandback or StructuredOutput, with schema correction requests.
- Use read-only sandboxing for built-in research agents and plan mode, and `workspace-write` for other agents.
- Add routing disable, Codex executable and debug log environment options.
