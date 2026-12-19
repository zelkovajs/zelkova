---
title: Chat session manager
sources:
  - packages/core/src/chat/
  - packages/core/src/contracts/chat.ts  # the wire types IncomingMessage, Reply, ThreadRef and OutboxItem
  - packages/core/src/server/api.ts  # POST /v1/threads/{thread}/messages and the outbox routes
  - packages/core/src/application.ts  # starts the manager after the runtime, and the adapters of chat.adapters after the server
  - SPECS.md  # section "Chat session manager"
---

# Chat session manager

```mermaid
flowchart LR
    adapter["Chat service adapter, such as Slack"]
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
    ret["Retention job"]
    answerF["Answer flow"]
    relays["Relays and sweep"]
    runsS["Run service: onChange, get, answer"]
    outbox[("chat_outbox: encrypted")]
    poll["GET /v1/adapter/outbox and ack"]
    browser["Browser module: markExpired"]
    notify["notify: one notice per linked registration"]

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
    rate -->|"answer, or text to an open wait"| answerF
    answerF -->|"text: one call, then a yes"| llm
    answerF -->|"runs.answer"| runsS
    runsS -->|"each status change"| relays
    runsT --> relays
    relays -->|"one item per event"| outbox
    adapter --> poll --> outbox
    browser -->|"re-login notice"| notify -->|"no thread, no run"| outbox
    ret -->|"1 day after the end, 7 days"| runsT
    ret --> outbox
```

## Abstract

The chat session manager turns a chat conversation into one [workflow](../../terms/workflow/README.md) and its input. It shows the proposal to the person, and it starts the [run](../../terms/run/README.md) only after the person says yes. Then it relays the questions and the result of the run to the thread through an outbox. It also passes answers from the thread to the run. It answers a chat account without a link with a link URL.

## Introduction

A person in Slack does not know the names of workflows or their input schemas. A model can read free text and pick a workflow. But a model can also read injected text, so the manager limits what the model can do. The model sees only the workflows that the person may start. The manager checks each proposal, and the person sees each proposal before a run starts. The start itself needs no model.

Issue #395 built the conversation flow and the confirm flow. Issue #396 added the answer flow, the outbox and the relays of questions and results. Issue #415 added the notices: a direct message to one linked person, outside a run thread, such as the re-login notice of a [browser connection](../../terms/browser-connection/README.md).

## Related Work

- [Zelkova](../../README.md) — the parent paper: the whole core.
- [LLM provider](../llm-provider/README.md) — `forChat` runs the chat model call, with no run and no [tools](../../terms/tool/README.md).
- [Workflow runs](../workflow-runs/README.md) — the router lists the startable workflows and starts the run.
- [Identity](../identity/README.md) — the [adapter](../../terms/adapter/README.md) credential and the links of chat accounts.
- [Web server](../web-server/README.md) — the chat endpoint calls the manager.
- [System store](../system-store/README.md) — the encryption of the session columns, and the retention job.
- [Core contracts](../core-contracts/README.md) — the wire types `IncomingMessage`, `Reply` and `ThreadRef`.
- [Adapter kit](../adapter-kit/README.md) — the client of the chat endpoint and the outbox in a [chat service adapter](../../terms/adapter/chat-service-adapter/README.md).
- [Browser connections](../browser-connections/README.md) — the browser module calls `notify` when a session expires.

## Description

### The endpoint and the callers

`POST /v1/threads/{thread}/messages` takes an `IncomingMessage` and returns a `Reply`. The thread holds at most 256 characters after the server decodes the URL. The web server raises the limit of a path parameter for this reason.

A chat service adapter gets the thread key `<adapter id>:<thread>`. A session [caller](../../terms/caller/README.md) gets `web:<account id>:<thread>`, so a web thread belongs to one [account](../../terms/account/README.md). An OAuth client and a service credential get `permission_denied`.

If identity reports the platform user as `not_linked`, the authentication hook of the chat route does not fail. It reads the registration with `adapterOnly`, and the route calls `handleUnlinked`. Each other route still answers `401`.

### The order of one message

`handle` decides in this order:

1. More than `chat.messageRate` messages of the account in the last minute: a "too fast" message, and nothing else.
2. An `answer` message, or a text in a thread with a waiting run: the answer flow. If the caller may answer no wait of the thread, the reply says so, with no model call.
3. A `confirm` message, or a text while the session is `confirming`: the confirm flow.
4. Each other text: the conversation flow. The manager deletes an expired session first.

