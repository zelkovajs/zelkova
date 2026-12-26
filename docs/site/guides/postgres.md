# Read a PostgreSQL database

`PostgresAdapter` from `@zelkovajs/adapter-postgres` connects a data context to a
PostgreSQL database. It runs only the named SQL statements in its `operations`. So a
workflow or a model cannot send SQL of its own. Install the package first:

```sh
npm install @zelkovajs/adapter-postgres @zelkovajs/adapter-kit
```

## The configuration

Register the adapter in the `adapters` of the application module. This example takes
the connection values from `zelkova.config.ts` through `setting`:

<<< ../../../examples/monthly-sales-report/src/app.module.ts#connections

| Config | What it does |
| --- | --- |
| `host` | The host name or the address of the database server |
| `port` | Optional. The port of the server. The default is `5432` |
| `database` | The name of the database |
| `user` | The database user |
| `credentials` | Optional. The name of the stored secret `connection.<credentials>`. The secret holds the password of `user` |
| `ssl` | Optional. `true`, or the TLS options of Node.js. The adapter gives the value to the `pg` driver as it is. The default is no TLS |
| `poolMax` | Optional. The largest number of connections in the pool. The default is `5` |
| `statementTimeout` | Optional. The longest time of one statement, for example `10s`. The default is `30s` |
| `operations` | The named SQL statements. The next part states them |
| `migrations` | Optional. The schema changes of the database. `zelkova migrate` applies them. [Migrate an application database](./app-migrations.md) states them |

If a value is not valid, the adapter does not start. The error lists each problem.

## The operations

Each operation has these fields:

| Field | What it does |
| --- | --- |
| `sql` | One SQL statement. Write each parameter as `:name` |
| `input` | A `z.object` schema of the input. Each `:name` in `sql` must be a key of it |
| `output` | Optional. A schema. The instance checks the result against it |
| `effect` | `read` or `write` |

This example holds two `read` operations and one `write` operation:

<<< ../../../examples/monthly-sales-report/src/queries/crm.ts#queries

The adapter changes each `:name` to a numbered parameter, such as `$1`. It always
sends the value as a bound parameter. It never puts a value into the SQL text. Two
uses of one name get one number. If the input does not hold a key, the adapter sends
`null` for it.

The adapter does not start if an operation breaks one of these rules:

- The SQL uses a `:name` that is not a key of `input`.
- The SQL holds a numbered parameter, such as `$1`.
- The SQL holds a second statement after a semicolon. A comment can follow the
  semicolon.
- The SQL has a parameter, and `input` is not a `z.object`.
- The operation has no `effect`.

The adapter skips a `:name` in a string literal, in a quoted identifier, in a comment
and in a dollar-quoted string. It also skips a cast such as `::int`.

## Call an operation from a data context

A data context reaches the database through a `DataAdapterClient`. The `@DataSource`
decorator names the adapter:

<<< ../../../examples/monthly-sales-report/src/contexts/crm.context.ts#context

A `read` operation returns the rows as an array of objects. A `write` operation
returns `{ rowCount, rows }`. The `rows` hold the rows of a `returning` clause.

## The credential

Store the password of `user` as the secret of the connection, for example
`connection.crm-db`. [Secrets and connections](../concepts/secrets-and-connections.md)
states how. Without `credentials`, the adapter gives no password to the driver.

Give `user` only the access that the operations need. For a `read` operation, the
user needs only `select`. The
[page of the data source](../concepts/console.md#the-page-of-a-data-source) in the
console shows the rights of `user` on each table and view.

## What a call does

The adapter does these steps for each call:

1. It checks the input against the `input` schema. An input that is not valid fails
   with `invalid_input`, and the adapter sends no query.
2. It takes a connection from the pool.
3. It starts a transaction. A `read` operation runs in `BEGIN READ ONLY`, so a
   statement that writes fails.
4. It sets `statement_timeout` for the transaction, and runs the statement.
5. It commits the transaction. After an error, it rolls back the transaction.

A call of an operation that the adapter does not list fails with `internal`. The
adapter then sends no query.

## The pool and the timeouts

Each instance holds one pool for each adapter. The pool holds at most `poolMax`
connections. So a deployment with two instances can hold two times `poolMax`
connections. Keep the total below the connection limit of the server.

`statementTimeout` sets three limits:

- the `statement_timeout` of PostgreSQL for each statement;
- the longest time of one connect to the server;
- the longest time of one call. The adapter adds 1 second to `statementTimeout`, and
  then it stops the call itself.

A statement that the server stops at the timeout fails with `timeout`. An abort of the
run fails the call with `cancelled`. After an abort or a timeout, the adapter asks the
server to cancel the statement. It sends that request on a second connection outside
the pool. The pool then closes the connection of the call, so no other call gets it.

## The open

The instance opens the adapter at startup and after each change of the secret. The
open makes the pool and tries one connection.

- If the server rejects the password, the open fails with `source_unavailable`, reason
  `credential_rejected`. The adapter is then unavailable until the secret changes.
- If the server refuses a different setting, the open fails with
  `source_unavailable`, reason `open_failed`.
- If the server is not reachable, the open does not fail. Each call then fails with
  `source_unavailable` until the server comes back.
- With `migrations`, the open reads `schema_migrations`. If the database lacks a
  migration, the open fails with `conflict`, reason `pending_migrations`. If the
  server was not reachable at the open, the first call does this check.

The instance waits at most 5 seconds for the open at startup. Then it starts without
the adapter, and it prints a warning line. The adapter is unavailable until the open
ends. A host that gives no answer holds the open until the connect timeout, which is
`statementTimeout`.

## Errors

| Problem | Error |
| --- | --- |
| An input that the `input` schema refuses | `invalid_input` |
| An operation that the adapter does not list | `internal` |
| The server rejects the password (SQLSTATE `28P01` or `28000`) | `source_unavailable`, reason `credential_rejected` |
| The server is not reachable, shuts down or has too many connections | `source_unavailable`, reason `unreachable` |
| No connection before the connect timeout | `timeout`, reason `connect_timeout` |
| The statement stops at `statementTimeout` | `timeout` |
| A constraint violation (SQLSTATE class `23`) | `conflict` |
| An abort of the run | `cancelled` |
| A result that fails `output` | `internal` |
| Each other database error, for example a write in a `read` operation | `internal` |

An error holds the operation name and the SQLSTATE. It holds no input value and no
password.

## Limits

- The adapter has no proxy setting. It cannot reach a database through the HTTP proxy
  of Tailscale in userspace mode. [Reach the office through Tailscale](./tailscale.md)
  states the modes.
- The adapter runs one statement in each call. A transaction over two operations is
  not possible.
- The adapter does not retry a call itself.

## Related pages

- [Secrets and connections](../concepts/secrets-and-connections.md) states how to
  store the password.
- [Restricted contexts](../concepts/restricted-contexts.md) states how to keep the
  data of a context on your own models.
- [Write an adapter](./write-an-adapter.md) states how to write an adapter for a
  different system.
