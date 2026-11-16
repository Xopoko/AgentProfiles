# Security policy

## Supported versions

Only the latest release receives security fixes. Update before testing a suspected vulnerability.

## Reporting a vulnerability

Report vulnerabilities privately through [Report a vulnerability](https://github.com/Xopoko/subagents-on-codex/security/advisories/new) under the repository's **Security** tab. Never report a vulnerability in a public issue.

Include the plugin, Claude Code and Codex CLI versions, the sandbox setting, reproduction steps and the observed access. Redact secrets and personal data from any logs or reports.

## In scope

- An agent running with more access than its mode allows.
- A read-only agent writing files.
- Requested isolation not being honoured.
- Secrets or Claude session data reaching Codex through the mod.
- Spoofing report parsing to change restored agent state or access.

## Out of scope

Bugs in Claude Code or the Codex CLI themselves belong upstream. Use [Anthropic's Claude Code security reporting instructions](https://github.com/anthropics/claude-code/security/policy) or [OpenAI's Codex security reporting instructions](https://github.com/openai/codex/security/policy).

## Response

Reports are handled on a best-effort basis. There is no guaranteed response or fix deadline.
