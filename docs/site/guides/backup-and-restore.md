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

`zelkova keys reset` starts Zelkova again on the same database with a new master key.
The plain records stay. Each value that a lost data key encrypts stays unreadable.

### Start again with a new master key

Before you stop the last instance, read what you need from it. A running instance
still holds the data keys.

1. Stop each instance. The command does not run while an instance sends heartbeats.
2. Make a new master key, for example a new CryptoKey in Cloud KMS. Set the master
   key settings to the new key, as for an instance.
3. List the lost data keys. This run changes nothing:

   ```sh
   npx zelkova keys reset
   ```

4. Read the reason of each lost data key. If a key version can come back, restore it,
   and stop here. A disabled version and a version that waits for its destruction can
   come back.
5. Make the change:

   ```sh
   npx zelkova keys reset --confirm-data-loss
   ```

6. Start the instances with the new master key.
7. Run `zelkova accounts reset-factors` for each person with a TOTP factor.
8. Enter each lost value again, for example the input of each schedule. The
   Schedules page of the console marks each schedule with a lost input. Select
   **Edit** in the row menu of the schedule. Enter the input again, and click **Save**. A schedule that the code of
   the application makes gets its input again at the start.
9. Make a new backup. No instance starts on a backup from before the command.

### What the command changes

The command changes these things:

- It cancels each unfinished run whose input a lost data key encrypts. The reason of
  the cancel is `keys-reset`. The caller can start the run again.
- It marks each chat message that waits for its adapter and that a lost data key
  encrypts as delivered.
- It marks each lost data key. Then the new master key wraps a new data key.
- It gives the internal keys new values. So each person signs in again.
- It writes one `keys.reset` entry to the admin log. The entry holds no key material.

### The lost values after the command

A list does not fail because of one lost value. A view shows the plain fields of the
record, and the field `lost` names each value that it cannot show:

| View | `lost` | The view shows |
| --- | --- | --- |
| A run of `GET /v1/runs` and `GET /v1/runs/{id}` | `["result"]` | No `result` |
| The same run | `["error.message"]` | The error code and the step, with an empty message |
| A schedule of `GET /v1/admin/schedules` | `["input"]` | `"input": null` |
| A waiting run of `GET /v1/runs?waiting=mine` and `GET /v1/runs/{id}` | `["wait.question"]` | The wait, with an empty question |
| A step of `GET /v1/runs/{id}/steps` | `["result"]`, on the step | No `result` |

In place of a lost result, a lost error message or a lost question, the console states
that nobody can read the value. A person can still answer a wait with a lost question.

A change of a schedule with a lost input needs a new `input`. Without one,
`PATCH /v1/admin/schedules/{id}` fails with `invalid_input`, and the `details` hold
`field: "input"` and `reason: "data_key_lost"`. So the **Pause** action of the console
fails for such a schedule too. Until you change it, each firing fails with
`non_retryable`.

A chat conversation with lost messages starts again at the next message. A proposal
with a lost input is not open any more. The person
asks again. A chat message about a run states a lost question, a lost result or a lost
error message. For a lost question, the message still has the answer form.

Each other read of a lost value fails with the code `non_retryable`. The `details` of
the error hold `reason: "data_key_lost"`. For example, a read of the input of an old run fails.
The Logs page shows each old entry without its data.

### When the command stops

The command changes nothing in these cases:

| Case | What to do |
| --- | --- |
| An instance still runs | Stop it. After a crash, wait for `runtime.instanceTimeout`. |
| The key service does not answer | Run the command again later. |
| The new master key unwraps each data key | Nothing is lost. Start the instances. |
| A different master key still unwraps a data key | Use [`zelkova keys rewrap`](./master-key.md#change-the-master-key). |
| A migration is pending | Run `npx zelkova migrate`. It stops at the upgrade hooks, but it applies the migrations first. Run it again after the reset. |

## Next steps

- [The master key](./master-key.md) states the providers and the rotation of the key.
- [Deploy an instance](./deploy.md) states the startup and the recovery of the runs.
