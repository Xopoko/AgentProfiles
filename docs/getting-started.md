# Getting started

Start with one question about this repository. A subagent will look up a test command, and you'll see which account handled the request. You can use [Codex](#use-codex), [Claude Code](#use-claude-code) or [just the terminal](#use-the-terminal).

## Check your setup

Follow the [quick start](../README.md#quick-start) to build the desktop app with Node.js 22.12 or later and npm. Keep the checkout where you plan to use it. The Codex integration records absolute paths to the runtime and launcher.

To inspect the queue before connecting a provider, run this from the repository root.

```sh
node launcher/cli.mjs scheme
```

On a clean setup, look for `"source": "seed"` and `"problems": []`. This command shows the initial configuration without saving it. Both primary agents are off. The queue has one Codex worker using your current profile. Its model is `config`, which means Codex chooses its configured default. There is no fallback account.

Existing settings, including `CODEX_SUBAGENTS_*` variables, can change that starting point. Check **Subagents → Accounts** and the order of the queue before running anything. Back up your CLI settings if you have customized them. Connecting a primary agent can change its default model.

**Read-only protects against edits.** A remote worker can still send project content to its provider and use your quota. Use a checkout you can share with that provider.

## Use Codex

1. Install the Codex CLI and sign in with `codex login` if needed.
2. In AgentProfiles, open **Subagents → Accounts → Programs**. Turn on **Run subagents from Codex** and wait for **Saved**.
3. Start a new Codex session in the AgentProfiles repository. Ask it to call `agent_models` with `read_only: true` and list the available readers. This checks the MCP connection without launching a subagent.
4. Try the following prompt.

> Use agent_read with low effort to find the test script in launcher/package.json. Tell me the npm command to run it from the repository root. Do not run tests or edit files.

If the call returns a running task ID, ask Codex to wait for it with `agent_wait`. The answer should include `npm --prefix launcher test`. Open **History**, select the run and check its model, access and result.

If no tools appear, check the [MCP troubleshooting steps](troubleshooting.md#codex-does-not-see-the-tools). AgentProfiles leaves a hand-written `[mcp_servers.orchestration]` table intact.

## Use Claude Code

You need Claude Code with plugin and Mods support. Sign in to Claude Code and to the CLI that will run the worker. The initial queue uses Codex. Run these commands from the root of your checkout. Keep the trailing slash in `./` so Claude Code recognizes the local marketplace.

```sh
claude plugin marketplace add ./
claude plugin install subagents-on-codex@agentprofiles
```

Turn on **Run subagents from Claude Code** in **Subagents → Accounts → Programs** and wait for **Saved**. Start a fresh Claude Code session here.

> Use an Explore subagent to find the test script in launcher/package.json. Return the command to run it from the repository root without executing it.

Look for the worker in the Agent row and in **History**. See the [plugin guide](../orchestrators/claude/subagents-on-codex/README.md) for model tags and additional providers. The [limit gateway](../orchestrators/claude/limit-gateway/README.md) is optional.

## Use the terminal

With Node.js and a signed-in worker CLI, you can run a task directly. The desktop app can stay closed. Leave routing enabled if you previously paused it.

```sh
node launcher/cli.mjs run --read-only --effort low --cwd . --task "Find the test script in launcher/package.json. Do not run it."
node launcher/cli.mjs history --days 1
```

Check the JSON report for `"status": "completed"`. A blocked task can also exit with code 0. See the [CLI reference](../launcher/README.md#cli) for other outcomes.

## Try a second worker

Choose **In order**, add a second eligible subagent and move it below the first. Switch off the first row and repeat the lookup. Confirm the new route in **History**, then switch the row back on. This lets you test a fallback without exhausting a subscription.

## Keep control of your setup

- The app saves changes automatically to `~/.orchestration/scheme.json`. Set [environment variables](../launcher/README.md#environment) consistently in the app and terminal if you keep profiles elsewhere.
- The default **Sandbox** setting allows project edits for writers. **Write without Codex approval** and **Full access** start off. Review [file access](../app/README.md#control-file-access) before allowing edits.
- Pause new tasks with the switch beside the logo. To disconnect, turn off the primary agents in **Programs** before removing the checkout. Follow the [uninstall steps](../SECURITY.md#disable-and-uninstall) to keep account data you still need.
