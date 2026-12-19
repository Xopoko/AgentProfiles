# Security

AgentProfiles starts AI coding CLIs on your machine with your own accounts and passes task text to them. Treat every enabled worker as a program that can read your project and send its content to that provider.

## What runs

- The desktop app and the [launcher](launcher/README.md) read and write the local scheme and start the CLIs you enable (Codex, Claude Code, Copilot, Antigravity and the FreeHand local runner). Each run is a child process under your user account.
- The [MCP server](launcher/mcp.mjs) speaks over stdio to the primary agent that launched it and opens no network port. Subagents receive `ORCHESTRATION_DEPTH`, and the server lists no tools and refuses calls from inside a subagent.
- The optional [Claude Code plugin](orchestrators/claude/subagents-on-codex/README.md) routes Claude Code subagents through the same scheme.
- The optional [limit gateway](orchestrators/claude/limit-gateway/gateway.py) listens on `127.0.0.1:8796` by default and forwards requests to `https://api.anthropic.com`. Keep the listener on loopback. Binding it to an external interface can make the proxy reachable by other machines.
- The game development pack adds a Claude Code [SessionStart hook](packs/game-creating/claude/hooks/unreal-context.sh) that only inspects the current directory for Unreal project markers.

## What leaves the machine

- Task prompts, files the worker reads and its replies go to the provider of the selected account. Fallback order decides which providers can receive a task, so disable any account you do not want involved.
- Usage refresh contacts each provider through its own CLI with that account's sign-in. Codex runs `codex app-server` and sends only `account/rateLimits/read` ([status.mjs](launcher/core/status.mjs)). Antigravity runs `agy usage` and Copilot runs `gh api copilot_internal/user`. Claude usage comes from local state files.
- Update checks call `npm view <package> version` for npm-installed Codex and Claude Code ([updates.mjs](launcher/core/updates.mjs)). Copilot and Antigravity report versions through their own CLI.
- Local model sources default to loopback (`127.0.0.1:8081` for Strata, `127.0.0.1:11434` for Ollama). A custom `url` on a local source can point anywhere. Status and model-list checks then contact that address ([status.mjs](launcher/core/status.mjs), [account-models.mjs](launcher/core/account-models.mjs)), and tasks routed to it are sent there. The model selector's availability check only probes loopback addresses ([route.mjs](launcher/core/route.mjs)).
- The gateway health check always targets loopback. It uses `ANTHROPIC_BASE_URL` only when that is a `127.0.0.1` or `localhost` URL.

## Claude gateway behavior

The gateway forwards Claude requests to `upstream`. On a usage limit, it can retry with models in `claudeChain`. It sends an exhausted request to the local model only when `localFallback` is enabled. Explicit local model names (`local`, `qwen4` or `local/…` by default) go to `127.0.0.1` on the configured local server port.

When the scheme is paused, or Codex is the active primary agent, or the Claude primary agent is off, the gateway forwards Claude requests directly without model switching or local fallback. Claude Code sessions that started with the gateway URL keep using it until restarted, so the gateway must stay up until they exit.

AgentProfiles never adds the gateway URL to Claude settings on its own. In those direct cases it removes a loopback `ANTHROPIC_BASE_URL` on port 8796 from `settings.json` and stores it in `ORCHESTRATION_HOME/paused-claude.json`. It restores the URL when Claude becomes the active primary agent again. Local Claude Code workers receive the gateway URL in their own process environment only ([apply.mjs](launcher/core/apply.mjs), [claude-code.mjs](launcher/runners/claude-code.mjs)).

## Permissions and sandbox

The Codex bridge advertises a single launch tool only when every active card has Full access. In a mixed queue, `agent_read` and jobs marked `read_only` use the restricted pool. Full-access cards use `agent_start` even for searches and reviews, which can therefore run commands and modify files. Use the global Read-only setting to enforce a session without edits.

The effective sandbox is computed in [task-access.mjs](launcher/core/task-access.mjs). Explicit read-only restrictions take precedence. Full access requires the global policy or a card's `bypassPermissions`, and an MCP caller in workspace-write, read-only or an unknown mode caps it. Full access maps to each CLI's bypass flag, for example `--dangerously-bypass-approvals-and-sandbox` for Codex ([codex.mjs](launcher/runners/codex.mjs)), `--dangerously-skip-permissions` for Claude Code and Antigravity and `--allow-all` for Copilot. Keep it off unless the workspace is disposable.

