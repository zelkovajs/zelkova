---
title: LLM provider
sources:
  - packages/core/src/llm/
  - packages/core/src/tools/model-loop.ts  # the tool loop around the turns of the provider
  - packages/core/src/application.ts  # builds the model clients from the provider and the tools module
  - packages/core/src/runtime/hooks.ts  # the run hooks save the turns and open the approval waits
---

# LLM provider

```mermaid
flowchart LR
    wf["Workflow code"]
    chat["Chat session manager"]
    subgraph rt["Runtime group: model-loop.ts"]
        loop["Tool loop: check, approval, run"]
        out["Structured output, with one corrective turn"]
    end
    subgraph llm["LLM provider: turn"]
        checks["Checks before each turn"]
        turn["Turn: a saved sub-step"]
        retry["Call timeout and retries in place"]
    end
    tools["Tools: the model tool set"]
    wait["Approval wait of a person"]
    runs["Workflow runs: sub-steps"]
    adapter["Model adapter"]
    secrets["Secrets: model keys"]
    logger["Logger: model.call entries"]
    settings[("model_settings: allowed")]
    usage[("Usage records: model_calls, model_spend")]
    ret["Retention job: after 13 months"]
    access["Access management: model:&lt;name&gt;"]
    restricted[("runs.restricted_models, runs.restricted_contexts")]
    budgets[("model_budgets: limits")]
    admin["PUT /v1/admin/models/{name}"]
    budgetApi["/v1/admin/budgets and /v1/admin/usage"]

    wf -->|"generate"| loop
    chat -->|"chatClient: no run, no tools"| loop
    loop -->|"one turn"| checks --> turn
    loop --> out
    turn -->|"saved by"| runs
    turn --> retry --> adapter
    loop -->|"check and run"| tools
    loop -->|"action tool"| wait
    retry --> logger
    retry -->|"before the save of the turn"| usage
    ret -->|"deletes old rows"| usage
    secrets -->|"at startup and at each key change"| adapter
    checks -->|"allowed setting"| settings
    checks -->|"model:&lt;name&gt;"| access
    turn -->|"restricted models, before an adapter call"| restricted
    turn -->|"budgets, before an adapter call"| budgets
    turn -->|"the budget check reads the totals"| usage
    admin -->|"setAllowed"| settings
    budgetApi -->|"setBudget, budgets"| budgets
    budgetApi -->|"usage report"| usage
```

## Abstract

The LLM provider is the only path from a [workflow](../../terms/workflow/README.md) or a chat to a model. A workflow asks it for text or for structured output. The provider saves each model turn in the [run](../../terms/run/README.md), so a run that resumes does not ask the model the same question again.

## Introduction

A model call is slow, it costs money, and the result of each call is different. A durable run can restart at any point. If the run asked the model again after each restart, it would pay again and possibly get a different answer. The LLM provider keeps each model reply as a saved step of the run, so a restart replays the saved reply.

A workflow sends instructions and an input, and it gets text, or output that a schema validates. A workflow can also offer [tools](../../terms/tool/README.md) to the model. The runtime group then runs a tool loop around the turns of the provider, and a person approves each call of an action tool. Before each turn, the provider checks that an administrator allowed the model and that the [caller](../../terms/caller/README.md) holds the model [permission](../../terms/permission/README.md). Before each [adapter](../../terms/adapter/README.md) call of a run, it also checks the restricted models of the run and the budgets. The provider also records the tokens and the cost of each call to the model vendor. An administrator reads these records in a usage report.

## Related Work

