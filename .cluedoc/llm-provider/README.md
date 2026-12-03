---
title: LLM provider
sources:
  - packages/core/src/llm/
  - SPECS.md  # section "LLM provider"
---

# LLM provider

```mermaid
flowchart LR
    wf["Workflow code"]
    subgraph llm["LLM provider"]
        checks["Checks before each turn"]
        turn["Turn: a saved sub-step"]
        retry["Call timeout and retries in place"]
        out["Structured output, with one corrective turn"]
    end
    runs["Workflow runs: sub-steps"]
    adapter["Model adapter"]
    secrets["Secret store: model keys"]
    logger["Logger: model.call entries"]
    settings[("model_settings: allowed")]
    access["Access management: model:&lt;name&gt;"]
    admin["PUT /v1/admin/models/{name}"]

    wf -->|"generate"| checks --> turn
    turn -->|"saved by"| runs
    turn --> retry --> adapter
    turn --> out
    retry --> logger
    secrets -->|"at startup and at each key change"| adapter
    checks -->|"check 3"| settings
    checks -->|"check 4"| access
    admin -->|"setAllowed"| settings
```

## Abstract

The LLM provider is the only path from a workflow to a model. A workflow asks it for text or for structured output. The provider saves each model turn in the run, so a run that resumes does not ask the model the same question again.

## Introduction

A model call is slow, it costs money, and the result of each call is different. A durable run can restart at any point. If the run asked the model again after each restart, it would pay again and possibly get a different answer. The LLM provider keeps each model reply as a saved step of the run, so a restart replays the saved reply.

The code that exists now is the part that milestone 1 needs. A workflow sends instructions and an input, and it gets text, or output that a schema validates. Before each turn, the provider also checks that an administrator allowed the model and that the caller holds the model permission. The provider does not offer tools to a model yet. Restricted contexts, budgets and usage records come in later milestones.

## Related Work

- [Zelkova](../README.md) — the parent paper: the whole core.
- [Workflow runs](../workflow-runs/README.md) — the durable steps. The provider saves each turn as a sub-step of the run.
- [System store](../system-store/README.md) — the secret store holds the key of each model.
- [Logger](../logger/README.md) — the provider writes one model call entry for each adapter call, and one admin entry for each change of the allowed setting.
- [Access management](../access-management/README.md) — the provider asks it whether the caller holds `model:<name>`.
- [Web server](../web-server/README.md) — the routes `/v1/admin/models` call the provider.
- [Testing module](../testing-module/README.md) — the testing module allows each new model automatically.
- [Core contracts](../core-contracts/README.md) — the error codes and their retry rules.
- [Anthropic model adapter](./anthropic-model-adapter/README.md) — the child paper: the adapter for the Anthropic API, with tool calls.
- [Model adapter conformance](./model-adapter-conformance/README.md) — the child paper: the tests that each model adapter must pass.

## Description

### Models and their adapters

The application module lists the models. Each model has a name, an adapter class and a configuration. The adapter class carries a kind, for example "anthropic". The configuration can name a stored key and a price per million tokens.

At startup, the provider checks the list of models:

- Each name is a valid name.
- Each adapter class carries a kind.
- The default model is in the list.

If a check fails, the provider does not start, and it lists each problem. Then the provider reads the key of each model from the secret store and opens the adapter with the key. If the key is missing, or the adapter does not open, the model becomes unavailable. The other models start as usual.

### The allowed setting

Each registered model has one row in the table `model_settings`. The row tells whether an administrator allowed the model. This is the first migration of the provider.

At startup, the provider gives a row to each model that has none. A new row is "not allowed", so a deployed instance does not use a new model by itself. Under `zelkova dev` and in the testing module, a new row is "allowed" instead. `zelkova dev` tells the application process with `ZELKOVA_DEV=1`, and the testing module gives the option `allowNewModels`. The variable has no effect when `NODE_ENV` is `production`. A row that exists keeps its value.

