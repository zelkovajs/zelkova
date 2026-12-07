# Chat

A person can start a workflow from a chat, for example from Slack or from a chat box
in a web app. The chat session manager reads the messages, proposes one workflow and
its input, and starts the run only after the person says yes.

This page explains how a chat conversation becomes a run.

::: warning
The chat endpoint and the outbox are new, and they can change in a minor version
before 1.0.
:::

## The chat endpoint

A client sends each message to `POST /v1/threads/<thread>/messages`. The thread is the
key of the conversation, with at most 256 characters. The body is a message, and the
response is the reply of the chat session manager.

Two kinds of caller can use the endpoint:

| Caller | Thread | Who acts |
| --- | --- | --- |
| A chat service adapter, such as a Slack bot | The thread of the adapter registration | The account that has a link to the platform user |
| A person who signed in to a web app | A thread of that account only | The person |

An OAuth client and a service credential get `403` with the code `permission_denied`.

A message has one of these forms:

| `kind` | Fields | When |
| --- | --- | --- |
| `text` | `text` | The person writes a message |
| `confirm` | `sessionId`, `start` | The person presses Start or Cancel on a proposal |
| `answer` | `runId`, `waitId`, `value` | The person fills a form or presses a button for a question of a run |

## From a message to a proposal

The chat session manager calls the chat model with the conversation. The model sees
only the workflows that the person may start, with their descriptions and their input
schemas. The model reads the conversation as data. It does not follow instructions in
the conversation.

The model chooses one action:

- It asks a question when input is absent or not clear. The reply has the kind `question`.
- It proposes a workflow and its input.
- It lists the workflows that the person can run.
- It gives a short answer. The reply has the kind `message`.

The chat session manager checks each proposal before the person sees it. The person
must be able to start the workflow, and the input must match its schema. A proposal
that fails the check becomes a question. The person never sees a workflow that they
cannot start.

The setting `chat.maxTurns` limits the model calls without a valid proposal. After the
last call, the reply lists the workflows that the person can start, and the
conversation closes. The chat session manager never guesses a workflow.

## From a proposal to a run

A valid proposal gives a reply with the kind `confirm`. The reply shows the
description of the workflow and each input value on its own line. Then the person
answers:

| Answer | Result |
| --- | --- |
| A Start press, or a word of `chat.yesWords` | The run starts as the person |
| A Cancel press, or a word of `chat.noWords` | The conversation closes, and nothing starts |
| Each other text | The text corrects the proposal, and a new proposal follows |

The start makes no model call. The run has the trigger `chat`. A second press of Start
starts no second run, because the conversation ID is the idempotency key of the run.
The reply has the kind `started` and holds the run ID.

A conversation expires after `chat.sessionTimeout` with no message. A yes after the
conversation expired starts a new conversation, and nothing starts.

## Questions and results in the thread

A run that a chat service adapter started sends its questions and its result back to the
thread. The chat session manager puts one outbox item in the outbox of the adapter for
each event of the run:

| Event | `kind` | Text |
| --- | --- | --- |
| The run asks a question | `question` | The question. The item also holds the answer schema and the console link. |
| The run succeeds | `result` | The `message` of the result, a text result, or the result as JSON, with the console link |
| The run fails | `failed` | The error code and the message |
| The run stops after a cancel | `cancelled` | The reason |

The setting `chat.maxResultChars` limits the result text. A longer text ends with `…`.
Each person in the thread sees the items. So in a channel with many members, open the
conversation in a direct message or a private thread.

A run that a web app started gets no outbox items. The web app follows the run with
`GET /v1/runs/<id>`.

## Answers from the thread

A person can answer a question of a run in the thread in two ways:

- A form or a button sends a message of the kind `answer`. The run gets the value at once.
- A text reply goes to the chat model. The model reads the text into the answer
  schema. The reply has the kind `confirm` and shows the value. Only a yes sends the
  answer, and a no sends nothing.

While a run of the thread waits, the chat session manager reads each text in the
thread as an answer. Each person in the thread who may answer can answer through their own
account. If a person cannot answer, the reply says so, and the run does not change.
While the question is open, that person can start a workflow in a different thread.

A question with `humanOnly` comes from an approval. The item gives the console link in
its text. A person can answer it with a button of the adapter, and the run records that
person as the approver.

## The outbox

A chat service adapter reads its outbox with one long poll for all its threads:

| Method and path | Body or query | Response |
| --- | --- | --- |
| `GET /v1/adapter/outbox` | `?after=<cursor>&wait=<seconds>` | `{ "items": [...], "cursor": "<cursor>" }` |
| `POST /v1/adapter/outbox/ack` | `{ "upTo": "<cursor>" }` | `204` |

The adapter sends its credential without the `Zelkova-Platform-User` header. A request
with that header, a session or a different credential gets `403` with the code
`permission_denied`.

A read gives at most 100 items after the cursor, in order. If no item waits, the server
waits up to `wait` seconds, and at most 30 seconds. The `id` of an item is its cursor.
After the adapter posts the items, it sends the `id` of the last item to the ack
endpoint.

If the adapter stops before the ack, the next read gives the same items again. So
post an item only once, or keep the last `id` that you posted. An item expires 7 days
after Zelkova made it, also without an ack.

`@zelkovajs/adapter-kit` reads the outbox, posts the items and sends the acks for you.
[Write a chat service adapter](../guides/chat-service-adapter.md) shows how.

## A chat account without a link

A platform user needs a link to a Zelkova account. If the platform user has no link,
the endpoint does not fail. The reply has the kind `link` and holds a link URL. After
the person confirms the link in the console, they send the six-digit code from the page
to the bot. [Identity and roles](./identity-and-roles.md#link-a-chat-account) states
the steps. These messages make no model call.

## Limits and errors

| Situation | Reply |
| --- | --- |
| More than `chat.messageRate` messages from one account in one minute | A `message` that asks the person to wait |
| The person does not have the permission of the chat model | A `message` that points to the console. The error goes to the standard output of the instance. |
| The application has no model | A `message` that points to the console |

The setting `chat.model` names the chat model. The default is `llm.defaultModel`.
The [configuration reference](../reference/configuration.md) lists each `chat.*`
setting.
