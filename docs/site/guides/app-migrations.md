# Migrate an application database

An application can keep its own tables in a PostgreSQL database. `zelkova migrate`
applies the schema changes of these tables with each release, together with the
migrations of Zelkova. Each change then goes out with its release, and no person runs
SQL by hand.

## The targets

A set of migrations changes one database, the target:

| Target | Where the migrations are |
| --- | --- |
| The system store | `migrations` of the application module |
| The database of a PostgreSQL adapter | `migrations` in the configuration of that adapter |

Put the tables that the operations of an adapter read in the database of that
adapter. Use the system store only for a table that has no database of its own.

## Write a migration

A migration has an ID and a list of SQL statements:

| Field | What it holds |
| --- | --- |
| `id` | `<yyyymmddhhmm>_<module>_<what>`, for example `202701150900_crm_add-notes`. The time sorts the migrations in apply order |
| `sql` | The statements, in apply order. `zelkova migrate` runs them in one transaction |

Each ID must be unique over all targets of the application. This example holds the
migrations of the adapter `crm-db`:

<<< ../../../packages/adapter-postgres/test/adapter.test.ts#migrations

Give the list to `migrations` of `PostgresAdapter.configure`, next to `operations`.
[Read a PostgreSQL database](./postgres.md#the-configuration) lists the other fields.

For the system store, give the list to `migrations` of the application module:

<<< ../../../packages/cli/test/fixtures/migrations-app.ts#store-migrations

Do not change a migration after a database has it. `zelkova migrate` compares a
checksum of the statements, and it stops at a changed migration. Write a new migration
for each fix. A migration has no down step.

## The migration credential

The `user` of the adapter is the role of the running instance. Keep that role limited
to the access that the operations need. So `zelkova migrate` connects with a different
role, which can change the tables.

Set one variable for each adapter with migrations. The name is
`ZELKOVA_MIGRATE_URL__` and the adapter name in capital letters, with `_` in place of
`-`:

```sh
ZELKOVA_MIGRATE_URL__CRM_DB=postgres://crm_owner:<password>@db.internal:5432/crm
```

Give the variable only to the job that runs `zelkova migrate`. The running instance
does not read it. The command never prints the URL, also not in an error.

`zelkova migrate` creates the table `schema_migrations` in the database of the
adapter. It then gives `select` on that table to the `user` of the adapter.

## Apply the migrations

Run `zelkova migrate` before you start a new version, as
[Deploy an instance](./deploy.md#upgrade-to-a-new-version) states. The command applies
the migrations in this order:

1. The migrations of Zelkova and of the application for the system store.
2. The migrations of each adapter, in the order of the adapter names.

For each target, the command holds the lock `zelkova.migrate` in that database. It
applies each pending migration in its own transaction, and it records the migration in
`schema_migrations`. After a failure, the earlier migrations stay applied. The next
run continues from the failed migration.

`zelkova migrate --status` lists the applied and the pending migrations of each
target. It needs the variable of each adapter too.

## The start check

The instance compares each target with the migrations in its code:

- If the system store lacks a migration, the instance does not start.
- If the database of an adapter lacks a migration, the open of the adapter fails with
  `conflict`, reason `pending_migrations`. The adapter is unavailable, and `/readyz`
  answers `503` with `migrations: "pending"`.
- If the server of the adapter is not reachable at the open, the first call does the
  check. A missing migration then fails each call with `conflict`, reason
  `pending_migrations`, and `/readyz` answers `503` with `migrations: "pending"`.
  Each call does the check again. After a check finds each migration, `/readyz`
  answers `200` again.

The instance does not open the adapter again by itself. After `zelkova migrate`,
restart the instance. The instance accepts a migration in the database that the code
does not know. So an old instance runs on a newer schema.

## Move a database that has the tables already

An application that applied its SQL by hand can move to migrations once:

1. Write each change that the database has as a migration.
2. Run `zelkova migrate --baseline <id>` with the ID of the last of them.
3. Run `zelkova migrate` for the migrations after that ID.

`--baseline` records each pending application migration up to the ID as applied, in
the target that holds the ID. It runs no statement. It applies no other migration.

## Keep each migration safe for a rolling restart

During an upgrade, the old instances run on the new schema for a short time. Zelkova
does not check that the old code of your application can use the new schema. Follow
the rule "add first, remove in a later release":

- Add a table, a column with no `not null`, or an index in one release.
- Drop or rename a table or a column only in a later release, after no running code
  uses it.

## Apply the migrations in development

`zelkova dev` applies the migrations of the system store at its start. Before each
restart, it reads the new source and applies each new migration. A separate process
reads the new source, and that process ends after the read. If a migration fails
at the start, the command stops with the error. If a migration fails before a restart,
the command prints the error and starts the application. The application then stops at
the pending migration.

For the database of an adapter, `zelkova dev` reads the same variable as
`zelkova migrate`. If the environment has the variable, the command applies the
migrations of that adapter. Without the variable, the command prints its name and
changes nothing in that database. The adapter then stays unavailable until a command
applies its migrations.

## Limits

- A migration does not set a password. Set the password of a new role yourself, and
  put it in the secret store.

## Related pages

- [Read a PostgreSQL database](./postgres.md) states the configuration of the adapter.
- [Deploy an instance](./deploy.md) states the order of an upgrade.
