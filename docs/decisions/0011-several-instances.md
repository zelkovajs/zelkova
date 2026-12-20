# 0011. Several instances on one PostgreSQL server

- Issue: #611
- Date: 2026-12-10
- Status: decided. An agent ran the trial on 2026-12-10. The trial needs no manual
  run.

## Question

Milestone 6 runs Zelkova for a customer, with more than one instance on one PostgreSQL
server. The specification, section "Router and runs", part 4, states the rules for a crash, a
shutdown and a rolling upgrade. No test ran those rules with two real instances. A
survey of the code found five open points:

1. How another instance finishes a run after `SIGKILL` of its instance, and how long it
   takes.
2. How long a shutdown takes while a run waits for an approval. The code gives
   `runtime.shutdownGrace` to `DBOS.shutdown` as `workflowCompletionTimeoutMS`.
3. What happens to a run of the old version that an old instance admits during a
   rolling upgrade.
4. The recovery of a run whose `workflow@version` the recovering instance does not
   register.
5. Two `zelkova migrate` commands at the same time.

## Result

| Step | Result |
| --- | --- |
| 1. `SIGKILL` during a step | **Works as the specification states.** The other instance recovers the run after `runtime.instanceTimeout`. The step that the kill stopped runs again from its start. With the defaults, the run ended 66.2 s after the kill. |
| 2. `SIGTERM` while a run waits | **Defect #645.** The shutdown took 30.1 s, the full `runtime.shutdownGrace`. With no run, it took 0.1 s. Two more defects came out of this step: #647 and #648. |
| 3. A rolling upgrade | **The upgrade hook works. Sweeper task 4 is missing (#613).** `zelkova migrate` cancels the version 1 runs. A version 1 run that an old instance admits after the migrate stays `waiting` without an end. |
| 4. A recovery of an unknown version | **The run stays without an end (#613).** DBOS puts the run back in its queue `trial-wait@1`, and no live instance reads that queue. Only an instance with the old code can take it. |
| 5. Two `zelkova migrate` commands | **Defect #646 on an empty database.** The second command fails after 30 s with `canceling statement due to statement timeout`. On a database with the DBOS tables, both commands work. |

Four fix issues come from the trial: #645, #646, #647 and #648. Each one is in
milestone 6, and #612 blocks each one. Sweeper task 4 (#613) fixes the result of
steps 3 and 4. The part "Gaps in the specification" lists the rules that #612 must add.

## Versions

| Part | Version | Licence |
| --- | --- | --- |
| PostgreSQL | 17.11, image `postgres:17-alpine` | PostgreSQL License |
| `@dbos-inc/dbos-sdk` | 5.7.0, as in the core | MIT |
| `@zelkovajs/core` and `@zelkovajs/cli` | 0.8.0, built from this branch | Apache-2.0 |
| Node.js | v24.23.0 | MIT |
| Docker | 29.10.1 | Apache-2.0 |

The trial adds no dependency.

## The trial

The trial is in `trials/0011-several-instances/`. `README.md` there states how to run
it.

- `instance.mjs` is the entry file of each instance. It has two workflows.
  `trial-wait` runs a step, waits for an approval and runs a second step. Its version
  comes from `TRIAL_VERSION`. `trial-slow` runs one step of 8 s.
- `trial.mjs` starts PostgreSQL in Docker on `127.0.0.1:55411`. It starts each
  instance as a `zelkova start` process with its own `ZELKOVA_INSTANCE_ID`. Each step
  gets its own database.
- A control server in each instance starts the runs and answers the waits through the
  router and the run service. It listens on 127.0.0.1 only.

The trial uses no model, no adapter, no secret and no cloud service. The master key
is a new random key for the `env` provider at each run. At the end, the script stops
each process and removes the container and its volume. After the run, `docker ps -a`
and `ps` showed no container and no process of the trial.

Most steps use short runtime settings: `runtime.heartbeat` 1s,
`runtime.instanceTimeout` 5s and `runtime.sweepInterval` 1s. Step 1b uses the
defaults: 10s, 60s and 10s. Each step keeps the default `runtime.shutdownGrace` of
30s.

## Evidence

`node trial.mjs` ran on 2026-12-10 on one Linux computer with 12 CPU threads. Other
work ran on the same computer, so each time is a sample. `GAP` marks a rule of the specification
that the trial found broken, with the issue that fixes it. Each PASS line below has
no JSON detail. The record also leaves out each empty `cancelReason` and `errorCode`.
`...` marks a cut line. The script printed these lines:

```text
INFO the PostgreSQL server {"image":"postgres:17-alpine","version":"17.11","port":"127.0.0.1:55411"}
INFO the versions {"node":"v24.23.0","core":"0.8.0"}
== step 1
INFO step 1a: the instance that ran the step, and the kill 2 s into the step {"owner":"trial-a","other":"trial-b","exit":"SIGKILL"}
PASS step 1a: the other instance finishes the run
PASS step 1a: the other instance sets recovered_at of the killed instance
INFO step 1a: the log line of the recovery [{"instance":"trial-a","reason":"lost","runs":1}]
PASS step 1a: the step that the kill stopped runs again from its start on the other instance
INFO step 1a: the times from the kill, s {"toRecoveredAt":5.4,"toStepStartAgain":6.4,"toSucceeded":14.4,"settings":"heartbeat 1s, instanceTimeout 5s, sweepInterval 1s, step 8 s"}
== step 1
INFO step 1b: the instance that ran the step, and the kill 2 s into the step {"owner":"trial-a","other":"trial-b","exit":"SIGKILL"}
PASS step 1b: the other instance finishes the run
PASS step 1b: the other instance sets recovered_at of the killed instance
INFO step 1b: the log line of the recovery [{"instance":"trial-a","reason":"lost","runs":1}]
PASS step 1b: the step that the kill stopped runs again from its start on the other instance
INFO step 1b: the times from the kill, s {"toRecoveredAt":57.4,"toStepStartAgain":57.7,"toSucceeded":66.2,"settings":"defaults: heartbeat 10s, instanceTimeout 60s, sweepInterval 10s, step 8 s"}
== step 2
INFO step 2: the time from the spawn of zelkova start to the control server, s {"s":4}
INFO step 2a: SIGTERM with no run: the time to the exit, s {"s":0.1,"code":0}
INFO step 2b: SIGTERM while a run waits: the time to the exit, s {"s":30.1,"code":0,"grace":"30s"}
GAP #645 step 2b: the shutdown does not wait runtime.shutdownGrace for a run at a wait (SPECS: "until runs reach a step boundary or a wait") {"ms":30117}
INFO step 2b: the DBOS line at the end of the drain {"line":"Shutting down while 1 workflows are still running: run_01M9F37EM3QN2MABB45WA6PSJ8"}
PASS step 2b: the instance sets stopped_at
PASS step 2b: the other instance recovers the runs of the stopped instance
GAP #647 step 2b: no other instance recovers the runs while the stopped instance still drains them (runtime.instanceTimeout 5s < runtime.shutdownGrace 30s)
PASS step 2b: the run waits again on the other instance
PASS step 2b: the step before the wait does not run again
PASS step 2b: after the answer, the run finishes on the other instance
INFO step 2c: SIGTERM, then SIGKILL after 10 s: the exit {"signal":"SIGKILL","code":null,"s":10}
PASS step 2c: the instance does not set stopped_at
PASS step 2c: the other instance recovers the instance as lost
PASS step 2c: after the answer, the run finishes on the other instance
PASS step 2c: the step before the wait does not run again after the kill
INFO step 2d: SIGTERM 2 s into a step of 8 s, instanceTimeout 5s: the time to the exit, s {"s":7.1,"code":0}
INFO step 2d: the step started on the other instance during the drain {"again":false}
GAP #648 step 2d: the run succeeds when both executions end the step (SPECS: a slow instance keeps the outcome single) {"status":"failed","cancelReason":"","errorCode":"internal","version":1,"dbosStatus":"SUCCESS","executor":" ...
INFO step 2e: SIGTERM 2 s into a step of 8 s, instanceTimeout 60s: the time to the exit, s {"s":6,"code":0}
PASS step 2e: the drain lets the step and the rest of the run finish on the stopped instance
== step 3
INFO step 3: zelkova migrate with version 2 while two version 1 instances run {"code":0,"s":1.1}
PASS step 3: the upgrade hook cancels both waiting version 1 runs and their DBOS workflows
INFO step 3: SIGTERM of the old A after the cancel: the time to the exit, s {"s":8.8}
INFO step 3: a run that the old B admits after the migrate {"status":"waiting","version":1,"dbosStatus":"PENDING","executor":"trial-b","queue":"trial-wait@1","ranOn":"trial-b"}
INFO step 3: a run that the new A admits {"status":"waiting","version":2,"dbosStatus":"PENDING","executor":"trial-a","queue":"trial-wait@2","ranOn":"trial-a"}
PASS step 3: the old instance admits and runs a version 1 run after the migrate
PASS step 3: only the new instance runs the version 2 run
GAP #613 step 3: the sweeper of the new A cancels the version 1 run that the old B admitted (SPECS: Upgrades) {"status":"waiting","version":1,"dbosStatus":"PENDING","executor":"trial-b","queue":"trial-wait@1"}
INFO step 3: SIGTERM of the old B with its version 1 run waiting: the time to the exit, s {"s":30.1}
INFO step 3: the version 1 run after the new B starts with the same instance ID {"status":"waiting","version":1,"dbosStatus":"ENQUEUED","executor":"trial-b","queue":"trial-wait@1"}
INFO step 3: so the version 1 run stays waiting, and DBOS keeps its workflow in the queue trial-wait@1, which no instance reads {"stuck":true}
INFO step 3: an answer to the version 1 run, and the run 4 s later {"answer":{"status":"waiting"},"run":{"status":"waiting","version":1,"dbosStatus":"ENQUEUED","executor":"trial-b","queue":"trial-wait@1"}}
PASS step 3: the version 2 run finishes after its answer
== step 4
PASS step 4: the old A runs the step of trial-slow before the kill
INFO step 4: the version 1 run before the kill {"status":"waiting","version":1,"dbosStatus":"PENDING","executor":"trial-a","queue":"trial-wait@1"}
PASS step 4: the version 2 instance recovers the killed version 1 instance
PASS step 4: a run of a workflow version that both instances have runs its step again and finishes on the version 2 instance
INFO step 4: the version 1 run 35 s after the recovery (sweeper task 5 checks runs older than 30 s) {"status":"waiting","version":1,"dbosStatus":"ENQUEUED","executor":"trial-a","queue":"trial-wait@1"}
GAP #613 step 4: the version 2 instance resumes the run or cancels it (SPECS: Recovery without Conductor, sweeper task 4) {"status":"waiting","version":1,"dbosStatus":"ENQUEUED","executor":"trial-a","queue":"trial-wait@1"}
INFO step 4: so the run stays waiting in Zelkova, and DBOS keeps it ENQUEUED in a queue that no instance reads {"stuck":true}
INFO step 4: the lines of the version 2 instance that name trial-wait@1 {"count":0,"first":null}
PASS step 4: a new instance with the version 1 code takes the run from the queue
PASS step 4: the run then finishes after its answer
== step 5
INFO step 5a: two migrate commands on an empty database [{"code":0,"s":35,"applied":33,"none":false},{"code":1,"s":33.9,"applied":0,"none":false}]
GAP #646 step 5a: both commands end with exit code 0 (SPECS: a second migrate waits for the lock)
INFO step 5a: the last line of the command that failed {"line":"canceling statement due to statement timeout"}
PASS step 5a: each migration is applied once
INFO step 5a: the DBOS tables after the two commands {"tables":14}
INFO step 5b: two migrate commands with version 2 while three version 1 runs wait [{"code":0,"s":3.3},{"code":0,"s":3.6}]
PASS step 5b: both commands end with exit code 0
PASS step 5b: each version 1 run is cancelled with the reason upgrade
PASS step 5b: the log has one run.state entry to cancelled for each run
RESULT: all checks passed
```

## Step 1: `SIGKILL` during a step

Instances A and B ran. A run of `trial-slow` started on one of them. The script killed
that instance 2 s into the step of 8 s.

- The other instance found the killed instance lost after `runtime.instanceTimeout`.
  Its sweeper recovered one run, with the reason `lost`.
- DBOS put the run back in its queue, and the live instance took it. The step ran
  again from its start, and the run succeeded there.

| Settings | Kill to `recovered_at` | Kill to the step again | Kill to `succeeded` |
| --- | --- | --- | --- |
| heartbeat 1s, instanceTimeout 5s, sweepInterval 1s | 5.4 s | 6.4 s | 14.4 s |
| the defaults: 10s, 60s, 10s | 57.4 s | 57.7 s | 66.2 s |

So the delay after a crash is about `runtime.instanceTimeout` plus up to one
`runtime.sweepInterval`. Then the unfinished step runs again for its full time. The
recovery and the delay of router acceptance test 5 hold. `trial-slow` has one step, so
step 1 does not show that finished steps run once. Steps 2b and 2c show that rule for
a step before a wait.

## Step 2: `SIGTERM` while a run waits

**2a. No run.** `SIGTERM` to an instance with no run ended the process in 0.1 s, with
exit code 0.

**2b. A run at a wait.** `SIGTERM` to the instance of the run took 30.1 s to the exit.
DBOS printed `Shutting down while 1 workflows are still running: <run id>`.
`DBOS.shutdown` waits for each workflow of the process to complete. A workflow in
`DBOS.recv` does not complete, so the drain takes the full grace. The specification asks for a
drain "until runs reach a step boundary or a wait". Issue #645 fixes the code.

After the exit, the instance had `stopped_at`. The other instance then had the run at
its wait, from its saved steps. The step before the wait did not run again. After the
answer, the run succeeded on the other instance. Router acceptance test 32 holds.

**The heartbeat during the drain.** `runtime.close` stops the heartbeat before the
drain. In 2b, the other instance found the instance lost 4.9 s after `SIGTERM`.
It recovered the run while the first instance still drained it for 25.3 s more. With
the default settings, `runtime.instanceTimeout` (60s) is longer than
`runtime.shutdownGrace` (30s), so the case does not occur. No check compares the two
settings. Issue #647 fixes it.

**2c. A platform that gives 10 s.** The script sent `SIGTERM`, then `SIGKILL` 10 s
later. The instance did not set `stopped_at`. The other instance recovered its run as
lost, and the run succeeded there after the answer. Because the heartbeat stops at
`SIGTERM`, the recovery came 4.7 s after `SIGTERM`. With the defaults, it comes about
60 to 70 s after `SIGTERM`, or 50 to 60 s after the kill.

**Note: 2c after #645 (#670).** The fix of #645 ends the drain when a run is at a wait.
So the old 2c gave `FAIL`: the instance exited at once and set `stopped_at`. The
script now starts a run of `trial-slow` with a step of 20 s. It sends `SIGTERM` 2 s
into the step, so the drain needs 18 s more and `SIGKILL` comes first. The other
instance runs the step again from its start. So 2c no longer shows the rule for a step
before a wait. Step 2b still shows it.

A run of `node trial.mjs --only 2` on 2026-12-10 printed `RESULT: all checks passed`.
`SIGKILL` stopped the process 10 s after `SIGTERM`, and the instance had no
`stopped_at`. The other instance recovered it as lost 4.7 s after `SIGTERM`, during
the drain (#647). The step ran again from its start there, and the run succeeded.

**2d. A fenced execution.** The script sent `SIGTERM` 2 s into a step of 8 s, with
`runtime.instanceTimeout` 5s. The other instance recovered the run during the drain,
and DBOS fenced the first instance out with `DBOSWorkflowConflictError`. The run
wrapper took that error for an error of the workflow, and it set the run `failed` with
`internal`. DBOS kept the workflow `SUCCESS`. The trial showed this result in four
runs, in two forms:

- In three runs, the step also started on the second instance. Its change to
  `succeeded` later got `conflict`.
- In the run of the evidence above, the step did not start again. The second instance
  read the `failed` record at its start, and it ended the workflow at once.

Issue #648 fixes the wrapper.

**Note: 2d after #647 and #648.** The fix of #647 keeps the heartbeat during the
drain. So `SIGTERM` no longer gives a recovery during a step, and the old 2d did not
reach the fence. The script now sends `SIGSTOP` 2 s into the step of 8 s, as a long
pause of a process does. It sends `SIGCONT` when the step starts on the other instance.
The paused instance then ends its step first, and DBOS fences it out. A check 1 s later
expects the run `running` with no error code. A last check expects the run `succeeded`.

A run of `node trial.mjs --only 2` on 2026-12-10 before the fix of #648 gave `GAP #648`
for both checks. The paused instance set the run `failed` with `internal`, and DBOS set
the workflow `SUCCESS`. A run after the fix gave `PASS` for both checks and printed
`RESULT: all checks passed`. The paused instance logged the line of DBOS "no longer
owned by this execution", and it changed no run record. The other instance set the run
`succeeded`.

**2e. A step at shutdown.** The same `SIGTERM`, with `runtime.instanceTimeout` 60s,
took 6.0 s. The step ended, the run succeeded on the stopped instance, and the step did
not run again. So the drain lets a run continue past its step boundary, up to the
grace. Router acceptance test 18 expects that another instance resumes each running
run. That is true only for a run that does not end within the grace.

## Step 3: a rolling upgrade

Instances A and B ran version 1 of `trial-wait`. Two runs waited.

1. `zelkova migrate` with the version 2 code ran while A and B ran. It ended in 1.1 s.
   The upgrade hook cancelled both runs with the reason `upgrade`. It also set their
   DBOS workflows `CANCELLED`.
2. `SIGTERM` to A took 8.8 s. A then started with the version 2 code and the same
   instance ID.
3. The old B admitted a run at version 1, and B ran it to its wait. The new A admitted
   a run at version 2. Only A read the queue `trial-wait@2`.
4. After five sweeps of the new A, the version 1 run was still `waiting`. The specification states
   that the sweeper of the first new instance cancels it. Sweeper task 4 does that,
   and #613 adds it.
5. `SIGTERM` to B took 30.1 s, because of the run at its wait (#645). B then started
   with the version 2 code and the same instance ID. At the launch, DBOS recovered the
   run of B and put it in the queue `trial-wait@1`. No instance reads that queue.
6. An answer to the version 1 run got status `waiting`, and nothing ran. The run stays
   `waiting` without an end. Its DBOS workflow stays `ENQUEUED`.

The version 2 run succeeded after its answer.

## Step 4: a recovery of an unknown version

Instance A ran the version 1 code, with a step of 20 s in `trial-slow`.
`zelkova migrate` with the version 2 code ran. A then admitted a run of `trial-wait` at
version 1 and a run of `trial-slow`. After A took both runs, instance B started with
the version 2 code. The script then killed A with `SIGKILL`.

- B recovered A 4.7 s after the kill, with two runs. The log of B holds `"runs":2`. In
  this run, the script read the log before that line arrived, so its line shows
  `"log":[]`. The script now waits for the line, and a run of step 4 alone showed it.
- The run of `trial-slow`, version 1 in both codes, succeeded on B.
- The run of `trial-wait` at version 1 stayed `waiting`. DBOS kept it `ENQUEUED` in
  the queue `trial-wait@1`. B wrote no log line about it.
- 35 s after the recovery, the run had not changed. Sweeper task 5 checks only runs
  that are `queued` or `running`, and only a DBOS workflow that ended.
- A new instance C with the version 1 code took the run from the queue. The run waited
  again on C, and it succeeded after the answer.

So `DBOS.recoverWorkflows` does not need the workflow on the recovering instance. It
only puts the workflow back in its queue. Only an instance that registers the same
`workflow@version` runs it. With sweeper task 4 (#613), the instance of the new code
cancels such a run of an older version.

A run of a newer version is a different case. Task 4 leaves it for a newer instance.
After a rollback to the old code, no instance reads its queue, and the run stays
without an end. The trial did not run this case.

## Step 5: two `zelkova migrate` commands

**5a. An empty database.** The two commands started at the same time.

| Command | Exit code | Time | Applied |
| --- | --- | --- | --- |
| The first to get the lock | 0 | 35.0 s | 33 migrations |
| The second | 1 | 33.9 s | none, `canceling statement due to statement timeout` |

Alone, the command takes about 5 s. `pg_stat_activity` showed the cause in an earlier
run:

- The second command waited in `select pg_advisory_lock(...)`, a statement with an
  open transaction.
- The first command ran `DBOS.migrate` under the lock. Its
  `CREATE INDEX CONCURRENTLY` on `dbos.workflow_status` waited with `virtualxid` for
  each open transaction. The lock wait of the second command was one of them.
- PostgreSQL cannot see this cycle, because one part of it is in the first process.
  Only `store.statementTimeout` (30s) ended it.

`schema_migrations` held each migration once, and DBOS had its 14 tables. The specification states that "a
second `migrate` waits for it". Issue #646 fixes the wait: a loop of
`pg_try_advisory_lock` keeps no transaction open.

**5b. A database with the DBOS tables.** Three version 1 runs waited on one instance.
Two commands with the version 2 code started at the same time. Both ended with exit
code 0 in about 3 s. The commands cancelled each run with the reason `upgrade`. The
log had one `run.state` entry to `cancelled` for each run.

## Gaps in the specification

#612 adds these rules to the specification, items 7 and 8 of that issue:

1. **The drain.** State what the shutdown waits for: a run at a wait or a sleep ends
   the drain for that run. State if a run continues past a step boundary during the
   drain. Now it continues to its end (step 2e). Router acceptance test 18 then needs
   a new text.
2. **The heartbeat at shutdown.** State that the heartbeat continues until the engine
   stops, or that `runtime.shutdownGrace` must be shorter than
   `runtime.instanceTimeout` (#647).
3. **A fenced execution.** Part 5 says that a slow instance keeps the outcome single.
   Add that an execution that DBOS fenced out changes no run record (#648).
4. **Recovery of an unknown version.** "DBOS then resumes each run on a live instance"
   is true only for a live instance with the same `workflow@version`. State that
   sweeper task 4 cancels a run of an older version. Also state what happens to a run
   of a newer version after a rollback.
5. **A run that waits forever.** Sweeper task 5 does not see a `waiting` run, or a run
   whose DBOS workflow is `ENQUEUED`. State if a sweeper task must end such a run.
6. **The 10 s platform.** The part "Shutdown" is right. Add that the recovery comes
   `runtime.instanceTimeout` after `SIGTERM`, because the heartbeat stops at
   `SIGTERM`.
7. **Two migrate commands.** State that the second command waits for the lock without
   an open transaction, and with no limit of `store.statementTimeout` (#646).
8. **The rolling restart with one ID.** A new instance with the ID of an old one
   recovers the runs of the old one at its launch. A run of a version that the new
   code does not have then waits in its queue (step 3). The rule of item 4 covers it.

## Not checked

- A run of a newer version after a rollback to the old code.
- More than two instances, and router acceptance tests 3, 4 and 23.
- A real platform such as Cloud Run or Kubernetes. The trial sent the signals itself.
- A network cut between an instance and PostgreSQL.
