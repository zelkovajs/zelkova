# @zelkovajs/adapter-postgres

The PostgreSQL database adapter of Zelkova, a framework for AI agent workflows. The
adapter connects a data context to a PostgreSQL database. It runs only the named SQL
statements in its `operations`, so a workflow or a model cannot send SQL of its own.
It uses the `pg` driver.

> Zelkova is before version 1.0. The API can change in each minor version until 1.0.

## Install

    npm install @zelkovajs/adapter-postgres @zelkovajs/adapter-kit

The package needs `@zelkovajs/adapter-kit` as a peer dependency. Install the version
of `@zelkovajs/core` in the project.

## Example

Register `PostgresAdapter.configure(config)` in the `adapters` of the application
module. Write each parameter of a statement as `:name`. The adapter always sends the
value as a bound parameter.

```ts
import { z } from 'zod';
import { PostgresAdapter } from '@zelkovajs/adapter-postgres';
import type { PostgresOperations } from '@zelkovajs/adapter-postgres';

const crmQueries = {
  customerByEmail: {
    sql: 'select id, name, email from customers where email = :email',
    input: z.object({ email: z.string() }),
    effect: 'read',
  },
} satisfies PostgresOperations;

const adapters = {
  'crm-db': PostgresAdapter.configure({
    host: 'db.example.internal',
    database: 'crm',
    user: 'zelkova_reader',
    credentials: 'crm-db',
    operations: crmQueries,
  }),
};
```

The stored secret `connection.crm-db` holds the password of `user`. A `read`
operation runs in a read-only transaction and returns the rows. A `write` operation
returns `{ rowCount, rows }`.

The guide "Read a PostgreSQL database" states each field, the timeouts and the errors:
<https://zelkovajs.com/guides/postgres>.

## License

Apache-2.0
