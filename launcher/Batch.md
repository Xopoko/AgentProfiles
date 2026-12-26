# Batch tracking

Every `agent_start` or `agent_read` call with `jobs` or `parts` creates a batch. The launcher records which agent took each position, so jobs refused by a parallel limit can be retried without repeating the ones that started. Existing calls and the `agents` array keep their shape. The reply gains one field.

```json
{
  "agents": [{ "id": "1a2b3c4d", "status": "running" }, { "status": "failed", "error": "…" }],
  "batch": {
    "id": "b-0f1e2d3c",
    "cwd": "/Users/me/Projects/App",
    "not_started": { "limit": [1] },
    "next": "Pass retry_batch:\"b-0f1e2d3c\" to agent_start for the unstarted jobs only. …"
  }
}
```

Positions are zero-based, as in `Invalid jobs[1].effort`.

## Retry and wait for slots

| Argument | Effect |
|---|---|
| `retry_batch: "b-…"` | Launches only the unstarted positions, with their original task, access and `cwd`. Add only `cwd`, `wait_sec`, `slot_wait_sec` or `checkpoint`. `batch.jobs` in the reply maps its `agents` to the positions. If nothing is left to start, `agents` is empty. |
| `slot_wait_sec: N` | Works with `jobs`, `parts` and `retry_batch`. Keeps the call open for up to N seconds (0 to 3000, default 0) and starts refused positions in batch order as slots free up. The time counts toward `wait_sec`. |

Launches happen only inside an `agent_start` or `agent_read` call. When the slot wait expires or the call is cancelled, the remaining positions stay unstarted until an explicit `retry_batch`. A restart launches nothing.

Each retry checks the current settings, permissions, model availability and limits again. `agent_read` can retry only its own batches. A given `cwd` must match the batch.

## Check a batch

`agent_list({"batch":"b-…"})` returns a row per position. Add `full: true` for the model, times, report path and the text of unstarted jobs.

| `status` | Meaning | Retried |
|---|---|---|
| `running`, `completed`, `blocked`, `failed`, `cut off` | Launched. `id` is the agent, `thread_id` confirms the CLI session, `unread` marks an answer not yet delivered. If the session has moved on, `turn` and `turns` show that the status belongs to a later turn. | no |
| `queued` | A follow-up waiting for its busy session. | no |
| `dropped` | A queued follow-up discarded by a stop, failure or restart. Check the session, then send it again if needed. | no |
| `skipped` | `skip_if_running` matched the agent in `duplicate_of`. | no |
| `starting`, `waiting` | A call is launching it now or waiting for a slot. | no |
| `not_started` with `limit`, `cancelled`, `disabled` or `interrupted` | No agent was launched. | yes |
| `not_started` with `error` | The job itself was refused, for example an unavailable pinned model. Correct it and send it as a new job. | no |

A row has its own `cwd` when a continued session works outside the batch directory.

After losing its context, the primary agent can call `agent_list` with `checkpoint_only: true` or `context: true`. `batches` lists up to five recent batches with unfinished, unread or retryable positions.

## Guarantees and limits

- An agent's record names its batch position and is saved before the CLI starts. After a crash that record decides whether a position was launched, so an interrupted run is reported as `cut off` and never repeated automatically.
- Concurrent retries claim positions under a file lock, including across MCP processes of the same chat.
- An agent that hits a limit after launch, for example when moving to another model, counts as started. Continue it by `id`.
- Batches survive a restart only when the client supplies a chat ID, as for other sessions. Otherwise they live in memory until the MCP process exits. Another chat or workspace cannot see them.
- The ledger sits next to the team's agent records in `~/.orchestration/teams` with owner-only file permissions. It keeps the full text of unstarted jobs and removes it once they start, leaving a label of up to 80 characters. Batches expire seven days after their last change. Expired files are deleted when the next batch is created.
