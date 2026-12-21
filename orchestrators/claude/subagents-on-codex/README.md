# subagents-on-codex

Run Claude Code subagents on the OpenAI Codex CLI by default. A model tag can select a BYOK model through GitHub Copilot CLI. Claude keeps planning, delegating and reviewing.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

The mod lives in [Xopoko/AgentProfiles](https://github.com/Xopoko/AgentProfiles) under `orchestrators/claude/subagents-on-codex` and installs from the `agentprofiles` marketplace at that repository root.

The mod routes delegation in the engine. A subagent runs through the selected CLI and comes back to Claude as an ordinary subagent result.

## What changes for you

- Built-in Explore, Plan and general-purpose agents, plugin agents, teammates and workflow agents use the same routing.
- You keep the Agent tool, task list and SendMessage. Tasks appear as `Codex · <description>` or `Copilot · <description>`. Agent rows show the active CLI, model, effort and sandbox when available.
- Dynamic Workflow `agent()` schema outputs return through `StructuredOutput`, with up to three correction requests per agent turn.
- Starting with 0.20.0, an AgentProfiles scheme can choose models from free-form tags and notes, reserve subscription quota, and record why it switched accounts or models.
- Use `[model: <slug>]` at the start of a line in an Agent prompt, workflow prompt or message. A match in Copilot's `providers.json` selects Copilot. Use `[effort: X]` or the Agent tool's `effort` to set reasoning effort.
- Writing agents default to `workspace-write`. Read-only agents stay read-only. CLI failures return as agent errors.

## Quick start

In Claude Code, use the one-step install command (this syntax requires 2.1.275 or later):

```text
/plugin install subagents-on-codex --marketplace Xopoko/AgentProfiles
```

Or add the marketplace and install in two steps:

```text
/plugin marketplace add Xopoko/AgentProfiles
/plugin install subagents-on-codex@agentprofiles
```

From a shell:

```sh
claude plugin marketplace add Xopoko/AgentProfiles
claude plugin install subagents-on-codex@agentprofiles
```

From a local checkout of AgentProfiles, use its path instead of `Xopoko/AgentProfiles`, for example `claude plugin marketplace add ./AgentProfiles`.

Requirements:

- Claude Code with the Mods API and plugin support.
- Codex CLI installed and logged in with `codex login`.
- For tagged Copilot agents, GitHub Copilot CLI and a configured BYOK model. [Copilot setup and example](plugins/subagents-on-codex/README.md#github-copilot-cli).

Tested on Windows 11 with Claude Code 2.1.321 and Codex CLI 0.166.0. macOS and Linux are untested.
On Windows, the mod can find the native `codex.exe` shipped by the npm package.

Try a read-only lookup in your project:

```text
Use an Explore subagent to find the test entry points in this repository, then summarize its findings.
```

The task appears as `Codex · <description>`, and its Agent row shows `read-only` in the dim line.
Codex receives the task prompt; Claude's agent system prompt, tools and parent conversation are not transferred.

## How it works

```mermaid
flowchart TD
    A["Claude main session"] --> B["Agent tool / workflow agent() / teammate"]
    B --> C["Mod's turn.step hook"]
    C --> D["codex exec --json in the agent's working directory"]
    C --> G["Copilot CLI for a matching BYOK model tag"]
    D --> E["Result via SubagentHandback or StructuredOutput"]
    G --> E
    E --> F["Claude reads the result"]
```

The mod streams a progress heartbeat once a minute to prevent the engine's 10-minute timeout for a silent response stream. Running agents keep it through a hot reload of the mod, such as a plugin install or update.
SendMessage follow-ups continue the same Codex thread or Copilot session, including after a restart when its saved report is available.
Reports on disk keep the task, answer, working directory, harness and thread or session ID.

The `opus` alias selects Opus 5.6 (`claude-opus-5-6`). See the [reference](plugins/subagents-on-codex/README.md#how-it-works) for routing and result delivery.

## Safety and data

Writing agents use Codex's `workspace-write` sandbox by default. `CODEX_SUBAGENTS_SANDBOX=read-only` makes all agents read-only.
Both sandbox modes run without approval prompts.

Explore, Plan, plan mode and definitions without write-capable tools are classified as read-only.
Once an agent is read-only, follow-ups cannot make it writable, even with full access configured.

In AgentProfiles, you can give one CLI card full access for writing tasks with `bypassPermissions: true`. When an agent switches cards, the next card supplies its own permissions. Native Claude agents inherit Claude's permissions.
Without an AgentProfiles scheme, set `CODEX_SUBAGENTS_SANDBOX=full-access` for all writers. Codex uses `--dangerously-bypass-approvals-and-sandbox`.
Codex intends that flag solely for externally sandboxed environments.

Claude Code's permission rules and hooks do not govern Codex commands. Network access follows Codex's own configuration.
Codex keeps `.git` read-only in `workspace-write`, so sandboxed agents edit files and Claude commits.
Agents can commit with full access.

An Agent call requesting worktree isolation requires a verified linked worktree before either CLI runs.

Subagent tasks and files Codex reads go to OpenAI under your Codex account and its terms.
Copilot sends prompts and tool results to the model provider configured for that agent.
The main Claude session and returned agent results go to Anthropic.

Claude Code's session variables, including messaging tokens, OAuth data, account email and session IDs, are blanked in the Codex process.
Anthropic credentials are blanked too. Other environment variables pass through.

Reports contain full task and answer text in `~/.claude/codex-subagents/reports/`.
There is no automatic clean-up; delete unneeded reports manually.
`CODEX_SUBAGENTS_DEBUG=1` also writes `~/.claude/codex-subagents-debug.jsonl`.
Treat reports and logs as sensitive and review them before sharing.

See [sandbox modes](plugins/subagents-on-codex/README.md#sandbox-modes), [worktrees](plugins/subagents-on-codex/README.md#worktrees) and [reports and privacy](plugins/subagents-on-codex/README.md#reports-and-privacy) for details.

## Configuration

Set environment variables before starting Claude Code:

| Variable | Values and effect |
| --- | --- |
| `CODEX_SUBAGENTS` | Unset: routing enabled. `off`: return subagents to Claude. |
| `CODEX_SUBAGENTS_SANDBOX` | Unset or `workspace-write`: sandbox writers. `read-only`: all agents read-only. `full-access` (aliases `bypass`, `danger-full-access`): writers run without sandbox or approvals. Other values warn and fall back to `workspace-write`. |
| `CODEX_SUBAGENTS_MODEL` | Unset or `config`: use Codex's configuration. Otherwise, set a default Codex model ID. A `[model: <slug>]` tag takes precedence. |
| `CODEX_SUBAGENTS_EFFORT` | Unset or `config`: use Codex's configuration. Levels: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`, subject to model support. Per-agent effort takes precedence. |

See the [environment variable reference](plugins/subagents-on-codex/README.md#environment-variables) for `CODEX_SUBAGENTS_BIN`, `CODEX_SUBAGENTS_COPILOT_BIN` and `CODEX_SUBAGENTS_DEBUG`.

## When to use something else

- [SSS135/claude-code-codex-plugin](https://github.com/SSS135/claude-code-codex-plugin/blob/main/README.md) adds `codex:*` agent types alongside Claude's agents. Choose it for optional Codex agents or live steering of a running turn.
- [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc/blob/main/README.md) is OpenAI's official plugin. Choose it for explicit commands such as `/codex:review` and `/codex:rescue`, plus background jobs.
- [xuio/claude-code-codex-subagents](https://github.com/xuio/claude-code-codex-subagents/blob/main/README.md) exposes Codex through MCP tools such as `codex_task`. Choose it when you want Claude to call Codex tools.

## Limitations

- Only Windows 11 has been tested with the versions listed above. macOS and Linux remain untested.
- Codex receives the task prompt. The agent definition's system prompt, tools, skills, MCP servers and parent conversation are not transferred. Codex uses its own tools and configuration.
- A message to a running agent waits until the current Codex run ends. Live steering is not available.
- Workflow `agent()` worktree isolation is not applied; those agents use the session directory.
- Skills with `context: fork` stay on Claude, as do the engine's own compaction and memory forks.
- The Codex process ends with the Claude session. The heartbeat does not make it a detached job.

See the [full limits](plugins/subagents-on-codex/README.md#limits) before relying on a particular workflow.

## FAQ

### Does it save my Claude usage?

There are no measured savings figures. Delegated work uses your Codex plan and its limits; planning and review still use Claude.

### Is this allowed by the terms of service?

The mod uses the Claude Code Mods API and runs the local Codex CLI under your own Codex login.
The project makes no claim of approval by Anthropic or OpenAI.

### What happens to the agent's instructions and tools?

Codex gets the task prompt. Claude's agent system prompt, tools, skills, MCP servers and parent conversation are not copied.
Codex uses its own tools and configuration. Include the context needed for the job in the task prompt.
Claude's teammate messaging tools are not bridged into Codex.

### What about macOS and Linux?

Both are untested. Test reports with OS and CLI versions are welcome in [issues](https://github.com/Xopoko/AgentProfiles/issues).

### Can agents commit?

In `workspace-write`, `.git` is read-only, so sandboxed agents cannot stage or commit.
Let Claude review and commit their changes, or set `CODEX_SUBAGENTS_SANDBOX=full-access` for writing agents that need to commit.
Read-only agents remain read-only with that setting.

## Move from the standalone marketplace

Earlier releases were installed from the `Xopoko/subagents-on-codex` marketplace. Switch to the AgentProfiles marketplace:

```text
/plugin uninstall subagents-on-codex@subagents-on-codex
/plugin marketplace remove subagents-on-codex
/plugin marketplace add Xopoko/AgentProfiles
/plugin install subagents-on-codex@agentprofiles
```

`CODEX_SUBAGENTS_*` variables, the AgentProfiles scheme, Copilot `providers.json`, reports and debug logs live outside the plugin folder and keep working.

## Upgrade from codex-subagents

Before 0.9.0, the plugin and marketplace were called `codex-subagents`. Remove the old installation, then install the new one:

```text
/plugin uninstall codex-subagents@codex-subagents
/plugin marketplace remove codex-subagents
/plugin marketplace add Xopoko/AgentProfiles
/plugin install subagents-on-codex@agentprofiles
```

Existing `CODEX_SUBAGENTS_*` variables, report paths and debug log paths keep their names.
Older reports without a Sandbox field restore agents as read-only.
Writers now default to `workspace-write`; model and effort come from Codex's config unless overridden.
See the [0.9.0 changes](CHANGELOG.md#090--2026-11-16).

## Development

From `orchestrators/claude/subagents-on-codex` in AgentProfiles:

```sh
claude plugin test plugins/subagents-on-codex
claude plugin validate plugins/subagents-on-codex
```

The behaviour tests use the engine's test kit with fake Codex and Copilot processes.
See [CONTRIBUTING.md](CONTRIBUTING.md) for local development and [SECURITY.md](SECURITY.md) for private vulnerability reports.

## License and affiliation

Created by [Xopoko](https://github.com/Xopoko). The mod is free and open source.

[MIT](LICENSE). This project is independent and is not affiliated with or endorsed by Anthropic or OpenAI. Claude, Claude Code and Codex are trademarks of their respective owners.
