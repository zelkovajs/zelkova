---
title: Workflow runs
sources:
  - packages/core/src/runtime/
  - packages/core/src/application.ts  # the lock on the instance ID
  - packages/core/src/contracts/errors.ts
  - docs/decisions/0001-dbos-on-pglite.md
  - trials/0001-dbos-on-pglite/
  - SPECS.md  # section "Router and runs", section "Core contracts", part "Run record"
---

# Workflow runs

```mermaid
flowchart LR
    req["Internal request"]
    subgraph runtime["Runtime"]
        router["Router: admit"]
        record[("Run record")]
        exec["Executor: durable engine"]
        wrapper["Run wrapper: steps, retries, timeouts"]
        service["Run service: get, list, settle"]
    end
    caller["Caller"]

    req --> router -->|"queued"| record
    router -->|"enqueue the run ID"| exec --> wrapper
    wrapper -->|"guarded status changes"| record
    caller --> service --> record
```

## Abstract

The runtime runs the workflows of the application. The router admits each request and returns a run ID at once. A durable engine then executes the workflow as named steps, and it saves each step result. The run service lets the caller read the run and its result.

## Introduction

An agent run can take minutes and many steps, and an instance can stop in the middle of one. So a run must continue after a restart, and a finished step must not run again. The runtime gives each workflow this durability through an engine, DBOS Transact. Each run has one record in the system store, and the record shows its status to each caller.

A workflow is a class with a name, a description, a version, an input schema and the permissions that a caller needs to start it. Its code calls named steps. A step can call a tool. Approvals and waits for input arrive in later milestones.

## Related Work

- [Zelkova](../README.md) — the parent paper: the whole core.
- [Core contracts](../core-contracts/README.md) — defines the internal request and the retry rule of each error code.
- [Access management](../access-management/README.md) — checks the permissions of the workflow, and opens a scope for each run execution.
- [Logger](../logger/README.md) — records each status change and each step attempt.
- [System store](../system-store/README.md) — keeps the run record, and encrypts the input, the result and the step results.
- [Tools and data contexts](../tools-and-data-contexts/README.md) — supplies the tool caller of each run.
- [Web server](../web-server/README.md) — sends each start request to the router, and reads runs through the run service.
- [LLM provider](../llm-provider/README.md) — saves each model turn as a sub-step of the run, through the run hooks.

## Description

### Startup checks of the workflows

At startup, the runtime checks each workflow class. It reports each problem that it finds. Each workflow must have a valid unique name, a description and a positive whole version. It must also have a valid permission list and an input schema that JSON Schema can express. If a check fails, the instance does not start.

### Admission of a request

The router admits a request in five checks.

1. The workflow exists in the code of this instance.
2. The caller holds the permissions of the workflow.
3. The input is JSON, has 1 MiB or less by default, and matches the input schema.
4. The account started fewer than 60 runs in the last minute on this instance, by default.
5. If the request has an idempotency key, no other run of the account holds the key with a different workflow or input.

If a check fails, the router refuses the request with the error code of that check. If all checks pass, the router writes the run record with the status "queued" and gives the run ID to the executor. The record keeps the parsed input, encrypted.

### Idempotency keys

A caller can send a key with a request. A retry with the same key then gets the first run, and no second run starts. The key is unique for each account, so two accounts can use the same key.

```mermaid
flowchart TD
    insert["Insert the run, on conflict do nothing"]
    insert -->|"inserted"| created["created: true, enqueue the run"]
    insert -->|"a run holds the key"| compare{"Same HMAC of the workflow and the input?"}
    compare -->|"yes"| same["created: false, return that run"]
    compare -->|"no"| conflict["conflict"]
```

- The record stores the key and an HMAC-SHA256 of the workflow name and the parsed input. The order of the keys in the input has no effect on the HMAC.
- The HMAC key is the stored secret `runtime.idempotency-key`, kind internal, 32 random bytes. The upgrade hook of the migrate command creates it once, and later migrates keep it.
- A repeated key does not enqueue the run again, and it gives back its place in the start rate.
- The scheduler, the chat manager and the console use the key to prevent a second run.

### The life of a run

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> running
    queued --> cancelled
    running --> waiting
    running --> succeeded
    running --> failed
    running --> cancelled
    waiting --> running
    waiting --> failed
    waiting --> cancelled
    succeeded --> [*]
    failed --> [*]
    cancelled --> [*]
```

Each status change is a guarded update: it succeeds only if the run still has the expected status. After each committed change, the store sends a notification. Each instance receives it and tells its listeners. A finished run never changes again. Now no run enters the "waiting" status, because waits arrive in a later milestone.

### Execution of steps

The executor registers one engine workflow and one queue for each workflow version. The queue has the name of the workflow and its version, so a run always executes on the code of its own version.

```mermaid
sequenceDiagram
    participant E as Engine
    participant W as Run wrapper
    participant R as Run record
    participant C as Workflow code
    E->>W: execute the run ID
    W->>W: take a place in the instance limit
    W->>R: queued to running, in a durable step
    W->>C: run the workflow
    loop each step
        C->>W: step with a name
        W->>W: attempt, encrypt the result, save it
        W->>W: on an error, retry by the error code
    end
    W->>R: running to succeeded or failed, with the result
