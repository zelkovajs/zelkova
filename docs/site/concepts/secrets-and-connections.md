# Secrets and connections

A connection is the path from the instance to an outside system, such as a database
or a model vendor. A secret is the credential of a connection, such as a password or
an API key. A secret store outside Zelkova, such as 1Password, holds the value of each
secret. The instance keeps only the name and the reference of each secret. It keeps no
credential of an administrator in its database.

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

A secret has one of three kinds: `connection`, `model` and `adapter`.

## The secret store

`ZELKOVA_SECRET_STORE` selects the secret store of each instance:

| Store | Use | A reference |
| --- | --- | --- |
| `env` | `zelkova dev` and tests. The default. | The name of an environment variable that starts with `ZELKOVA_SECRET__`, such as `ZELKOVA_SECRET__CRM_DB` |
| `1password` | Production. It needs the package `@zelkovajs/secrets-1password`. [Read secrets from 1Password](../guides/1password.md) shows the setup. | A 1Password secret reference, such as `op://Zelkova/crm-db/password` |

The `env` store reads the `ZELKOVA_SECRET__*` variables once, when the instance
starts. It does not start when `NODE_ENV` is `production`, because it keeps each
credential beside the process in plain text.

The instance only reads the secret store. Write each value in the secret store
itself, for example in the 1Password app.

## Set a secret

An administrator sets the reference of a secret on the
[Secrets](./console.md#secrets) page of the console, or through the API. Each request
needs a session and the permission `zelkova:secrets`.

| Request | What it does |
| --- | --- |
| `GET /v1/admin/secrets` | Lists the name, the kind and the reference of each secret, the parts that use it, the last change and the last read. It also gives the ID and the status of the secret store. |
| `PUT /v1/admin/secrets/<name>` | Stores the reference of a secret, or replaces it. The body holds `kind` and `ref`. A body with `value` gets `400 invalid_input`. |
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

- An administrator sets the reference with `PUT`.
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
