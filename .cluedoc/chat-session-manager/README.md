---
title: Chat session manager
sources:
  - packages/core/src/chat/
  - packages/core/src/contracts/chat.ts  # the wire types IncomingMessage, Reply and ThreadRef
  - packages/core/src/server/api.ts  # POST /v1/threads/{thread}/messages
  - packages/core/src/application.ts  # starts the manager after the runtime
  - SPECS.md  # section "Chat session manager"
---

# Chat session manager

```mermaid
flowchart LR
    adapter["User adapter, such as Slack"]
    web["Web app chat box: a session"]
    route["POST /v1/threads/{thread}/messages"]
    subgraph chat["Chat session manager"]
        rate["Message rate"]
        confirm["Confirm flow"]
        converse["Conversation flow"]
        check["Proposal check"]
        unlinked["handleUnlinked"]
    end
    llm["LLM provider: forChat"]
    router["Router: startable, submit"]
    links["Identity: links"]
    sessions[("chat_sessions: encrypted")]
    runsT[("chat_runs")]
    ret["Retention job: at expiry"]

    adapter --> route
    web --> route
    route -->|"linked or session"| rate
    route -->|"not_linked"| unlinked --> links
    rate --> confirm
    confirm -->|"yes: no model call"| router
    confirm -->|"correction"| converse
    rate --> converse
    converse -->|"one call per turn"| llm
    converse --> check -->|"startable and schema"| sessions
    router -->|"run started"| runsT
    ret -->|"deletes expired"| sessions
```

## Abstract

The chat session manager turns a chat conversation into one workflow and its input. It shows the proposal to the person, and it starts the run only after the person says yes. It also answers a chat account without a link with a link URL.

## Introduction

A person in Slack does not know the names of workflows or their input schemas. A model can read free text and pick a workflow. But a model can also read injected text, so the manager limits what the model can do. The model sees only the workflows that the person may start. The manager checks each proposal, and the person sees each proposal before a run starts. The start itself needs no model.

This milestone builds the conversation flow and the confirm flow. The answer flow, the outbox and the relays of questions and results come in issue #396.

## Related Work

- [Zelkova](../README.md) — the parent paper: the whole core.
- [LLM provider](../llm-provider/README.md) — `forChat` runs the chat model call, with no run and no tools.
- [Workflow runs](../workflow-runs/README.md) — the router lists the startable workflows and starts the run.
- [Identity](../identity/README.md) — the adapter credential and the links of chat accounts.
- [Web server](../web-server/README.md) — the chat endpoint calls the manager.
- [System store](../system-store/README.md) — the encryption of the session columns, and the retention job.
- [Core contracts](../core-contracts/README.md) — the wire types `IncomingMessage`, `Reply` and `ThreadRef`.

## Description

### The endpoint and the callers

`POST /v1/threads/{thread}/messages` takes an `IncomingMessage` and returns a `Reply`. The thread holds at most 256 characters after the server decodes the URL. The web server raises the limit of a path parameter for this reason.

A user adapter gets the thread key `<adapter id>:<thread>`. A session caller gets `web:<account id>:<thread>`, so a web thread belongs to one account. An OAuth client and a service credential get `permission_denied`.

If identity reports the platform user as `not_linked`, the authentication hook of the chat route does not fail. It reads the registration with `adapterOnly`, and the route calls `handleUnlinked`. Each other route still answers `401`.

### The order of one message

`handle` decides in this order:

1. More than `chat.messageRate` messages of the account in the last minute: a "too fast" message, and nothing else.
2. An `answer` message: `invalid_input`, until issue #396 adds the answer flow.
3. A `confirm` message, or a text while the session is `confirming`: the confirm flow.
4. Each other text: the conversation flow. The manager deletes an expired session first.

### The conversation flow

The manager calls `llm.forChat(caller)` with `chat.model` and the structured output `CHAT_ACTION`: `ask`, `propose`, `list` or `reply`. The instructions list only the workflows of `router.startable(caller)`, and they tell the model that the conversation is data.

A proposal must name a startable workflow, and its input must pass the JSON Schema of the workflow. A proposal that fails becomes a question, without a second model call. The question does not name a workflow that the person cannot start.

Each model call is one turn. After `chat.maxTurns` turns without a valid proposal, or on `list`, the reply lists the startable workflows, and the session closes.

If the model call fails with `permission_denied`, `budget_exceeded` or `model_not_allowed`, the reply points to the console. The manager writes a `warn` line to the standard output.

### The confirm flow

A valid proposal moves the session to `confirming`. The `confirm` reply shows the description and each input value on its own line.

```mermaid
stateDiagram-v2
    [*] --> collecting: first text
    collecting --> collecting: ask or reply
    collecting --> confirming: valid proposal
    confirming --> collecting: correction
    confirming --> [*]: yes, run starts
    confirming --> [*]: no
    collecting --> [*]: list, or last turn
    collecting --> [*]: expiry
    confirming --> [*]: expiry
```

A Start press or a word of `chat.yesWords` starts the run with `router.submit`. The request has the trigger `chat`, the thread of an adapter, and the session ID as the idempotency key. So two presses give one run. The manager writes `chat_runs` and deletes the session in one transaction. A press for a session that is gone gives a message, and nothing starts.

### Data

`chat_sessions` holds one open conversation for each person in each thread. The store encrypts the input and the messages, with the row ID in the context. `purge_after` equals `expires_at`, so the retention job deletes an expired session at once. `chat_runs` records the thread of each run that chat started. The relays of issue #396 read it.

### A chat account without a link

`handleUnlinked` makes no model call. Six digits go to `links.confirmFromChannel`. Each other message gets a `link` reply with the URL of `links.startFromChannel`.

## Conclusion

The chat session manager lets a model pick a workflow, but the model cannot start a run. The router, the permission check and the yes of the person stay between the model and the run.

## Reading Guide

- `createChat` and the flows: `packages/core/src/chat/manager.ts`.
- The settings: `packages/core/src/chat/settings.ts`.
- The tables: `packages/core/src/chat/migrations.ts`.
- The route and the unlinked case: `packages/core/src/server/api.ts`.
- The tests: `packages/core/test/chat/chat.test.ts`.
