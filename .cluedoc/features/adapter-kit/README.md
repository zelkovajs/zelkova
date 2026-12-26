---
title: Adapter kit
sources:
  - packages/adapter-kit/
  - packages/core/src/data/adapters.ts
  - docs/site/guides/chat-service-adapter.md
---

# Adapter kit

```mermaid
flowchart LR
    platform["Chat platform, such as Slack"]
    subgraph service["Chat service adapter"]
        sub["Subclass: start, send, sendRich, sendNotice"]
        subgraph kit["ConversationalAdapter"]
            queues["One queue for each thread"]
            tokens["Action tokens"]
            loop["Outbox loop"]
        end
    end
    subgraph zelkova["Zelkova instance"]
        chatRoute["POST /v1/threads/{thread}/messages"]
        outbox["GET /v1/adapter/outbox and ack"]
    end

    platform -->|"event"| sub -->|"receive"| queues
    queues -->|"text, or a decoded token"| tokens
    queues -->|"message, as the platform user"| chatRoute
    chatRoute -->|"Reply"| queues
    loop -->|"long poll, ack"| outbox
    queues -->|"reply with buttons"| sub
    loop -->|"question, result"| sub
    sub -->|"post"| platform
```

## Abstract

`@zelkovajs/adapter-kit` is the kit of each [adapter](../../terms/adapter/README.md). Its entry point `contracts` holds the contracts of a database, storage and [model adapter](../../terms/adapter/model-adapter/README.md), of a key provider and of a [secret store](../../terms/adapter/secret-store/README.md). Its main entry point is the library of a [chat service adapter](../../terms/adapter/chat-service-adapter/README.md). A chat service adapter is a separate service that connects one chat platform to Zelkova. The author writes how an event arrives and how to post a message. The kit sends each message to the chat endpoint, posts each reply, and relays the outbox.

## Introduction

The chat session manager talks to a chat service adapter over HTTP only: the chat endpoint and the outbox. Each adapter needs the same client code: queues, retries, buttons and acks. The kit holds that code once. Issue #397 built it. The [Slack adapter](slack-adapter/README.md) (#398) uses it.

The kit keeps no state on disk, and it does not depend on `@zelkovajs/core`. A dependency on the core would install DBOS, PGlite and Fastify into a small chat service.

Issue #472 moved the adapter contracts from the core into the kit. So an adapter author starts from one package for each adapter kind.

## Related Work

- [Zelkova](../../README.md) — the parent paper.
- [Chat session manager](../chat-session-manager/README.md) — the server side of the chat endpoint and the outbox.
- [Core contracts](../core-contracts/README.md) — the source of the wire types that the kit copies.
- [Tools and data contexts](../tools-and-data-contexts/README.md) — the core side of a database and a [storage adapter](../../terms/adapter/storage-adapter/README.md).
- [LLM provider](../llm-provider/README.md) — the core side of a model adapter.
- [System store](../system-store/README.md) — the core side of a key provider.
- [1Password secret store](../system-store/1password-secret-store/README.md) — the first secret store on the contract of the kit.
- [Identity](../identity/README.md) — the adapter credential and the links of platform users.
- [Slack adapter](slack-adapter/README.md) — the child paper: the first chat service adapter on the kit.

## Description

### The wire types

`src/wire.ts` copies `IncomingMessage`, `Reply` and `OutboxItem` from `@zelkovajs/core/contracts`. The kit does not depend on the core, not even for its tests. `packages/core/test/chat/kit-wire.test.ts` checks with `expectTypeOf` that each copy equals the type of the core, so the typecheck fails when the two differ.

### The adapter contracts

```mermaid
flowchart LR
    subgraph kitc["@zelkovajs/adapter-kit/contracts"]
        err["ZelkovaError, ErrorCode"]
        dur["Duration, parseDuration"]
        deco["@DatabaseAdapter, @StorageAdapter, @ModelAdapterKind"]
        types["DataAdapter, FileAdapter, ModelAdapter, helpers"]
        keys["KeyProvider, KeyProviderModule"]
    end
    adapters["adapter-postgres, adapter-http, adapter-gdrive, model-anthropic, model-openai, key-gcp-kms, secrets-op"] -->|"imports"| kitc
    core["@zelkovajs/core"] -->|"imports"| kitc
    adapters -.->|"tests only: conformance suites"| core
```

`src/contracts.ts` is the entry point `@zelkovajs/adapter-kit/contracts`. It exports six files: `errors.ts`, `duration.ts`, `adapters.ts`, `model.ts`, `key-provider.ts` and `secret-store.ts`. A chat service adapter does not load this entry point.

A key provider wraps and unwraps each [data key](../../terms/data-key/README.md) of the [system store](../system-store/README.md). A key provider package exports a module with its kind and a function that creates the provider. The function gets the key reference and the name of its variable, and it connects to nothing. The core finds the package from the environment, not from the application module.

A secret store reads the value of each secret reference for the [system store](../system-store/README.md). It checks the form of a reference, reads many references in one call, gives a revision for the periodic check, and reports its status. It never writes a value. The core keeps the one exception, the database secret store, and the kit does not export it. A secret store package exports a module with its kind and a function that creates the adapter from the environment. The core finds the package from the environment too.

Each decorator records the kind of a class in a `WeakMap` of the kit. The core reads it with `adapterMetaOf` and `modelAdapterKindOf`. The core also throws and checks the `ZelkovaError` of the kit. So the core and each adapter must share one copy of the kit. Each adapter package therefore lists the kit as a peer dependency, and the core lists it as a dependency.