A yes or a no to a parsed answer comes before the search for an open wait. Otherwise the model reads the yes again as a new answer.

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

### The answer flow

A structured `answer` goes straight to `runs.answer`. The run service checks who may answer, also `humanOnly`. So an approver who presses a button of the adapter answers as their own account, and the run records that account.

For a text, the manager reads the unfinished runs of the thread, the newest first. It takes the first run that waits on a [wait](../../terms/wait/README.md) that the caller may answer. If runs wait, but the caller may answer none of them, the reply says that the person cannot answer. One model call reads the text into `{ answer: <answer schema> }`. The session then holds the value in `input_enc` and the run and the wait in `run_id` and `wait_id`, with the state `confirming`. The `confirm` reply shows the value as lines. Only a yes calls `runs.answer`.

If the wait is a re-login wait, the reply points to the login link, with no model call. Only a login ends that wait.

The yes deletes the session first, with `returning`, so two yes taps send one answer. A refusal of `runs.answer` becomes a reply: `permission_denied` and `not_found` say that the person cannot answer, and `conflict` says that the question is not open. The run does not change.

### The relays and the outbox

The manager subscribes to `runs.onChange`. For each change of a run in `chat_runs`, `relay` reads the current state of the run and makes the item of that state:

| State | Event | Item |
| --- | --- | --- |
| `waiting`, with an open wait | `wait:<wait id>` | `question`, with the answer schema, `humanOnly` and the console link |
| `waiting`, with a re-login wait | `wait:<wait id>` | `question` with no `question` field. Its text holds the login view link, so an adapter shows no answer form |
| `succeeded` | `succeeded` | `result`, cut at `chat.maxResultChars`, with the console link |
| `failed` | `failed` | `failed`, with the error code and the message. An `internal` error gets the general message |
| `cancelled` | `cancelled` | `cancelled`, with the reason |

