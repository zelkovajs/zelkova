---
title: Database secret store
sources:
  - packages/core/src/store/database-secret-store.ts  # the adapter
  - packages/core/src/store/secrets.ts  # the put, the read and the delete of a secret
  - packages/core/src/store/legacy-secrets.ts  # the upgrade hook, export and purge
  - packages/core/src/store/secret-store.ts  # the choice of the store, and its default
  - docs/site/concepts/secrets-and-connections.md  # the page for users
---

# Database secret store

```mermaid
flowchart LR
    admin["Administrator"] -->|"name, value"| put["Put of a secret"]
    subgraph tx["One transaction"]
        enc["Encrypted value"]
        ref["Reference: the name"]
        note["Notification"]
        log["Admin log entry, with no value"]
    end
    put --> enc
    put --> ref
    put --> note
    put --> log
    enc --> table[("Table of the values")]
    note -->|"each other instance reads the name"| others["Other instances"]
    table -->|"read and decrypt"| mem["Values in memory"]
```

## Abstract

The database secret store is the default [secret store](../../../terms/adapter/secret-store/README.md). It keeps each secret value in the database of the deployment, encrypted with the [data keys](../../../terms/data-key/README.md). A small organization then needs no secret service outside Zelkova.

## Introduction

A secret store outside Zelkova, such as 1Password, gives a strong separation, but it is one more service to run and to pay for. Version 0.8 already kept each value encrypted in the database. This [adapter](../../../terms/adapter/README.md) brings that model back as a secret store. So the watch of the secrets, the health check and the console work the same with each store.

Only an [instance](../../../terms/instance/README.md) uses a secret store. The adapter needs the data keys, so the system store makes it after it unwraps them.

## Related Work

- [System store](../README.md) — the parent paper: the secret references, the watch of the secrets, the data keys and the upgrade from version 0.8.
- [1Password secret store](../1password-secret-store/README.md) — the other production store. It only reads.
- [Adapter kit](../../adapter-kit/README.md) — the contract of a secret store. The kit does not export this adapter.
- [Web server](../../web-server/README.md) — serves the endpoint that takes a value.

## Description

### The choice of the store

```
ZELKOVA_SECRET_STORE   instance             development command   test instance
--------------------   ------------------   -------------------   -------------
not set                database             env                   fake
database               database             database              (option)
env                    env, not production  env                   (option)
1password              1password            1password             (option)
```

An instance uses one store. Production refuses only the `env` store.

### A reference and a value

- The reference of a secret is its name. The adapter refuses each reference that does not have the form of a secret name. So a reference of the `env` store or of 1Password gets an error and no read.
- A put takes a value and refuses a reference. Each other store takes a reference and refuses a value.
- A put refuses the name of an internal key of version 0.8 with a conflict, and writes nothing.
- A row of the table of the values has a mark only if it is an internal key. A new user row has no mark, and a user row of an earlier version keeps its old mark. The read, the revision, the delete, the export and the purge skip only the internal rows.
- The put writes the value, the reference, the notification and the admin log entry in one transaction. Only the put writes. Each other adapter only reads.

### Read, revision and status

- A read gets the rows of all the names in one query, and decrypts each value. One failed value does not fail the others.
- A value of a lost data key gives a non-retryable error with the reason `data_key_lost`. The list of secrets shows this reason, and a use of the secret gives it too.
- The revision is a hash of the name and the time of the last change of each row. So each write and each delete changes it, also a write of an instance of version 0.8.
- The status is the result of the last query. The health check makes no query.

### Changes on other instances

```mermaid
sequenceDiagram
    participant A as Instance A
    participant DB as Database
    participant B as Instance B
    A->>DB: put the value, notify the name
    DB-->>B: notification
    B->>DB: read the name
    Note over B: a lost notification: the next check finds a new revision
```

### The keys

- A rewrap of the [master key](../../../terms/master-key/README.md) changes only the wrap of each data key. Each value stays readable, and no row changes.
- After a reset of the keys, each value of a lost data key stays in its row and is not readable. A new put replaces it.

### Export, purge and the upgrade

- The upgrade hook of each migrate gives each value of version 0.8 a reference, its own name. It reads no value.
- The export command writes each readable value to a new file. It skips each lost value and names it.
- The purge command refuses while this adapter uses a value. The force option deletes the values.

## Conclusion

The database secret store gives a deployment a complete secret store with no outside service. It uses the same data keys, the same watch and the same admin log as each other store. Read the [System store](../README.md) paper for the watch of the secrets and the data keys.
