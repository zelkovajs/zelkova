---
title: System store
sources:
  - packages/core/src/store/
  - packages/key-gcp-kms/  # the gcp-kms key provider
  - packages/adapter-kit/src/secret-store.ts  # the secret store contract
  - packages/secrets-op/  # the 1password secret store adapter
  - packages/core/src/store/database-secret-store.ts  # the database secret store adapter
  - packages/cli/src/secrets.ts  # secrets export and purge
  - packages/core/src/keys-reset.ts  # the reset after a lost master key
  - packages/cli/src/keys.ts  # keys rewrap and keys reset
  - packages/core/src/app-migrations.ts  # the application migrations (#800)
  - SPECS.md  # section "System store"
---

# System store

```mermaid
flowchart TB
    modules["Each part of the core"]
    subgraph store["System store"]
        db["Database access and transactions"]
        mig["Schema migrations"]
        crypto["Encryption"]
        secrets["Secret values in memory"]
        ikeys["Internal keys"]
        keyring["Data keys in memory"]
        ret["Retention job"]
    end
    mk["Master key provider"]
    ssa["Secret store"]
    pg[("PostgreSQL")]

    modules --> db
    modules --> crypto
    modules --> secrets
    modules --> ikeys
    modules -->|"migrations, at migrate time"| mig
    secrets -->|"read references"| ssa
    ikeys --> crypto
    crypto --> keyring
    keyring -->|"unwrap at startup, rotate, health probe"| mk
    db --> pg
    mig --> pg
    modules -->|"retention targets"| ret
    ret --> pg
    secrets -->|"names and references"| pg
    ikeys --> pg
```

## Abstract

The system store keeps all the state of one Zelkova deployment in PostgreSQL. It applies the schema migrations of each part and encrypts sensitive values. It reads the secrets through a [secret store](../../terms/adapter/secret-store/README.md). The default adapter keeps each secret value encrypted in the database, and a store outside Zelkova can hold the values instead. A [master key](../../terms/master-key/README.md), which stays outside the database, protects each [data key](../../terms/data-key/README.md).

## Introduction

Zelkova keeps connection credentials, run inputs, run results and log data. A copy of the database or of a backup must not show these values. So the store encrypts each sensitive value with a data key. The master key wraps each data key, and the master key stays in a separate key store.

Each part of the core owns its own tables. The store does not know these tables. Each part gives the store a contribution: its migrations, its retention targets, its secret references and its upgrade hook.

## Related Work

- [Zelkova](../../README.md) — the parent paper: the whole core.
- [Core contracts](../core-contracts/README.md) — the error codes and the clock that the store uses.
- [Adapter kit](../adapter-kit/README.md) — the contract of a key provider, and the fake provider of the tests.
- [Database secret store](database-secret-store/README.md) — the child paper: the default secret store, which keeps each value encrypted in the database.
- [1Password secret store](1password-secret-store/README.md) — the child paper: the secret store that reads each value from 1Password.
- [Logger](../logger/README.md) — writes the administrative entries of each secret change, and uses the store encryption.
- [Identity](../identity/README.md) — keeps its sign-in secret as an internal key.
- [Workflow runs](../workflow-runs/README.md) — keeps the HMAC key of its idempotency keys as an internal key.
- [Access management](../access-management/README.md) — reads the connection credentials from the secret store.
- [Web server](../web-server/README.md) — serves the secret endpoints and the readiness check.
- [Scheduler](../scheduler/README.md) — encrypts the input of each schedule.
- [Chat session manager](../chat-session-manager/README.md) — encrypts the messages of each chat conversation.

## Description

### Schema migrations

Each migration has an ID that starts with a time stamp, so the IDs sort in apply order. A migration has no "down" step. A fix is a new migration.

A migration has one of two forms. A SQL migration holds a list of SQL statements, and its checksum is the SHA-256 of that list. A code migration holds an `up` function and a `version` string, and its checksum is the SHA-256 of the version. The compiled text of a function is never part of a checksum, because a different compiler or target changes that text.

