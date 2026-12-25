---
title: Workflow runs
sources:
  - packages/core/src/runtime/
  - packages/core/src/application.ts  # the lock on the instance ID
  - packages/core/src/contracts/errors.ts
  - docs/decisions/0001-dbos-on-pglite.md
  - docs/decisions/0002-dbos-cancel-and-resume.md
  - docs/decisions/0008-browser-worker-and-login-view.md  # check 8: a step that runs again after a re-login wait
  - trials/0001-dbos-on-pglite/
  - docs/decisions/0011-several-instances.md  # a crash, a shutdown, a rolling upgrade and two migrate commands on several instances
  - trials/0011-several-instances/
  - packages/core/test/instances-postgres.test.ts  # the opt-in test of milestone 6 (#618)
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
        service["Run service: get, list, answer, cancel, settle, steps, sections"]
    end
    caller["Caller"]

    req --> router -->|"queued"| record
    router -->|"enqueue the run ID"| exec --> wrapper
    wrapper -->|"guarded status changes"| record
    caller --> service --> record
    service -->|"wake a waiting run"| exec
    service -->|"read the saved steps"| exec
    service -->|"cancel the engine workflow"| exec
```

## Abstract

The runtime runs the [workflows](../../terms/workflow/README.md) of the application. The router admits each request and returns a [run](../../terms/run/README.md) ID at once. A durable engine then executes the workflow as named [steps](../../terms/step/README.md), and it saves each step result. The run service lets the [caller](../../terms/caller/README.md) read the run and its result, answer the question of a waiting run, and cancel the run.

## Introduction

An agent run can take minutes and many steps, and an [instance](../../terms/instance/README.md) can stop in the middle of one. So a run must continue after a restart, and a finished step must not run again. The runtime gives each workflow this durability through an engine, DBOS Transact. Each run has one record in the system store, and the record shows its status to each caller.

A workflow is a class with a name, a description, a version, an input schema and the [permissions](../../terms/permission/README.md) that a caller needs to start it. It also lists its answer permissions: each permission that a [wait](../../terms/wait/README.md) names as the rule of who may answer. Its code calls named steps. A step can call a [tool](../../terms/tool/README.md). The code can also open a wait: the run asks a person a question and continues with the answer.

## Related Work

- [Zelkova](../../README.md) — the parent paper: the whole core.
- [Core contracts](../core-contracts/README.md) — defines the internal request and the retry rule of each error code.
- [Access management](../access-management/README.md) — checks the permissions of the workflow, and opens a scope for each run execution.
- [Logger](../logger/README.md) — records each status change and each step attempt.
- [System store](../system-store/README.md) — keeps the run record, and encrypts the input, the result and the step results.
- [Tools and data contexts](../tools-and-data-contexts/README.md) — supplies the tool caller of each run.
- [Web server](../web-server/README.md) — sends each start request to the router, and reads runs through the run service.
- [LLM provider](../llm-provider/README.md) — sends each model turn. The tool loop saves each turn as a sub-step of the run, through the run hooks.
- [Browser connections](../browser-connections/README.md) — gives the rule of each re-login wait, and ends the waits when a person saves a session.

## Description

### Startup checks of the workflows

At startup, the runtime checks each workflow class. It reports each problem that it finds. Each workflow must have a valid unique name, a description and a positive whole version. It must also have a valid permission list and an input schema that JSON Schema can express. If a check fails, the instance does not start.

### Admission of a request

The router admits a request in five checks.

1. The workflow exists in the code of this instance.
2. The caller holds the permissions of the workflow.
3. The input is JSON, has 1 MiB or less by default, and matches the input schema.
4. The [account](../../terms/account/README.md) started fewer than 60 runs in the last minute on this instance, by default.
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
- The HMAC key is the internal key `runtime.idempotency-key`, 32 random bytes. The upgrade hook of the migrate command creates it once, and later migrates keep it.
- A repeated key does not enqueue the run again, and it gives back its place in the start rate.
- The scheduler, the chat manager and the console use the key to prevent a second run.

### The life of a run

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> running
    queued --> failed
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

Each status change is a guarded update: it succeeds only if the run still has the expected status. After each committed change, the store sends a notification. Each instance receives it and tells its listeners. A finished run never changes again. A run enters the "waiting" status at a wait, and it goes back to "running" after the answer.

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
- **Names.** Each step name is unique in the run. A model call reserves its name through the run hooks, so a step and a model call cannot share a name. A second use of a name fails with "internal". A step name or a wait name that starts with `$` fails with "invalid_input", because the engine steps use that prefix. The check is in `reserve`, so it covers `ctx.step`, `RunHooks.subStep` and `RunHooks.reserveStep`. Each execution starts with no names, so a replay uses the same names again.
- **Retries.** A step retries an error only if the retry rule of its error code allows it. By default, a step has 3 attempts with an exponential backoff from 1 second to 5 minutes and a jitter of ±20%. A "retry after" detail on the error sets the delay.
- **Non-retryable errors.** Workflow code can throw a non-retryable error to stop the retries of a step.
- **Tools that must never repeat.** Before a `repeatSafe: false` tool runs, `RunHooks.markUnsafe` inserts a row for the run and the step into `run_unsafe_calls`. The row commits before the handler starts. A step that started such a tool does not retry, whatever its error, and the run fails with "non_retryable". If the row exists already, an earlier attempt started the tool. The tool does not run again, and the run fails with "non_retryable" and the step name.
- **Metrics.** Each retry adds 1 to the step retry metric of the workflow. Each finished run adds 1 to the metric of its outcome. A replay does not count a retry again, because the count happens inside the saved attempt.
- **Timeouts.** A step has a timeout of 5 minutes by default. A run has a timeout of 1 hour of active time by default. A run timeout fails the run, and nothing retries it. The step retries a step timeout. It does not retry a timeout from an [adapter](../../terms/adapter/README.md) call, because that call already waited its full limit. An HTTP 408 reply is not a timeout. The server stopped the request early, so the HTTP API, Google Drive and [model adapters](../../terms/adapter/model-adapter/README.md) map it to "source unavailable". The step retries it.
- **Limits.** An instance runs 10 runs at once by default, across all its queues. A workflow can also limit how many of its runs execute at once, across all instances. On each instance, the queue of such a workflow takes the lower of the two limits. The engine refuses a limit per instance above the limit across instances (#678).
- **Results.** A step result must be JSON and 4 MiB or less by default. The engine saves only ciphertext and safe metadata.

### Sections

`ctx.section` gives a name to a part of the run. The run wrapper saves one engine step at the start of the [section](../../terms/section/README.md) and one at its end.

```mermaid
flowchart LR
    start["$section:1:start, with the name"] --> work["steps, waits and model calls"] --> finish["$section:1:end, ok or not"]
    finish --> next["$section:2:start"]
