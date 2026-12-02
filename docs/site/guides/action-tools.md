# Write an action tool

A workflow reaches organization data only through tools. A tool has one of two
effects:

| Effect | What the tool can do |
| --- | --- |
| `read` | Call the read operations of a data context. A read tool cannot change data |
| `action` | Call read operations and write operations. An action tool can change data or send something out |

This guide shows how to write a read tool and an action tool as a class. It also
states when to set `repeatSafe: false`.

## A tool with one operation

If a tool only calls one operation of a data context, use `fromOperation`. The tool
takes the input, the permissions and the effect of the operation. A write operation
makes an action tool, and a read operation makes a read tool. `fromOperation` takes
the operation as `<context>.<operation>`, and an object with `name` and
`description`.

Write a class tool when the tool needs more than one operation, or code of its own.

## A class tool

Put `@Tool` on the class. Import `Tool` and `Context` from `@zelkovajs/core`. The
class gets each data context through a constructor parameter with `@Context`. The
`handle` method receives the input and a `ToolContext`.

<<< ../../../packages/core/test/tools/support/action-tools.ts#read-tool

These are the options of `@Tool`:

| Option | What it does |
| --- | --- |
| `name` | The name of the tool. It matches `^[a-z][a-z0-9_]{0,62}$` and is unique in the registry |
| `description` | The text that a model reads. It holds at most 1,024 characters |
| `input` | The zod schema of the input. Zelkova checks each input before the handler runs |
| `output` | Optional. The zod schema of the result. A result that does not match fails the call with `internal` |
| `permissions` | The permissions that the caller needs |
| `effect` | `'read'` or `'action'`. The option has no default |
| `repeatSafe` | Optional. The default is `true`. The section below states when to set it to `false` |

`ToolContext` holds the run ID, the account ID of the starter, an abort signal and an
idempotency key. The key is the key of the step, plus `:` and the tool name. Give the
key to a system that removes duplicate requests by key.

Add each tool class to the tool registry, next to the `fromOperation` tools. The
application module reads the registry from its `tools` field.

## The effect check

Zelkova enforces the effect of a tool. If a read tool calls a write operation, the
call fails with the error code `internal`. The write operation does not run, so
nothing changes. Thus a class tool that calls a write operation must declare
`effect: 'action'`.

## Placement of `@Context`

Use `@Context` only on a constructor parameter of a `@Tool` class. Startup stops in
these cases:

- A workflow or a provider has a `@Context` parameter.
- A tool method has a `@Context` parameter.
- A tool constructor has a parameter without `@Context`.
- `@Context` names a data context that the application module does not register.

So a workflow cannot reach a data context without a tool.

## When to set `repeatSafe: false`

Zelkova runs each step at least once. A step can run again after an error or after
a crash of the instance. A tool that is safe to repeat gives the same outcome on a
second call. For example, a read, or a write with an idempotency key, is safe to
repeat.

Set `repeatSafe: false` on an action tool that must never run twice. For example, the
tool sends an email or a payment, and the receiving system does not remove duplicates.

<<< ../../../packages/core/test/tools/support/action-tools.ts#action-tool

A read tool cannot set `repeatSafe: false`. Startup stops if it does.

Before a `repeatSafe: false` tool runs, Zelkova records the call for the run and the
step. The record commits before the handler starts. Then these rules apply:

- The step does not retry, whatever its error. The run fails with `non_retryable`
  and the name of the step. The message of the step's error stays on the run.
- If the instance stops during the step, the step runs again on recovery. Zelkova
  finds the record, and does not call the tool again. The run fails with
  `non_retryable` and the name of the step.

After such a failure, a person must check whether the action happened. So put the
tool in a step of its own, and keep other work that can fail out of that step.

`fromOperation` takes the option `repeatSafe` as well, next to `name` and
`description`.
