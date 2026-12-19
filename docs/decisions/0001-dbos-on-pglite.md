# 0001. DBOS Transact on PGlite

- Issue: #8
- Date: 2026-11-26
- Status: decided

## Question

Can DBOS Transact 5.7 run on PGlite, the embedded PostgreSQL, through the PGlite
socket server? The specification, section "Testing module", part "3. Data", asks this
question. The answer selects the engine of the testing module.

## Result

**Does not work** in a supported setup.

DBOS 5.7 stops after `DBOS.launch()` and runs no workflow. The cause is one open
transaction. DBOS holds an advisory lock in that transaction for up to 60 seconds,
and the socket server gives the single PGlite session to that transaction only. All
other DBOS connections then wait. The wait ends only when PostgreSQL closes the
idle transaction.

A second defect follows. If DBOS opens more than one connection, the socket server
mixes the protocol messages of two connections. Queries then fail with
`unnamed prepared statement does not exist`.

The trial passes with three changes together: a pool of one connection, no
LISTEN/NOTIFY, and a patch to a DBOS internal method. The patch is not a supported
setup. So the result is "does not work", and not "works with limits".

## Versions

| Part | Version |
| --- | --- |
| `@dbos-inc/dbos-sdk` | 5.7.0 |
| `@electric-sql/pglite` | 0.6.0 (PostgreSQL 19.0, wasm32) |
| `@electric-sql/pglite-socket` | 0.3.0 |
| `pg` (from DBOS) | 8.23.1 |
| Node.js | v24.22.2 |

The trial does not install `@dbos-inc/dbos-enterprise`. DBOS declares it as an
optional peer dependency, and pnpm does not install an optional peer. The trial turns
on no Enterprise feature and does not connect to Conductor.

## The trial

The trial is in `trials/0001-dbos-on-pglite/`. It has its own `package.json` and its
own lockfile, outside the pnpm workspace.

- `trial.mjs` starts PGlite in memory and its socket server. It runs each DBOS
  process as a child process (`worker.mjs`), so that it can kill one and keep the
  database.
- `worker.mjs` registers the workflow `twoSteps` with two steps, `stepOne` and
  `stepTwo`. Each step body adds a line to a counter file outside DBOS. The files
  show how often each body ran.
- `inprocess.mjs` runs PGlite, the socket server and DBOS in one process, as the
  testing module would. It runs the workflow, shuts DBOS down, launches it again and
  runs a second workflow.

`trial.mjs` makes these checks:

1. Part 1: a worker runs `twoSteps` to the end. Each step body runs once.
2. Part 2: a worker starts `twoSteps`. When `stepTwo` starts, the parent kills the
   worker with SIGKILL. A new worker launches DBOS with the same executor ID and
   waits for the result. `stepOne` must not run again, and `stepTwo` runs a second
   time.

The trial reads these environment variables:

| Variable | Effect |
| --- | --- |
| `POOL_SIZE` | `systemDatabasePoolSize`. The default is 10. |
| `USE_LISTEN_NOTIFY` | `false` sets `useListenNotify: false`. |
| `MAX_CONNECTIONS` | `maxConnections` of the socket server, in `trial.mjs`. The default is 100. |
| `BYPASS_BACKGROUND_LOCK` | `true` applies the diagnostic patch. The section "The cause" states what it does. |

## Evidence

Each row is one run of `node trial.mjs` with the settings in the row. The socket
server allowed 100 connections (`MAX_CONNECTIONS`) in each run.

| Pool | LISTEN/NOTIFY | Patch | Result |
| --- | --- | --- | --- |
| 10 | on | no | Stops after launch. Part 1 times out after 60 s. |
| 10 | off | no | Stops after launch. Part 1 times out after 60 s. |
| 1 | off | no | Stops after launch. Part 1 times out after 60 s. |
| 10 | off | yes | Part 1 passes. Part 2 recovery fails: `unnamed prepared statement does not exist`. |
| 1 | on | yes | All checks pass. The LISTEN client cannot connect and logs errors. |
| 1 | off | yes | All checks pass, in seven runs of seven. |

