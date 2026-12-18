# Contributing

This guide covers working on AgentProfiles from source. Run commands from the repository root unless a step says otherwise. You need Node.js 22.12 or later with npm. The renderer and the limit gateway also need Python 3.11 or later.

## Source layout

| Path | Contents |
| --- | --- |
| `app/` | Electron desktop app. `electron/` holds the main process and preload bridge. `src/` holds the React interface. `tests/` holds Playwright specs. |
| `launcher/` | Command-line launcher and MCP server. `core/` covers routing, limits, the scheme and history. `runners/` holds one adapter per CLI. |
| `orchestrators/claude/` | Optional Claude Code plugin (`subagents-on-codex`) and the Python limit gateway. |
| `render/`, `packs/`, `profiles/` | Profile renderer, pack sources and profile definitions. Tests for them are in `tests/`. |
| `docs/` | Reference material, including [orchestration.md](docs/orchestration.md) for routing, limits and the scheme format. |

## Develop safely

The app and launcher read and write real settings by default. These include `~/.orchestration`, the active Codex profile and Claude Code settings. Use a separate terminal for development. In a POSIX shell, point these settings at temporary directories before starting the app.

```sh
export ORCHESTRATION_HOME="$(mktemp -d)"
export ORCHESTRATION_TEST_DATA="$(mktemp -d)"
export CODEX_HOME="$(mktemp -d)"
export CLAUDE_CONFIG_DIR="$(mktemp -d)"
cd app
npm ci
npm run dev
```

`npm run dev` starts Vite on port 5173 and opens Electron with live reload. `ORCHESTRATION_TEST_DATA` keeps window state and other Electron data out of your normal profile. These overrides isolate the app state and Codex and Claude configuration files. Other CLI sign-ins, system credential stores and inherited environment variables can still affect discovery. For fully simulated accounts, use the UI test fixtures below.

From the repository root, `node launcher/cli.mjs scheme` inspects local settings. The `status` command can contact providers and refresh cached usage. The `run` command starts a real worker and can use account quota.

## Tests by subsystem

Run the checks that match the code you touched.

- **Launcher, runners and MCP server.** Run `npm --prefix launcher test`. To run one file, use `node --test launcher/test/route.test.mjs`. These tests create their own temporary homes and fake CLIs.
- **Desktop interface and Electron.** From `app/`, run `npm run build`, then `npm run test:ui`. Install a browser once with `npx playwright install chromium`. The tests serve the built `dist/` folder, so rebuild after interface changes. To run one spec, use `npx playwright test tests/queue.spec.js`.
- **Renderer, packs and profiles.** Install pytest in a virtual environment and run `python3 -m pytest tests`, or use `uv run --no-project --with pytest pytest tests`.
- **Limit gateway.** Run `python3 -m unittest discover -s orchestrators/claude/limit-gateway -p 'test_*.py'`.
- **Claude Code plugin (optional).** Follow the [plugin contributing guide](orchestrators/claude/subagents-on-codex/CONTRIBUTING.md). It needs Claude Code installed and uses a fake Codex process.

## Fixtures

Interface tests replace the Electron bridge with a fake `window.api` defined in `app/tests/support.js`. Its data comes from `app/tests/fixture.json`, which contains a sample scheme, catalog, status and history. The page clock is fixed to the fixture's status time, so limit and reset displays stay stable. When a feature needs new data, extend the fixture with neutral sample values such as `work` or `user@example.com`. Prefer a small override passed to `installFakeApi` when only one test needs it.

Launcher tests build their inputs in temporary directories. Follow the same pattern and never read from your real home directory in a test.

## Localization

Interface text lives in `app/src/i18n/locales/`. `en.json` is the source catalog, and `app/electron/languages.json` lists the available languages. When you add or change a message, update every locale with the same key and the same `{placeholders}`. Plural messages need every plural form that the language uses. `app/tests/i18n.spec.js` checks all of this.

Most interface tests run in Russian and match visible Russian text. A wording change in `ru.json` may require updating those assertions.

## Prepare a focused change

1. Keep each change to one purpose. Separate refactors from behavior changes.
2. Add or update tests close to the affected subsystem.
3. Update the relevant README or [docs/orchestration.md](docs/orchestration.md) when behavior, settings or commands change.
4. Run the checks listed above for every subsystem you touched.
5. Remove personal data, account names, tokens and private paths from logs, screenshots and fixtures.
6. Describe what changed, why, and how you tested it.

To report a vulnerability, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.
