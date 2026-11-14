# codex-subagents

A Claude Code mod that makes every subagent run on the Codex CLI. The main Claude session plans and coordinates; any agent it spawns, of any type, is answered by `codex exec` instead of a Claude model. That covers the Agent tool (`general-purpose`, `Explore`, `Plan`, plugin agents, forks), teammates, and Dynamic Workflow `agent()` calls.

## How it works

- `agent.spawn` records each real subagent. The engine's own forks, such as compaction and memory, are left alone.
- `turn.step` answers that subagent's model requests by running `codex exec --json` in the agent's working directory. A later message to the same agent (SendMessage, a teammate waking) continues the same Codex thread with `codex exec resume`.
- Working directory: the session's directory. For an Agent call with `isolation: "worktree"`, Codex runs in the git worktree the engine made for it (`.claude/worktrees/agent-…`), so it can edit and commit there without touching the main checkout.
- Sandbox:
  - `Explore`, `Plan` and `claude-code-guide` run in Codex's `read-only` sandbox. So does every agent while the parent is in plan mode.
  - Every other agent runs with `--dangerously-bypass-approvals-and-sandbox`: full access as your user, with no approvals.
  - Codex's Windows `workspace-write` sandbox grants writes through ACLs on the workspace root. A git worktree outside the project, or one moved into it, lacks those ACLs, and so does the main repository's `.git` that a worktree commits into. To keep the sandbox anyway, set `CODEX_SUBAGENTS_SANDBOX=workspace-write`.
- Long runs: the engine stops a subagent whose response stream stays silent for 10 minutes. While Codex works, the mod streams a progress line once a minute, such as `Codex working · 12 min · 34 commands · 3 files · running: pytest -q`. These lines are thinking: shown live, not recorded. So a Codex run may last as long as it needs.
- Result delivery: the mod itself calls the tool the engine expects. That is `SubagentHandback({message})` for Agent-tool subagents, or `StructuredOutput(<json>)` for workflow agents with a `schema`. When the schema validator rejects the JSON, the error goes back to the same Codex thread, up to 3 attempts.
- Interface: each Agent-tool subagent's task is named `Codex · <description>`. Each Agent call gets a dim line under its row, such as `Codex · gpt-6.1-sol · high · full access`, and each Workflow call gets `agents: Codex · …`. The line names the model, effort and sandbox the subagents actually run with.
- Reports on disk: each subagent's task, status (`running`, `completed`, `cut off`, `failed`), working directory, Codex thread id and final report go to `~/.claude/codex-subagents/reports/<agent id>.md`. The agent id is the task id in the engine's notifications. A report survives what the session loses, such as a rewind past the completion notice, or the session ending while Codex runs. A cut-off run says how to continue its thread (`codex exec resume <thread>`).
- Messages to existing agents: SendMessage to a finished agent continues its Codex thread with full context. A message to a running agent waits until the current Codex run ends. After a session restart or a mod reload, the mod reads the agent's Codex thread back from its report, so the agent still continues where it left off.

## Requirements

Codex CLI installed and logged in (`codex login`). On Windows the mod finds the native `codex.exe` that the npm package ships.

## Environment variables

| Variable | Effect |
| --- | --- |
| `CODEX_SUBAGENTS=off` | Disable routing; subagents run on Claude again |
| `CODEX_SUBAGENTS_MODEL=<model>` | Model for subagents (default `gpt-6.1-sol`; `config` uses Codex's own config.toml) |
| `CODEX_SUBAGENTS_EFFORT=<level>` | Reasoning effort for subagents (default `high`; `config` uses Codex's own config.toml) |
| `CODEX_SUBAGENTS_SANDBOX=workspace-write` | Keep writing agents in Codex's workspace-write sandbox instead of full access |
| `CODEX_SUBAGENTS_BIN=<path>` | Use this Codex executable |
| `CODEX_SUBAGENTS_DEBUG=1` | Write a debug log to `~/.claude/codex-subagents-debug.jsonl` |

## Limits

- A fork subagent gets only its directive. It does not get the parent conversation, which Codex cannot see.
- Skills with `context: fork` start without `agent.spawn`, so they stay on Claude.
- With `isolation: 'worktree'` on a workflow `agent()`, Codex runs in the session's directory, not in a separate worktree.
- A thread keeps its working directory: telling a running agent to move to another folder does not move its Codex thread. Start a new agent instead.