- [Zelkova](../../README.md) — the parent paper: the whole core.
- [Workflow runs](../workflow-runs/README.md) — the durable [steps](../../terms/step/README.md). The provider saves each turn as a sub-step of the run.
- [System store](../system-store/README.md) — the system store reads the key of each model from the [secret store](../../terms/adapter/secret-store/README.md), and the retention job deletes old usage records.
- [Logger](../logger/README.md) — the provider writes one model call entry for each adapter call, and one admin entry for each change of the allowed setting.
- [Access management](../access-management/README.md) — the provider asks it whether the caller holds `model:<name>`.
- [Web server](../web-server/README.md) — the routes `/v1/admin/models`, `/v1/admin/budgets` and `/v1/admin/usage` call the provider.
- [Testing module](../testing-module/README.md) — the testing module allows each new model automatically. It records each tool call of a model, and a test approves or declines an action call. A test gives a model a price and sets a budget.
- [Chat session manager](../chat-session-manager/README.md) — a spent [account](../../terms/account/README.md) budget gives a chat reply that points to the console.
- [Core contracts](../core-contracts/README.md) — the error codes and their retry rules.
- [Tools and data contexts](../tools-and-data-contexts/README.md) — the tool loop and the model tool set. The loop sends each turn to the provider, and the tool set checks and runs each tool call of the model.
- [Anthropic model adapter](anthropic-model-adapter/README.md) — the child paper: the adapter for the Anthropic API, with tool calls.
- [OpenAI-compatible model adapter](openai-model-adapter/README.md) — the child paper: the adapter for OpenAI and the self-hosted runtimes that copy its API.
- [Model adapter conformance](model-adapter-conformance/README.md) — the child paper: the tests that each [model adapter](../../terms/adapter/model-adapter/README.md) must pass.

## Description

### Its place in the core