An administrator changes the setting with `PUT /v1/admin/models/{name}` and reads it with `GET /v1/admin/models`. The provider method `admin.setAllowed` needs a caller with a session and the permission `zelkova:models`. It writes the row and an admin log entry in one transaction. The Models page of the console comes in milestone 5.

### A new key for a model

An administrator can replace the key of a model while calls run. The secret store sends a notification, and the provider then opens a fresh adapter with the new key. Each running call finishes with the old key, and each later call uses the new key. The old adapter closes after its last call, or after `llm.credentialDrainTimeout`. The default is 30 seconds.

If the fresh adapter does not open, the model keeps its current adapter, and the provider writes an error line. A model with a missing key becomes available when the key arrives. If the secret listener loses its connection, the provider reads each key again when the listener returns. A key that did not change opens no fresh adapter. The provider uses the credential swap of the [System store](../system-store/README.md).

### One model call

A workflow calls the provider directly from the workflow code, with a name for the call. The provider reserves the name through the run hooks. A step and a model call share the names of the run. So the provider refuses a name that an earlier step or model call of the run used. The provider then does these steps:

1. It checks that the call is not inside a step, that no earlier step or model call of the run used the name, and that the model is in the list.
2. It refuses a request that offers tools, until a later milestone adds tools.
3. Before each turn, it reads the allowed setting of the model again. If the model is not allowed, the call fails with "model not allowed". Then it asks access management whether the caller of the run holds `model:<name>`. If not, the call fails with "permission denied".
4. It runs the turn as a sub-step of the run, with the name of the call and the turn number.
5. If the reply asks for a tool, the provider tells the model that nobody offered the tool, and the loop continues. The next turn carries the full reply back, with each vendor part in its place. Only the adapter reads a vendor part, for example a thinking block of Anthropic.
6. If the reply is final, the call ends with the text of the reply and the sum of the token usage.

```mermaid
sequenceDiagram
    participant W as Workflow code
    participant P as LLM provider
    participant R as Workflow runs
    participant A as Model adapter
    W->>P: generate("draft", request)
    P->>P: checks, also the allowed setting and model:<name>
    P->>R: sub-step "draft/turn-1"
    alt a saved reply exists
        R-->>P: the saved reply
    else no saved reply
        R->>P: run the turn
        P->>A: complete(request)
        A-->>P: reply
        P-->>R: save the reply
    end
    P-->>W: text, usage, turns
```

The checks of step 3 run before each turn, also before a saved turn. So when an administrator disallows a model, the next turn of each run fails, also in the middle of a call.

### Timeouts and retries in place

Each adapter call has a timeout. If the adapter replies with "rate limited", "source unavailable" or "timeout", the provider tries the call again inside the same turn. It waits the time that the adapter asks for, at most 60 seconds. If the adapter asks for no time, the wait starts at 1 second and doubles. After the last attempt, the error goes to the step, and the step applies the retry rules of the run.

If the model is unavailable, the turn fails with "source unavailable". The step can then retry the turn.

### Structured output

A workflow can give a schema for the output. If the adapter supports structured output, the provider sends the schema to the adapter. If not, the instructions ask the model for JSON that matches the schema. The provider parses the final text and validates it with the schema.

If the output is not valid, one more turn tells the model what is wrong. If that output is also not valid, the call fails as "non retryable". A step retry would not help, because the retry would replay the same saved turns.

### What the logs hold

Each adapter call writes one model call entry. The entry holds the model, the tokens, the cost, the duration, the stop reason and the error code. It never holds the instructions, the input or the reply of the model.

Each adapter call that returns a reply also adds its tokens and its cost to the model metrics, by model name.

## Conclusion

The LLM provider gives a workflow one safe path to a model. Each turn is a saved sub-step, so a restart replays the turn and does not call the model again. Read the paper on workflow runs to learn how sub-steps save and replay their values.
