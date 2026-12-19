---
title: Slack adapter
sources:
  - packages/adapter-slack/src/adapter.ts
  - packages/adapter-slack/src/main.ts  # the command zelkova-slack
  - packages/adapter-slack/slack-app-manifest.yaml
  - packages/adapter-slack/test/adapter.test.ts
  - docs/decisions/0004-schedules-client-credentials-and-slack.md  # checks 5 to 10
  - SPECS.md  # section "Shipped adapters", part "Slack"
  - docs/site/guides/slack.md
---

# Slack adapter

```mermaid
flowchart LR
    slack["Slack workspace"]
    subgraph service["zelkova-slack service"]
        socket["SocketModeClient"]
        web["WebClient"]
        adapter["SlackAdapter"]
        kit["ConversationalAdapter (the kit)"]
    end
    zelkova["Zelkova instance"]

    slack -->|"WebSocket: events_api, interactive"| socket
    socket -->|"slack_event, ack at once"| adapter
    adapter -->|"receive: thread, user, text or action"| kit
    kit <-->|"chat endpoint, outbox"| zelkova
    kit -->|"send, sendRich"| adapter
    adapter -->|"chat.postMessage"| web --> slack
    adapter -->|"users.info, auth.test"| web
```

## Abstract

`@zelkovajs/adapter-slack` is a [chat service adapter](../../../terms/adapter/chat-service-adapter/README.md) on the adapter kit. It connects one Slack workspace to Zelkova in Socket Mode, so it needs no public URL. It answers direct messages and mentions, shows Block Kit buttons and drops a second delivery of an event.

## Introduction

[Milestone 4](../../../../docs/milestones/4-every-night-and-from-slack.md) starts [workflows](../../../terms/workflow/README.md) from Slack. Decision 0004 (#388) chose `@slack/web-api` 8.5.0 and `@slack/socket-mode` 3.2.0, not Bolt, and a manual run checked them against real Slack. Issue #398 built the [adapter](../../../terms/adapter/README.md). The kit does the calls to Zelkova, so this package holds only the Slack side.

## Related Work

- [Adapter kit](../README.md) — the parent paper: the queues, the action tokens and the outbox loop.
- [Identity](../../identity/README.md) — the registration, its `tenant` and the link by email.
- [Chat session manager](../../chat-session-manager/README.md) — the server side of each reply and outbox item.

## Description

### The clients and the test seam

The constructor takes a factory `clients(tokens)` that returns `{ socket, web }`. The default factory makes the real `SocketModeClient` and `WebClient` from `SLACK_APP_TOKEN` and `SLACK_BOT_TOKEN`. The interface `SlackClients` holds only the methods that the adapter calls, so a test gives small fakes. The typecheck checks that the real clients fit the interface. The real `WebClient` has a timeout of 10 seconds and two tries more. Its default tries again for about 30 minutes, and that would hold back the outbox loop of the kit.

### Events

`start()` calls `auth.test` for the bot user ID, listens for `slack_event` and starts the socket. Each envelope gets `ack()` at once. Slack sends an unacknowledged event again after about 3 seconds.

| Envelope | Thread | To the kit |
| --- | --- | --- |
| `app_mention` | `<channel>:<thread_ts or ts>` | The text without the bot mention |
| `message` with `channel_type: im` | `<channel>:<thread_ts>`, or `<channel>` without a thread | The text |
| `block_actions` | From the `block_id` of the buttons | The `value` of the button, as `action` |

The adapter drops a `message` or `app_mention` with `bot_id` or a `subtype`, so the posts of the app do not come back. It reads `&lt;`, `&gt;` and `&amp;` back to characters.

A retry has a new `envelope_id` but the same `event_id`. The adapter keeps each `event_id` for 10 minutes in a map, and drops a second delivery. A button press has no `event_id`. The kit already makes a second press harmless.

### Posts

`place(thread)` splits the thread at the first `:`. A thread without a colon is a direct message, and the post has no `thread_ts`. A mention always has a timestamp, so each reply in a channel goes in a thread.

`sendRich` escapes `&`, `<` and `>`. It splits the text into `section` blocks of at most 3000 characters, and it does not cut an entity such as `&amp;`. The link goes into a section of its own as `<url|label>`, so the split cannot cut it. The buttons go into one `actions` block. Its `block_id` is `zelkova:<thread>`, so a press goes back to the same thread. Each button holds the action token of the kit in `value`. Slack allows 2000 characters there, and a token has at most 200.

`sendNotice` sends a notice, such as the re-login notice, as a direct message. The channel of the post is the Slack user ID, so Slack posts in the direct message of the app with that user. The link is a URL button in an `actions` block with no `zelkova:` prefix. So a press opens the link and sends nothing to Zelkova.

### The email for the automatic link

With `autoLinkByEmail` or `SLACK_AUTO_LINK_BY_EMAIL=true`, the adapter calls `users.info` for the Slack user. It sends `verifiedEmail` only if `is_email_confirmed` is true. It keeps each answer for 10 minutes. The lookups of one thread run in a chain, so the events of that thread keep their order. Different threads do not wait for each other. A failed lookup writes a log line, and the event goes on without an email.

### Stop

`stop()` disconnects the socket, waits for the email lookups, and then stops the kit. Slack has an acknowledgement for each event in a lookup already, so the kit must get that event. The kit also calls `stop()` after a `401`, so the socket closes and the process can exit.

### In the instance process

The default export of the package is `SlackAdapter`, so an entry of `chat.adapters` can load it (#832). Then the instance gives the two tokens from its secret store, and `autoLinkByEmail` from the registration. If `auth.test` or the socket start fails with a token error such as `invalid_auth`, `start()` throws `CredentialRefusedError`. The instance then does not try again until a secret changes.

## Conclusion

The Slack side is small: one class, one map of event IDs and one block layout. The kit does each call to Zelkova, and fakes of the two clients test the adapter without Slack.

## Reading Guide

- The adapter: `packages/adapter-slack/src/adapter.ts`.
- The command: `packages/adapter-slack/src/main.ts`.
- The tests with the fake clients and `fakeZelkova`: `packages/adapter-slack/test/adapter.test.ts`.
- The manual run against real Slack: decision 0004, and issue #401.
