---
title: Logger
sources:
  - packages/core/src/logger/
  - packages/core/src/contracts/log.ts
  - SPECS.md  # section "Logger"
---

# Logger

```mermaid
flowchart LR
    caller["A part of the core"]
    subgraph logger["Logger"]
        prep["Prepare: ID, time, scope IDs, cut data"]
        buf["Buffer in memory"]
        loop["Background loop: batch insert"]
        tx["Write in the caller's transaction"]
    end
    pg[("Log table")]
    out["Standard output: one JSON line, no data"]
    reader["Reader: console or API"]
    q["Query: read rules, decrypt data"]

    caller -->|"best-effort write"| prep --> buf --> loop --> pg
    caller -->|"transactional write"| tx --> pg
    loop --> out
    tx -->|"after the commit"| out
    reader -->|"query(actor, filter)"| q --> pg
```

## Abstract

The logger records structured log entries for requests, run status changes, steps, access denials and administrative changes. It keeps each entry in the system store, and it prints a copy to standard output. It encrypts the organization data of each entry. Its query gives the entries to the starter of a [run](../../terms/run/README.md) and to administrators.

## Introduction

An operator must see what happened in each request and each run. But a log write must not slow down a request or fail it. So the logger has two kinds of write.

- The **best-effort write** returns at once. It never throws and never waits for the database.
- The **transactional write** runs inside the transaction of the caller. If the transaction rolls back, the entry goes away with it. Each administrative change uses this write, so the change and its entry commit together.

## Related Work

- [Zelkova](../../README.md) — the parent paper: the whole core.
- [Core contracts](../core-contracts/README.md) — defines the log entry and its kinds.
- [System store](../system-store/README.md) — keeps the log table, encrypts the data field and runs the retention rules.
- [Access management](../access-management/README.md) — writes an entry for each access denial.
- [Workflow runs](../workflow-runs/README.md) — writes an entry for each status change and each [step](../../terms/step/README.md) attempt.
- [Identity](../identity/README.md) — writes an administrative entry for each [account](../../terms/account/README.md) change.
- [Web server](../web-server/README.md) — serves the query as `GET /v1/admin/logs`, and for one run as `GET /v1/runs/{id}/logs`.
- [Console](../console/README.md) — shows the query on the Logs page.

## Description

### Preparation of an entry

The logger prepares each entry before it keeps the entry.

1. It gives the entry an ID and the current time.
2. It fills the request ID, the run ID and the account ID from the current log scope. If the entry has the run of the scope, it also fills the [workflow](../../terms/workflow/README.md) name of that run.
3. It checks the shape of the entry. A malformed entry is a bug, and the logger refuses it.
4. It cuts the data field at 64 KiB of JSON by default, and it marks the entry as truncated.
5. It sets the purge time of the entry.

An error message about a malformed entry names the field but never its value, because a value can hold organization data.

### Log scopes

An entry point opens a request scope, and the runtime opens a run scope. Each entry inside a scope gets the IDs of that scope. An inner scope keeps each outer ID that it does not set.

```
 request scope { request ID, account ID }
   └─ run scope { run ID, workflow }
        └─ step entry → request ID + account ID + run ID + workflow
```

### The buffer and the background loop

The best-effort write puts the entry into a buffer. A background loop inserts the oldest entries in one statement, 200 entries at a time, once a second by default.

```mermaid
stateDiagram-v2
    [*] --> Buffered: best-effort write
    Buffered --> Stored: batch insert succeeds
    Buffered --> Buffered: insert fails, the loop waits and tries again
    Buffered --> Dropped: the buffer is full, the oldest entry goes
    Stored --> [*]
    Dropped --> [*]
```

