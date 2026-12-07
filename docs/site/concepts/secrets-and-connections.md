# Secrets and connections

A connection is the path from the instance to an outside system, such as a database
or a model vendor. A secret is the credential of a connection, such as a password or
an API key. The instance keeps each secret in its own database, encrypted.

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

A secret has one of four kinds: `connection`, `model`, `adapter` and `internal`.
Zelkova creates the internal secrets for its own use. Nobody can change an internal
secret through the API.

## Store a secret

An administrator stores a secret through the API. Each request needs a session and
the permission `zelkova:secrets`.

| Request | What it does |
| --- | --- |
| `GET /v1/admin/secrets` | Lists the name and the kind of each secret, the parts that use it, and the last change |
| `PUT /v1/admin/secrets/<name>` | Stores a value, or replaces it. The body holds `kind` and `value`. |
| `DELETE /v1/admin/secrets/<name>` | Deletes a secret. The instance refuses to delete a secret that a part uses. |

The API never returns the value of a secret. Only the part that uses a secret reads
its value. [The first run](../getting-started/first-run.md) shows the requests with
`curl`.

## When a secret is missing or changes

If a secret is missing, the instance still starts. The adapter or the model that
needs the secret is unavailable, and the instance prints a line for each.

- A new model key takes effect without a restart. The LLM provider opens a new model
  adapter with the new key.
- A new connection password takes effect at the next start of the instance.

## Encryption

The instance encrypts each secret with a data key. A master key encrypts each data
key. The master key provider gives the master key to the instance.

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
- [The first run](../getting-started/first-run.md) stores the two secrets of a new
  project.
- [Write an adapter](../guides/write-an-adapter.md) states how an adapter receives
  its secret in `open`.