```

- **Definition.** At startup, `workflow-diagram.ts` parses the source of `run()` and makes the diagram: the sections and the paths between them. A section that is not directly in `run()`, or that has no fixed name, stops the startup. If `run()` has no section with the same name, a section from a helper function fails the run.
- **Order.** The run service reads the saved steps in order. Each wait between the two marks belongs to the section. So two sections cannot be open at the same time.
- **Status.** The end mark gives "completed" or "failed". A run that stops saves no end mark, so the open section gets its status from the run.
- **Replay.** The marks are engine steps, so a replay does not save them again. The body of a section runs again, and its finished steps return their saved results.
- **Rights.** A caller who may only answer the open wait gets the names and the status, but no waits.
- **Tool of an approval.** `run_waits.tool` holds the tool name of an approval wait. It is empty for a wait from before the column existed.

### Waits

`ctx.waitForInput` opens a wait. `RunHooks.approval` opens the same wait for the approval of a tool call, with `humanOnly` always true. The tool loop gives the wait its name, and the hook returns the answer and the account that answered it. The wait follows decision 0002: the run does not give up its engine workflow. It waits in `DBOS.recv`, and the answer wakes it with `DBOS.send`.

```mermaid
sequenceDiagram
    participant C as Workflow code
    participant W as Run wrapper
    participant T as run_waits
    participant E as Engine
    participant S as Run service
    participant P as Person
    C->>W: waitForInput(question, schema, from)
    W->>T: step $wait:name#open: insert the open wait, run to waiting
    loop while the wait is open and its timeout has not passed
        W->>T: step $wait:name#read-n: read the status and the time left
        W->>E: recv on wait:<wait id>, until the timeout
    end
    P->>S: answer(run, wait ID, value)
    S->>S: open wait? may answer? JSON Schema?
    S->>T: open to answered, guarded, with the encrypted answer
    S->>E: send(run, wait:<wait id>), no content
    E->>W: recv returns
    W->>T: step $wait:name#close: delivered_at, run to running (or the timeout)
    W->>C: the answer, parsed again with the zod schema
