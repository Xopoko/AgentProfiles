# subagents-on-codex

A Claude Code mod that routes subagent model requests to the Codex CLI. The main Claude session plans and coordinates. Agent-tool subagents of any type, teammates and Dynamic Workflow `agent()` calls run on Codex.

See the [project README](../../README.md) for installation, migration from `codex-subagents`, privacy and tested versions. Version 0.9.0 keeps the `CODEX_SUBAGENTS_*` environment variables and existing report and debug log paths.

## How it works

`agent.spawn` records each real subagent. The engine's own forks, such as compaction and memory, stay unchanged. Skills with `context: fork` do not emit `agent.spawn` and stay on Claude.

For a routed agent, `turn.step` runs `codex exec --json` in the agent's working directory. Later messages continue the same Codex thread with `codex exec resume <thread> -`. A message to a running agent waits for the current Codex run to end. A finished agent can continue its thread through SendMessage. After a session restart or mod reload, the plugin can restore the thread from its report.

The plugin delivers the answer through the tool the engine expects: `SubagentHandback({message})` for Agent-tool subagents, or `StructuredOutput(<json>)` for workflow agents with a schema. A schema error is sent back to the same Codex thread for correction. There are at most three correction requests per agent turn in total, including engine nudges. After that, further nudges receive the last JSON if available, or a text result, without another Codex run.

While Codex works, the plugin streams a progress line once a minute, for example `Codex working · 12 min · 34 commands · 3 files · running: pytest -q`. These lines appear as live thinking and are not recorded. They prevent the engine's stop after 10 minutes of response-stream silence while the process and Claude session keep running. They do not keep Codex alive after the session ends. Closing the response stream also closes the process stream and cancels the heartbeat.

## What Codex receives

Codex receives the task prompt, not the agent definition's system prompt, tool set, skills or MCP servers. Its tools and configuration come from Codex. A fork subagent receives its directive, not the parent conversation. Claude Code's permission rules and hooks do not govern commands run by Codex.

For an Agent-tool subagent, the first task is the spawn prompt. For a workflow agent, the first task uses the first turn's `turn.start` text when non-empty, falling back to the spawn prompt. This also handles workflow scripts whose SDK events contain only a placeholder prompt. The plugin strips model and effort tags from the selected text before sending it to Codex.

Teammate messaging is not bridged into Codex tools. Incoming engine messages can resume a Codex thread, but the Codex agent does not inherit Claude's teammate messaging tools.

## Sandbox modes

Set `CODEX_SUBAGENTS_SANDBOX` before starting the Claude session:

| Value | Writing agents | Read-only agents |
| --- | --- | --- |
| Unset or `workspace-write` | Codex `workspace-write` sandbox | Codex `read-only` sandbox |
| `full-access`, `bypass`, `danger-full-access` | Full access, without sandbox or approvals | Codex `read-only` sandbox |
| `read-only` | Codex `read-only` sandbox | Codex `read-only` sandbox |
| Any other value | Fall back to `workspace-write` | Codex `read-only` sandbox |

An invalid value produces one toast per session naming the value and fallback, and a debug log entry when logging is enabled.

Sandboxed runs pass `-c sandbox_mode="workspace-write"` or `-c sandbox_mode="read-only"`, plus `-c approval_policy="never"`, on both new and resumed threads. New threads also pass `-s` with the same sandbox mode. Full access uses `--dangerously-bypass-approvals-and-sandbox`. Codex describes that flag as intended solely for externally sandboxed environments.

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

If the Agent call requested `isolation: "worktree"` and no verified worktree is found, Codex does not start. The agent receives an explicit failure saying that the worktree was not found and the plugin will not run it in the main checkout. The report is saved as failed. The isolation request survives report restoration, and the check runs before every attempt to create a new thread, including later engine nudges.

Without an isolation request, the plugin uses a verified worktree if present, otherwise the spawn directory or the session directory. Workflow `agent()` isolation is not applied; those agents use the session directory. A resumed Codex thread keeps its working directory. Start a new agent to use another directory.

### Commits

Codex keeps `.git` read-only inside its `workspace-write` sandbox, in a worktree and in the main checkout alike. Sandboxed agents can change files but cannot stage or commit: `git add` fails on `.git/index.lock`. Let the orchestrator review and commit the agent's changes, or use `CODEX_SUBAGENTS_SANDBOX=full-access` if agents should commit themselves. The plugin does not widen Codex's sandbox to get around this.

## Model and reasoning effort

Use `[model: <slug>]` to choose an agent's Codex model. It takes precedence over `CODEX_SUBAGENTS_MODEL`. When neither supplies a model, Codex chooses one from its configuration. The Agent tool's `model` parameter names a Claude model and has no effect on Codex routing.

The orchestrator can also set per-agent effort with the Agent tool's `effort` parameter, a workflow `agent()`'s `effort` option or an `[effort: X]` tag. A workflow effort is detected only when it differs from the session's level. Use a tag when they are equal.

Put tags at the start of a line in an Agent prompt, workflow prompt or SendMessage. Tags can share a line in either order or go on separate lines. Model slugs can contain letters, digits, dots, underscores and hyphens.

```text
[model: gpt-6.1-terra] [effort: medium]
Review the parser for malformed input.
```

Tags in later messages update that agent's model or effort for subsequent runs of the same Codex thread. Reports preserve the chosen model and level for restoration.