The [documentation site](../../../docs/site/overview/architecture.md#the-four-groups-of-the-core) puts the LLM provider in the outbound group of the core, beside the [data contexts](../../terms/data-context/README.md). The provider holds the key of each model, and it reaches the model vendors. Before each turn, it asks access management for the permission `model:<name>`.

The runtime group runs the tool loop. The file `packages/core/src/tools/model-loop.ts` holds it, beside the model tool set of the [tools](../tools-and-data-contexts/README.md). The provider sends one turn for each call of `turn(input)`. It does not import the run hooks of the [workflow runs](../workflow-runs/README.md) or the tools module. The loop gives it the caller and the run as input.

`modelClient` makes the `LlmClient` of the workflows, and `chatClient(provider, caller)` makes the client of the chat session manager. The application builds both from the provider.

### Models and their adapters

The application module lists the models. Each model has a name, an adapter class and a configuration. The adapter class carries a kind, for example "anthropic". The configuration can name a stored key and a price per million tokens.

At startup, the provider checks the list of models:

- Each name is a valid name.
- Each adapter class carries a kind.
- The default model is in the list.

If a check fails, the provider does not start, and it lists each problem. Then the provider reads the key of each model from the secret store and opens the adapter with the key. If the secret store has no key, or the adapter does not open, the model becomes unavailable. The provider keeps the error code and its time for `models()`. The other models start as usual.

Startup waits at most 5 seconds for the opens. A model host that gives no answer can hold an open for minutes, and the server starts only after the provider. A model whose open has not ended after 5 seconds is unavailable until the open ends, and the provider writes a warning line for it. Access management has the same limit for the data and [storage adapters](../../terms/adapter/storage-adapter/README.md).

Each model adapter ends its open within 30 seconds. After an open fails, the provider tries the open again. It waits 1 second before the first retry, and it doubles the wait after each failed retry, up to 60 seconds. An open that succeeds, a key change and shutdown stop the retries. A missing key gets no retry, because the key change opens the adapter. Access management has no such retry.

### The allowed setting

Each registered model has one row in the table `model_settings`. The row tells whether an administrator allowed the model. This is the first migration of the provider.

At startup, the provider gives a row to each model that has none. A new row is "not allowed", so a deployed instance does not use a new model by itself. Under `zelkova dev` and in the testing module, a new row is "allowed" instead. `zelkova dev` tells the application process with `ZELKOVA_DEV=1`, and the testing module gives the option `allowNewModels`. The variable has no effect when `NODE_ENV` is `production`. A row that exists keeps its value.

An administrator changes the setting with `PUT /v1/admin/models/{name}` and reads it with `GET /v1/admin/models`. The provider method `admin.setAllowed` needs a caller with a session and the permission `zelkova:models`. It writes the row and an admin log entry in one transaction. The Models page of the console at `/admin/models` sends the same requests, and also sets the budgets and reads the usage.

### A new key for a model

An administrator can replace the key of a model while calls run. The system store reads the new key and calls its change listeners, and the provider then opens a fresh adapter with the new key. Each running call finishes with the old key, and each later call uses the new key. The old adapter closes after its last call, or after `llm.credentialDrainTimeout`. The default is 30 seconds.

If the fresh adapter does not open, the model keeps its current adapter, and the provider writes an error line. A model with a missing key becomes available when the key arrives. If the secret listener loses its connection, the provider reads each key again when the listener returns. A key that did not change opens no fresh adapter. The provider uses the credential swap of the [System store](../system-store/README.md).

The provider starts its change listener before the first opens. A key can change while startup opens the adapters. The provider keeps the name of that secret until startup ends its wait for the opens. Then each model of that secret reads its key again. [Access management](../access-management/README.md) does the same for a connection credential.

### One model call

A workflow calls `generate` directly from the workflow code, with a name for the call. The loop reserves the name through the run hooks. A step and a model call share the names of the run. So the loop refuses a name that an earlier step or model call of the run used. The loop and the provider then do these steps:

1. The loop checks that the call is not inside a step, and that no earlier step or model call of the run used the name. It also checks that the model is in the list.
2. If the request has images, the loop checks each one and puts them before the text of the first message. An image has an https URL, or base64 data with a media type. If the request offers tools, the loop gets the model tool set from the tools module. An unknown tool name stops the call with "invalid_input".
3. Before each turn, the provider reads the allowed setting of the model again. If an administrator has not allowed the model, the call fails with "model not allowed". Then the provider asks access management whether the caller of the run holds `model:<name>`. If not, the call fails with "permission denied". If the request offers tools and the adapter has no tool support, the call fails with "invalid_input". An image for an adapter without image support fails in the same way.
4. The provider runs the turn as a sub-step of the run, with the name of the call and the turn number. Before the adapter call, the sub-step reads the restricted models of the run. If the run read a restricted data context that does not approve the model, the call fails with "model not allowed" and the reason "restricted". The details of the error hold the models that remain and the names of the restricted contexts that the run read. The message names them too. If no model remains, the message names the context that removed the last model. Then the sub-step checks the budgets. If a budget is spent, the call fails with "budget exceeded".
5. If the reply asks for tools, the loop handles the tool calls below, and the loop continues. The next turn carries the full reply back, with each vendor part in its place. Only the adapter reads a vendor part, for example a thinking block of Anthropic.
6. If the reply is final, the call ends with the text of the reply and the sum of the token usage.

```mermaid
sequenceDiagram
    participant W as Workflow code
    participant L as Tool loop
    participant P as LLM provider
    participant R as Workflow runs
    participant A as Model adapter
    W->>L: generate("draft", request)
    L->>P: turn("draft/turn-1")
    P->>P: checks, also the allowed setting and model:<name>
    P->>R: sub-step "draft/turn-1"
    alt a saved reply exists
        R-->>P: the saved reply
    else no saved reply
        R->>P: run the turn
        P->>R: read the restricted models
        P->>P: compare the totals with the budgets
        P->>A: complete(request)
        A-->>P: reply
        P-->>R: save the reply
    end
    P-->>L: the reply
    L-->>W: text, usage, turns
```

The checks of the allowed setting and of `model:<name>` run before each turn, also before a saved turn. So when an administrator disallows a model, the next turn of each run fails, also in the middle of a call.

The checks of the restricted models and of the budgets run only before an adapter call, not before a saved turn. A saved turn came before each later restriction, so its replay stays valid after a restart. A tool call of the loop commits its restriction before its sub-step ends. Assume that the first tool call of a model reads a restricted context. Then the second turn fails if the context does not approve its model. [Tools and data contexts](../tools-and-data-contexts/README.md) states how a restricted context narrows the models of a run.

### The tool loop

The tool loop handles each tool call of a turn, one at a time, in the order of the model. Each call has three parts. The first part and the last part are sub-steps with a saved result, and the approval wait is between them. A [wait](../../terms/wait/README.md) cannot open inside a step, so the parts are separate.

```mermaid
flowchart TD
    reply["Turn k: reply with tool calls"] --> check["Sub-step &lt;call&gt;/tool-k-i/check"]
    check -->|"problem"| err["Error result to the model"]
    check -->|"read tool or autoApprove"| run["Sub-step &lt;call&gt;/tool-k-i"]
    check -->|"other action tool"| wait["Wait &lt;call&gt;/tool-k-i/approval"]
    wait -->|"declined"| refused["approval_refused, with the note"]
    wait -->|"approved, with the approver"| run
    run --> result["Result to the model as JSON"]
    err --> next["Turn k+1"]
    refused --> next
    result --> next
```

- The check validates the input and the permissions. A problem goes back to the model as a result, so the model can correct the call. A tool that the call did not offer gets "invalid_input".
- The approval wait is for a person only. By default the starter answers. The request can name a different permission. The run hooks return the account that answered, and the loop gives it to the run part. The tool call entry then holds the approver.
- If the person declines, the tool does not run. The model gets "approval_refused", with the note as the message.
- All results of one turn go back to the model in one tool message.

The loop ends when a reply has no tool calls. It also ends after the maximum number of turns, with the stop reason "max_turns". The tool calls of that last turn do not run, because no turn reads their results.

A restart or an answer replays the run from the start. Each saved turn, check and tool run returns its saved value, so the model and the tool do not run again for a finished part. A saved turn keeps its vendor parts, so the replay sends the same messages to the model.

### A chat call

The chat session manager asks the model about a chat message. That call is not part of a run. `chatClient(provider, caller)` gives a client for it, and `generate(request)` runs one call.

- The request has no tools and no approval. A request with tools fails with "invalid_input".
- The request can carry `messages`, the conversation so far. The loop sends them before the input.
- Before each turn, the provider checks the model. The model is in the list and available. An administrator allowed it, and the caller holds `model:<name>`. Then it checks the account budget of the caller.
- Structured output works as for a workflow call, with one corrective turn.
- The provider saves no turn. If the call stops, the provider keeps nothing, and the chat session manager asks again.
- The usage record has the purpose "chat", the account of the caller, and no run, step or workflow. The cost goes only to the account total.

A chat call has no run, so the restricted models and the budgets of a workflow or a run do not apply to it. The `model.call` log entry of a chat call holds the account, and no run.

### Timeouts and retries in place

Each adapter call has a timeout. If the adapter replies with "rate limited", "source unavailable" or "timeout", the provider tries the call again inside the same turn. It waits the time that the adapter asks for, at most 60 seconds. If the adapter asks for no time, the wait starts at 1 second and doubles. After the last attempt, the error goes to the step, and the step applies the retry rules of the run. The step retries "rate limited" and "source unavailable". It does not retry "timeout".

If the model is unavailable, the turn fails with "source unavailable". The step can then retry the turn.

### Structured output

A workflow can give a schema for the output. If the adapter supports structured output, the loop sends the schema to the adapter. If not, the instructions ask the model for JSON that matches the schema. The loop parses the final text and validates it with the schema.

If the output is not valid, one more turn tells the model what is wrong. If that output is also not valid, the call fails as "non retryable". A step retry would not help, because the retry would replay the same saved turns.

### What the logs hold

Each adapter call writes one model call entry. The entry holds the model, the tokens, the cost, the duration, the stop reason and the error code. It never holds the instructions, the input or the reply of the model.

Each adapter call that returns a reply also adds its tokens and its cost to the model metrics, by model name.

### Usage records

The provider records each call to the model vendor in two tables. It writes both in one transaction, after the reply arrives and before the run saves the turn.

```mermaid
flowchart LR
    reply["Reply of the vendor"] --> tx["One transaction"]
    tx --> calls[("model_calls: one row for each vendor call")]
    tx --> spend[("model_spend: totals")]
    spend --- run["The run"]
    spend --- wf["The workflow, for this month"]
    spend --- acc["The account, for this month"]
    tx --> save["The run saves the turn"]
```

- A call row holds the run, the sub-step path of the turn, the account, the workflow, the model, the tokens, the cost and the duration. It never holds a prompt or a reply.
- A chat call row has the purpose "chat" and no run, step or workflow. It adds only to the account total.
- The cost comes from the price of the model. A model without a price costs 0, and the provider still records its tokens.
- If a fallback model of the vendor answered, the adapter reports each attempt. The provider adds the tokens of all attempts. It prices a refused attempt with the price of the model, and a fallback attempt with the fallback price of its model. If no fallback price exists, the provider uses the price of the model and marks the cost as an estimate.
- The call row, the model call entry and the metrics then name the fallback model that answered.
- A failed vendor call also gets a call row, with its error code. It has no tokens and no cost, so it adds nothing to the totals.
- A replay of a saved turn calls no vendor, so it records nothing. Thus a tool loop records each turn once.
- If the [instance](../../terms/instance/README.md) stops after the record and before the save, the turn runs again and records again. This is correct, because the vendor got two calls.

The retention job deletes a call row 13 months after the call. It deletes a totals row 13 months after its last change. The budget check reads the totals.

### Budgets

A budget limits the money in USD that model calls can spend. Each budget has a scope and a target, and the table `model_budgets` holds them.

| Scope | Limits | Totals row |
| --- | --- | --- |
| account | one account for one calendar month in UTC | the account, for this month |
| workflow | all runs of one workflow for one month | the workflow, for this month |
| run | each single run of one workflow | the run |

The target names the account or the workflow. The target "*" is the default of the scope, and a specific target overrides it.

```mermaid
flowchart TD
    call["Adapter call is next"] --> price{"Model has a price?"}
    price -->|"no"| go["Call the adapter"]
    price -->|"yes"| find["For each scope: the specific budget, else the budget of *"]
    find --> cmp{"Total at or over the limit?"}
    cmp -->|"no, for each scope"| go
    cmp -->|"yes"| fail["budget exceeded: scope, target, limit, spent"]
```

- A workflow call checks the run, the workflow and the account. A chat call checks only the account.
- The error "budget exceeded" is never retried, so the step and the run fail. The error details hold the scope, the target, the limit and the amount spent.
- A model without a price costs 0, so no budget limits it.
- The check reads the totals before the call, and the record adds to them after the call. So calls at the same time can go over a limit by their own cost. The next call then fails.

An administrator changes a budget through the provider method `admin.setBudget`. It needs a session and `zelkova:models`, as `setAllowed` does. The limit is from 0 to 9,999,999,999.99, with at most two decimals. A new limit for an account that does not exist, or for a workflow that the application does not register, fails with "not found". A limit of null removes the budget. Each change writes an admin log entry, "budget.set" or "budget.remove", in the transaction of the change. A removal of a budget that does not exist writes nothing.

### The usage report

The usage report adds up the call rows of one calendar month. It groups them by account, by workflow or by model, and it puts the highest cost first. Each group holds the cost, the tokens, the number of calls and the number of failed calls. In a report by workflow, the chat calls form one group without a key. The report needs the same permission as the budgets, and it writes no log entry. A month after the current month fails with "invalid input".

## Conclusion

The LLM provider gives a workflow one safe path to a model. It refuses a model call when a budget is spent, and it reports the usage of each month. Each turn and each part of a tool call is a saved sub-step. So a restart replays it and does not call the model or the tool again. If the workflow does not list an action tool in `autoApprove`, a person approves each call of the tool. Read the paper on workflow runs to learn how sub-steps and waits save and replay their values.
