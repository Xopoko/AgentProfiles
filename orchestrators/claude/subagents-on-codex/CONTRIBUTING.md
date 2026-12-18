# Contributing

Run commands from `orchestrators/claude/subagents-on-codex` in AgentProfiles with Claude Code installed:

```sh
claude plugin test plugins/subagents-on-codex
claude plugin validate plugins/subagents-on-codex
```

The tests use the engine's test kit with a fake Codex process. They need no Claude login.

## Try a local copy

Disable the installed copy for this session while loading the local folder:

```sh
claude --plugin-dir plugins/subagents-on-codex --settings '{"enabledPlugins":{"subagents-on-codex@agentprofiles":false}}'
```

The engine writes its API declarations to `plugins/subagents-on-codex/.claude-plugin/types/` when it loads or reloads the mod from this development folder. These declarations belong to the running Claude Code build. Regenerate them by loading the mod after an update; keep them out of Git.

## Debugging

Set `CODEX_SUBAGENTS_DEBUG=1` before starting Claude Code. The mod writes `~/.claude/codex-subagents-debug.jsonl`. Agent reports are in `~/.claude/codex-subagents/reports/`.

Reports and logs contain task text, file paths and code. Redact secrets, personal data and private code before sharing excerpts or screenshots.

## Pull request checklist

- [ ] Tests and the validator pass.
- [ ] Behaviour changes are reflected in the [README](README.md), [full reference](plugins/subagents-on-codex/README.md) and [CHANGELOG](CHANGELOG.md).
- [ ] Logs and screenshots contain no personal data.
