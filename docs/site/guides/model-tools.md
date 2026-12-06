# Offer tools to a model

A workflow can give a model a list of tools. The model then calls the tools, reads
the results and gives its answer. This guide shows how to offer tools to a model. It
also states when a person must approve a call, and what `autoApprove` does.

The guide [Write an action tool](./action-tools.md) shows how to write a tool.

## Offer tools

Give the tool names in the `tools` field of `llm.generate`. Each name must be in the
tool registry. Otherwise the model call fails with `invalid_input`.

<<< ../../../packages/core/test/llm/support/model-tools.ts#offer-tools

Zelkova runs a loop of model turns:

1. Zelkova sends the instructions, the input and the messages so far to the model.
2. If the answer has no tool calls, the loop ends.
3. Otherwise, Zelkova runs each tool call, one at a time, in the order of the model.
4. Zelkova sends the results back to the model in the next turn.

A result goes to the model as JSON. An error goes as `{ "error": { "code", "message" } }`.
If the model calls a tool that the call did not offer, the model gets `invalid_input`.
If the model gives an input that does not match the schema of the tool, the model
gets `invalid_input` too. The loop continues, so the model can correct the call.

The model must support tools. If it does not, the model call fails with
`invalid_input` before the first turn.

## The limit of turns

`maxTurns` sets the largest number of model turns. The default is 10, and the setting
`llm.defaultMaxTurns` can change it. When the loop reaches the limit, it ends with
`stopReason: 'max_turns'` and the text of the last turn. The call does not fail. The
tool calls of the last turn do not run, because no turn reads their results.

## When a person must approve

A call to a read tool runs at once. A call to an action tool waits for the approval of
a person. The run then has the status `waiting`, and the wait has the name
`<call>/tool-<turn>-<index>/approval`. The question names the tool, quotes its
description and shows the input. It ends with `Do you approve this call?`.

By default, the starter of the run approves. The `approval` field names a different
permission. `excludeStarter: true` also stops the starter from an answer.

Only a person can approve. An OAuth client, a service credential and a schedule
cannot answer the wait. A person answers in the console, or with
`POST /v1/runs/<id>/answer` through a session. The answer is
`{ "approve": true }` or `{ "approve": false, "note": "..." }`. The note holds at most
500 characters.

- If the person approves, the tool runs. The `tool.call` log entry records the account
  of the approver in `meta.approver`.
- If the person declines, the tool does not run. The model gets the error
  `approval_refused`, with the note as the message. The run continues.

A unit test approves with `run.approve()` and declines with `run.decline(note)`.
[Testing](./testing.md#test-a-model-call-that-needs-an-approval) shows how.

If the instance stops during the wait, the run waits again after the restart. Zelkova
saves each model turn and each tool call. So after the answer, the run does not ask
the model again for a finished turn.

## Calls that need no approval

Put an action tool in the `autoApprove` list of the workflow, and its calls from a
model run without a wait. Use the list only for an action that is safe without a
person to check it.

<<< ../../../packages/core/test/llm/support/model-tools.ts#auto-approve

A workflow that calls a tool itself, with `ctx.tools.call`, needs no approval for any
tool. The approval applies only to the calls of a model.
