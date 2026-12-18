# Troubleshooting

Start with [your first task](getting-started.md) or look up a [routing rule](orchestration.md).

## Terminal checks

Run these from the repository root. None of them sends a task to a model.

```sh
node launcher/cli.mjs scheme
node launcher/cli.mjs catalog
node launcher/cli.mjs status
```

- `scheme` shows the saved configuration or the defaults derived from local settings. It does not save changes.
- `catalog` locates installed CLIs, runs them with `--version` and can ask local servers and Antigravity for model lists.
- `status` reads usage files, probes local services and can run usage checks such as `agy usage` and `gh api`. It may also clear an expired limit mark in `usage.json`.

Avoid `node launcher/cli.mjs run` here. It sends a real task and can use quota.

## A CLI shows as missing

**Subagents → Accounts → Programs** marks Codex, Claude Code, Antigravity or Copilot as not installed.

- Confirm the CLI works in a terminal with `command -v codex` and `codex --version`. In PowerShell, use `Get-Command codex` and `codex --version`.
- Apps opened from the Dock may not inherit your shell `PATH`. AgentProfiles also checks `~/.local/bin`, `/opt/homebrew/bin` and `/usr/local/bin`. Otherwise start the app from a shell where the CLI resolves, for example with `npm --prefix app start` from the repository root.

## Settings and paths

Accounts or reports are missing, or the window shows **Not saved yet**, **Not saved** or **Not applied**.

- The app, launcher and plugin read `ORCHESTRATION_HOME` (default `~/.orchestration`), `CODEX_HOME` (default `~/.codex`) and `CLAUDE_CONFIG_DIR` (default `~/.claude`). Set them the same way for the app and every CLI.
- **Not saved yet** means `scheme.json` does not exist. **Save and apply** creates it.
- Click **Not saved** or **Not applied** to retry.
- **File loaded with corrections** or **View only** shows the path and line of the error. Copy the file, fix it in an editor and reload it. **Replace file** keeps a backup copy next to the original.
- If another process edits the scheme while you edit it, choose **Restore my changes** or **Keep new settings**.

## Codex does not see the tools

A Codex session cannot call `agent_models`, `agent_read` or `agent_start`.

- Check that **Codex** is on in **Programs** and that routing is not paused with the logo switch.
- Look for the managed block with `grep -n -A3 'mcp_servers.orchestration' ~/.codex/config.toml`. Use `$CODEX_HOME/config.toml` if you set `CODEX_HOME`.
- Enabling fails if `config.toml` already has your own `[mcp_servers.orchestration]` table. AgentProfiles never overwrites it. Back up the file and rename that table to another server name, then turn Codex on again.
- Open a new Codex session after any change.

## The checkout or Node moved

The MCP server fails to start after you moved the repository, upgraded Node or reinstalled the app.

The managed block stores absolute paths to Node and `launcher/mcp.mjs`. Open the app from the new location and save any setting to rewrite the block. Then start a new Codex session.

## No route or quota exhausted

A start is refused, every worker is skipped, or tasks move to another account.

- `status` lists skip reasons such as `source-exhausted`, `model-exhausted`, `reserve-threshold`, `reserve-unknown`, `source-unavailable` and `gateway-down`.
- With a personal reserve above 0%, an account without fresh usage data is skipped. Refresh limits in the app. Lowering the reserve also works but leaves less quota for your own use.
- `model-not-offered` means no enabled worker offers the requested model. Omit `model` or add a worker for it.
- `disabled` means routing is paused by the logo switch or `subagents.enabled` is false.
- Parallel refusals report the limit and busy slots. Wait for a running task to finish or raise **Concurrent subagents** in the subagent settings.

## Claude Code plugin

Claude Code still uses its built-in subagents.

- Run `/plugin` in Claude Code and confirm `subagents-on-codex@agentprofiles` is installed and enabled. Install steps are in the [plugin README](../orchestrators/claude/subagents-on-codex/README.md).
- Turn on **Claude Code** in **Programs**. Pausing AgentProfiles disables the plugin until you resume.
- Make sure `CODEX_SUBAGENTS` is not set to `off`.

## Permissions and blocked runs

History shows **Blocked**, or a writer refuses to edit.

- Read the reason in the run details. For reads, pass the needed folders in `read_dirs` with the same ID. For writes, send a clarification with `agent_message`.
- Automatic Codex writes need **Sandbox** mode, **Write without Codex approval** and a Codex session in `workspace-write`. Reconnect MCP after changing them.
- Prefer narrower access over full access. Full access for one subagent also requires a full-access Codex primary agent. Read [SECURITY.md](../SECURITY.md) before enabling it.

## macOS install

`npm run install:mac` stops or installs to an unexpected folder.

- Without write access to `/Applications`, it uses `~/Applications`. `AGENTPROFILES_INSTALL_DIR` sets another folder.
- The installer cancels if the running app does not quit within 30 seconds. Close it and run the command again.
- See the [app guide](../app/README.md).

## Local model

Local workers show **Another model is loaded** or cannot start.

- Check Strata with `curl -s http://127.0.0.1:8081/health`.
- Autostart only runs your own executable at `<ORCHESTRATION_HOME>/start-local`. It must be owned by you or root, with no group or other write permission.
- The local limit defaults to two runs per machine. A crashed run frees its slot after 120 seconds.
- Check the Claude gateway with `curl -s http://127.0.0.1:8796/gateway/health`.

## Disconnect

Turn off the primary agent in **Programs** before you uninstall anything. This removes only the managed Codex block and restores the Claude Code settings AgentProfiles changed. The logo switch pauses routing and keeps the queue. Removing an account from the list keeps its folder and sign-in on disk. More options are in the [launcher guide](../launcher/README.md).
