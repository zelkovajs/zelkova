# Workflows and runs

A workflow is a named job that the application declares. A run is one execution of a
workflow, with its own input and its own result.

## A workflow

A workflow is a class with the `@Workflow` decorator. This workflow comes from the
example project
[`examples/monthly-sales-report`](https://github.com/KontextMachine/zelkova/tree/staging/examples/monthly-sales-report):

<<< ../../../examples/monthly-sales-report/src/workflows/monthly-sales-report.workflow.ts#workflow

The decorator gives these options:

| Option | What it sets |
| --- | --- |
| `name` | The unique name of the workflow. A caller starts the workflow by this name. |
| `description` | The text that the console shows for the workflow |
| `input` | The zod schema of the input. The console builds its form from this schema. |
| `version` | A positive whole number. Increase it when the steps change. |
| `permissions` | The permissions that a caller needs to start the workflow |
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

A model call through `LlmClient` saves its result as a step too. So do not put a model
call inside `ctx.step`.

A step has a timeout of 5 minutes by default. If a step fails with an error that
permits a retry, the step tries again. By default, a step has 3 attempts. To stop the
retries, throw a `NonRetryableError`.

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
| `failed` | A step failed with no retry left, or the run timed out. The run holds the error. |

The run record also has the statuses `waiting` and `cancelled`. In this version, no
feature puts a run in these statuses. A finished run does not change again.

## Who sees a run

Only the account that started a run can see it. An administrator who signed in with a
session can also see each run. For each other caller, the run does not exist.

The instance encrypts the input, the result and each saved step result. It keeps a
finished run for 30 days by default, and then it deletes the run.

## Related pages

- [Identity and roles](./identity-and-roles.md) explains the permissions of a
  workflow.
- [The console](./console.md) shows how a person starts and follows a run.