```

- **Answer permission.** If a wait names a permission, the workflow must declare it as a start permission or as an answer permission. Otherwise the wait fails with "internal" and does not open. A [role](../../terms/role/README.md) can grant only a declared permission, so the check keeps each wait answerable. The approval wait of a tool call does not have this check.
- **Place.** A waiting run stays `PENDING` in DBOS. It keeps its place in its queue and in the instance limit. So it counts toward `runtime.maxRunning` and toward the `concurrency` of its workflow.
- **Message.** The message holds no answer. The run reads the answer from `run_waits.answer_enc`. A message that arrives before `recv` is not lost.
- **Time.** One `recv` waits until the timeout of the wait. On DBOS, it waits one hour at most. Then the run reads its wait again.
- **Timeout.** A wait times out at `timeout_at`: the `timeout` option, else `runtime.defaultWaitTimeout` (7 days). The read step finds the timeout, and the close step ends the wait. With a default answer, the wait becomes "answered" with no `answered_by`, and the run continues. Without one, the wait becomes "timed_out", and the run fails with "timeout". The error step is the wait name.
- **Race.** The close step changes the wait only if it is still open. So an answer at the moment of the timeout wins, and the run continues with it.
- **Lost message.** Sweeper task 3 sends the message again, as below.
- **Run timeout.** The wrapper adds the active time to `active_ms` before the wait. After the wait, it counts again from the answer. So the time of the wait does not count.
- **Answer checks.** `runs.answer` checks, in this order: the wait is the open wait of the run (else "conflict"), the caller may answer (else "permission_denied"), and the value matches the stored JSON Schema (else "invalid_input"). The guarded update lets only one of two answers at once succeed.
- **Zod check.** If the saved answer fails the zod schema when the run continues, the run fails with "invalid_input", and the error step is the wait name.
- **Permissions.** The run continues with the permissions of its starter, not of the person who answered.
- **Real DBOS.** The unit tests run the wait on a fake DBOS. The opt-in test `waits-postgres.test.ts` runs it on the real DBOS and a local PostgreSQL server. It covers the place in `runtime.maxRunning`, the answer, a restart during a wait, and the upgrade cancel of `zelkova migrate`.

### Re-login waits

A [browser adapter](../../terms/adapter/database-adapter/browser-adapter/README.md) fails its session check with "source_unavailable", the reason `credential_rejected` and the name of the connection. That failure does not use a retry of the step. The step loop opens a re-login wait outside the attempt, and runs the step again after the login.

```mermaid
sequenceDiagram
    participant W as Step loop
    participant B as Rule source (browser module)
    participant T as run_waits
    participant P as Person
    W->>W: attempt n fails: credential_rejected, connection
    W->>T: step $wait:relogin:<connection>:<k>#open, in one transaction
    T->>B: the rule, with the session version of the error
    B-->>T: owner, administrators, 'retry' or null
    P->>B: save a session
    B->>T: relogins.answer in the transaction of the save
    B->>W: relogins.wake after the commit
    W->>W: attempt n + 1, not counted as a retry
