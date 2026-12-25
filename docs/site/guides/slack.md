# Connect Slack

`@zelkovajs/adapter-slack` connects one Slack workspace to Zelkova. People then start
workflows and answer the questions of runs from Slack. The adapter runs in the Zelkova
instance, or as a separate service. It connects to Slack in Socket Mode, so it needs no
public URL and no open port.

::: warning
The Slack adapter is new. It can change in a minor version before 1.0.
:::

[Chat](../concepts/chat.md) explains how Zelkova turns a chat conversation into a run.
[Write a chat service adapter](./chat-service-adapter.md) explains the adapter kit that the Slack
adapter uses.

## What the adapter does

- It answers a direct message to the bot and a mention of the bot in a channel.
- It posts each reply to a channel in the thread of the message.
- It shows Start and Cancel buttons for a proposal of a workflow, and a button for
  each choice of a short question.
- It drops an event that Slack sends again, by its `event_id`.
- It sends a notice, such as the re-login notice of a browser connection, as a direct
  message to the linked Slack user. The message has a button that opens the link.

Zelkova knows each conversation by its thread:

| Message | Thread |
| --- | --- |
| A mention in a channel | `<channel>:<thread timestamp>`. A mention outside a thread starts a thread on that message |
| A direct message in a thread | `<channel>:<thread timestamp>` |
| A direct message without a thread | `<channel>` |

## Create the Slack app

The package holds the Slack app manifest:

<<< ../../../packages/adapter-slack/slack-app-manifest.yaml

1. Open <https://api.slack.com/apps>, and select **Create New App**.
2. Select **From a manifest**, and select your workspace.
3. Paste the manifest above, and create the app.
4. On the page **Install App**, install the app to the workspace.
5. Copy the **Bot User OAuth Token**. It starts with `xoxb-`.
6. On the page **Basic Information**, find **App-Level Tokens**.
7. Generate a token with the scope `connections:write`. It starts with `xapp-`.

The two tokens give access to your workspace. Keep them secret.

Find the team ID of the workspace. It starts with `T`. The URL of Slack in a browser
holds it: `https://app.slack.com/client/<team ID>/...`.

## Register the adapter in Zelkova

An administrator adds the chat service in the section **Chat services** of the page **Connections**.
Use the provider `slack` and the team ID as the tenant. The API request
`POST /v1/admin/adapters` does the same:

```json
{ "name": "slack", "provider": "slack", "tenant": "T0123456789" }
```