```

- **Replay.** After a restart, the engine executes the run again from the start. Each finished step returns its saved result, and its body does not run again.
- **Names.** Each step name is unique in the run. A model call reserves its name through the run hooks, so a step and a model call cannot share a name. A second use of a name fails with "internal". Each execution starts with no names, so a replay uses the same names again.
- **Retries.** A step retries an error only if the retry rule of its error code allows it. By default, a step has 3 attempts with an exponential backoff from 1 second to 5 minutes and a jitter of ±20%. A "retry after" detail on the error sets the delay.
- **Non-retryable errors.** Workflow code can throw a non-retryable error to stop the retries of a step.
- **Metrics.** Each retry adds 1 to the step retry metric of the workflow. Each finished run adds 1 to the metric of its outcome. A replay does not count a retry again, because the count happens inside the saved attempt.
- **Timeouts.** A step has a timeout of 5 minutes by default. A run has a timeout of 1 hour of active time by default. A run timeout fails the run, and nothing retries it.
- **Limits.** An instance runs 10 runs at once by default, across all its queues. A workflow can also limit how many of its runs execute at once.
- **Results.** A step result must be JSON and 4 MiB or less by default. The engine saves only ciphertext and safe metadata.

### The engine and the tests

The production executor uses DBOS Transact. Its tables live in a separate schema of the same database, and the migrate command creates them. A decision record states that DBOS does not run on the embedded PostgreSQL of the tests. So the tests run the same run wrapper on a small engine in memory. That engine saves what DBOS saves, in the same JSON form. It also reports which runs execute now, so the [testing module](../testing-module/README.md) can find when each run waits or ends.

```
 run wrapper (all of Zelkova's run rules)
      ├── DBOS executor      → production
      └── memory executor    → automated tests
```

### Recovery after a restart

DBOS uses the instance ID as its executor ID. When DBOS starts, it recovers the unfinished runs of its own executor ID. The instance ID comes from a variable of the environment, or else from the host name and the project path. So a restart of one project on one host gets the same ID and recovers its own runs at once.

Two instances must not use one ID at the same moment, because the second one then also executes the runs of the first. So the application takes the advisory lock `zelkova.instance.<id>` at startup, and a second instance with the ID stops. The application also checks the lock while it runs. If the database ended its connection, the application takes the lock again, or stops when a different instance holds it. Each instance of a deployment with more than one instance, or in containers, sets its own ID. The sweeper of a later milestone recovers the runs of a lost instance with a different ID.

### Reads of a run

The run service gives three reads.

| Read | Result |
| --- | --- |
| get | the view of one run |
| list | a page of runs, with an opaque cursor |
| settle | the view after the run waits or finishes, or after a time limit. With a known status, the view after the status differs from it |

Only the starter of the run and an administrator in a session can see a run. For each other caller, the run does not exist. An internal error shows a generic message in the view, and the real message stays encrypted in the record. When a run ends, its record gets a purge time 30 days later by default.

### Retention of a run

The transaction that finishes a run also calls `logger.expireRun` with the same purge time. So the run and its [log](../logger/README.md) entries go at the same time. The runtime gives the `runs` table to the retention job of the [system store](../system-store/README.md) as a target. The retention job is the only thing that deletes a run.

```mermaid
sequenceDiagram
    participant R as Run record
    participant PG as PostgreSQL
    participant J as Retention job
    participant D as DBOS
    R->>PG: finish the run, set purge_after, expireRun (one transaction)
    Note over J,PG: the purge time passes
    J->>D: deleteWorkflows(the run IDs of the batch)
    J->>PG: delete the runs of the batch
```

With the DBOS executor, `dbosRuntimeContribution` gives the target a before-delete hook. The hook deletes the DBOS workflow and the saved steps of each run in the batch. If DBOS fails, the job keeps the batch for its next run. Waits and unsafe-call records go by cascade.

`moduleContributions` in `packages/core/src/bootstrap.ts` chooses the contribution from the executor that the instance uses. The URL alone does not decide it. If the application gives its own executor, DBOS does not start, so the target gets no DBOS hook. That executor can give its own hook through the `beforeDeleteRuns` option of `Zelkova.create`. Without a database URL, the target has no hook. `zelkova migrate` always uses the DBOS contribution when the URL is set, so it runs the DBOS upgrade hook.

## Conclusion

The runtime turns one admitted request into a durable run with one record. The router answers at once, and the engine does the work in steps that survive a restart. Read the [web server](../web-server/README.md) next to see how a client starts and reads a run.
