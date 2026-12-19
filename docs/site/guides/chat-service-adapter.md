# Write a chat service adapter

A chat service adapter connects a chat platform, such as Slack, to Zelkova. People then start
workflows and answer questions of runs from that platform. A chat service adapter is a
separate service, not a part of the Zelkova instance. This guide shows how to write
one with `@zelkovajs/adapter-kit`.

::: warning
The chat endpoint, the outbox and the adapter kit are new. They can change in a minor
version before 1.0.
:::

[Chat](../concepts/chat.md) explains how Zelkova turns a chat conversation into a run.

## What you write and what the kit does

You write two things: how a message arrives from the platform, and how to post a
message to the platform. The kit does the rest:

- It sends each message to `POST /v1/threads/<thread>/messages` as the platform user.
- It posts the reply of Zelkova to the same thread.
- It reads the outbox of the adapter with a long poll, posts each question and result,
  and acknowledges each item.
- It turns a pressed button into a structured answer.
- It tries a call again when Zelkova or the network is unavailable.

The kit keeps no state on disk. Zelkova holds each durable value. The kit has no
dependency on `@zelkovajs/core`, so the service stays small.

Install the kit in the project of the service:

    npm install @zelkovajs/adapter-kit

## Register the adapter

The service needs an adapter credential. An administrator registers the adapter with
`POST /v1/admin/adapters`, and the answer holds one `zka_...` credential.
[Chat service adapters](../concepts/identity-and-roles.md#chat-service-adapters) states the steps, and
how a platform user gets a link to a Zelkova account.

Give the service two environment variables:

| Variable | Value |
| --- | --- |
| `ZELKOVA_URL` | The URL of the Zelkova deployment |
| `ZELKOVA_ADAPTER_CREDENTIAL` | The `zka_...` credential of the registration |

## The adapter class

Extend `ConversationalAdapter`, and write `start` and `send`. The methods `sendRich`
and `sendNotice` are optional. This sample uses a `ChatClient`, which stands for the SDK of a platform:

<<< ../../../packages/adapter-kit/test/example-adapter.ts#adapter

| Method | What it does |
| --- | --- |
| `start()` | Connects to the platform. It calls `this.receive(event)` for each event |
| `send(thread, text)` | Posts plain text to a thread |
| `sendRich(thread, message)` | Optional. Posts text with buttons and a link |
| `sendNotice(platformUser, message)` | Optional. Sends a notice with a text and a link as a direct message to one person |

The `thread` is the key of the conversation on the platform, with at most 256
characters. For example, use `<channel>:<thread timestamp>` on Slack.

An event holds the `thread`, the `platformUser` and a typed `text` or the `action`
of a pressed button. Give the `action` back to the kit exactly as the kit issued it.
Give `verifiedEmail` only when the platform vouches for the address. If the registration
allows it, Zelkova then links the user automatically.

`receive` returns at once, so the service meets the acknowledgement deadline of the
platform. The kit sends the events of one thread one at a time, in order. Different
threads run in parallel.

The kit cannot find a duplicate event. If the platform sends an event again, drop the
duplicate by the event ID of the platform.

## Buttons

The kit gives buttons for two replies:

| Message | Buttons |
| --- | --- |
| A proposal of a workflow (`confirm`) | Start and Cancel |
| A question whose answer is one boolean, or one choice of up to five values | One button for each choice |

Each other question asks for a typed reply. A question from an approval also holds
the link to the run in the console.

Each button holds an action token of at most 200 characters. The token grants nothing
by itself. Zelkova checks that the person who pressed the button may give the answer.
The kit ignores a token that it cannot decode, and it writes a log line.

If the adapter has no `sendRich`, the kit calls `send` with a text version. The text
of a proposal tells the person what to reply already. The buttons of a question become
a line such as "Reply with one of: Yes, No".

## Notices

A notice goes to one person, outside a run thread. The re-login notice of a browser
connection is one example. Zelkova adds a notice for each adapter where the person has
a linked identity.

If the adapter has `sendNotice`, the kit asks Zelkova for the notice items. It calls
`sendNotice` with the platform user ID and a message with a text and a link. A failed
notice gets the same retries as a failed post to a thread.

An adapter without `sendNotice` gets no notice items, and it works as before.

## Run the service

Call `run()`. It starts the adapter and the outbox loop, and it returns after
`stop()`:

<<< ../../../packages/adapter-kit/test/example-main.ts#main

`stop()` takes no new events. It finishes the events in progress, acknowledges the
items that the kit posted, and returns.

## Errors and retries

| Situation | What the kit does |
| --- | --- |
| A call to the chat endpoint fails | It tries two more times. Then it posts a short "temporarily unavailable" message to the thread and drops the event |
| Zelkova answers `429` | It waits for the time in `Retry-After` |
| A call to the outbox fails | It tries again with a backoff of up to 30 seconds |
| The post of an outbox item fails | It tries the item again with a backoff, and later items wait. After `maxDeliveryAttempts`, it logs the failure and acknowledges the item |
| Zelkova answers `401` | It logs the error, and `run()` rejects. Node.js then exits with a non-zero code |
| A person presses a button two times | Zelkova replies that the question or the proposal is not open any more. The kit posts that reply |
| Each other `4xx` answer | It posts the error message to the thread |

A `401` means that an administrator revoked the registration or rotated the
credential. A new try cannot help, so the kit stops.

If the service stops after a post but before the acknowledgement, the item comes
again at the next start. So a person can see one message two times.

## Options

The constructor takes these options:

| Option | Default | What it sets |
| --- | --- | --- |
| `url` | `ZELKOVA_URL` | The URL of the Zelkova deployment |
| `credential` | `ZELKOVA_ADAPTER_CREDENTIAL` | The adapter credential |
| `outboxWait` | `30s` | The long poll of the outbox. Zelkova waits at most 30 seconds |
| `maxDeliveryAttempts` | `5` | The tries to post one outbox item |
| `fetch` | The global `fetch` | The function for each call to Zelkova |

## Run the adapter in the instance

The setting `chat.adapters` lets the Zelkova instance run an adapter in its own process.
[Connect Slack](./slack.md#run-the-adapter-in-the-instance) shows the steps for Slack. To make
your adapter fit this setting, follow these rules:

- Make the adapter class the default export of the package.
- Take each token as a constructor option. The entry of the setting maps each option to a
  stored secret.
  The instance refuses to delete a secret that an entry names. The page **Secrets** shows
  `chat:adapter.<registration>` as the user of the secret.
- Take the option `autoLinkByEmail`. The instance gives the value of the registration.
- If the chat service refuses a token, throw `CredentialRefusedError` from `start`. The
  instance then waits for a change of a secret before it tries again.

The instance gives the options `url`, `credential` and `fetch`. Its `fetch` sends each call
to the instance in process.

The kit writes its log lines to the standard error. To use your own logger, override
the protected method `log(message)`.

## Test the adapter

`fakeZelkova()` in `@zelkovajs/adapter-kit/testing` starts a local stand-in for
Zelkova. It gives scripted replies and outbox items, and it records what the adapter
sent:

<<< ../../../packages/adapter-kit/test/adapter.test.ts#fake

In this test, `FakeChat` is a chat platform in memory. The
[test file](https://github.com/zelkovajs/zelkova/blob/staging/packages/adapter-kit/test/adapter.test.ts)
holds it, and the tests of each other behaviour of the kit.

| Member | What it does |
| --- | --- |
| `url`, `credential` | Give them to the adapter |
| `reply(r)` | Queues the reply to the next message |
| `push(item)` | Adds an item to the outbox |
| `received()` | Each message that the fake received, with its thread and platform user |
| `acked()` | The cursor of each acknowledgement |
| `close()` | Stops the fake |

The fake answers `401` to each other credential. To make the waits between tries
short in a test, override the protected method `delay(ms, signal)`.