The answer holds the `zka_...` credential once. Only a separate service needs it.
[Chat service adapters](../concepts/identity-and-roles.md#chat-service-adapters) states the request
and its permission.

To link each Slack user by email, add `"autoLinkByEmail": true` to the body. The adapter
in the instance reads this value from the registration. A separate service needs
`SLACK_AUTO_LINK_BY_EMAIL`, as the section after the next one states.

## Run the adapter in the instance

The instance can run the adapter in its own process. Then you need no separate service,
no `zka_...` credential and no environment variable. An identity proxy in front of the
instance does not block the adapter, because the adapter calls the instance in process.

Install the package in the project of the instance:

    npm install @zelkovajs/adapter-slack

Add one entry to the setting `chat.adapters` in `zelkova.config.ts`:

| Key | Value |
| --- | --- |
| `registration` | The name of the registration, such as `slack` |
| `package` | `@zelkovajs/adapter-slack` |
| `secrets` | `{ "botToken": "chat.slack.bot", "appToken": "chat.slack.app" }`. Each key is an option of the adapter. Each value is the name of a stored secret |

After this change of the configuration, an administrator does each step in the console:

1. Create the Slack app from the manifest, as the section above states.
2. On the page **Secrets**, set the bot token as the secret `chat.slack.bot`.
3. Set the app-level token as the secret `chat.slack.app`.
4. In the section **Chat services** of the page **Connections**, add the registration with the name of the entry.

The instance tries to start the adapter after each change of one of its secrets. It also
tries again every 60 seconds. So no step needs a restart or a new revision of the service.

The instance starts the adapter after its own start. At `SIGTERM`, it stops the adapter
first, so a reply in progress finishes. These rules also apply:

- A missing token, a missing registration or a failure at the start does not stop the
  instance. The instance writes an error line, and it tries again 60 seconds later.
- If Slack refuses a token, the instance does not try again. It starts the adapter
  again only after a change of one of its secrets.
- With two or more instances, only one instance at a time runs the adapter. It holds a
  lock in the database. When it stops, a different instance takes the lock within
  10 seconds. So two instances do not post one reply two times.
- If the database connection of the lock breaks, the database frees the lock at once.
  The instance finds the loss within 10 seconds, and then it stops the adapter. In that
  time, a different instance can also run the adapter and post a reply a second time.
- The instance never writes a token to a log line.
- The section **Chat services** of the page **Connections** shows the state of the adapter and its last error.
  [The console](../concepts/console.md#adapters-in-the-instance-process) states each state.

The instance gives the adapter a credential of its own, in memory only. A rotation of the
credential in the console does not change it. A revoke of the registration stops the
adapter at once.

## Or start a separate service

Install the package in the project of the service:

    npm install @zelkovajs/adapter-slack

Give the service these environment variables:

| Variable | Value |
| --- | --- |
| `SLACK_BOT_TOKEN` | The bot token, `xoxb-...` |
| `SLACK_APP_TOKEN` | The app-level token, `xapp-...` |
| `ZELKOVA_URL` | The URL of the Zelkova deployment |
| `ZELKOVA_ADAPTER_CREDENTIAL` | The `zka_...` credential of the registration |
| `SLACK_AUTO_LINK_BY_EMAIL` | Optional. Set `true` when the registration has `autoLinkByEmail` |

Then start the service:

    npx zelkova-slack

The command does this:

<<< ../../../packages/adapter-slack/src/main.ts#main

The service stops at `SIGTERM` and at `SIGINT`. If Zelkova refuses the credential, the
service stops with a non-zero exit code. Then rotate the credential, or register the
adapter again.

The class `SlackAdapter` takes the same values as options. Use it to start the adapter
in your own code. If Slack refuses a token, `run()` rejects with a `CredentialRefusedError`. It also takes the options of the kit, such as `outboxWait`.

## Link a Slack user

Each Slack user needs a link to a Zelkova account. A person can make the link from the
chat or from the console. At the first message, the bot
replies with a link URL. The person opens the URL, signs in to Zelkova and sends the
six-digit code to the bot. [Link a chat account](../concepts/identity-and-roles.md#link-a-chat-account)
states the steps.

### Connect Slack from the console

A person can also start the link in the console. The section **Chat accounts** of
the page **Connections** then shows the button **Connect Slack for chat**. The button opens
the "Sign in with Slack" page. After the sign-in, the console returns to **Connections**
and shows the new link. The button shows only when `identity.linkProviders` holds
Slack.

Set up the sign-in once:

1. In the Slack app, open the page **OAuth & Permissions**.
2. Add the redirect URL `<publicUrl>/account/link-callback`. Use the value of
   `server.publicUrl`.
3. Under **User Token Scopes**, add `openid` and `profile`.
4. On the page **Basic Information**, copy the **Client ID** and the **Client Secret**.
5. Put the client secret in the secret store. Then set it in Zelkova as a secret, for
   example `identity.link.slack`. Use
   `PUT /v1/admin/secrets/identity.link.slack` with the body
   `{ "ref": "<reference in the secret store>" }`.
6. Add an entry to `identity.linkProviders` in `zelkova.config.ts`, as the table below
   states. Then restart Zelkova.

| Key | Value |
| --- | --- |
| `provider` | `slack` |
| `clientId` | The client ID of the Slack app |
| `clientSecret` | The name of the stored secret, such as `identity.link.slack`. Never put the client secret itself in the configuration. |
| `issuer` | Optional. The default is `https://slack.com` |

The sign-in gives the Slack user ID and the team ID. So the link has the provider
`slack` and the team ID as its tenant, as the registration of the adapter has.

With `autoLinkByEmail`, the adapter reads the email of the Slack user with
`users.info`. It sends the email only if Slack confirmed it (`is_email_confirmed`). If
one active person account has that email, Zelkova links the Slack user at once.

## Buttons

A button press goes to Zelkova as the Slack user who pressed it. A button grants
nothing by itself. Zelkova checks that this person may give the answer. If the person
may not, the bot posts the refusal in the thread.

A second press of a button gets the reply that the question or the proposal is not
open any more.