The plugin checks model slugs case-insensitively against `$CODEX_HOME/models_cache.json` (default location `~/.codex/models_cache.json`). When the cache lists models, an unknown slug triggers a warning once per session and slug, and the agent uses the default model. With a missing, unreadable or empty cache, the plugin passes the slug through. Codex receives the slug with its original casing.

Per-agent effort overrides `CODEX_SUBAGENTS_EFFORT` and accepts Codex levels including `ultra`. The plugin uses the selected model's cache entry to fit effort to a supported level. It usually lowers effort, or raises it to the minimum when the request is below that minimum. With no supported levels in the cache for the effective model, it passes the requested level through. When neither the agent nor the environment supplies an effort, Codex uses its configuration.

## Failures

If the Codex process cannot start, or an unexpected error occurs while answering a routed step, the plugin returns an explicit failure for that agent. It does not fall through to a Claude model. Check that the Codex CLI is installed and run `codex login`, or set `CODEX_SUBAGENTS_BIN` to the executable.

Each routed agent's report is written at spawn, before its first step. After a reload, an agent with a report is restored from it. A loop with no report was never routed by the plugin (the engine's own forks, skills with `context: fork`, agents from before the plugin was enabled) and stays on Claude. A report that exists but cannot be read, or is invalid, gives an explicit failure instead of a Claude response. A resumed agent without a report starts a new Codex thread.

If Codex exits without an answer and its errors or stderr mention authentication, the failure includes a `codex login` hint. An aborted step ends quietly rather than reporting a new failure.

## Reports and privacy

Reports are stored in `~/.claude/codex-subagents/reports/<agent id>.md`. The agent id matches the task id in engine notifications. Reports record the full task and final answer, status (`running`, `completed`, `cut off`, `failed`), working directory, Codex thread id, model and effort. A model marked `(default)` in the header follows the current session default when restored. The header also includes the effective sandbox mode.

```text
- Sandbox: workspace-write
```

Possible values are `read-only`, `workspace-write` and `full access`. Header fields are single-line; carriage returns, newlines and Unicode line/paragraph separators in descriptions and paths become spaces. Restoration reads fields only from the header before `## Task`, using CR/LF line boundaries. Duplicate fields and invalid Sandbox values are rejected. Task or answer text cannot supply report metadata. The header also records the isolation request.

Reports are written at spawn, as a run starts, once its thread is known and when it ends. A cut-off report includes a command to continue the thread. They survive session restarts and rewinds. Older reports without a Sandbox field restore as read-only.

Subagent tasks and files read by Codex go to OpenAI through your Codex account and its terms. The main Claude session continues to go to Anthropic, including results delivered back to it.

The Codex process inherits Claude Code's environment, with Claude Code's own session variables and Anthropic credentials set to empty: `CLAUDECODE`, `CLAUDE_PID`, the `CLAUDE_CODE_*` messaging token and socket, OAuth token and scopes, account email, account, organization and session ids, entrypoint and IDE port, and `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN`. Codex has no use for them, and a command that prints its environment would pass them to another provider. Every other variable in your environment reaches Codex, as it would reach any tool you start from a terminal.

Reports can contain private source code, paths and other sensitive text. There is no automatic clean-up. Delete unneeded report files manually; deleting a report removes the plugin's saved thread lookup for that agent.

With `CODEX_SUBAGENTS_DEBUG=1`, the plugin writes `~/.claude/codex-subagents-debug.jsonl`. Treat the debug log as sensitive too. Review reports and logs before sharing them.

## Interface

Agent-tool tasks are labelled `Codex · <description>`. Agent rows show a dim line such as `Codex · <model> · <effort> · workspace-write`; Workflow rows show `agents: Codex · …`.

Before an Agent call spawns an agent, its row estimates model, effort and sandbox from the call. After spawn, the row shows the agent's current model, effort and sandbox. The interface reads model and effort defaults from Codex's config when the environment leaves them unset.

## Environment variables

| Variable | Effect |
| --- | --- |
| `CODEX_SUBAGENTS` | Set to `off` to disable routing and use Claude subagents again. |
| `CODEX_SUBAGENTS_MODEL` | Default Codex model for agents without a `[model: <slug>]` tag. Unset or `config`: use Codex's configuration without passing `-m`. |
| `CODEX_SUBAGENTS_EFFORT` | Default effort for agents without their own level. Unset or `config`: use Codex's configuration without an effort override. |
| `CODEX_SUBAGENTS_SANDBOX` | Unset or `workspace-write`: sandbox writing agents. `full-access`, `bypass`, `danger-full-access`: full access for writing agents. `read-only`: all agents read-only. Other values: warn once and fall back to `workspace-write`. |
| `CODEX_SUBAGENTS_BIN` | Path to the Codex executable. On Windows, the plugin can find the native `codex.exe` shipped by npm. |
| `CODEX_SUBAGENTS_DEBUG` | Set to `1` to write `~/.claude/codex-subagents-debug.jsonl`. |

## Limits

- Codex receives the task, not Claude's conversation, agent system prompt, tools, skills or MCP servers. Teammate messaging tools are not bridged.
- Skills with `context: fork` stay on Claude.
- Workflow `agent()` worktree isolation is not applied.
- A message to a running agent waits for the current Codex run. The Codex process lives only as long as the Claude session; the heartbeat does not make it a detached job.
- A workflow effort equal to the session's effort is not detected as an override. Use an `[effort: X]` tag.
- A Codex thread keeps its working directory across messages.
- Progress and “files changed” lists count changes reported by Codex as file-change events. They do not enumerate edits made through shell commands.

## License

[MIT](LICENSE). The plugin was named `codex-subagents` before 0.9.0.