`node inprocess.mjs` gave the same result. With the defaults, it printed
`[inprocess] FAIL: no result after 60 s`. With a pool of one, no LISTEN/NOTIFY and
the patch, both workflows ended and each step body ran once for each workflow.

### The stop with the default settings

This is part of the output of `node trial.mjs` with the default settings:

```text
LISTEN/NOTIFY self-test failed: notification was not received within 3 seconds. This typically means the connection is going through a transaction-mode pooler (e.g. PgBouncer with pool_mode=transaction), which silently breaks LISTEN/NOTIFY. Workflow notifications will fall back to polling, which may increase latency.
Initializing DBOS (v5.7.0)
Executor ID: executor-a
No workflows to recover for executor executor-a from application version trial-v1
DBOS launched!
[worker run] DBOS launched in 3392 ms (pool 10)
Exception polling schedules: Error: Connection terminated due to connection timeout
...
[trial] FAIL timeout after 60000 ms: part 1 worker
```

With `TRIAL_STATS=true`, `trial.mjs` prints the state of the shared session every two
seconds. After the launch, PGlite stayed in a transaction, and the queue of the
socket server held queries from the other connections:

```text
[trial] stats {"activeConnections":5,"queuedQueries":4,"maxConnections":100}, in transaction: true
```

A trace of the queries of each `pg` client showed the transaction. One client sent
these two statements and then no more queries:

```text
[pg c4] BEGIN ISOLATION LEVEL READ COMMITTED
[pg c4] SELECT pg_try_advisory_xact_lock(5503551236101159776) FROM set_config('idle_in_transaction_session_timeout', '
```

### The pass with the three changes

This is the output of `pnpm run trial:limits`:

```text
[trial] socket server at 127.0.0.1:37689, maxConnections 100, DBOS pool 1
[trial] part 1: run the workflow to the end
[worker run] diagnostic patch: no background-jobs lock
[worker run] DBOS launched in 390 ms (pool 1)
[worker run] result: "input:one+two"
[worker run] saved steps: [{"id":0,"name":"stepOne","output":"one"},{"id":1,"name":"stepTwo","output":"two"}]
[worker run] status: SUCCESS, executor: executor-a, recovery attempts: 1
[trial] PASS part 1 worker exit: {"code":0,"signal":null}
[trial] PASS part 1 step counts: {"step1":1,"step2Start":1,"step2End":1}
[trial] part 2: kill DBOS with SIGKILL during step 2
[worker crash] diagnostic patch: no background-jobs lock
[worker crash] DBOS launched in 26 ms (pool 1)
[trial] PASS part 2 crash worker exit: {"code":null,"signal":"SIGKILL"}
[trial] PASS part 2 step counts before recovery: {"step1":1,"step2Start":1,"step2End":0}
[trial] part 2: start a new DBOS process with the same executor ID
[worker recover] diagnostic patch: no background-jobs lock
[worker recover] DBOS launched in 24 ms (pool 1)
[worker recover] result: "input:one+two"
[worker recover] saved steps: [{"id":0,"name":"stepOne","output":"one"},{"id":1,"name":"stepTwo","output":"two"}]
[worker recover] status: SUCCESS, executor: executor-b, recovery attempts: 2
[trial] PASS part 2 recovery worker exit: {"code":0,"signal":null}
[trial] PASS part 2 step counts after recovery: {"step1":1,"step2Start":2,"step2End":1}
[trial] RESULT: all checks passed
```

So the recovery itself works on PGlite. The step result of `stepOne` stayed in the
database after SIGKILL, and the new process did not run `stepOne` again.

## The cause

The PGlite socket server shares one PGlite session among all its connections. It
runs one protocol message at a time from a queue. While PGlite is in a transaction,
the queue takes messages only from the connection that started the transaction.

**The background-jobs lock.** In `SystemDatabase.lockedBackgroundJob`, DBOS takes a
pool client, sends `BEGIN`, and takes `pg_try_advisory_xact_lock`. It keeps that
transaction open while it runs its background jobs, up to `holdMs` (60 000 ms) in
`workflowTimeoutConfig`. The jobs use other pool clients. On a real PostgreSQL
server, each client has its own session, so the jobs run. On the socket server, the
jobs wait for the transaction, and the transaction waits for the jobs.

