---
title: Chat service adapter
sources:
  - packages/adapter-kit/src/adapter.ts
  - packages/adapter-slack/
---

# Chat service adapter

```mermaid
flowchart LR
    platform["Chat platform, such as Slack"] <--> csa["Chat service adapter: a separate service"]
    csa -->|"chat endpoint"| z["Zelkova instance"]
    csa -->|"outbox: long poll and ack"| z
```

## Abstract

A chat service adapter is a separate service that connects one chat platform to Zelkova through the chat endpoint and the outbox.

## Introduction

A person can start a workflow and answer a wait from a chat thread. The chat service adapter carries each message to Zelkova and posts each reply, question and result to the platform.

## Related Work

- [Term index](../../README.md) — the list of each term.
- [Adapter](../README.md) — the parent entry.
- [Account](../../account/README.md) — a related term.

The feature papers that use the term:

- [Zelkova](../../../README.md)
- [Access management](../../../features/access-management/README.md)
- [Adapter kit](../../../features/adapter-kit/README.md)
- [Slack adapter](../../../features/adapter-kit/slack-adapter/README.md)
- [Chat session manager](../../../features/chat-session-manager/README.md)
- [Console](../../../features/console/README.md)
- [Identity](../../../features/identity/README.md)
- [Web server](../../../features/web-server/README.md)

## Description

### Properties

- An administrator registers it in identity, and it calls Zelkova with an adapter credential.
- It acts for a platform user that a link joins to a person account.
- The adapter kit holds its client code: the queues, the action tokens and the outbox loop.
- The Slack adapter is the first chat service adapter.

### Difference from the other adapters

It runs outside the process of the core, and it talks to Zelkova over HTTP only. The core does not open or close it.

## Conclusion

A chat service adapter is a client of Zelkova, not a part of the core.