An adapter can state facts for the page of its data source in the console (#949). `describe` gives the source and the statement of each operation, with no connection and no credential. `grants` reads the rights of the account from the source. Both methods are optional, so an older adapter continues to work.

The core does not export the adapter contracts again. It keeps `ConfiguredAdapter`, `ConfiguredModel`, `FileInfo` and `FileObject` in `@zelkovajs/core`, because application code uses them. It keeps `ZelkovaError`, `ErrorCode` and the duration parser in both entry points.

### Incoming events

`receive` puts the event on the queue of its thread and returns at once. The queue is a chain of promises, so the events of one thread run one at a time and in order. Different threads run in parallel.

For each event, the kit posts the text, or the message decoded from an action token, to `POST /v1/threads/{thread}/messages`. It sends `Zelkova-Platform-User`, and `Zelkova-Verified-Email` when the event has one. Then it posts the reply:

| Reply | Posted as |
| --- | --- |
| `confirm` | Its text with Start and Cancel buttons |
| `link` | Its text with the link |
| Each other reply | Its text |

| Answer of Zelkova | What the kit does |
| --- | --- |
| Network error, `429` or `5xx` | Two more tries, after 1 and 3 seconds, or after `Retry-After`. Then a "temporarily unavailable" message to the thread |
| `401` | The kit stops, and `run()` rejects |
| Each other `4xx` | The error message, posted to the thread. A second press of a button gets a `200` reply that says the question is not open |

### Action tokens

`src/tokens.ts` encodes a confirmation as `["c", sessionId, start]` and an answer as `["a", runId, waitId, value]`. The token is `zk1.` and the base64url of that JSON. A decoded token must have the right ID prefixes. The kit ignores each other token, with a log line. If a token of a question is longer than 200 characters, the question asks for a typed reply.

A question gets buttons when its answer schema is one boolean or one `enum` of up to five values. The schema can be that value itself, or an object with exactly one required property of that form. So the approval schema `{ approve, note? }` gets Yes and No.

Without `sendRich`, the kit calls `send`. The `confirm` text of Zelkova holds the reply words of `chat.yesWords` and `chat.noWords`, so the kit adds no line to it. The buttons of a question become the line "Reply with one of: ...". The kit adds the link only if the text does not hold the URL already.

### The outbox loop

```mermaid
sequenceDiagram
    participant K as Kit
    participant Z as Zelkova
    participant P as Platform
    loop until stop()
        K->>Z: GET /v1/adapter/outbox?after=posted&wait=30, and kinds=notice with sendNotice
        Z-->>K: items
        loop each item
            K->>P: post, with backoff, at most maxDeliveryAttempts
            K->>Z: POST /v1/adapter/outbox/ack upTo=item.id
        end
    end
```

The loop posts the items one at a time, so a failed item holds back each later item. After `maxDeliveryAttempts` failures, the kit logs the failure and acknowledges the item. The kit keeps the ID of the last posted item in memory. It skips an item at or below that ID, and it uses that ID as the `after` cursor. A failed outbox call waits with a backoff of up to 30 seconds, or for `Retry-After`. A failed ack goes again at the next turn of the loop.

### Notices

A subclass with `sendNotice` gets the notice items: the kit adds `kinds=notice` to the outbox call. The kit gives each notice to `sendNotice` with the platform user, the text and the link. The retries of a thread apply to a notice too. A subclass without `sendNotice` gets no notice item. If one arrives anyway, the kit logs it and goes on.

### Stop

`stop()` aborts the long poll and the backoff waits of the outbox loop. It takes no new events. The events in progress finish, because their calls do not use the abort signal. Then the kit sends the last ack, and `run()` resolves. After a `401`, `run()` rejects with `ZelkovaCallError`. An uncaught rejection at the top level makes Node.js exit with a non-zero code.

### fakeZelkova

`@zelkovajs/adapter-kit/testing` exports `fakeZelkova()`, an HTTP server on a free local port. It returns scripted replies and outbox items, and it records the messages and the acks. It answers `401` to each other credential. It returns a promise, because the server must listen before the fake knows its URL.

The same entry point exports `fakeKeyProvider()`. It wraps each data key with AES-256-GCM in the process, and it makes no network call. When a test sets `reachable` to false, each call fails with `source_unavailable`, and the probe gives `unavailable`. The fake counts each call.

The same entry point exports `fakeSecretStore()`. It keeps a map from reference to value in the process. A test sets or deletes a value, and each change gives a new revision. When a test sets `reachable` to false, each call fails with `source_unavailable`, and the status gives `unavailable`. The fake records each read and each revision call.

## Conclusion

The kit puts the chat client code and the adapter contracts in one place, without the core. An adapter author writes only the platform side, and `fakeZelkova` tests it without an [instance](../../terms/instance/README.md).

## Reading Guide

- The adapter contracts: `packages/adapter-kit/src/contracts.ts`, then `adapters.ts` and `model.ts`.
- How the core reads a decorator: `defineAdapters` in `packages/core/src/data/adapters.ts`.
- The class and the outbox loop: `packages/adapter-kit/src/adapter.ts`.
- The action tokens: `packages/adapter-kit/src/tokens.ts`.
- The fake: `packages/adapter-kit/src/testing.ts`.
- The tests of the chat adapter, the outbox loop and the notices: `packages/adapter-kit/test/adapter.test.ts`.
- The sample of the guide: `packages/adapter-kit/test/example-adapter.ts`.
