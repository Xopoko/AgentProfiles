<h1 align="center">
  <img src="app/assets/icon.svg" width="36" height="36" alt="" align="absmiddle">
  AgentProfiles
</h1>

<p align="center"><strong>One subagent queue for Codex and Claude Code</strong></p>
<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="docs/getting-started.md">First task</a> ·
  <a href="launcher/README.md">CLI &amp; MCP</a> ·
  <a href="docs/orchestration.md">Routing</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

Choose which model and account handle each coding task. While you work in Codex or Claude Code, AgentProfiles shows which subagents are running, how much quota remains, and who takes the next task.

[![AgentProfiles in Smart mode, with four of seven subagents enabled, model tags, remaining quotas and the settings for Opus 5.6](docs/images/agentprofiles.png)](docs/images/agentprofiles.png)

*Smart mode with demo data. Codex picks a model and reasoning effort for each task. Opus 5.6 is the default subagent in this queue.*

## What you can do

- **Split up a change.** Send one reader to trace a bug and another to find missing tests. Give a separate worker permission to edit the project.
- **Decide how to pick a model.** Run in queue order, match tasks to tags, let the primary agent weigh past results, or ask a local Strata model to choose.
- **Reserve quota for later.** Set account reserves and concurrency limits. Inspect the next eligible worker before delegating.
- **Trace a decision.** Open **History** to see which model ran, what it returned, and why a task switched accounts.
- **Watch a session.** Follow Codex and Claude Code tool calls live or [replay a local session](app/README.md#watch-and-replay-sessions) to inspect commands, file reads and edits.

## Quick start

You need Git, Node.js 22.12 or newer, and npm. You can explore the desktop app before connecting an account.

```sh
git clone https://github.com/Xopoko/AgentProfiles.git
cd AgentProfiles
npm --prefix app ci
npm --prefix app run build
npm --prefix app start
```

Use these source commands on macOS, Windows and Linux. macOS also has an optional installer, `npm --prefix app run install:mac`. The app opens in English. Choose from 32 languages in **Settings → Language**.

### Delegate your first task

1. Install the Codex CLI and sign in with `codex login`. In AgentProfiles, open **Subagents → Accounts → Programs**.
2. Turn on **Run subagents from Codex** and wait for **Saved**. This adds the `orchestration` MCP server to your Codex configuration.
3. Start a new Codex session in a repository you're comfortable sharing with the configured provider. Try this prompt.

> Ask an AgentProfiles subagent with low effort to find the test command for this project. Return the command and the file that defines it. Do not run tests or edit files.

Open **History** to inspect the result. For Claude Code, follow the [plugin setup](docs/getting-started.md#use-claude-code). For a terminal-only workflow, start with [the launcher](launcher/README.md).

## How it works

Your **primary agent** plans the work. Each **subagent** combines a program, an account, a model, and the tasks it may accept. AgentProfiles checks the queue and starts an eligible worker through its CLI. The primary agent receives the result and decides what to do next.

| Entry point | How to use it |
| --- | --- |
| [Desktop app](app/README.md) | Manage accounts, arrange the queue, and inspect running tasks. |
| [Codex MCP server](launcher/README.md) | Ask Codex to delegate, wait for results, or continue an existing task. |
| [Claude Code plugin](orchestrators/claude/subagents-on-codex/README.md) | Route Claude Code subagents through your queue. |
| [Standalone CLI](launcher/README.md#cli) | Inspect configuration or run a single task from a shell or script. |

Workers can use Codex, Claude Code, Antigravity, GitHub Copilot, or a configured local model. Availability depends on the installed programs, their sign-ins, and the task's required permissions.

## Your settings and data

A clean setup starts with both primary agents off and one Codex worker using the current profile. The desktop app saves the queue in `~/.orchestration/scheme.json` by default. Existing settings can change those defaults. Back up customized CLI settings before connecting a primary agent, since it can update the default model and reasoning effort.

**Read-only tasks can still send code to a provider and consume quota.** Check the enabled accounts and fallbacks before sharing a project. Local reports may contain prompts, file paths, and model output. See [Security and privacy](SECURITY.md) for permissions, storage, and how to disconnect.

## Documentation

| Goal | Guide |
| --- | --- |
| Connect a CLI and verify a first run | [Getting started](docs/getting-started.md) |
| Configure the queue and keyboard shortcuts | [Desktop guide](app/README.md) · [Русский](app/README.ru.md) |
| Automate a workflow | [CLI and MCP reference](launcher/README.md) · [Русский](launcher/README.ru.md) |
| Understand selection, limits, and files | [Routing and configuration](docs/orchestration.md) · [Русский](docs/orchestration.ru.md) |
| Set up optional integrations | [Claude limit gateway](orchestrators/claude/limit-gateway/README.md) · [Profile packs](docs/renderer.md) |
| Diagnose a missing CLI, connection, or route | [Troubleshooting](docs/troubleshooting.md) |
| Build, test, or contribute a change | [Contributing](CONTRIBUTING.md) |

## License

Copyright © 2026 Xopoko. AgentProfiles is licensed under the [GNU General Public License, version 3 only](LICENSE) (`GPL-3.0-only`), without warranty.

The [Claude Code plugin](orchestrators/claude/subagents-on-codex/LICENSE) retains its MIT license. Bundled third-party materials retain their own licenses. See the [game development pack notices](packs/game-creating/licenses/).
