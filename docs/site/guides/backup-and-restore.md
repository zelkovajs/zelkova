# Backup and restore

The operator backs up two things and keeps them apart: the PostgreSQL database and the
master key. The image needs no backup, because the code builds it again. This guide
applies to [arrangement A](./arrangement-a.md) and [arrangement B](./arrangement-b.md).

## Back up the database

A backup is one consistent snapshot of the whole database. It holds the tables of
Zelkova and the schema `dbos`. The run records and the state of the workflow engine
must agree, so a restore never takes one part without the other.

Make a backup with `pg_dump`, or with the point-in-time recovery of the server:

```sh
pg_dump --format=custom --file=<backup file> "<URL of the database>"
```

- The backup holds the encrypted values and the data keys. The master key wraps each
  data key. The backup also holds plain records, such as the email address of each
  account. So protect the backup as you protect the database.
- Keep the backup apart from the database server and from the key store. Then one
  stolen place gives no readable data.
- A backup from before `zelkova secrets purge` still holds credentials.
  [Upgrade from version 0.8](./deploy.md#upgrade-from-version-0-8-the-secret-store)
  states this command.

## Keep the master key

- With `gcp-kms`, the key never leaves Cloud KMS, so no file holds it. The IAM policy
  of the key protects it. Cloud KMS keeps a destroyed key version for a period, and a
  person can restore it in that period.
- A restore needs each key version that wraps a data key of the backup. So do not
  disable or destroy a key version while a kept backup uses it.
- After `zelkova keys rewrap` to a new key, keep the old key until the last backup from
  before the rewrap expires.
- The `env` provider is for a trial only. There, keep `ZELKOVA_MASTER_KEY` in a
  password manager, apart from the backup of the database.

[The master key](./master-key.md) states the providers and `zelkova keys rewrap`.

## Restore a backup

Restore in this order:

1. Stop each instance. Two sets of instances on two copies of one database run the
   same runs twice.
2. Make a new, empty database, for example with `createdb`. Restore the backup into
   it:

   ```sh
   pg_restore --no-owner --dbname="<URL of the new database>" <backup file>
   ```

3. Set `ZELKOVA_DATABASE_URL` to the new database. Set the master key settings of the
   key that wraps its data keys.
4. Run `zelkova migrate` with the image that the instances run. The command applies
   each migration that the backup lacks. It also cancels each unfinished run of a
   workflow version that the code does not have.
5. List the unfinished runs:

   ```sh
   psql "<URL of the new database>" -c "select id, workflow, workflow_version, status, created_at from runs where status in ('queued', 'running', 'waiting') order by created_at"
   ```

6. Give that list and the time of the backup to the administrators of the
   organization.
7. Start the instances.

### A restore drill

Restore one backup into a separate database as a drill. Do steps 2 to 5 only. Do not
start an instance on the copy, because that instance runs the runs of the copy again.
Then delete the separate database.

## What resumes after a restore

Zelkova returns to the moment of the backup.

- The instances in the backup have no stop time. So the sweeper finds them lost after
  `runtime.instanceTimeout`, and it recovers their runs. An instance with the same ID
  recovers its own runs at its start.
- A run resumes from its saved steps. Each step that ran after the backup runs again.
- An action tool with `repeatSafe: false` that ran after the backup can run again. The
  backup has no record of that call, so the guard does not stop it. The list of step 5
  lets a person check each such action.
- A wait that a person answered after the backup is open again. The run waits again,
  and a person answers again.
- A session, an account, a role assignment, a grant or a log entry from after the
  backup is gone. Each person whose session is gone signs in again.
- Each schedule continues from the next due time in the backup. Each due time after
  the backup follows the rule for a missed due time. With `catch-up`, a firing that
  ran after the backup runs again.

[Missed and overlapping runs](./schedules.md#missed-and-overlapping-runs) states the
rule for a missed due time. [Write an action tool](./action-tools.md) states
`repeatSafe`.

## A lost master key

This part states what happens when nobody can use the master key any more. Three
causes are a destroyed key version after the period of Cloud KMS, a deleted key, and a
grant that the organization revoked.

- A running instance continues on the data keys in its memory until it stops.
- Each instance that starts stops at startup, because it cannot unwrap the data keys.
  A backup does not help, because the same master key wraps its data keys.
- No value that the data keys encrypt is readable again. This includes the run
  inputs, the results, the answers, the step results and the data of the log entries.
  It also includes the internal keys, so each session and each TOTP factor stops too.
- The plain records stay in the database: the accounts, the roles, the schedules and
  the record of each run.

This version has no command that starts Zelkova again on that database with a new
master key. So make a new database with `zelkova migrate` and
`zelkova accounts create-owner`. The old database keeps its plain records, and a
person can read them with SQL.

## Next steps

- [The master key](./master-key.md) states the providers and the rotation of the key.
- [Deploy an instance](./deploy.md) states the startup and the recovery of the runs.
