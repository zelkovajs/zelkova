# Secrets and connections

A connection is the path from the instance to an outside system, such as a database
or a model vendor. A secret is the credential of a connection, such as a password or
an API key. A secret store holds the value of each secret. The default store is
`database`: the instance keeps each value in its own database, encrypted with the data
keys. A store outside Zelkova, such as 1Password, can hold the values instead. Then the
instance keeps only the name and the reference of each secret.

## Connections in the application module

The application module declares each connection. A data adapter connects a data
context to a database. This part of the example application module declares the
adapter `crm-db`:

<<< ../../../examples/monthly-sales-report/src/app.module.ts#connections

The PostgreSQL adapter runs only the named SQL statements in `operations`. So a
workflow or a model cannot send SQL of its own.

A model adapter connects the LLM provider to a model vendor:

<<< ../../../examples/monthly-sales-report/src/app.module.ts#models

For a different system, write your own adapter. [Write an adapter](../guides/write-an-adapter.md)
states how.

## The name of a secret

The `credentials` value of a connection gives the name of its stored secret:

| Connection | `credentials` | Stored secret |
| --- | --- | --- |
| a data adapter | `crm-db` | `connection.crm-db` |
| a model | `anthropic` | `model.anthropic` |

A secret name has one or more parts with a dot between them. Each part starts with a
lowercase letter. It holds only lowercase letters, digits, `_` and `-`, and it has 63
characters or fewer. The instance refuses to store a secret with a different name.

## The secret store

`ZELKOVA_SECRET_STORE` selects the secret store of each instance:

| Store | Use | A reference |
| --- | --- | --- |
| `database` | The default, also in production. It needs no package and no token. | The name of the secret, such as `connection.crm-db` |
| `env` | `zelkova dev` and tests. The default of `zelkova dev`. | The name of an environment variable that starts with `ZELKOVA_SECRET__`, such as `ZELKOVA_SECRET__CRM_DB` |
| `1password` | Production. It needs the package `@zelkovajs/secrets-op`. [Read secrets from 1Password](../guides/1password.md) shows the setup. | A 1Password secret reference, such as `op://Zelkova/crm-db/password` |

An instance uses one store. Each instance of a deployment must use the same store.

The `database` store keeps each value in the table `secrets`, encrypted with the data
keys. So a small organization needs no secret service outside Zelkova. An
administrator writes each value through Zelkova. A value that one instance writes
reaches each other instance at once. `zelkova keys rewrap` keeps each value readable.
After `zelkova keys reset`, nobody can read a value of a lost data key. Then an
administrator writes the value again.

The `env` store reads the `ZELKOVA_SECRET__*` variables once, when the instance
starts. It does not start when `NODE_ENV` is `production`, because it keeps each
credential beside the process in plain text.

The instance only reads the `env` store and the `1password` store. Write each value
in the store itself, for example in the 1Password app.

To move from the `database` store to 1Password, `zelkova secrets export` writes each
value to a file. After the move, `zelkova secrets purge` deletes the values from the
database. [Deploy Zelkova](../guides/deploy.md) states the steps.

## Set a secret

