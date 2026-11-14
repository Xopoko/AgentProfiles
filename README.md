# codex-subagents

A Claude Code mod for running Claude as the orchestrator and Codex as every worker. The main Claude session plans and decides. Every subagent it spawns runs on the Codex CLI (`codex exec`) instead of a Claude model. That covers Agent-tool subagents, teammates and Dynamic Workflow `agent()` calls.

Details: [plugins/codex-subagents/README.md](plugins/codex-subagents/README.md).

## Install

Requirements: the Codex CLI installed and logged in (`codex login`). Because this repository is private, your machine needs a git credential for github.com (`gh auth login`, then `gh auth setup-git`).

At the prompt of a terminal Claude Code session:

```
/plugin install codex-subagents --marketplace Xopoko/codex-subagents
```

From a shell:

```bash
claude plugin install codex-subagents --marketplace Xopoko/codex-subagents
```

In the desktop app: click + next to the prompt box, then Plugins, Add marketplace with `Xopoko/codex-subagents`, then Add plugin.

## Turn it off

Set `CODEX_SUBAGENTS=off` in the environment, or disable the plugin.
