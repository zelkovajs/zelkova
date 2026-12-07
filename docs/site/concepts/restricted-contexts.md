# Restricted contexts

Some data must not go to each model. For example, the data of a customer must go only
to a model that runs inside your own network. A restricted data context sets this
rule. After a run calls an operation of the context, the run can use only the models
that the context approves.

## Declare a restricted context

Give `@DataContext` the option `restricted`, with the names of the approved models:

<<< ../../../packages/core/test/tools/restricted.test.ts#restricted-context

A file context takes the same option `restricted`, with the same rules.

Each name must be a model in `models` of the application module. If `models` does not
hold a name, the instance does not start, and it names the context and the model.

## What a run can do after a read

Each operation of a restricted context changes the run, also a write operation and an
operation that fails. A write can return data, and a failed operation possibly read
data before the failure. The rules are:

- The first restricted context that a run calls sets the models of the run to the list
  of that context.
- Each later restricted context keeps only the models that are in both lists. A run that
  calls a context that approves `private` and `eu`, and a context that approves `eu`,
  can use only `eu`.
- If the lists have no model in common, the run can use no model.
- A run that calls no restricted context can use each model, as before.

The restriction commits before the operation returns its result to the tool. It stays
when the step fails later, and when the instance stops and the run starts again.

## What a refused model call shows

Before each model turn of a workflow, the LLM provider reads the restricted models of
the run. If the model is not in the list, the call fails with `model_not_allowed`, and
`details.reason` is `restricted`. The check also runs between the turns of one tool
loop. So if the first tool call of a model reads the `crm` context, the next turn on
the model `default` fails.

A turn that the run saved before the read does not change. When the run starts again,
it replays that turn and does not ask the model again.

A chat call has no run, so this rule does not apply to it.

## Where the restriction shows

- `GET /v1/runs/{id}` shows the list as `restrictedModels`. The value is `null` before
  the first restricted read. The list holds model names only, so each caller who can
  see the run sees it.
- In a test, `TestRun.restrictedModels` shows the same value.
- The console page **Data contexts** at `/admin/contexts` shows the models of each
  restricted context. `GET /v1/admin/contexts` gives the same list as
  `restrictedModels`. Each administrator can read it.
