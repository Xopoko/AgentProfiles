# AgentProfiles desktop app

English · [Русский](README.ru.md)

Use the desktop app to connect accounts, arrange subagents and review their work. For a walkthrough, start with [your first task](../docs/getting-started.md). See [routing and configuration](../docs/orchestration.md) for the rules behind each choice or [troubleshooting](../docs/troubleshooting.md) if a worker won't start.

## Change the language

Open **Settings** in the top-right corner and choose **Language**. The list has 32 options, including Simplified and Traditional Chinese. The change applies immediately and is stored on this computer, separately from your agent setup. English is the default and the fallback for any missing translation.

## Turn on a Primary Agent

A primary agent plans the work and delegates tasks to subagents. On a clean setup, both Codex and Claude Code start disconnected.

1. In **Subagents**, click **Accounts**.
2. Under **Programs**, turn on **Run subagents from Claude Code** or **Run subagents from Codex**.

Wait for **Saved** and start a new session. Claude Code also needs the [subagent plugin](../docs/getting-started.md#use-claude-code). Codex uses the profile in `CODEX_HOME`, or `~/.codex` when the variable isn't set.

## Turn AgentProfiles off and on

Use the toggle next to the logo in the top-left corner. It's available in every section.

- **Off.** Claude Code and Codex return to their built-in tools. New tasks no longer enter the queue. A run in progress may finish, but queued bridge messages aren't sent.
- **On.** The queue, priorities and selected accounts come back as they were.

If an open session doesn't pick up the new tool set, start a new session. If the top bar shows **Not applied**, click it to retry.

## Add a subagent

1. In **Subagents**, click **Add subagent**.
2. Choose a connected account or **Connect a new account**. A newly connected account is selected automatically. Disabled accounts and API keys can't be selected.
3. If several programs can use the account, pick one in **Run with**.
4. Choose a model. The list comes from the account's CLI profile or, for local models, a running server. If the list doesn't load, click **Retry**.
5. Choose which **Tasks** it takes and, optionally, add a model tag. The first tag can turn on **By tags** mode.
6. Click **Add subagent**. It appears in the queue and its settings open on the right.

From an account's settings, **Add subagent** skips straight to choosing the program.

## Arrange the queue

The queue sets priority. The header shows which subagent **Takes tasks**, which one is **Next** when a limit runs out, and which ones are skipped. Warnings appear here when the Claude Code integration is missing or off, the Codex bridge isn't connected, or a selected subagent **Won't start**.

- **Find a subagent.** Press `Cmd+F` on macOS or `Ctrl+F` elsewhere and type a model, account, tag or ID. `Enter` and `Shift+Enter` move between matches without changing the order. `Escape` returns focus to the highlighted handle.
- **Find a running task.** The side panel shows up to six tasks with their IDs and elapsed times. When more are running, expand the list or search by name, ID, project or model. Press `Enter` in the search field to inspect the first match in History.
- **Reorder.** Drag the handle on the left, or focus the handle and press the up or down arrow. `Home` and `End` move to the start or end of the queue. Subagents of one model stay together. Inside a group you reorder accounts. Outside it the whole group moves.
- **Change the model.** Click the model name in a row to open a searchable list. If another agent runs that model, the subagent switches to that agent and a matching account.
- **Edit details.** Click the agent and account line to open the panel on the right. The **Settings** tab holds state, agent, account limits, **Reasoning (effort)** and **Tasks**. Rare options are under **Advanced**. The **Model tags** tab holds tags and notes. `Escape` closes the panel and returns focus to the row.
- **Pause, copy or remove.** The switch in a row turns a subagent off and keeps its place. **Duplicate** and **Delete** are in the panel.

A subagent set to **Write tasks only** stops taking tasks when file access is **Read-only**.

## Choose how models are selected

Pick a mode above the queue.

- **In order.** The first available subagent takes the task. When its limit is reached, the next one does. Tags are kept but ignored.
- **By tags.** The Primary Agent matches the task against model tags and notes. Queue order breaks ties.
- **Smart.** The Primary Agent sets the effort and can recommend a model when another profile fits better than the default. Codex sees compact tags and can request notes, benchmarks and history.
- **Local model.** A local Strata server picks a model by tags. If Strata doesn't respond, tasks run in order.

In the tag and smart modes, a lower subagent can get a task first when it fits better. **Recent decisions** shows up to three recent tasks and the reason for each choice when supplied.

Open **Model tags → Public benchmarks** on a supported model. Expand a category to inspect scores, search by test or publisher, and use the copy button for the source URL. The [comparison panel](../launcher/benchmarks/README.md) is bundled with the app. A value of 80% means the model typically beat four out of five tested peers. Smart uses short relative strengths and weaknesses alongside your own tags and notes. Local runs and CLI-specific measurements stay under **History and benchmarks**.

### Tags and notes

Click the tags under a model to edit them. Paste a list separated by commas or new lines. `Enter` adds, `Esc` cancels. A model can have up to 32 tags. Tags, **Strengths** and **Limitations** are shared by all subagents of that model. **Consider strengths and limitations** turns notes on or off for every model.

### Changes in an open Codex chat

After you save, the Primary Agent gets updated instructions on its next call to AgentProfiles. You can change models, tags, notes, selection mode and parallel limits without restarting Codex. If the first call would start new work, the agent receives the changes first and can revise the entire batch. Running tasks keep their sessions.

An MCP process started before this feature was installed needs to reconnect once. A client that caches the tool list may still need a reconnect to expose a newly added tool or apply new client approvals.

### Subagent feedback

Under **Settings**, enable **Subagent feedback** to ask the Codex Primary Agent to rate about 20% of completed replies. In **History**, expand **Subagent feedback** to compare models, CLIs and effort levels for the selected period. Each fraction uses only replies rated for that criterion. The median shows how long rated turns took. Skipped and failed turns do not count as negative ratings.

This experiment collects [local statistics](../launcher/README.md#subagent-feedback) only. Ratings never change model selection. Turn it off to stop collection and retain earlier results.

## Manage accounts

Click **Accounts** in **Subagents**. A searchable list of accounts and agents opens on the right. Click an account to open its settings. The arrow returns to the list and the cross closes the panel. `Escape` steps back by clearing the search, returning to the list or closing the panel.

### Connect an account

Click **Accounts → Add**, then choose a provider.

- **OpenAI.** Choose the ChatGPT account in the browser and confirm. AgentProfiles creates a separate Codex profile and opens its settings. Signing in to an account that's already connected doesn't create a duplicate.
- **Anthropic, Google, GitHub.** Sign-in runs through Claude Code, Antigravity and Copilot. These programs share one sign-in with AgentProfiles, so switching accounts affects the program too. Copilot limits need a separate GitHub CLI sign-in.
- **Local server.** Ollama or Strata.
- **API key.** Enter the name of the environment variable that holds the key. Running subagents with an API key isn't available yet.
- **Advanced.** Import an existing Codex profile.

New ChatGPT profiles are stored in `~/.orchestration/accounts`, or in `accounts` under `ORCHESTRATION_HOME` when it's set. Codex keeps sign-in data in its local `auth.json`. Your setup stores only the profile path, which you can view under **Connection → Advanced**. Removing an account from the list keeps its folder and sign-in on disk.

If a Codex account has no folder or needs sign-in, click **Sign in with ChatGPT** in its settings.

### Account settings

- **Personal reserve.** Subagents skip the account when any limit window has the set percentage or less left, or when fresh limit data is missing. At 0% the reserve is off.
- **Auto-reset.** When every Codex account suitable for a task runs out, Claude Code can spend a reset credit from this account. The Codex bridge never spends credits. The current Codex profile and older profiles with the same account ID are protected. Auto-reset can only be turned off there.
- **Subagents.** Shows each subagent's place in the queue. Click one to open it, or add a new one on this account.

## Read limits

Each subagent row shows what's left in every limit and when it resets.

- **Until 13:22** means a known reset time.
- **Will check at 13:22** means the reset time is unknown and the app will check again then.
- **Model limit** means one Claude model or one Antigravity model group ran out, while the rest of the account still works.
- **Won't start** has a reason in the limits column, such as a needed sign-in, a missing account folder or a different model loaded on the local server.

If a refresh fails and the data is over two minutes old, the window shows the time of the last successful check.

## Run subagents in parallel

- **Cloud models.** Open a subagent and go to **Settings → Concurrent subagents**. Choose 1 to 64, default 32. All accounts and effort levels of one model share these slots.
- **Local model.** Open **Settings → Local model → Concurrent subagents**. Choose 1 to 32, default 2. The limit covers every local subagent on this computer, across Codex and Claude Code chats.

When all slots are busy, the Primary Agent gets a notice with the number of busy slots and the limit. Lowering a limit doesn't stop running tasks.

**Start local Strata server automatically** runs your own `<ORCHESTRATION_HOME>/start-local` script (`start-local.exe` on Windows) when a task arrives. It applies only to Strata at `http://127.0.0.1:8081` and needs the script to be present. The script takes no arguments, must handle concurrent calls and should exit successfully once the server is ready. Opening the window or checking limits doesn't start the model. Review [hook permissions](../SECURITY.md#local-hook-trust) before enabling it.

## Control file access

Open **Settings → File access**.

- **Read-only.** All tasks run as readers.
- **Sandbox.** Writers can edit the project within their CLI's sandbox.
- **Full access.** New tasks run outside the sandbox by default, including searches and reviews, when the primary agent allows it. [Review the risks](../SECURITY.md#permissions-and-sandbox).

**Write without Codex approval** (off by default, under **Sandbox**) lets Codex start and resume writing subagents in its `workspace-write` mode. It doesn't change Codex's own mode, shell command approvals or other servers. Reconnect MCP or restart Codex if an old session keeps the previous permissions.

### Full access for one subagent

With **Sandbox** selected, open a subagent, turn on **Full access** and confirm. All models of that subagent can then write outside the project and run commands without confirmation, within your user account's rights.

Codex uses a single launch tool, `agent_start`, only when every active card has full access. In a mixed queue it uses `agent_start` for full-access cards, even for searches and reviews. For the other cards it chooses read or write access per task. Disabled cards and accounts do not count. Reconnect MCP after changes if Codex still shows the previous tools.

- Changing the main model, program or account clears the permission. A duplicate doesn't inherit it.
- Codex needs full access for the Primary Agent itself.
- Built-in Claude subagents inherit the parent process permissions.
- Turning access off doesn't stop a running command. After changing access, start a new writing subagent in Codex.

## Save tokens

Open **Settings → Routing → Token savings**. Codex gets short reports and can send several tasks with shared instructions in one call. It can continue the same session for follow-ups. A writing Claude Code subagent gets six core tools by default. The Primary Agent can still ask for a full report or the full tool set.

## Watch and replay sessions

Open **Sessions** to browse local Codex and Claude Code logs, including archived Codex sessions. Search the loaded list by title, project, model or thread ID. **Show older sessions** extends the list. You can also use the radio icon beside a running task or follow the links in **History** to the worker or the lead when the report includes a thread ID.

**Follow live** checks the selected log every 1.5 seconds while the window is visible. Recent logs and running tasks start in this mode. You see a call as soon as the program logs it, which can be after the command finishes. Select a step to stop following. Press Play to replay from that step, or from the beginning if you're on the last step. The speed is in steps per second.

Each step adds a segment. Changing action category turns the path clockwise. The circle marks the start and the square marks the selected step. Click a segment again to see an earlier pass. Select a category to highlight it, or zoom in and drag to explore the path. Command categories are approximate. Line numbers appear only when the logged output can be mapped to source lines.

The viewer reads local logs and never executes recorded commands. It displays the latest 2,500 actions per log file. Split threads appear as separate files. An **Excerpt** label flags partial logs or shortened output. Session titles, paths and command output can contain private information. Check them before sharing a screenshot.

## Review history

**History** shows runs for 7 or 30 days by day, model and project. Above the chart you see the run count, completion rate, median duration, fallbacks and limit resets. Use the arrows to change the period and move across chart days. The legend shows the breakdown for the selected day.

Press `Cmd+F` on macOS or `Ctrl+F` elsewhere to search the entire period, including runs on later pages. Combine words from the task name, ID, project, account and model. The search covers run details and excludes answer text. Choose **Running** to see live tasks or **Issues** to review failed, blocked or interrupted runs. These filters leave the period totals and chart unchanged. Click the run ID in the details panel to copy it.

- For new Smart runs from Codex, History compares [two background classifiers](../launcher/README.md#smart-mode) with the primary choice before substitutions. Both rows use the same assignments. Each shows matches among predictions, abstentions, and matches across all choices outside the configured default. Hover for the default subset or open a run to see individual predictions and reasons. Neither classifier launches workers or changes the route.
- **Show N more** loads the next part of the list.
- Select a run to see the model, access, **Task route** and reasoning effort for each turn. **Show all turns** expands long runs. Follow-ups don't add to the run count.
- **Result**, **Why it failed** or **Why it was blocked** appear when the report has them.
- **Blocked** means the subagent lacked access for a required step. These runs don't count as completed. The Primary Agent gets the reason and can continue in the same session with adjusted permissions.

A silent run shows **No updates for N min** after 3 minutes and **Seems to have stopped** after 30. It leaves the running list after 2 hours and appears as **Interrupted** after 6 hours of silence.

### All-time analytics

Open **History → Analytics** to include every available subagent report from both the Codex and Claude archives. The app reads local data on opening and refresh. It makes no model calls, assigns no ratings and leaves model selection unchanged.

- **Turns** compares models, phases, applied effort and session reuse. Choose a phase when comparing models, or select both a model and a phase when comparing effort. The table counts turns with a recorded outcome. Time, median and P90 use completed turns with measured durations. Parallel work adds up. The percentage for turns lasting at least ten minutes is their share of total active time.
- **Sessions** groups reports by final model, including older reports without turn logs. The two medians use the same completed multi-turn sessions with full timing. Session span includes pauses between assignments. Only follow-ups explicitly tagged `fix` count as fixes. Switches require two recorded assignments to different models in one session.
- **Tokens and access** counts cumulative usage once per session and model. A session can contribute to multiple models. Check coverage before comparing totals. Blank measurements appear as dashes.
- **Model selection** compares the two classifiers on paired reports. OpenAI Decisions and the default choice share the subset with valid saved Decisions results. Abstentions count in the denominator. Agreement with the primary does not establish answer quality.
- **Builds and tests** counts observed commands by model, including failures and unknown outcomes. One command can run many tests. Git inspections and test plans are excluded. Opening this tab also reads matching local Claude Code logs to recover older commands. The duplicate count covers new runs launched while an identical assignment was active in the same team and folder. Independent runs each count once.

## Saving and undo

The window saves edits on its own and shows **Saving…** then **Saved**.

- **Not saved yet** means no settings file exists. **Save and apply** writes the initial settings.
- **Not saved** or **Not applied** can be clicked to retry.
- **File loaded with corrections** means the file had fixable errors. **View only** shows the reason, path and line. You can **Open folder**, **Reload file** or **Replace file**, which keeps a backup in the same folder. Replacing isn't available when a newer app version wrote the file.
- If the file changes elsewhere while you edit, choose **Restore my changes** or **Keep new settings**.
- In a text field, press `Enter` or leave the field to save. `Escape` restores the previous value.

## Keyboard shortcuts

On macOS use `Cmd`, elsewhere `Ctrl`.

| Shortcut | Action |
| --- | --- |
| `Ctrl+F` | Find a subagent or search History |
| `Ctrl+=` / `Ctrl+-` | Zoom in or out (saved between launches) |
| `Ctrl+0` | Actual size |
| `Ctrl+Z` | Undo, including switches |
| `Ctrl+Y` or `Ctrl+Shift+Z` | Redo |
| `Escape` | Close a panel or step back |

Polling pauses while the window is minimized. If you close the window during an agent update, you can choose **Close after update**.

## Build and run from source

From the repository root, install dependencies and build the interface into `app/dist/`.

```sh
npm --prefix app ci
npm --prefix app run build
npm --prefix app start
```

For live reload, run `npm --prefix app run dev`. The [contributing guide](../CONTRIBUTING.md) explains how to use temporary profiles and run the UI tests.

`npm --prefix app run install:mac` builds AgentProfiles for the installed Electron architecture, signs it locally and installs it in `/Applications`, or in `~/Applications` without write access. Set `AGENTPROFILES_INSTALL_DIR` to choose another folder. A running copy closes before replacement and reopens after. If it doesn't close within 30 seconds, installation stops.
