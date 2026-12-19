# 0002. A DBOS workflow that cancels itself and resumes

- Issue: #222
- Date: 2026-11-30
- Status: decided

## Question

Can a waiting run give up its place on DBOS and resume later? The specification, section
"Router and runs", part "4. Behavior" (Waits), let a run park at a wait. The run
cancels its own DBOS workflow, and `DBOS.resumeWorkflow` starts it again after an
answer. WHITEPAPER.md, milestone 2, asks this question.

The design needs three behaviours of DBOS Transact 5.7:

1. A workflow cancels itself and then stops cleanly. Its DBOS status is `CANCELLED`,
   and it holds no place in its queue.
2. `DBOS.resumeWorkflow` on that workflow runs it again from its saved steps.
3. `DBOS.resumeWorkflow` on a workflow that is not cancelled does nothing.

## Result

Checks 1 and 2 pass. Check 3 **fails** for a workflow that runs at the time of the
resume. The result is the same on PGlite and on a real PostgreSQL server.

| Check | PGlite | PostgreSQL 17 | Note |
| --- | --- | --- | --- |
| 1. The workflow cancels itself and stops | Pass | Pass | The cancel call throws `DBOSWorkflowConflictError`, and DBOS does not save the cancel as a step. |
| 2. A resume runs it again from its saved steps | Pass | Pass | Only if the workflow reads the wait outside a saved step. Otherwise it cancels itself again. |
| 3. A resume on a workflow that ended | Pass | Pass | Status, steps and counters do not change. |
| 3. A resume on a running workflow | **Fail** | **Fail** | DBOS starts a second execution, and the step in progress runs again. |

So the wait uses the fallback that the specification named: `DBOS.recv` and `DBOS.send`. A
waiting run stays `PENDING` in DBOS. It holds a place in its queue and in the
instance limit. The same pull request changes the specification to this design.

## Versions

| Part | Version |
| --- | --- |
| `@dbos-inc/dbos-sdk` | 5.7.0 |
| `@electric-sql/pglite` | 0.6.0 |
| `@electric-sql/pglite-socket` | 0.3.0 |
| `pg` | 8.23.1 |
| PostgreSQL server | 17.11 (Debian 17.11-1.pgdg13+2), in a local Docker container |
| Node.js | v24.22.2 |

## The trial

The trial is the test file `packages/core/test/dbos-cancel-resume.test.ts`. It uses
the real `DBOS` class, not Zelkova's executor. It runs each check on two databases:

- **PGlite**, through the PGlite socket server. DBOS runs there only with the three
  changes of decision 0001: a pool of one connection, no LISTEN/NOTIFY, and a patch
  that skips the background-jobs lock. This part runs in each `pnpm test`.
- **PostgreSQL**, with the DBOS defaults and no patch. This part runs only when
  `ZELKOVA_TEST_POSTGRES_URL` names a server on this computer. The test creates its
  own database there and drops it at the end.

The test registers one queue with `workerConcurrency: 1` and `globalConcurrency: 1`.
So the queue has exactly one place. Each step body adds to a counter in the test
process, so the counters show how often each body ran.

The workflow `waiter` has these parts:

1. the step `before`;
2. `DBOS.cancelWorkflow(DBOS.workflowID)`, unless the test put the workflow ID in the
   set `approved`;
3. the step `after`.

The set `approved` is outside DBOS, as a Zelkova table is. The workflow reads it in
plain code, not in a step.

## Evidence

### Check 1: the workflow cancels itself

The test starts `waiter` on the queue. Then it reads the result, the status and the
steps.

- `getResult` throws `Awaited <id> was cancelled`. The status is `CANCELLED`.
- The call `DBOS.cancelWorkflow` itself throws `DBOSWorkflowConflictError`. The code
  after the call does not run, and the execution ends.
- DBOS logs `Workflow <id> is no longer owned by this execution. Waiting for the
  owner's recorded outcome`.
- The saved steps are `['before']`. The body of `before` ran once, and `after` did not
  run.
- `DBOS.listQueuedWorkflows` for the queue returns no workflow. A second workflow on
  the queue starts and ends while the first one stays `CANCELLED`.

The DBOS documentation states that a cancelled workflow throws
`DBOSWorkflowCancelledError` at its next DBOS call. A self-cancel behaves differently.
The cancel clears `owner_xid` in `workflow_status`. DBOS then cannot save the cancel
call as a step of the workflow, and the call throws `DBOSWorkflowConflictError`. The
workflow still stops cleanly, so check 1 passes.

### Check 2: the resume runs the workflow again

Check 2a resumes `waiter` without a change to `approved`. The workflow replays
`before` from its saved result. Then it calls `DBOS.cancelWorkflow` again, because
DBOS did not save the first call. The status is `CANCELLED` again, and the body of
`before` ran only once.

Check 2 puts the workflow ID in `approved` and then resumes the workflow.