- If an insert fails, the batch goes back to the front of the buffer. The loop waits 1 second, then up to 30 seconds, before the next attempt.
- If the buffer holds more than 10,000 entries, the logger drops the oldest entries. It warns about the drops at most once a minute. It also adds each drop to the metric of dropped log entries.
- The health of the logger is "degraded" in three cases: the buffer is more than half full, the logger dropped an entry in the last 5 minutes, or the last batch insert failed.
- A failed batch insert sets `lastWriteError` on the health: the time and the error code. The next batch insert that succeeds clears it.
- At shutdown, the logger flushes the buffer for up to 5 seconds. Then it reports each entry that it did not write.

### Standard output

The logger prints each entry as one JSON line, without the data field. A transactional entry waits for its transaction. The logger asks PostgreSQL for the state of the transaction, and it prints the line only after the commit.

### Retention

Each entry gets a purge time.

| Entry | Purge time |
| --- | --- |
| an entry of a run | none: it goes with its run |
| an administrative entry | one year |
| each other entry | 90 days by default |

The logger gives two rules to the retention job of the [system store](../system-store/README.md).

1. The job deletes each entry whose purge time has passed.
2. The job deletes the entries of each run whose run expiry has passed. Then it deletes the run expiry row.

```mermaid
sequenceDiagram
    participant R as Runtime
    participant L as Logger
    participant J as Retention job
    participant PG as PostgreSQL
    R->>L: expireRun(tx, runId, purgeAfter)
    L->>PG: upsert log_run_expiry, in the transaction of the run
    Note over J,PG: the purge time passes
    J->>PG: read a batch of expired run IDs
    J->>PG: hook: delete the entries of these runs
    J->>PG: delete the log_run_expiry rows
```

When the runtime finishes a run, it calls `expireRun` in the same transaction. The logger never reads the runs table. The second rule goes by run ID, so an entry that the logger flushes after `expireRun` also goes. A second call of `expireRun` for a run replaces its time.

The hook deletes the entries before the job deletes the row. If the job stops between the two steps, the row stays, and the next run deletes the entries again. The hook checks the time again, so a run that got a later time keeps its entries.

The run record of the runtime calls `expireRun` with the purge time of the run.

### The query

`query(actor, filter)` reads the entries for a reader. The filter holds a run ID, a workflow name, an account ID and a list of kinds. It also holds a start time, an end time, a cursor and a page size. The start time includes its time, and the end time excludes it. The page size is 50 by default and 200 at most.

The workflow filter finds the entries whose `workflow` column holds the name. The index `logs_by_workflow` serves it. The runtime and the router write the name into the entries of each run. An entry from before that column has no name, so the filter does not find it.

The logger starts before access management and the runtime. So the application gives the query its reader after it starts them, with `attachReader`. The reader holds access management and a function that finds the starter of each run. The runtime owns that function, so the logger still never reads the runs table. Before `attachReader`, the query throws "internal".

```mermaid
flowchart TB
    start["query(actor, filter)"] --> run{"Filter has a run ID?"}
    run -->|yes| owner{"Starter, or zelkova:runs-all in a session?"}
    owner -->|no| nf["not_found: the same for a missing run"]
    owner -->|yes| select
    run -->|no| logs{"zelkova:logs in a session?"}
    logs -->|no| denied["permission_denied, and an access.denied entry"]
    logs -->|yes| select["Select newest first, one page and a cursor"]
    select --> data{"May the reader see the data?"}
    data -->|yes| dec["Decrypt the data"]
    data -->|no| omit["Entry without its data"]
```

| Entry | Who sees its data |
| --- | --- |
| an entry of a run | the starter of the run, and an administrator with `zelkova:runs-all` in a session |
| an entry without a run | an administrator: a holder of `zelkova:logs` |

Access management writes the `access.denied` entry when it refuses the query. The query sees only the entries in the table, so a best-effort entry in the buffer is not visible yet. The response type `LogPage` and its item `LogView` are in the core contracts.

## Conclusion

The logger gives Zelkova a record of each request and run that never blocks the work. Administrative changes get a stronger promise: the change and its entry commit together. Read [Access management](../access-management/README.md) and [Workflow runs](../workflow-runs/README.md) for the main writers of entries.