The macOS-only FreeHand runner uses `sandbox-exec` with [freehand.sb](launcher/runners/freehand.sb). It denies network access except `localhost:8081`, allows writes to the project root only for writers, and blocks writes to `.git`, `.codex` and `.claude`. Full access skips this sandbox for writers.

## Local hook trust

When automatic local server startup is on and a task needs the loopback Strata server, the launcher runs `start-local` (`start-local.exe` on Windows) from `ORCHESTRATION_HOME` without arguments. On Unix the file and its directory must be owned by you or root and must not be group- or world-writable, or the script is ignored ([local-agents.mjs](launcher/core/local-agents.mjs)). Windows has no ownership check. Review the script like any program that runs with your privileges.

## Accounts and stored data

Sign-in is delegated to each CLI's own login flow ([login.mjs](launcher/core/login.mjs)). AgentProfiles strips API key, token and `ANTHROPIC_BASE_URL` variables from the login environment.

The default account of each CLI keeps its credentials in that CLI's home (`CODEX_HOME` or `~/.codex`, `CLAUDE_CONFIG_DIR` or `~/.claude`, `COPILOT_HOME` or `~/.copilot`). Additional ChatGPT accounts added in the app are separate Codex homes under `ORCHESTRATION_HOME/accounts/openai-*`. Each is created with mode `0700` and stores its sign-in in a file inside that folder. A source may also point at a Codex home you chose. Extra Codex homes are scanned only when `AGENTPROFILES_CODEX_HOMES` is set to an absolute path.

`ORCHESTRATION_HOME` (default `~/.orchestration`) holds `scheme.json`, usage files, `reports/`, `tasks/`, `teams/` and the `accounts/` sign-ins ([paths.mjs](launcher/core/paths.mjs)). The Claude Code plugin writes its own reports to `~/.claude/codex-subagents/reports`. Reports, task data and team records can contain prompts, file paths, code and model output. Keep these directories readable only by you.

## MCP scope and CLI settings

Turning on a Codex primary agent adds a marked `mcp_servers.orchestration` block to the `config.toml` of that agent's Codex home and saves the first model and its effort there ([apply.mjs](launcher/core/apply.mjs)). A hand-written table with the same name is left untouched. Turning on a Claude primary agent sets the first model as the Claude Code default in `settings.json`, and pausing toggles the plugin there. Back up both files before connecting.

## Disable and uninstall

The switch beside the app logo pauses routing. Pausing removes the managed Codex block, disables the Claude Code plugin and removes the gateway URL from `settings.json`. While paused, MCP lists only `agent_wait`, `agent_list` and `agent_stop` for subagents that are already running. Unpausing restores the plugin and the saved gateway URL.

To remove AgentProfiles, follow this order.

1. Let running subagents finish or stop them with `agent_stop`.
2. In **Programs**, turn off **Run subagents from** for each primary agent. This removes the managed Codex block and the gateway URL from Claude settings while AgentProfiles can still edit them.
3. Uninstall the Claude Code plugin through Claude Code.
4. Restart open `claude` terminal sessions, then stop the gateway process and remove any login item you created for it.
5. Delete the app or checkout.
6. Optionally remove local history. Delete `reports/`, `tasks/` and `teams/` inside `ORCHESTRATION_HOME`, `~/.claude/codex-subagents/reports` and the gateway logs. Keep `ORCHESTRATION_HOME/accounts/` and the CLI homes if you still use those sign-ins. Sign out through the CLI before removing an account folder.

## Logs and diagnostics

The gateway writes `gateway.log` and `llama-server.log` under `~/.claude/limit-gateway/`. Do not attach `scheme.json` with account details, the `reports/`, `tasks/`, `teams/` or `accounts/` directories, CLI auth files (for example `auth.json`), `config.toml`, `settings.json` or environment dumps. Share the versions, platform, sandbox mode and a short excerpt with paths, account names and prompts replaced by placeholders such as `<project>` and `<account>`. See [troubleshooting](docs/troubleshooting.md) for common failures.

## Reporting a vulnerability

Do not post vulnerability details in a public issue. If the repository's **Security** tab offers private vulnerability reporting, use it. Otherwise open an issue that asks the maintainer for a private channel and contains no technical details. In the private report, include affected versions, platform, sandbox mode, reproduction steps and the observed access. Fixes are handled on a best-effort basis without a guaranteed timeline.

Bugs in the CLIs themselves belong to their vendors' security programs.