If a lost [data key](../../terms/data-key/README.md) encrypted the question, the result or the error message, the item states the loss in its text (#732). The item of a lost question keeps its answer form, because a person can still answer the wait. So the relay of the run does not fail at each sweep.

The insert uses `on conflict (run_id, event) do nothing`. It runs in a transaction that holds an advisory lock for the adapter. So the items of one adapter commit in `seq` order, and a cursor skips no item. Each [instance](../../terms/instance/README.md) sees each change, and the table keeps one item. A web thread has no adapter, so it gets no item. After the end of the run, `relay` sets `finished_at` and `purge_after` on the `chat_runs` row.

Three triggers run `relay` for a run:

- the change notification of the run;
- one call directly after the start, because the first changes of a fast run can come before the `chat_runs` row exists. The reply to the person waits for this call;
- a sweep for each `chat_runs` row with no `finished_at`, every `SWEEP_INTERVAL_MS`, because a listener can lose a notification.

If `relay` finds a `chat_runs` row that has a `finished_at` already, it adds no item. It still wakes the waits of the adapter, because a different instance added the last item.

`outbox` reads at most `OUTBOX_LIMIT` items after the cursor, without an ack, in `seq` order. If no item waits, it waits for a wake or the end of `waitMs`. Each `relay` on the instance wakes the waits of its adapter after the insert, also when a different instance inserted the item first. A sweep on a different instance does not wake the wait, so the adapter then sees the item at its next poll. `ack` sets `acked_at` on each item up to the cursor.

### Notices

A notice is a direct message to one linked person, outside a run thread. Its outbox row has no thread and no run, and its event is `notice:<key>`.

```
notify(account, { text, url, key })
  └─ linked identities of the account (active account only)
       └─ each active registration with the same provider and tenant
            └─ insert one notice row, on conflict (adapter_id, event) do nothing
```

- A second call with the same key adds nothing, because of the partial unique index on the adapter and the event.
- An account with no linked identity gets no item, and `notify` does not fail.
- The insert takes the same advisory lock as the relays, so the items of one adapter commit in `seq` order.

An adapter gets the notice items only if it asks with `kinds=notice`. An older adapter does not ask, so it never gets an item with no thread. The read then skips each notice row, but the cursor moves past it. If a page holds only skipped rows, the read takes the next page at once. So more than `OUTBOX_LIMIT` notices cannot hide a later run item.

### Data

`chat_sessions` holds one open conversation for each person in each thread. The store encrypts the input and the messages, with the row ID in the context. If a lost data key encrypted the messages, the manager deletes the session, and the message starts a new one. If it encrypted the proposal, the confirm answers that the proposal is not open any more (#683). `purge_after` equals `expires_at`, so the retention job deletes an expired session at once. `chat_runs` records the thread of each run that chat started. The retention job deletes a row a day after the end of its run. `chat_outbox` holds the encrypted `OutboxItem`, with `<run id>:<event>` in the encryption context. A notice row has `<adapter id>:<event>` in its context. An older instance cannot decrypt a notice row, so its outbox read fails during a rolling restart, and the kit tries again. The retention job deletes an item 7 days after its creation, also without an ack.

### A chat account without a link

`handleUnlinked` makes no model call. Six digits go to `links.confirmFromChannel`. Each other message gets a `link` reply with the URL of `links.startFromChannel`.

### Adapters in the instance process

`chat/adapters.ts` runs each entry of `chat.adapters` in the instance (#832). The application starts the runners after `server.listen()` and stops them before the server. One runner holds the advisory lock `zelkova.chat.adapter.<registration>`, so only one instance runs the adapter. The outbox has no lease on an item, and the lock replaces it. The runner reads the tokens with `secrets.use` and gets a credential in memory from `identity.localAdapterCredential`. The kit then calls the routes through `injectFetch`, so the calls pass the normal authentication with no network.

`chatContributionFor(chat.adapters)` gives each secret of an entry as a secret reference of the user `chat:adapter.<registration>` (#846). So the store refuses to delete a secret that an adapter uses, and the page **Secrets** shows the adapter. The instance and `zelkova migrate` give the same references.

| Event | What the runner does |
| --- | --- |
| A failure at the start, such as a missing secret or registration | Writes an error line, releases the lock and tries again after `CHAT_ADAPTER_RETRY_MS` |
| `CredentialRefusedError` | Writes an error line, and waits for a change of a secret of the entry |
| A change of a secret of the entry | Stops the adapter and starts it again with the new value |
| A lost lock | Stops the adapter. The next check takes the lock again, or a different instance takes it |

Each runner keeps a state in memory: `running`, `off`, `failed` or `refused` (#845). `LocalChatAdapters.states()` gives it, and `GET /v1/admin/adapters` returns it as `inProcess`. A runner without the lock reports `running` with `instance: null`, because a different instance holds the lock. The holder releases the lock after each failure, so each instance gets its own error at its next try. The state has no table in the database. The error of a state and the error of each log line of the runner go through `safeErrorText` (#854). That function removes the secret values and the credential of the last start. It also removes the query of each URL and each word that looks like a token.

| Runner event | State |
| --- | --- |
| The adapter starts in this instance | `running`, with the ID of this instance |
| A different instance holds the lock | `running`, with `instance: null` |
| A failed start, or a run that ends by itself | `failed`, with the error |
| `CredentialRefusedError` | `refused`, with the error |
| A lost lock, a change of a secret, or the close | `off` |

PostgreSQL frees the lock at once when its connection breaks. The runner finds the loss only at its next check, up to `CHAT_ADAPTER_CHECK_MS` later. So the `fetch` of the adapter has a fence (#848). After each outbox call, the fence checks the lock with `HeldLock.check`. After a lost lock, the call fails, and the kit posts no item from that page. The kit acknowledges each item after its post, so the fence also stops the rest of a page. A different instance then posts those items. Only the one item that the kit posts at the loss can go out twice. A separate service, such as `npx zelkova-slack`, has no lock and no fence.

## Conclusion

The chat session manager lets a model pick a workflow, but the model cannot start a run. The router, the [permission](../../terms/permission/README.md) check and the yes of the person stay between the model and the run.

## Reading Guide

- `createChat` and the flows: `packages/core/src/chat/manager.ts`.
- The settings: `packages/core/src/chat/settings.ts`.
- The tables: `packages/core/src/chat/migrations.ts`.
- The route and the unlinked case: `packages/core/src/server/api.ts`.
- The relays, the outbox and the answer flow: `relay`, `itemOf`, `outbox` and `parseAnswer` in `packages/core/src/chat/manager.ts`.
- The outbox routes: `authenticateOutbox` in `packages/core/src/server/api.ts`.
- The notices: `notify`, `addNotice` and `readOutbox` in `packages/core/src/chat/manager.ts`.
- The tests: `packages/core/test/chat/chat.test.ts`, `packages/core/test/chat/outbox.test.ts` and `packages/core/test/browser/notice.test.ts`.
