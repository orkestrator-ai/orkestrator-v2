# Timeouts while SQLite commits stalled on a shared host

- **ID:** 10781
- **Status:** environmental
- **Date observed:** 2026-12-30
- **Base:** `fdc1f5c3edf6a92ed565bd4da7c19b6939407148`

One batch of a pipeline's Test step had four failures in three files. Every one
was a passed deadline; no assertion failed. In that batch the backend printed
118 `[storage] operation.slow` lines. Single SQLite commits took up to
14,425 ms (`commitMs`), while the slow writes of the failing tests spent at most
23 ms in SQL and 2 ms waiting to begin (`sqlMs`, `beginMs`), with
`busy=false`. The time went into the commit's disk write, not into a lock or a
query. The 14 batches that ran just before it printed two such lines in all,
with commits of at most 168 ms.

The command was `mise run test:files -- <19 files>`, which ran 18 backend files
with `--parallel=4`: 480 of 484 tests passed in 200 s.

| Test | File | Result |
| --- | --- | --- |
| `fork_worker MCP preserves scheduled origin over the newest conversation turn` | `apps/backend/src/core/coordinator/fork-worker.test.ts` | 120,630 ms against 60,000 ms |
| `catalogue capacity refuses a new name but permits an existing name's metadata update` | `apps/backend/src/core/storage/kanban-labels.test.ts` | 140,394 ms against 60,000 ms |
| `messages from orkestrator` and `messages from orkestrator-side`, a `beforeEach`/`afterEach` hook | `apps/backend/src/core/control-mcp/agent-access-conformance.test.ts` | Hook timeouts after 70,613 ms and 66,175 ms |

Each file passed alone on the same commit the same day, with
`mise run test:logged -- --name <name> -- mise run test:files -- <file>`:
9.4 s, 6.3 s and 18.3 s for the whole command. What else used the disk was not
recorded. No deadline or assertion changed.

Look for `operation.slow` lines with a high `commitMs` and a low `sqlMs` before
treating a timeout in a storage-backed test as a product failure.
