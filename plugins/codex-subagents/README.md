# codex-subagents

A Claude Code mod that makes every subagent run on the Codex CLI. The main Claude session plans and coordinates; any agent it spawns, of any type, is answered by `codex exec` instead of a Claude model. That covers the Agent tool (`general-purpose`, `Explore`, `Plan`, plugin agents, forks), teammates, and Dynamic Workflow `agent()` calls.

## How it works

- `agent.spawn` records each real subagent. The engine's own forks, such as compaction and memory, are left alone.
- `turn.step` answers that subagent's model requests by running `codex exec --json` in the agent's working directory. A later message to the same agent (SendMessage, a teammate waking) continues the same Codex thread with `codex exec resume`.
- Sandbox: `read-only` for `Explore`, `Plan` and `claude-code-guide`, and whenever the parent is in plan mode. Every other agent gets `workspace-write`.
- Result delivery: the mod itself calls the tool the engine expects. That is `SubagentHandback({message})` for Agent-tool subagents, or `StructuredOutput(<json>)` for workflow agents with a `schema`. When the schema validator rejects the JSON, the error goes back to the same Codex thread, up to 3 attempts.
- Interface: each Agent-tool subagent's task is named `Codex · <description>`. Each Agent call gets a dim line under its row, such as `Codex · gpt-6.1-sol · high · read-only`, and each Workflow call gets `agents: Codex · …`. The line names the model and effort the subagents actually run with.

## Requirements

Codex CLI installed and logged in (`codex login`). On Windows the mod finds the native `codex.exe` that the npm package ships.

## Environment variables

| Variable | Effect |
| --- | --- |
| `CODEX_SUBAGENTS=off` | Disable routing; subagents run on Claude again |
| `CODEX_SUBAGENTS_MODEL=<model>` | Model for subagents (default `gpt-6.1-sol`; `config` uses Codex's own config.toml) |
| `CODEX_SUBAGENTS_EFFORT=<level>` | Reasoning effort for subagents (default `high`; `config` uses Codex's own config.toml) |
| `CODEX_SUBAGENTS_BIN=<path>` | Use this Codex executable |
| `CODEX_SUBAGENTS_DEBUG=1` | Write a debug log to `~/.claude/codex-subagents-debug.jsonl` |

## Limits

- A fork subagent gets only its directive. It does not get the parent conversation, which Codex cannot see.
- Skills with `context: fork` start without `agent.spawn`, so they stay on Claude.
- With `isolation: 'worktree'` on a workflow `agent()`, Codex runs in the session's directory, not in a separate worktree.
- After the mod reloads in the middle of a session, agents that were already running fall back to Claude.