```

- **Conditions.** The step opens the wait only under three conditions. The rule source gives a rule. The attempt started no `repeatSafe: false` tool. The step opened fewer than 3 such waits. A `'retry'` result runs the next attempt at once, and counts as a re-login too.
- **Retry count.** The retry policy uses the attempt number minus the re-logins of the step. The backoff, the `retry` field of the step entry and the retry metric use it too.
- **Name.** The wait has the name `relogin:<connection>:<k>`. `k` counts the re-login waits of the run in the order of the code, so a replay gives the same names. `ctx.waitForInput` refuses a name with the prefix `relogin:` with "invalid_input".
- **Wait.** The question is "Log in to <connection> again." with the link `<publicUrl>/connections/<name>/login`. The answer schema is an empty object. The timeout is `runtime.defaultWaitTimeout`, with no default answer, so a timeout fails the run with "timeout".
- **Answer.** `runs.answer` refuses a re-login wait with "invalid_input" and the reason `login_required`. Only a saved session ends it.
- **View.** `RunView.wait.relogin` holds the connection and the link of the login view.
- **Replay.** The open step finds the row of an earlier execution before it asks the rule source again.

### Cancellation

The starter, or an administrator in a session with `zelkova:runs-all`, cancels a run with `runs.cancel`. A caller who may answer the wait sees the run, but gets "permission_denied". Each other caller gets "not_found". The default reason is `user` for the starter and `admin` for an administrator.

```mermaid
sequenceDiagram
    participant A as Caller
    participant S as Run service
    participant R as Run record
    participant E as Engine
    participant W as Run wrapper
    A->>S: cancel(run, reason)
    S->>R: one transaction: run to cancelled (guarded), open wait to cancelled, notify
    R-->>W: zelkova_runs_changed: <run id>:cancelled
    W->>W: abort ctx.signal
    S->>E: cancel the workflow (DBOS.cancelWorkflow)
    E-->>W: the next engine call stops, and recv ends
```

- **Guarded update.** If the status changed first, for example from `queued` to `running`, the service reads the run again and tries again. A finished run comes back unchanged.
- **Signal.** Each instance gets the notification. The instance that executes the run aborts `ctx.signal`, so a step in progress can stop early.
- **No later step.** After the abort, no later step or wait starts, and the wrapper saves no finish. If the engine stops the run first, the wrapper reads the record, and the run stays `cancelled`.
- **Late resume.** Each start of the wrapper reads the record first. A `cancelled` run ends at once, so a late message or a recovery cannot revive it.
- **Engine status.** The wrapper can end a cancelled run before the engine cancel arrives. When the wrapper ends and the record is `cancelled`, the workflow cancels itself on DBOS. So the engine workflow ends "cancelled", never "succeeded" (#679).
- **Suspension.** When identity emits `account.suspended`, the application calls `runtime.cancelRunsOf`. It cancels each unfinished run of the account with the reason `account-suspended`.
- **Not yet.** The cancel of the scheduled runs of a suspended service account arrives in milestone 4.
- **Rolling restart.** Sweeper task 4 cancels the runs of old versions while old and new instances run side by side. The section on the sweeper states the rule.

### Upgrades

Each run keeps the `workflow@version` that admitted it, and each instance listens only to the queues of its own versions. `zelkova migrate` reads the application, and `readRuntimeUpgrade` returns each workflow with its version. Only the checks of the configuration and of the workflows run there. The upgrade hook of the runtime then cancels each unfinished run whose `workflow@version` is not in the new code, with the reason `upgrade`.

```mermaid
sequenceDiagram
    participant M as zelkova migrate
    participant H as Runtime upgrade hook
    participant PG as runs, run_waits
    participant D as DBOS (client)
    M->>M: read the application, readRuntimeUpgrade: the workflows and versions
    M->>H: after the migrations (moduleContributions with upgrade)
    H->>H: idempotency secret, DBOS migrate
    H->>PG: each unfinished run of an old version: guarded change to cancelled, open wait to cancelled
    H->>D: cancelWorkflowsAt(the cancelled run IDs)
