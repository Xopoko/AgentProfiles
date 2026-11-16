# subagents-on-codex

A Claude Code plugin for using Claude to plan and coordinate while every subagent runs on the OpenAI Codex CLI. Claude calls agents as usual. The plugin routes their model requests to `codex exec`, including Agent-tool subagents of any type, teammates and Dynamic Workflow `agent()` calls. The main Claude session stays on Claude.

Use it if you want Codex to do the delegated work without changing how Claude delegates. Projects such as [SSS135/claude-code-codex-plugin](https://github.com/SSS135/claude-code-codex-plugin) and [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) offer another style: adding Codex agents or tools alongside Claude's existing agents.

See the [reference](plugins/subagents-on-codex/README.md) for configuration and limits, and the [changelog](CHANGELOG.md) for release history.

## Safety

Writing agents use Codex's `workspace-write` sandbox by default. Read-only agents use its `read-only` sandbox. Both run without approval prompts. Read-only classification includes built-in research agents, plan mode and agent definitions; once an agent is read-only, it stays that way.

Full access requires `CODEX_SUBAGENTS_SANDBOX=full-access` (aliases: `bypass`, `danger-full-access`). This passes `--dangerously-bypass-approvals-and-sandbox`. Codex describes that option as intended solely for externally sandboxed environments. Read-only agents remain read-only even with this setting.

Claude Code's permission rules and hooks do not govern commands Codex runs. Network access inside `workspace-write` follows Codex's own configuration. For example, in Codex's `config.toml`:

```toml
[sandbox_workspace_write]
network_access = true
```

Codex keeps `.git` read-only inside `workspace-write`, so sandboxed agents can change files but not commit; the orchestrator commits, or you opt into full access. See [commits](plugins/subagents-on-codex/README.md#commits).

For Agent calls requesting worktree isolation, the plugin requires the engine's linked worktree and refuses to run in the main checkout if it cannot find one. Workflow `agent()` isolation is not applied. See [worktrees](plugins/subagents-on-codex/README.md#worktrees).

## Requirements

- Claude Code with the Mods API and plugin support.
- Codex CLI installed and logged in with `codex login`.

Tested on Windows 11 with Claude Code 2.1.321 and Codex CLI 0.166.0. macOS and Linux have not been tested yet. On Windows, the plugin can find the native `codex.exe` shipped by the npm package.

## Install

In Claude Code:

```text
/plugin marketplace add Xopoko/subagents-on-codex
/plugin install subagents-on-codex@subagents-on-codex
```

Claude Code 2.1.275 or later also supports the one-step install command:

```text
/plugin install subagents-on-codex --marketplace Xopoko/subagents-on-codex
```

From a shell:

```sh
claude plugin marketplace add Xopoko/subagents-on-codex
claude plugin install subagents-on-codex@subagents-on-codex
```

Model and reasoning effort come from Codex's configuration unless you set overrides or give an agent its own effort. Set `CODEX_SUBAGENTS=off` or disable the plugin to return subagents to Claude.

## Upgrade from codex-subagents

Before 0.9.0, the plugin and marketplace were called `codex-subagents`. Remove the old installation, then add the new one:

```text
/plugin uninstall codex-subagents@codex-subagents
/plugin marketplace remove codex-subagents
/plugin marketplace add Xopoko/subagents-on-codex
/plugin install subagents-on-codex@subagents-on-codex
```

Existing `CODEX_SUBAGENTS_*` variables, report paths and debug log paths keep their names. Reports from older releases restore agents as read-only. The default sandbox is now `workspace-write`; model and effort now come from Codex's config. See [0.9.0 changes](CHANGELOG.md#090--2026-11-16).

## Data and privacy

Subagent tasks and files Codex reads go to OpenAI through Codex under your Codex account and its terms. The main Claude session continues to go to Anthropic. Agent results return to that Claude session.

Reports contain full task and answer text and stay in `~/.claude/codex-subagents/reports/`. There is no automatic clean-up; delete reports manually when you no longer need them. With `CODEX_SUBAGENTS_DEBUG=1`, the plugin also writes `~/.claude/codex-subagents-debug.jsonl`. Treat reports and debug logs as sensitive and review them before sharing.

## License and affiliation

[MIT](LICENSE). This project is independent and is not affiliated with or endorsed by Anthropic or OpenAI. Claude, Claude Code and Codex are trademarks of their respective owners.
