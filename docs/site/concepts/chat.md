# Chat

A person can start a workflow from a chat, for example from Slack or from a chat box
in a web app. The chat session manager reads the messages, proposes one workflow and
its input, and starts the run only after the person says yes.

This page explains how a chat conversation becomes a run.

::: warning
The chat endpoint is new, and it can change in a minor version before 1.0. Questions
and results of a run do not come back to the chat yet. The web app or the adapter
follows the run with `GET /v1/runs/<id>`.
:::

## The chat endpoint

A client sends each message to `POST /v1/threads/<thread>/messages`. The thread is the
key of the conversation, with at most 256 characters. The body is a message, and the
response is the reply of the chat session manager.

Two kinds of caller can use the endpoint:

| Caller | Thread | Who acts |
| --- | --- | --- |
| A user adapter, such as a Slack bot | The thread of the adapter registration | The account that has a link to the platform user |
| A person who signed in to a web app | A thread of that account only | The person |

An OAuth client and a service credential get `403` with the code `permission_denied`.

A message has one of these forms:

| `kind` | Fields | When |
| --- | --- | --- |
| `text` | `text` | The person writes a message |
| `confirm` | `sessionId`, `start` | The person presses Start or Cancel on a proposal |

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