```

- **Same change as a cancel.** `cancelOutdatedRuns` in `packages/core/src/runtime/upgrade.ts` uses `records.transition`, so the open wait closes in the same transaction. A late answer gets `conflict`.
- **No launched DBOS.** The hook cancels the DBOS workflows through a `DBOSClient`. If that call fails, each run stops at its next status check, because its record is final.
- **Other executors.** A custom executor or no database URL gives no engine at migrate time. The hook then changes only the records.
- **No application.** If the project has no application, the command prints a line and cancels no run.

### The engine and the tests

The production executor uses DBOS Transact. Its tables live in a separate schema of the same database, and the migrate command creates them. A decision record states that DBOS does not run on the embedded PostgreSQL of the tests. So the tests run the same run wrapper on a small engine in memory. That engine saves what DBOS saves, in the same JSON form. It also reports which runs execute now and which of them wait at a wait, so the [testing module](../testing-module/README.md) can find when each run waits or ends.

```
 run wrapper (all of Zelkova's run rules)
      ├── DBOS executor      → production
      └── memory executor    → automated tests
```

### Recovery after a restart

DBOS uses the instance ID as its executor ID. When DBOS starts, it recovers the unfinished runs of its own executor ID. The instance ID comes from a variable of the environment, or else from the host name and the project path. So a restart of one project on one host gets the same ID and recovers its own runs at once.

Two instances must not use one ID at the same moment, because the second one then also executes the runs of the first. So the application takes the advisory lock `zelkova.instance.<id>` at startup, and a second instance with the ID stops. The application also checks the lock while it runs. If the database ended its connection, the application takes the lock again, or stops when a different instance holds it. Each instance of a deployment with more than one instance, or in containers, sets its own ID.

### Recovery of a different instance

A platform such as Cloud Run starts the new container before it stops the old one. So the new instance needs a new ID, and DBOS does not recover the runs of the old ID at its launch. The sweeper does that work.

```mermaid
sequenceDiagram
    participant A as Instance A
    participant T as instances table
    participant B as Sweeper of instance B
    participant D as DBOS
    loop every runtime.heartbeat
        A->>T: last_seen_at = now()
    end
    A->>T: stopped_at at shutdown, after the drain
    Note over A: or A stops without a shutdown, and last_seen_at gets old
    B->>T: find stopped or lost instances without recovered_at
    B->>B: try the lock zelkova.recover.A, else skip A
    B->>T: read the row of A again
    B->>D: recoverWorkflows([A])
    B->>T: recovered_at = now()
    D->>B: a live instance runs each run from its saved steps
```

- **Heartbeat.** Each instance writes its row in `instances` at startup and every `runtime.heartbeat` (10 seconds by default). The row and the checks use the time of the database. Each write also sets `running`, the places of the instance limit in use, and `logger`, the health of the logger. The console System page reads these two columns through `runs.stats()`.
- **Lost.** An instance without `stopped_at` is lost when its last heartbeat is older than `runtime.instanceTimeout` (60 seconds by default). This value must be at least three heartbeats.
- **Stopped.** At shutdown, the runtime stops the sweeper. Then the DBOS executor drains its runs. It stops the DBOS queues, and it waits until each run waits, sleeps or ends. The wait ends after `runtime.shutdownGrace` (30 seconds by default) at the latest. Then the executor stops DBOS without a wait. Last, the runtime stops the heartbeat and sets `stopped_at`. The heartbeat continues during the drain, so no other instance finds the instance lost then (#647). If the platform stops the process first, the instance becomes lost instead.
- **One recovery.** The lock `zelkova.recover.<id>` and the second read of the row stop two sweepers from a recovery of one instance twice.
- **A slow instance.** A heartbeat clears `recovered_at`, so an instance that was only slow can be recovered again after its next loss.
- **A fenced execution.** A slow instance can still execute a run that a different instance recovered. DBOS then gives the workflow to the new execution, and the next DBOS call of the old execution throws `DBOSWorkflowConflictError`. The DBOS executor aborts the `abandoned` signal of that execution, so the wrapper stops at once and changes no run record. The workflow function then throws the error again, and DBOS waits for the outcome that the owner records (#648).

The sweeper runs every `runtime.sweepInterval` (10 seconds by default). It holds a numbered list of six tasks:

| Task | Work |
| --- | --- |
| 1 | Recover the stopped and the lost instances, as above |
| 2 | Enqueue each run that is queued for more than 30 seconds and that the engine does not have. Only a run of a workflow version of this instance |
| 3 | Send the wake message again to each waiting run whose wait has no `delivered_at`, and that got its answer more than 30 seconds ago or is open past its `timeout_at` |
| 4 | Cancel with the reason "upgrade" each unfinished run of an older version of a workflow of this instance |
| 5 | Fail with "internal" each queued or running run, older than 30 seconds, whose DBOS workflow ended |
| 6 | Delete the row of each other instance one day after its `recovered_at`. If the engine cannot recover runs, `stopped_at` alone is enough |

A task that fails writes a warning, and the next task still runs. Task 3 only wakes the run. The run reads its wait in a step, so a second message from a second sweeper changes nothing. The memory executor cannot recover a different instance, so the tests of the sweeper use a fake DBOS on one embedded database. One opt-in test runs the real DBOS on a local PostgreSQL server.

Tasks 2 and 4 need care, because several instances run them at the same time:

- **One enqueue.** The run ID is the workflow ID of the engine. So two sweepers that enqueue one run give the engine one workflow, and the run executes once.
- **Old versions only.** Task 4 leaves a run of the same or a newer version. A newer instance owns that run.
- **A missing workflow.** An instance cannot tell a removed workflow from a workflow that newer code adds. So task 4 leaves each run of a workflow that the instance does not have. The upgrade hook of the migrate command cancels the runs of a removed workflow.
- **The memory engine.** The memory engine knows only the runs of its own process. So it supports task 2 on one instance for each database.

### Several instances: what trial 0011 found

Decision record 0011 ran two `zelkova start` processes on one PostgreSQL server. These limits of the current code follow from it:

- **The drain waited for the end of each run.** `DBOS.shutdown` with a timeout waits for each workflow of the process to complete. A run at a wait does not complete, so a shutdown with a waiting run took the full `runtime.shutdownGrace`. Issue #645 fixed it. The executor now counts the runs that execute code, and it gives `DBOS.shutdown` no timeout.
- **No heartbeat during the drain.** The heartbeat stopped before the drain. With a grace longer than `runtime.instanceTimeout`, another instance recovered the runs while the first one still executed them. Issue #647 fixed it. The heartbeat now stops after the engine stops.
- **A fenced execution failed the run.** After such a recovery, DBOS fences the old execution out. The wrapper took the DBOS error for an error of the workflow, and it failed the run with `internal`. Issue #648 fixed it. The old execution now stops and changes no run record.
- **A run of a version that no instance has.** Recovery puts the DBOS workflow back in its queue `<workflow>@<version>`. If no live instance reads that queue, the run stays `waiting` or `running`, and sweeper task 5 does not see it. Sweeper task 4 (#613) cancels such a run of an older version.
- **Two migrate commands.** The second command waits for the lock in an SQL statement. On a database without the DBOS tables, `CREATE INDEX CONCURRENTLY` of `DBOS.migrate` waits for that statement. So the second command fails after `store.statementTimeout`. Issue #646 fixes it.

### Several instances: the opt-in test of milestone 6

An opt-in test of milestone 6 (#618) runs two or three real instance processes on a local PostgreSQL server. It checks the rules of the trial again, now as a repeatable test:

```
 instance A ─┐                      ┌─ SIGKILL during a step  → B runs the step again
             ├─ one PostgreSQL ─────┼─ SIGKILL at a wait       → the run waits again on B
 instance B ─┘   (real DBOS)        └─ migrate + rolling restart → old runs cancelled, kept runs wait
```

- **Recovery.** After a kill, the other instance finishes the run. The steps that ended before the kill do not run again.
- **Upgrade.** The migrate command cancels the waiting runs of a changed workflow. The runs of an unchanged workflow wait through the rolling restart, and they continue after the answer.
- **Old version after a kill.** A new instance with the new version only cancels a run of the old version, and the engine workflow becomes "cancelled".
- **Queues.** Each queued run executes on exactly one instance. A workflow with a concurrency of one has at most one running run across the instances.

The test found two limits of the code. Issue #678: the engine refused a workflow concurrency below the instance limit, so such an instance did not start. The fix of #678 removed this limit, and the test now runs the case of a workflow with concurrency 1 with the default instance limit. Issue #679: a cancel of a waiting run on a live instance could leave the engine workflow "succeeded", not "cancelled". The wrapper now cancels the engine workflow of a cancelled run itself. A case of the test shows it: the run ends before the engine cancel, and its engine workflow ends "cancelled".

### Reads of a run

The run service gives these reads.

| Read | Result |
| --- | --- |
| get | the view of one run |
| list | a page of runs, with an opaque cursor. With `waiting: 'mine'`, the runs with an open wait that the caller may answer. With `all: true` or `account`, which need `zelkova:runs-all`, each run also has `accountId`, the account that started it (#708) |
| answer | the answer to the open wait of a run |
| cancel | the cancel of a run, as the section "Cancellation" above states |
| settle | the view after the run waits or finishes, or after a time limit. With a known status, the view after the status differs from it |
| steps | the steps of the run, with their attempts, times and results |

The starter of the run, a caller who may answer its open wait, and an administrator in a session can see a run. The view of a waiting run holds its wait: the question, the answer schema and whether this caller may answer. An answerer who is not the starter or an administrator does not see the result or the error message. For each other caller, the run does not exist. An internal error shows a generic message in the view, and the real message stays encrypted in the record. If a lost [data key](../../terms/data-key/README.md) encrypted the result or the error message, the view does not hold that value. The field `lost` names it, so one old run does not fail the run list (#683). A lost question of an open wait shows as an empty question, and `lost` names `wait.question`. The person can still answer the wait (#710). When a run ends, its record gets a purge time 30 days later by default.

**Steps of a run.** `runs.steps` asks the executor for the saved engine steps. On DBOS, the executor calls `DBOS.listWorkflowSteps`. The service groups the attempts `<name>#<n>` under the step name, and decrypts the result of the last attempt. A lost result does not fail the list: the step then has no result and has `lost: ['result']` (#710). It leaves out the steps of the wrapper, such as `$start`, `$finish`, the `$section:` marks and the `$wait:` steps. It also leaves out the engine's own sleeps and receives.

| Status | When |
| --- | --- |
| completed | the last attempt saved a result |
| retrying | the last attempt failed with an error that the step retries, the run is not finished, and no later step, section, wait or end follows |
| failed | each other failed last attempt. The item holds the error code |

The engine does not save the number of attempts that a step allows. So the status rule above uses the later steps to find the end of the retries. Only the starter and an administrator in a session see the steps. A caller who may answer the wait sees the run, but gets "not_found" for its steps.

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