An administrator sets a secret on the [Secrets](./console.md#secrets) page of the
console, or through the API. With the `database` store, the administrator sets the
value of the secret. With each other store, the administrator sets its reference. Each
request needs a session and the permission `zelkova:secrets`.

| Request | What it does |
| --- | --- |
| `GET /v1/admin/secrets` | Lists the name and the reference of each secret, the parts that use it, the last change and the last read. A failed read also gives its reason, such as `data_key_lost`. The answer also gives the ID and the status of the secret store. |
| `PUT /v1/admin/secrets/<name>` | Stores a secret, or replaces it. With the `database` store, the body holds `value`, and a body with `ref` gets `400 invalid_input`. With each other store, the body holds `ref`, and a body with `value` gets `400 invalid_input`. A body with any other field gets `400 invalid_input`. |
| `POST /v1/admin/secrets/reload` | Reads each reference again on each instance. The answer lists the names whose value changed. |
| `DELETE /v1/admin/secrets/<name>` | Deletes a secret. The instance refuses to delete a secret that a part uses. |

The API never returns the value of a secret. Only the part that uses a secret reads
its value. [The first run](../getting-started/first-run.md) shows the requests with
`curl`.

## When a secret is missing or changes

Each instance keeps the last good value of each secret in memory. A part reads the
value from memory, so a read makes no call to the secret store.

If a secret has no value, the instance still starts. The adapter or the model that
needs the secret is unavailable, and the instance prints a line for each. If the
secret store is not reachable, the instance also starts, and the old values stay in
use.

The instance reads a value again at these events:

- An administrator sets the value or the reference with `PUT`.
- An administrator calls `POST /v1/admin/secrets/reload`. Do this after a change in
  the secret store.
- The check finds a new revision of the secret store. The setting
  `store.secretCheckInterval` sets the time between two checks. The default is
  `15m`.

A new value takes effect without a restart. The LLM provider opens a new model
adapter with a new model key. Access management opens a new data or storage adapter
with a new connection credential. An adapter that had no value becomes available
when its value arrives.

The change does not stop the work in progress. Each operation that runs on the old
adapter finishes on it, and each later operation uses the new adapter. The old adapter
closes after its last operation, or after `access.credentialDrainTimeout`. The default
is `30s`. For a model, `llm.credentialDrainTimeout` sets the same limit.

If the new adapter does not open, the old adapter stays in use. The instance prints an
error line, and `GET /v1/admin/connections` shows the code of the error.

## Browser connections

A browser connection is one login to a website that has no API. A browser adapter
reaches such a site with a browser and the session of its connection. The session is
the cookies and the local storage of the site after a person logs in.

The secret store does not hold a session, because the site changes the session while
a run uses it. The instance keeps the session in its own database instead. A data key
encrypts it, as it encrypts the data of the runs.

The application module declares the name, the allowed origins and the login address
of each connection. The instance keeps only the state of the allowed origins. Each
connection has one of three statuses:

| Status | Meaning |
| --- | --- |
| `needs-login` | The connection has no session. A new connection starts with this status. |
| `active` | A person saved a session, and the last check of the site passed. |
| `expired` | The site refused the session. A person must log in again. |

[Automate a website](../guides/browser-adapter.md) shows how to write a browser
adapter, declare its connection and test it.

### The permission of a connection

The instance declares the permission `connections:<name>` for each browser connection.
A role must grant it. Before each browser operation, the instance checks that the
caller of the operation holds it. A caller without it gets `permission_denied`, and no
browser opens.

### The owner and the API

An administrator sets the owner of each connection. The owner must be an active
person. The session is the login of its owner. So a change to a different owner, or to
no owner, deletes the session, and the status becomes `needs-login`. The new owner
then logs in. The owner and each person with `zelkova:adapters` manage the connection
through the API:

| Request | What it does |
| --- | --- |
| `GET /v1/browser-connections` | Lists the connections that the caller owns. A person with `zelkova:adapters` gets each connection. |
| `GET /v1/browser-connections/<name>` | Reads one connection, with its allowed origins and its login address. |
| `PATCH /v1/browser-connections/<name>` | Sets the owner and the check setting. It needs `zelkova:adapters` in a session. The code declares the origins, so a body with `origins` gets `400 invalid_input`. |
| `PUT /v1/browser-connections/<name>/session` | Saves a new session: the Playwright `storageState` JSON. The session check of the adapter runs first. The status becomes `active`. |
| `DELETE /v1/browser-connections/<name>/session` | Logs the connection out. The status becomes `needs-login`. |
| `POST /v1/browser-connections/<name>/upload-codes` | Creates a one-time upload code for the command line. |
| `POST /v1/browser-connections/<name>/session-file-keys` | Creates a one-time public key for a session file. |
| `PUT /v1/browser-connections/<name>/session-file` | Saves a new session from an encrypted session file. The session check of the adapter runs first. |
| `GET /v1/browser-connections/<name>/login-view` | Opens the WebSocket of the login view in the console. It needs a session and the `Origin` of the console. [Log in in the console](./console.md#log-in-in-the-console) states the view. |

Each request that changes a connection needs a session. `PUT .../session` also takes
an upload code. A person who is not the owner and has no `zelkova:adapters` gets `403`. An unknown connection gets `404`. No
reply holds the session.

### The upload code

A person logs in to the site on their own computer, so the command line sends the
session to the instance. An upload code lets the command line do this without a
session:

- The reply of `POST .../upload-codes` shows the code once. The instance keeps only
  its hash.
- The code works for one `PUT .../session` of one connection, for 10 minutes.
- The command sends it in the header `Zelkova-Upload-Code`, with no other credential.
- A `GET` of the same connection also takes the code, and it does not use the code up.
- A used, expired or wrong code gets `401`. A code also stops when the person who made
  it loses the owner role or `zelkova:adapters`.

The instance checks each new session before it saves it. It runs the session check
of the adapter on the browser worker:

- If the check fails, the reply is `400 invalid_input`. The stored session and the
  status do not change. The instance does not take the code again.
- If no browser context is free, or the worker is down, the reply is
  `503 source_unavailable`. The code stays valid, so the command can send again.
- If a person has the login view of the connection open and no other context is
  free, the reply is `503 source_unavailable` at once. Send the session again after
  the login view ends.
- After a good save, the `browser.session-saved` admin entry names the person who
  made the code.

### The session file

The command line can also write the session to an encrypted file. The person then
uploads the file in the console, with a session:

- `POST .../session-file-keys` makes an X25519 key pair. The instance keeps the private
  key encrypted. The reply holds the public key.
- The file works for one `PUT .../session-file` of one connection, for 30 minutes. After
  the upload or the expiry, the instance deletes the private key.
- A file of a different connection, or of a used or expired key, gets
  `400 invalid_input`. A changed file gets the same error, and it uses the key.
- With no free context or no worker, the reply is `503 source_unavailable`. The key
  then stays valid.
- The `browser.session-saved` admin entry has `via: 'session-file'`.

[Automate a website](../guides/browser-adapter.md#log-in-with-the-command-line)
states the command.

### A session that expires during a run

A site can end a session at any time. When the session check of a browser adapter
fails, the step does not use a retry. The run waits for a person to log in again:

- The run opens a re-login wait with the name `relogin:<connection>:<n>`. Its status
  becomes `waiting`.
- The owner of the connection sees the run in `GET /v1/runs?waiting=mine`. A
  connection with no owner, or with a suspended owner, sends the wait to the persons
  with `zelkova:adapters`.
- The question gives the link to the login view: `<publicUrl>/connections/<name>/login`.
  The wait in the run view has `relogin`, with the connection and that link.
- A saved session ends each open re-login wait of the connection. Each waiting run
  then runs the step again, and that attempt does not count as a retry.
- An answer through `POST /v1/runs/<id>/answer` cannot end a re-login wait. It gets
  `400 invalid_input` with `details.reason = 'login_required'`.
- If nobody logs in before `runtime.defaultWaitTimeout`, the run fails with `timeout`.

One step opens at most 3 re-login waits. After the third one, a failed session check
is an ordinary `source_unavailable` error, and the step uses its retries. A step that
started a tool with `repeatSafe: false` opens no re-login wait. The run then fails
with `non_retryable`, because the tool can have done its action already.

An operation with `onSourceFailure: 'partial'` also waits for the login. It does not
return a partial result for a failed session check.

### The session check on a schedule

The check setting finds an expired session before a run needs it. It is a cron
expression and a time zone, for example `0 7 * * *` in `Asia/Seoul`. Set it with
`PATCH /v1/browser-connections/<name>` and the body
`{ "check": { "cron": "0 7 * * *", "timezone": "Asia/Seoul" } }`. Send
`{ "check": null }` to remove it.

- The instance keeps one schedule with the name `browser:<connection>` for the check
  setting. The schedule runs the built-in workflow `zelkova.browser.check-session` as
  the owner.
- A good check records the time of the check, and the status stays `active`.
- A failed check sets the status `expired`. The check run then opens a re-login wait
  for the owner, and the next login ends the run.
- If the site is down, the check run uses its retries. The status does not change.
- If a check run still waits at the next due time, the scheduler skips that due time.

A connection with no owner cannot get a check setting. If an administrator removes
the owner, the check setting stays, but the schedule goes. A suspension of the owner
pauses the schedule. A reactivation does not resume it. Send the check setting again,
or choose a different owner. While the schedule stays paused, the connection shows
`check.paused: true`, and the Connections page shows that the check does not run.

`GET /v1/admin/schedules` lists the schedule with `managedBy: "browser"`. A person
cannot change, fire or delete it there, and such a request gets `409 conflict`.
Change the check setting or the owner of the connection instead. Nobody can start the
built-in workflow, and no list of workflows shows it.

### The re-login notice

When a session expires, Zelkova sends one notice to the owner of the connection in
each linked chat service. The Slack adapter sends it as a direct message:
`Log in to <connection> again.`, with a button that opens the login view.

- Zelkova sends one notice for each expiry. More runs that fail on the same expired
  session send no more notices.
- An owner with no linked chat account gets no notice. A suspended owner and a
  connection with no owner get no notice either.
- A connection that never had a session gets no notice.
- The notice holds no session data. A reply to the notice in the chat does not end
  the wait. The person logs in through the login view or the command line.
- If a run started in a chat thread, the thread also gets the question with the link.
  A text in that thread gets a reply that points to the link.

The console Inbox shows each re-login wait of the owner too. If the instance stops
before it sends the notice, Zelkova loses the notice. The Inbox still shows the wait.

### Browser contexts

Many sites end the other sessions of one account. So the instance limits the live
browser contexts of each connection across all instances. The default limit is 1. A
browser operation waits for a free context up to `browser.queueTimeout`. Then it fails
with `source_unavailable`, and the step tries again.

## The internal keys

Zelkova makes two keys for its own use: `identity.auth-secret` and
`runtime.idempotency-key`. They are not credentials, so the secret store does not
hold them. The database keeps each one, encrypted. No API lists, replaces or deletes
an internal key.

## Encryption

The instance encrypts the internal keys and the data of the runs with a data key. A
master key encrypts each data key. The master key provider gives the master key to
the instance.

`zelkova dev` creates a development master key in `.zelkova/dev.key`. The
`.gitignore` of a new project lists `.zelkova/`. Do not use this key in production.

The `env` provider reads the master key from `ZELKOVA_MASTER_KEY`. It is for
development and tests only. If `NODE_ENV` is `production`, the instance refuses this
provider. In production, the `gcp-kms` provider keeps the master key in Google Cloud
KMS. [The master key](../guides/master-key.md) explains both providers.

[Data security](./data-security.md) states which data the instance encrypts, and
what a stolen copy of the database shows.

## Related pages

- [Identity and roles](./identity-and-roles.md) explains the administrative
  permissions.
- [The first run](../getting-started/first-run.md) sets the two secrets of a new
  project.
- [Write an adapter](../guides/write-an-adapter.md) states how an adapter receives
  its secret in `open`.
