# AgentProfiles

AgentProfiles lets you run subagents from Codex or Claude Code using your own CLI accounts. Choose which accounts may handle a task, set concurrency and usage limits, then inspect the route and outcome of each run.

The desktop app edits a local configuration shared by the command-line launcher and the optional Claude Code plugin. You can run the launcher by itself. The game development profiles, local model server and Claude gateway are optional.

## Run from source

Use Node.js 22.12 or later and npm. Start in the repository root. Keep the checkout in a stable location if you plan to connect Codex.

```sh
cd app
npm ci
npm run build
npm start
```

`npm run build` writes the interface to `app/dist/`. On macOS, `npm run install:mac` separately builds and installs a locally signed app in `/Applications` or `~/Applications`. Set `AGENTPROFILES_INSTALL_DIR` to choose another directory. Use the source commands on Windows and Linux. The macOS installer and the FreeHand sandbox are platform-specific.

### Connect your first account

1. Install a supported CLI and sign in with it. For a minimal setup, use Codex for both the primary agent and the first worker. Check that the CLI runs in your terminal.
2. Open **Subagents → Accounts** and check **Programs**. If a CLI shows as missing, launch AgentProfiles from a shell with the correct `PATH`. The interface starts in English. You can change it under **Settings → Language**.
3. Review the queue and file permissions. A fresh setup has both primary agents off, one Codex worker and no other fallback providers. The worker uses the current Codex profile. Add other accounts and workers only if you want them to receive tasks.
4. Turn on **Codex** in **Programs**. AgentProfiles saves changes automatically and adds a marked `mcp_servers.orchestration` block to that profile's `config.toml`. Open a new Codex session and ask it to list the available subagent models with `agent_models`.
5. For Claude Code as the primary agent, install the [Claude Code plugin](orchestrators/claude/subagents-on-codex/README.md) and enable Claude Code in **Programs**. The [limit gateway](orchestrators/claude/limit-gateway/README.md) is a separate opt-in service for model fallback and local execution.

If you move the checkout or change the Node installation, reopen the app from the new location and save the configuration to refresh the MCP command. To disconnect, turn off the primary agent before removing its installation. Use the switch beside the app logo to pause routing while retaining the queue.

## Configuration and privacy

| Setting | Purpose |
| --- | --- |
| `ORCHESTRATION_HOME` | Defaults to `~/.orchestration`. Contains `scheme.json`, usage, reports, task data and accounts added through the app. |
| `CODEX_HOME` | Active Codex profile, normally `~/.codex`. The current account is protected from automatic resets across logins. |
| `CLAUDE_CONFIG_DIR` | Claude Code settings and instructions, normally `~/.claude`. |
| `AGENTPROFILES_CODEX_HOMES` | Optional absolute path to a directory of Codex profiles. Its immediate subdirectories are discovered by name. Extra profiles start disabled. |
| `CODEX_SUBAGENTS_SYNC_INSTRUCTIONS=1` | Opt in to copying the active Codex home's `AGENTS.md` to alternate profiles. Hand-written instructions in the target are preserved. |
| `AGENTPROFILES_INSTALL_DIR` | Destination directory for the optional macOS installer. |

Set custom directories consistently for the app and your CLIs. Without a saved scheme, existing `CODEX_SUBAGENTS_*` settings can supply accounts, models, fallback order and sandbox permissions. Check these before the first save. A saved scheme takes precedence over first-run defaults.

- **Account data**. The app can inspect CLI sign-ins, query usage and check local services. Keep the settings directory private. Reports can include prompts, file paths and responses. Use environment variable names for API credentials and remove private details before sharing diagnostics.
- **CLI settings**. Choosing a primary model can update the corresponding CLI's default model and effort. Pausing removes the managed Codex bridge and suspends the AgentProfiles Claude plugin and local gateway settings when applicable. Back up custom CLI settings before connecting.
- **Permissions**. A new queue uses workspace-write for editing tasks. Review access before delegating. Full access and automatic approval of Codex workspace writers are off by default. Each enabled provider can receive task content.
- **Local startup**. For a Strata server on loopback port 8081, you may supply your own executable `start-local` (`start-local.exe` on Windows) directly in `ORCHESTRATION_HOME`. Enable it in Settings. It is invoked without arguments when a local task needs the server. It must handle concurrent calls and exit successfully once ready. On Unix, use a regular executable file and directory owned by you or root, with no group or other write permissions. Only use a script you trust.

## Command line

From the repository root, inspect the scheme before launching a task. These commands use Node's standard library and require no desktop dependencies.

```sh
node launcher/cli.mjs --help
node launcher/cli.mjs scheme
node launcher/cli.mjs catalog
node launcher/cli.mjs status
```

To run a task with a signed-in worker, use `node launcher/cli.mjs run --read-only --cwd . --task "Summarize the repository layout"`. This sends the task to the configured provider and can consume account quota.

## Tests

```sh
npm --prefix launcher test
python3 -m unittest discover -s orchestrators/claude/limit-gateway -p 'test_*.py'
python3 -m pytest tests
cd app
npm ci
npm run build
npx playwright install chromium
npm run test:ui
```

The Python renderer requires Python 3.11+ and its tests use pytest. Browser tests use fixture accounts. The macOS bundle test installs into a temporary directory. See the [plugin test instructions](orchestrators/claude/subagents-on-codex/CONTRIBUTING.md) for Claude Code.

## Further reading

- [Desktop app guide in Russian](app/README.md)
- [Launcher and MCP guide in Russian](launcher/README.md)
- [Routing, limits and scheme reference in Russian](docs/orchestration.md)
- [Optional Codex and Claude Code profile packs](docs/renderer.md)
- [Third-party notices for the game development pack](packs/game-creating/licenses/)