- `getResult` returns `input:before+after`. The status is `SUCCESS`.
- The workflow keeps its queue, `trial-queue`.
- The body of `before` ran once in all, and the body of `after` ran once.
- The saved steps are `['before', 'after']`.

So the resume runs the workflow from its saved steps. The workflow must read the wait
outside a saved step, as step 2 of the old wait design did. A read in a saved step
returns the old value at each resume, and the run cancels itself again.

### Check 3: a resume on a workflow that is not cancelled

Check 3a resumes the workflow of check 2, which has the status `SUCCESS`.
`getResult` returns the same result. After two seconds, the status, the saved steps,
the step counters and the number of executions have not changed. DBOS changes no row
of a workflow with the status `SUCCESS` or `ERROR`.

Check 3b starts the workflow `holder`. Its step `held` waits until the test opens a
gate. During the step, the status is `PENDING`, and the test calls
`DBOS.resumeWorkflow`.

- The status changes to `ENQUEUED` at once. The resume clears `owner_xid`.
- The test opens the gate. The first execution ends its step, but it no longer owns
  the workflow, so DBOS does not save the result. DBOS logs `Workflow <id> is no
  longer owned by this execution`.
- DBOS starts a second execution from the queue. The body of `held` runs a second
  time. The second execution saves the step and ends with `SUCCESS`.

The queue has one place in the trial, so the second execution waited for the first.
With more places, the two executions run the same step at the same time.

The cause is in `SystemDatabase.resumeWorkflows` of DBOS 5.7. It sets the status to
`ENQUEUED` for each workflow whose status is not `SUCCESS` or `ERROR`. A `PENDING`
workflow is not excluded.

## Why check 3 matters

The old design calls `DBOS.resumeWorkflow` from two places: `runs.answer` and sweeper
task 3. Each one can find a run that runs:

- An answer arrives after the run moved to `waiting`, but before the run cancels its
  workflow.
- Sweeper task 3 resumes a run 30 seconds after an answer. The run can already run
  again and not yet have set `delivered_at`.

A second execution then runs the step in progress again. If that step uses a tool with
`repeatSafe: false`, the guard in `run_unsafe_calls` finds its own row and fails the
run with `non_retryable`. Thus a normal answer can fail a correct run.

## Decision

The wait uses `DBOS.recv` and `DBOS.send`. The specification, part "4. Behavior" (Waits),
states the steps. In short:

- The run reads its wait in a saved step. If the wait is open, the run calls
  `DBOS.recv` on the topic `wait:<wait id>`, with the time that is left as its
  timeout.
- `runs.answer` commits the answer and calls `DBOS.send` to the run on that topic. The
  message holds no answer. The run reads the answer from `run_waits.answer_enc`.
- Sweeper task 3 sends the message again if an answer has no `delivered_at` after 30
  seconds.

The cost is the one that the specification named. A waiting run stays `PENDING` in DBOS, and its
code stays in memory. It holds a place in its queue and in the instance limit. So
waiting runs count toward `runtime.maxRunning` and toward the `concurrency` of their
workflow.

The trial also tried the fallback on both databases:

- A workflow in `DBOS.recv` stays `PENDING`. A second workflow on the one-place queue
  stays `ENQUEUED` until `DBOS.send` wakes the first one.
- A message that arrives before the workflow calls `DBOS.recv` is not lost.
  `DBOS.recv` returns it at once.
- `DBOS.cancelWorkflow` during `DBOS.recv` ends the workflow. A later message does not
  start it again, and the step after the wait does not run.
- `DBOS.recv` saves its timeout as a step named `DBOS.sleep`.
- `DBOS.send` to a workflow ID that does not exist throws `Sent to non-existent
  destination workflow UUID`.

## Other options

These options keep waiting runs out of their queues. The trial did not try them.

- **Resume only a `CANCELLED` workflow.** The caller reads the DBOS status first and
  resumes only a `CANCELLED` workflow. Two callers can still read the status at the
  same moment, and both resume. The second resume then finds a running workflow.
- **Suspend mode.** DBOS 5.7 can park a workflow in `DBOS.recv` with
  `suspend: true`. That mode needs `@dbos-inc/dbos-enterprise` and an Enterprise key,
  and Zelkova does not use them.

## Run the trial again

Node.js 24 or later and pnpm are necessary. The PGlite part runs with the other tests:

    pnpm vitest run packages/core/test/dbos-cancel-resume.test.ts

For the PostgreSQL part, give the URL of a server on this computer. The user of the
URL needs the CREATEDB right. Never give the URL of a cloud database.

    ZELKOVA_TEST_POSTGRES_URL=postgres://postgres:postgres@127.0.0.1:55433/postgres \
      pnpm vitest run packages/core/test/dbos-cancel-resume.test.ts

On PostgreSQL the file takes about 45 seconds. Each check waits a few seconds to show
that nothing more happens.