The wait ends when `idle_in_transaction_session_timeout` closes the session. Then
DBOS takes the lock again, and the wait starts again. With a pool of one, the lock
holds the only client, and the jobs cannot get a client at all.

No DBOS setting turns off this lock. DBOS skips it only on CockroachDB. The
diagnostic patch replaces `SystemDatabase.prototype.backgroundJobLock` with a
function that skips the lock, as the CockroachDB path does. The patch imports
`@dbos-inc/dbos-sdk/internal/system_database`. That path is internal, and a new DBOS
version can change it without notice.

**Mixed protocol messages.** `pg` sends a query as several messages: Parse, Bind,
Execute and Sync. The socket server puts each message in the queue on its own. Two
connections outside a transaction can therefore mix their messages in the one
session. One connection's Parse then replaces the unnamed statement of the other
connection, and the other connection's Bind fails. A pool of one connection prevents
this, because only one connection sends queries.

**LISTEN/NOTIFY.** DBOS tests LISTEN/NOTIFY at launch, and the test fails through the
socket server. DBOS then uses polling, so this is not a cause of the stop. With a pool
of one, the LISTEN client cannot get a connection, and DBOS logs an error each time it
tries. `useListenNotify: false` stops these errors.

## What the trial tried

| Change | Result |
| --- | --- |
| `systemDatabasePoolSize` 10 (default) and 1 | Both stop. With 1, the lock holds the only client. |
| `useListenNotify: false` | Removes the self-test delay and the listener errors. The stop stays. |
| Socket server `maxConnections` 1, the default of `PGLiteSocketServer` (`trial.mjs` sets 100) | With the DBOS defaults, the server closes the second connection, and the worker exits with `Connection terminated unexpectedly`. With the three changes, all checks pass. |
| Socket server `maxConnections` 100 | The server accepts each DBOS connection. The stop stays. |
| The diagnostic patch of `backgroundJobLock` | Removes the stop. With a pool of more than one, mixed messages make queries fail. |
| The patch with a pool of one and no LISTEN/NOTIFY | All checks pass. |

`systemDatabasePool` gives DBOS a `pg` pool that the caller makes. A pool of one
connection from the caller has the same effect as `systemDatabasePoolSize: 1`, so
the trial did not test it on its own.

## Consequence for the testing module

The testing module uses the in-memory engine that the specification describes. It replaces
DBOS behind the runtime's own interface. Zelkova's own tables still run on PGlite.

These are the reasons:

- DBOS runs on PGlite only with a patch to an internal method. A DBOS update can
  break the patch without notice.
- With the patch, the tests would not run the DBOS code that production runs.
  Production keeps the background-jobs lock.
- A pool of one connection runs all DBOS queries one at a time. A test then cannot
  show the behaviour of several connections.

The recovery in part 2 passed with the three changes. So the defects are in the
connection model of the socket server, not in the PostgreSQL that PGlite contains. A
socket server that keeps a transaction and a full Sync cycle for one connection would
remove the second defect. Nothing removes the first defect without a change to DBOS
or to the socket server.

Tests of DBOS itself need a real PostgreSQL server. The specification reports that the DBOS
testing guide gives the same advice. This record does not decide where those tests
run.

## Run the trial again

Node.js 24 or later and pnpm are necessary.

    cd trials/0001-dbos-on-pglite
    pnpm install --ignore-workspace --frozen-lockfile
    pnpm run trial              # default settings: stops after launch, fails
    pnpm run trial:limits       # pool 1, no LISTEN/NOTIFY, patch: passes
    pnpm run inprocess          # one process, default settings: fails
    pnpm run inprocess:limits   # one process, three changes: passes

To see the state of the shared session, set `TRIAL_STATS=true`. To see the DBOS log,
set `DBOS_LOG_LEVEL=info`. A failed run takes about 60 seconds.