```mermaid
sequenceDiagram
    participant Op as Operator
    participant M as Migrate command
    participant PG as PostgreSQL
    Op->>M: run migrate
    loop until the lock is free, one try each second
        M->>PG: try the migrate advisory lock (no wait)
    end
    M->>PG: compare the checksums of applied migrations
    loop each new migration
        M->>PG: apply it in its own transaction
    end
    M->>M: run the upgrade hook of each part
    M->>PG: release the lock
```

A second migrate command tries the lock once a second, between statements. So it keeps no transaction open while it waits. `CREATE INDEX CONCURRENTLY` in the upgrade hook of DBOS waits for each open transaction, so a wait inside a statement causes a deadlock. The command prints one line when it starts to wait.

If a migration fails, the earlier migrations stay applied. A second run continues from the failure. An [instance](../../terms/instance/README.md) never applies migrations itself. If the code has a migration that the database lacks, the instance refuses to start.

During a rolling restart, old instances run on the new schema. So a migration stays compatible with the previous release. The test `packages/core/test/store/migration-compat.test.ts` checks each migration of each part. It allows only a new table, an index, a dropped `not null` and a change of data. It also allows an added column with no constraint, or with `not null` and a default. A unique index goes only on a table of the same migration. The test refuses each code migration, because it cannot read the code. An allow-list in the test names each safe refused migration, with a reason.

#### Application migrations

