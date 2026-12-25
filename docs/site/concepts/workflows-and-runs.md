# Workflows and runs

A workflow is a named job that the application declares. A run is one execution of a
workflow, with its own input and its own result.

## A workflow

A workflow is a class with the `@Workflow` decorator. This workflow comes from the
example project
[`examples/monthly-sales-report`](https://github.com/zelkovajs/zelkova/tree/staging/examples/monthly-sales-report):

<<< ../../../examples/monthly-sales-report/src/workflows/monthly-sales-report.workflow.ts#workflow

The decorator gives these options:

| Option | What it sets |
| --- | --- |
| `name` | The unique name of the workflow. A caller starts the workflow by this name. |
| `description` | The text that the console shows for the workflow |
| `input` | The zod schema of the input. The console builds its form from this schema. |
| `version` | A positive whole number. Increase it when the steps change. |
| `permissions` | The permissions that a caller needs to start the workflow |
| `answerPermissions` | The permissions that the waits of the workflow name in `from`. The section [Waits](#waits) states the rule. |
| `timeout` | The longest active time of one run. The default is 1 hour. |

At startup, the instance checks each workflow. If a check fails, the instance does not
start.

## Steps

The `run` method does its work in named steps. `ctx.step` runs a function and saves
its result. A step can call a tool with `ctx.tools.call`. A tool is the only path from
a workflow to data.

If the instance stops in the middle of a run, the run continues after the restart.
The run executes again from the start, and each finished step returns its saved
result. The body of a finished step does not run again. So each step name must be
unique in the run.

Do not start a step name with `$`. Zelkova keeps names that start with `$` for its own
steps. A step name or a wait name that starts with `$` fails the run with
`invalid_input`.
Zelkova also keeps the prefix `relogin:` for the waits of its browser connections. A
wait name that starts with `relogin:` fails the run with `invalid_input`.

A model call through `LlmClient` saves its result as a step too. So do not put a model
call inside `ctx.step`.

A step has a timeout of 5 minutes by default. If a step fails with an error that
permits a retry, the step tries again. By default, a step has 3 attempts. To stop the
retries, throw a `NonRetryableError`.

`GET /v1/runs/<id>/steps` returns the steps of a run in the order of their first
attempt. Each item holds the name, the status, the number of attempts, the start, the
end and the saved result. The status is `completed`, `failed` or `retrying`. Only the
starter of the run and an administrator in a session can read the steps. Each other
caller gets `not_found`, also a person who may answer a wait of the run.

## Sections

The sections in `run()` define the diagram of the workflow. `ctx.section` gives a name to
a part of the workflow, runs a function and returns its value:

<<< ../../../examples/monthly-sales-report/src/workflows/monthly-sales-report.workflow.ts#draft-section

At startup, Zelkova reads the code of `run()`. It finds each section, and each path between
the sections: `if`, `else`, `switch`, a loop, an early `return` and `catch`. So you do no
separate work for a diagram. The console shows two views:

- The page of a workflow shows [the diagram of the workflow](./console.md#the-diagram-of-a-workflow),
  with each path and its condition. It needs no run.
- The page of a run shows [the process of the run](./console.md#the-process-of-a-run): the
  path that it took, with the status of each section.

A section can hold steps, waits and model calls. It does not change their names, and it
does not save the value of the function. After a restart, the function runs again, and
each finished step in it returns its saved result. So do the work of a section in steps.

- Call `ctx.section` directly in `run()`, not in a function inside it. Give the name as a
  fixed text. If a section does not follow this rule, the instance does not start, and the
  error names the workflow and the section.
- If `run()` has sections, do not put a section, a `return` or a `throw` in a `finally`
  block. The instance then does not start.
- A name is one line of 1 to 100 characters. The server stores it as plain text, and an
  approver sees it. Do not put data into a name.
- A section can run again with the same name, for example in a loop.
- Two sections cannot be open at the same time. So a section cannot hold a section, and
  two sections cannot run in parallel. A section also cannot run inside a step.
- Zelkova does not read a helper function that gets `ctx`, so do not start a section there.
  If `run()` holds no section with that name, the run fails with `internal`.
- The diagram does not show work outside a section.

::: warning
The diagram shows the code of each condition, for example `amount > 1000`. Each person who
may start the workflow can read it. Do not put a secret into a condition.
:::

`GET /v1/workflows` gives the diagram of each workflow as `diagram`. A workflow with no
section has no `diagram`.

`GET /v1/runs/<id>/sections` returns the sections of a run in order. Each item holds the
name and the status: `running`, `waiting`, `completed`, `failed` or `cancelled`. For the
starter and an administrator in a session, it also holds the waits of the section. The
approval of a tool call names its tool. A person who may answer the open wait gets only
the names and the status. For each other caller, the run does not exist.

In a test, `run.sections` of the testing module gives the same list.

## Waits

A run can ask a person a question and wait for the answer. `ctx.waitForInput` opens a
wait, and it returns the answer. Call it in the `run` method, not inside a step. Inside
a step, it fails with `internal`.

| Option | What it sets |
| --- | --- |
| `question` | The text that the person reads. The console renders it as Markdown. [The console](./console.md#a-question-in-markdown) states the rules. |
| `schema` | The zod schema of the answer |
| `name` | The name of the wait. The default is `wait-1`, `wait-2` and so on, in the order of the calls. |
| `from` | The permission that a person needs to answer. The default lets only the starter answer. With `excludeStarter: true`, the starter cannot answer. |
| `humanOnly` | If true, only a person in a session or through a chat service adapter can answer. An OAuth client cannot answer. |
| `timeout` | The time limit of the wait, for example `'3d'`. The default is the setting `runtime.defaultWaitTimeout`, 7 days. |
| `default` | The answer that the run gets at the timeout. Without it, the timeout fails the run. |

A role can grant only a permission that the application declares. So the workflow
declares each permission of `from` in `answerPermissions`. A permission in
`permissions` needs no second declaration. This workflow from the example project
[`examples/api-client`](https://github.com/zelkovajs/zelkova/tree/staging/examples/api-client)
lets an approver answer:

<<< ../../../examples/api-client/src/workflows/expense-approval.workflow.ts#workflow

If the workflow does not declare the permission of `from`, `ctx.waitForInput` fails
the run with `internal`. The wait does not open.

While the run waits, its status is `waiting`. The time of the wait does not count
toward the timeout of the run. After the answer, the run continues after the wait,
and the finished steps do not run again. The run continues with the permissions of its
starter, not with the permissions of the person who answered.

The instance checks each answer against the schema of the wait. When the run
continues, it checks the answer again with the zod schema. If that check fails, the
run fails with `invalid_input`.

A wait times out when nobody answers within its time limit. If the wait has a
`default`, the run continues with that answer, and the wait has no person who
answered. If the wait has no `default`, the run fails with `timeout`. If an answer
arrives at the moment of the timeout, the run continues with that answer.

A waiting run keeps its place. It counts toward `runtime.maxRunning` of its instance
and toward the `concurrency` of its workflow. So a run that waits for a long time
blocks one place for that time.

### Answer a wait

`GET /v1/runs?waiting=mine` lists the runs with an open wait that the caller may
answer. `GET /v1/runs/<id>` holds the open wait in `wait`, with its ID, its question
and its answer schema. `wait.mayAnswer` is true if the caller may answer it. With
`?wait=<seconds>`, the request ends when the run starts to wait.

To answer, send `POST /v1/runs/<id>/answer` with the body `{ "waitId", "value" }`.
The server returns the run.

| Status | Code | When |
| --- | --- | --- |
| `400` | `invalid_input` | The value does not match the answer schema of the wait. |
| `403` | `permission_denied` | The rule of the wait does not let the caller answer. |
| `409` | `conflict` | The run has no open wait with this ID. A different answer closed it, or the run ended. |

## The statuses of a run

When a caller starts a workflow, the instance checks the request first:

1. The workflow exists.
2. The caller holds the permissions of the workflow.
3. The input matches the input schema.
4. The account did not start too many runs in the last minute.

Then the instance writes the run with the status `queued` and returns the run ID at
once. The caller reads the status and the result later.

| Status | Meaning |
| --- | --- |
| `queued` | The run waits for its turn. |
| `running` | The workflow code executes. |
| `succeeded` | The `run` method returned. The run holds the result. |
| `waiting` | The run waits for an answer to a question. |
| `failed` | A step failed with no retry left, or the run timed out. The run holds the error. |
| `cancelled` | A person or the instance stopped the run. The run holds the reason. |

A finished run does not change again.

## Cancel a run

The account that started a run can cancel it. An administrator who signed in with a
session can cancel each run. The instance stops the run at its next step or wait. A
step in progress sees the abort through `ctx.signal`, so the step can stop early. No
later step starts.

The run then has the status `cancelled` and a reason. The reason is `user` for the
starter and `admin` for an administrator, unless the caller gives a different reason.
If the run waited for an answer, its question closes. A late answer gets `conflict`.
If the run is already finished, it does not change.

When an administrator suspends an account, the instance cancels each unfinished run of
that account. The reason of each run is `account-suspended`.

To cancel a run, send `POST /v1/runs/<id>/cancel` with the body `{}` or
`{ "reason" }`. The reason holds 1 to 500 characters. The server returns the run.
A caller who may answer the wait, but did not start the run, gets `403`.

## Change a workflow

Each run keeps the `version` of the workflow that it started with. An instance runs
only the versions that its own code has.

Increase `version` when a change can break a run that already started. These changes
need a new version:

- a step that you add, remove, rename or move;
- a wait that you add, remove, rename or move;
- a section that you add, remove or move;
- a change to the answer schema of a wait.

A change inside the body of a step does not need a new version. A finished step does
not run again, so the saved result stays valid.

The example workflow above has `version: 7`. Version 1 had no wait and no step
`save-report`, so version 2 added them. Version 3 offers two tools to the model in
`draft-report`, so its steps changed again. Version 4 adds the step `month` for a run
without a month. Version 5 drafts with a different model. Version 6 adds the step
`supplier-report`. Version 7 adds the sections. If you add a step before `load-sales`,
change it to `version: 8`.

When you deploy the new code, `zelkova migrate` reads the workflows of the
application. Then it cancels each unfinished run of a workflow version that the new
code does not have. It also cancels each unfinished run of a workflow that the new code
does not have. Each run gets the status `cancelled` and the reason `upgrade`.

- A run that waited for an answer loses its question. A late answer gets `conflict`.
- A run of a version that the new code still has continues after the deploy.
- A new run gets the version of the instance that accepts it.

During a rolling restart, old and new instances run side by side. An old instance can
still accept a run at the old version. At its next sweep, a new instance cancels that
run with the reason `upgrade`. A run of a newer version waits for an instance that has
that version. The sweeper does not cancel a run of a workflow that its instance does
not have. Only `zelkova migrate` cancels the runs of a removed workflow.

If the command finds no application, it cancels no run. Give the built entry file with
`--entry`, or run the command in the project directory. If you need the result of a
cancelled run, start the workflow again after the deploy.

## Who sees a run

Only the account that started a run can see it. An administrator who signed in with a
session can also see each run. A caller who may answer the open wait sees the run and
its question, but not its result or its error message. This caller also sees the name and
the status of each section. For each other caller, the run does not exist.

The instance encrypts the input, the result and each saved step result. It keeps a
finished run for 30 days by default, and then it deletes the run. [Data security](./data-security.md)
states which columns of a run stay plain.

## Related pages

- [Workflows as APIs](./workflows-as-apis.md) shows how a program starts and
  follows a run through the HTTP API.
- [Identity and roles](./identity-and-roles.md) explains the permissions of a
  workflow.
- [The console](./console.md) shows how a person starts and follows a run.