An application can declare SQL migrations of its own tables (#800). The application module holds the migrations for the system store. The configuration of a [PostgreSQL adapter](../tools-and-data-contexts/postgresql-adapter/README.md) holds the migrations for the database of that adapter. `schema_migrations` records each one with the module `app`.

```mermaid
flowchart LR
    cmd["zelkova migrate"] -->|"Zelkova and app migrations, upgrade hooks"| store[("System store")]
    cmd -->|"ZELKOVA_MIGRATE_URL__ADAPTER, app migrations only"| crm[("Database of an adapter")]
    dev["zelkova dev, at its start and before each restart"] -->|"Zelkova and app migrations"| store
    dev -->|"only if ZELKOVA_MIGRATE_URL__ADAPTER is set"| crm
    inst["Instance"] -->|"startup check"| store
    inst -->|"open of the adapter reads schema_migrations"| crm
```

The command uses the same lock, checksums and transactions in each database. It connects to the database of an adapter with a separate migration URL, so the role of the instance stays limited. Then it gives that role `select` on `schema_migrations`. A pending migration there makes the adapter unavailable, and `/readyz` reports it. `--baseline` records the migrations up to an ID as applied, for a database that has the tables already. The compatibility test does not cover an application migration.

The dev command applies the application migrations too (#831), at its start and before each restart of the application. Before a restart, a child process reads the migrations of the new source, and then it ends. So the dev process keeps no module of the application (#847). For the database of an adapter, it reads the same migration URL. Without that URL, it prints the name of the variable and skips that database. A failed migration at the start stops the command. After a failed migration before a restart, it prints the error and starts the application, which stops at the pending migration.

The store also holds a session lock for a long time, on one connection of the pool. A check on that connection tells if the lock still exists. If the database ends such a connection, the process does not crash. The next query on the connection reports the failure.

### Startup of the store

The store opens in four steps.

1. It refuses the test master key provider in production. This check runs before the store opens a connection.
2. It waits up to 30 seconds for PostgreSQL.
3. It refuses to start if the database lacks a migration of the code.
4. It unwraps each data key into memory, but it skips each lost data key. If no data key exists, it creates the first one.

### Encryption

The store encrypts each value with AES-256-GCM and the current data key. The blob binds the value to its row: the table, the column and the row ID. So a blob that someone copies to a different row or column fails to decrypt.

```
 ┌─────────┬──────────────┬────────────┬───────┬────────────┬─────────┐
 │ version │ key ID length│ key ID     │ nonce │ ciphertext │ GCM tag │
 └─────────┴──────────────┴────────────┴───────┴────────────┴─────────┘
             additional data: table | column | row ID
```

Each data key records the master key that wraps it. If an instance has a different master key, the store stops with a clear error.

### Key providers

The key provider wraps and unwraps each data key with the master key. The environment selects the provider, not the application module. So the commands that open the store without the application module use the same provider as an instance.

```mermaid
flowchart LR
    env["ZELKOVA_MASTER_KEY_PROVIDER"] --> choice{"provider"}
    choice -->|"env (default)"| builtin["env provider in the core"]
    choice -->|"gcp-kms"| resolve["resolve the package from the project root"]
    choice -->|"other value"| unknown["stop: not known"]
    resolve -->|"package found"| create["create the provider, no connection"]
    resolve -->|"no package"| missing["stop: install the package"]
    create --> kms["Google Cloud KMS, at the first unwrap"]
```

- The `env` provider reads the master key from an environment value. It is for development, tests and trials only.
- The `gcp-kms` provider is in its own package. The core does not depend on that package, so the core resolves it from the project root.
- The package gets the key reference and the name of its variable. It checks the reference, and it connects to nothing.
- The new key of the master key change uses the same loader, with the variables of the new key.
- A test gives a fake provider directly. Then the core loads no package.
- The [adapter kit](../adapter-kit/README.md) holds the contract of a key provider and the fake provider.

The `gcp-kms` provider calls the REST API of Cloud KMS. It gets a token from the Application Default Credentials of Google Cloud. Each call tries up to 4 times, and all the attempts of one call end within 30 seconds. A network failure, a timeout, a checksum mismatch and a busy service are retryable. A refused permission stops the call at once, and the message names the role that the credentials need.

A new key version in KMS does not change the key reference, so the instance still starts. A data key stays on its key version until the next master key change.

The store holds one set of rules for the database address and the master key settings. Startup step 1 and the check command both use these rules. So the check passes only if step 1 accepts the variables in the environment. The database address must hold a user name, a host name and a database name, as DBOS requires. So the check also refuses an address that DBOS would refuse later at startup.

### Data key rotation

Each instance makes a new data key when the active key is older than `store.dataKeyRotation`, 30 days by default. Old keys stay for reads, because each blob names its data key.

```mermaid
flowchart TB
    enc["encrypt"] --> use["encrypt with the active key in memory"]
    enc --> due{"a minute since the last check, and no check runs?"}
    due -->|"yes: start a check in the background"| read["read the active key ID"]
    read -->|"new ID"| load["unwrap the new key, write with it"]
    read --> old{"active key older than the setting?"}
    old -->|"yes"| rot["wrap a new key, retire the old key, insert the new key, write keys.rotate"]
    rot -->|"no row retired"| adopt["a different instance won: load its key"]
    rot -->|"key service fails"| warn["warn line, try again after a minute"]
```

- An encryption never waits for the check. A caller can encrypt inside a transaction, and the check needs a second connection. On PGlite, with one connection, a wait would never end.
- So the encryption that starts a rotation uses the old key. The encryptions after the check use the new key.
- If the active key is due at startup, the first encryption starts a check. Otherwise the first check comes a minute after startup.
- The rotation wraps the new key before its transaction, so a slow key service holds no row lock.
- The update retires the old row only while it is active and this master key wraps it. So two instances make one key, and an instance with an old master key after a rewrap makes none.
- The `keys.rotate` admin entry commits with the new key. It holds the two key IDs and the master key provider and reference. The actor is `MIGRATE_ACTOR`.
- Without an attached logger, the rotation waits.
- A blob of a key that is not in memory makes the keyring load and unwrap that key. If the key service fails, the read fails with `source_unavailable` and `details.source = 'key-service'`, so the [step](../../terms/step/README.md) retries.
- Any failure of a check writes a `warn` line. The instance encrypts with the key that it has and tries again after a minute.
- The store of `zelkova migrate` starts no check, and `close()` stops the checks.

### Encrypted and plain columns

The store encrypts only the columns with a name that ends in `_enc`. Each part of the core calls the store encryption for these columns. The workflow engine also saves each step result and step error message as ciphertext.

| Part | Encrypted columns | Examples of plain columns |
| --- | --- | --- |
| Internal keys | `internal_keys.key_enc` | the name |
| Secret references | none | the name, the kind, the reference, the [account](../../terms/account/README.md) of the last change |
| Runtime | `runs.input_enc`, `runs.result_enc`, `runs.error_message_enc`, and the question and the answers of `run_waits` | `runs.workflow`, `runs.status`, `runs.caller_account_id`, the error code, the timestamps |
| Logger | `logs.data_enc` | the kind, the name, the [run](../../terms/run/README.md), the account, the outcome, `meta`, `usage` |
| Scheduler | `schedules.input_enc` | the name, the [workflow](../../terms/workflow/README.md), the cron rule, the account of the runs |
| Chat session manager | `chat_sessions.input_enc`, `chat_sessions.messages_enc`, `chat_outbox.item_enc` | the thread, the account, the state |
| Identity, LLM provider | none | the names and emails of the accounts, the model use and its cost |

The other columns stay plain, because queries, access checks, the queue and the retention job read them. So a copy of the database shows who did what and when, but not the content.

The encryption has these limits:

- An instance holds the data keys in memory, and it decrypts each value that it uses.
- An API response, a call to a model and a call to a data source carry plain data.
- The `env` provider keeps the master key in the environment of each instance. A person with the database and that environment can read all the data.
- A master key change does not encrypt the rows again. So an old backup and the old master key still give the data.
- A key service checks the permission of each unwrap. But a running instance keeps its data keys, so a removal of the permission takes effect at the next start.

### Master key change

The command `zelkova keys rewrap` changes the master key. It unwraps each data key with the old master key, and it wraps the same data key with the new one. Each blob names its data key, and the data key does not change. So no encrypted row changes, and the command takes seconds for any size of data.

```
 data_keys row          before                          after
 wrapped_key            data key, wrapped by old key    the same data key, wrapped by new key
 master key columns     old provider and fingerprint    new provider and fingerprint
 each _enc column       not changed                     not changed
```

The command does all the data keys in one transaction, and it locks the table against writes first. It unwraps each new wrap again to check it before it writes. If a step fails, the transaction rolls back, and each data key stays as it was. A data key that the new master key wraps already stays as it is, so a second run changes nothing.

The command writes one `keys.rewrap` admin entry in the same transaction. The entry commits with the new wraps, or it rolls back with them. A run that rewraps no data key writes no entry, because it changes nothing.

| `meta` field | Value |
| --- | --- |
| `action` | `keys.rewrap` |
| `dataKeys` | the count of data keys that the run rewrapped |
| `alreadyRewrapped` | the count of data keys that the new master key wrapped before the run |
| `oldMasterKeyProvider`, `oldMasterKeyRef` | the provider and the key reference of the old master key |
| `newMasterKeyProvider`, `newMasterKeyRef` | the provider and the key reference of the new master key |

The entry holds no key material. For the `env` provider, the key reference is a short SHA-256 fingerprint, not the key. No account runs the command, so the actor is `MIGRATE_ACTOR`. The command starts a logger with no encryption, as `zelkova migrate` does, because the entry has no `data`.

### A lost master key

After the loss of a master key, nobody can unwrap its data keys, and no instance starts. The command `zelkova keys reset` lets the instances start again on the same database with a new master key. The plain records stay. Each value that a lost data key encrypts stays in its row, but nobody can read it again.

```mermaid
flowchart TD
  A[Checks: no running instance, no pending migration] --> B[New master key wraps and unwraps a test key]
  B --> C{Unwrap each data key}
  C -->|key service does not answer| X[Stop: change nothing]
  C -->|other master key still works| Y[Stop: use keys rewrap]
  C -->|no data key lost| Z[Stop: nothing to do]
  C -->|some data keys lost| D{--confirm-data-loss?}
  D -->|no| L[List the lost data keys, change nothing]
  D -->|yes| E[Cancel each unfinished run with a lost input]
  E --> F[Mark each lost chat outbox item as delivered]
  F --> G[One transaction: mark lost data keys, new active data key, new internal keys, keys.reset entry]
```

The command sorts each data key into one of three groups:

- **kept**: its master key unwraps it. The data key stays as it is.
- **lost**: its key service refuses the unwrap for good, or a different `env` key wraps it. The command sets the lost time on the row.
- **unsure**: the key service does not answer. Then the command changes nothing, because a second try can work.

A read of a value with a lost data key fails with a clear error. The code is `non_retryable`, so a step does not retry it, and the reason is `data_key_lost`. The log query shows the entry without its data. A rewrap skips each lost data key.

A view does not fail because of one lost value (#683). The store gives one shared read for this: it returns a lost mark in place of the error. Each view that uses it shows the plain fields of the record, and names each lost field in the field `lost`:

| View | Lost field | In its place |
| --- | --- | --- |
| The view of a run | the result | no result |
| The view of a run | the error message | an empty message |
| The view of a schedule | the input | no input |
| A chat session | the messages or the proposal | the session ends |
| The view of a waiting run | the question of its open wait | an empty question (#710) |
| A step of a run | the result | no result (#710) |
| The chat outbox item of a run | the question, the result or the error message | a text that states the loss (#732) |

Each other read of a lost value still fails with the error, for example the input of a run.

The new internal keys end each session, so each person signs in again. Each TOTP factor stops too. The transaction checks that the data keys did not change after the checks, so a second process cannot mix with the change.

### Secrets

The store keeps the name, the kind and the reference of each secret. A secret has one of three kinds: connection, model and adapter. A secret store holds each value. The store reads the values through the [adapter](../../terms/adapter/README.md), and it keeps them in memory.

```mermaid
flowchart LR
    admin["Administrator"] -->|"name, kind, reference"| refs[("Secret references")]
    refs --> reader["Serial reader"]
    reader -->|"read references"| ext["Secret store"]
    ext -->|"values"| mem["Values in memory, with a digest"]
    mem -->|"value"| part["Part that uses the secret"]
    mem -->|"changed names"| listeners["Change listeners"]
```

- An environment variable selects the secret store of an instance. An instance uses one adapter. Without the variable, an instance uses the `database` adapter, also in production. The development command keeps the `env` adapter, and a test instance keeps a fake adapter.
- The `database` adapter keeps each value encrypted in the database. An administrator writes each value through Zelkova. The [Database secret store](database-secret-store/README.md) paper states it.
- The `env` adapter reads environment variables, and it is for development and tests only. An instance refuses it in production.
- The `1password` adapter comes from a separate package. The instance loads that package from the project. The [1Password secret store](1password-secret-store/README.md) paper states it.
- Before each read, the store checks the form of each reference with the adapter. The adapter does not read a reference that it refuses, such as a reference of a different store.
- A part reads a value from memory. So a read makes no call to the secret store.
- If a secret has a reference but no value, the read fails with `source_unavailable`. The error gives the reason of the last read, such as a lost data key. If a secret has no reference, the read fails with `not_found`.
- A delete of a secret also deletes its value from the database, with each adapter.
- The store reads all the references in one batch, and only one read runs at a time.
- A change of the value or a first value calls each change listener. The store compares a SHA-256 digest, so an unchanged value calls no listener.

The store reads the references again at four events:

| Event | What the store reads |
| --- | --- |
| Start of the instance | each reference |
| An administrator sets a reference | that reference, once on each instance. The instance of the change reads it at once. Each other instance reads it after a database notification |
| An administrator asks for a reload | each reference, on each instance, through a database notification |
| The periodic check finds a new revision of the secret store | each reference |
| The listener of the notifications connects again | each reference |

- The periodic check runs every 15 minutes by default, and never more often than every 5 minutes. Each check is a billed call to some secret stores.
- If a read fails as a whole, the old values stay in use. The store forgets the last revision, so the next check reads again.
- If one reference fails, only that secret keeps its old value. The list of secrets shows the code and the time of the last read of each secret.
- Each change writes an admin log entry with the name, the kind and the reference. No entry holds a value.
- The list of secrets also shows the ID and the status of the secret store.

### Internal keys

Zelkova makes two keys for its own use: the sign-in secret of identity and the HMAC key of the idempotency keys. These keys are not credentials, so the secret store does not hold them. The store keeps each one encrypted in its own table. The migration of each part creates its key once, and no API lists, changes or deletes an internal key.

### The upgrade from version 0.8

Version 0.8 kept each secret value encrypted in the database. The `database` adapter reads these values as they are. So the default upgrade copies no value. The upgrade hook of each migrate gives each old value a reference, its own name, and sends a notification for each new reference. The hook also moves the internal keys.

For a store outside Zelkova, the operator copies each value, because Zelkova only reads that store. The same steps move the values of the `database` adapter to a different store later.

```mermaid
sequenceDiagram
    participant O as Operator
    participant E as Export command
    participant M as Migration
    participant P as Purge command
    O->>E: export the old values to a new file
    E-->>O: file with mode 0600, one admin log entry
    O->>O: copy each value to the secret store
    O->>M: migrate
    M->>M: copy the internal keys with their values
    O->>O: set each reference
    O->>P: purge
    P->>P: delete the old credentials, one admin log entry
```

- The export command refuses a file that exists. It skips each value of a lost data key, and names it. It writes the names to the admin log, and never the values.
- The purge command refuses while a credential has no reference, or while the `database` adapter uses the value. The force option skips these checks. The command also refuses before the migration.
- The purge command deletes the rows and writes its admin log entry in one transaction.
- The table of the values stays, because the `database` adapter uses it.

### Health

The health check reports four facts:

- the database answers;
- the key service answers;
- the listener of the secret notifications has its connection;
- the state of the secret store.

The state of the secret store does not change the result of the check. The store probes the key service with `check()` at most once in 60 seconds, because each probe is a billed call.

After 60 seconds, a health check starts the next probe and gives the last result at once. So after the first probe, a slow key service does not slow `/readyz`. The first health check waits for the first probe. A provider without `check`, such as `env`, is always `ok`. A key service outage gives `masterKey: 'unavailable'`, but `ok` stays true. So `/readyz` answers `200`, and a load balancer keeps the instance.

### Credential swap

The store also gives a credential swap. A swap holds one instance that a secret opens, for example a [model adapter](../../terms/adapter/model-adapter/README.md). When the secret changes, the swap opens a fresh instance with the new value. Later calls get the fresh instance. Each running call finishes on the old instance. The old instance closes after its last call, or after a drain timeout.

If the new value does not read, or the fresh instance does not open, the old instance stays in use. Access management can use the same swap for the data adapters.

With `firstOpenWaitMs`, the swap waits only that long for its first open. It then returns with no instance, and the open continues. The close of a swap does not wait for an open that runs. That open closes its instance when it ends.

With `openRetryDelayMs`, the swap tries a failed open again after the wait that the function gives. The function gets the number of failed opens in a row. A `replace` cancels the wait and starts a new count. `close` stops the retries. A failed read of the secret gets no retry. The LLM provider sets this option, and access management does not.

### Retention

The retention job deletes expired rows. Each part names its tables with expired rows as retention targets in its contribution. Each row of a target has a `purge_after` time.

```mermaid
sequenceDiagram
    participant J as Retention job
    participant PG as PostgreSQL
    participant H as Before-delete hook
    J->>PG: try the retention lock (no wait)
    loop each target, each batch
        J->>PG: read the IDs of up to 1,000 expired rows
        J->>H: give the IDs of the batch
        J->>PG: delete the batch (it commits at once)
    end
    J->>PG: release the lock
```

- Each instance starts the job after the runtime. The job runs once in each interval, 10 minutes by default.
- Only the instance that gets the lock runs the job. The other instances skip that interval.
- One run stops after 5 minutes by default. The remaining rows wait for the next run.
- The job gives the hook the IDs, the database and the time of the batch. A contribution is a constant, so the hook gets the database from the job.
- If a before-delete hook fails, the job keeps that batch. The next run tries it again.
- An interrupted run keeps its committed batches. The next run continues.
- A child row with `on delete cascade` goes with its parent row.
- The job reads the ID of a row from one column. A table with a key of more than one column gives a computed key column for the job.

The settings are `store.retention.interval`, `store.retention.batchSize` and `store.retention.maxRuntime`. Now the [logger](../logger/README.md) gives two retention targets, [identity](../identity/README.md) gives three, and the [runtime](../workflow-runs/README.md) gives the `runs` target. The [LLM provider](../llm-provider/README.md) gives two targets for its usage records.

## Conclusion

The system store gives each part of the core one database, one encryption and one view of the secrets. Each part brings its own tables through a contribution. Read [Logger](../logger/README.md) next, because the logger is the first part that builds on the store.
