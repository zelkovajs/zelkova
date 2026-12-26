---
title: PostgreSQL adapter
sources:
  - packages/adapter-postgres/src/
  - packages/adapter-postgres/test/
  - packages/core/src/testing/database.ts  # the database conformance suite
---

# PostgreSQL adapter

```mermaid
flowchart TB
    client["Data client: listed adapter operation, checked input"]
    subgraph adapter["PostgreSQL adapter"]
        list{"Listed adapter operation?"}
        check["Input check"]
        tx["Own transaction: read-only for a read adapter operation"]
        bind["Statement with numbered parameters and bound values"]
        stop["Stop: abort signal or client deadline"]
        map["Error map to contract errors"]
    end
    pool["Connection pool"]
    pg[("PostgreSQL server")]

    client --> list
    list -->|"no: internal, no query"| map
    list -->|"yes"| check --> tx --> bind --> pool --> pg
    stop -->|"cancel request, close the connection"| pool
    pg -->|"driver errors"| map
```

## Abstract

The PostgreSQL adapter is a [database adapter](../../../terms/adapter/database-adapter/README.md) that runs named, reviewed SQL statements on a PostgreSQL server. Each [adapter operation](../../../terms/adapter-operation/README.md) has one statement, an input schema and an effect. The [adapter](../../../terms/adapter/README.md) runs no other SQL, so a [workflow](../../../terms/workflow/README.md) or a model cannot send a query of its own.

## Introduction

A [data context](../../../terms/data-context/README.md) needs rows from the database of the organization, but nobody may send arbitrary SQL to that database. So a developer writes each statement once, in the configuration of the adapter, and a reviewer reads it there. The adapter then refuses each adapter operation that the configuration does not list.

The adapter also turns each failure of the database into a contract error. The [step](../../../terms/step/README.md) of a [run](../../../terms/run/README.md) can then retry a transient failure and stop on a permanent one.

## Related Work

- [Tools and data contexts](../README.md) — the parent paper: the data clients that call this adapter.
- [Access management](../../access-management/README.md) — opens the adapter with its stored credential, and holds the instance.
- [System store](../../system-store/README.md) — the store keeps the password of the database user as a stored secret.
- [Core contracts](../../core-contracts/README.md) — the error codes that the adapter returns.

## Description

### The configuration

The configuration names the server, the database, the user, the TLS settings, the credential name, the pool size, the statement timeout and the adapter operations. The pool size has the default 5, and the statement timeout has the default 30 seconds. The password is not in the configuration. Access management reads it from the stored secret "connection." plus the credential name, and gives it to the adapter when it opens the adapter.

### Migrations of the database

The configuration can also hold `migrations`: an ID and a list of SQL statements for each one (#800). `zelkova migrate` applies them with a separate migration URL, as the [system store](../../system-store/README.md) paper states. The open reads `schema_migrations` with the role of the adapter. If the database lacks a migration, the open fails with `conflict` and the reason `pending_migrations`, so the adapter is unavailable. If the server is not reachable at the open, the first call does the check. Each call then does the check again until it finds each migration. Until then, `pendingMigrations()` gives the missing IDs, and `/readyz` reports them (#837).

### The rights of the user

`grants` reads the rights of the connection user on each table and view, in one read-only transaction (#949). It asks PostgreSQL with functions such as `has_table_privilege`, so inherited roles count. It leaves out the system schemas and each schema that the user cannot use. The console shows this list apart from the operations. The operations limit what Zelkova runs, and the rights limit what the user can do.

### Startup: the statement compiler

The adapter compiles each statement when the [instance](../../../terms/instance/README.md) starts. A parameter has the form of a colon and a name. The compiler gives each name a number, and it gives two uses of one name the same number.

```
 select id, name from customers where email = :email or backup = :email
                                               │                  │
                                               ▼                  ▼
 select id, name from customers where email = $1    or backup = $1
```

The compiler skips string literals, quoted identifiers, dollar-quoted strings, comments and type casts. It refuses these statements, and the instance then does not start:

- a name that is not a key of the input schema;
- a numbered parameter in the source statement;
- a second statement after a semicolon;
- a literal or a comment with no end.

The adapter always sends the values separately from the statement. It never puts a value into the text of the SQL.

### A call

Each call follows the same steps.

```mermaid
sequenceDiagram
    participant C as Data client
    participant A as PostgreSQL adapter
    participant P as PostgreSQL server
    C->>A: adapter operation and input
    A->>A: refuse an unlisted adapter operation (internal)
    A->>A: check the input (invalid input)
    A->>A: refuse an aborted signal (cancelled)
    A->>P: begin (read only for a read adapter operation)
    A->>P: set the statement timeout of the transaction
    A->>P: the statement, with bound values
    A->>P: commit
    A-->>C: rows, or the row count and rows
```

A read adapter operation returns its rows. A write adapter operation returns the number of rows that it changed, and the rows that the statement returns. If the statement fails, the adapter rolls back the transaction.

### Stops

The adapter stops a call at once for two reasons:

- the abort signal of the call aborts, and the call fails as cancelled;
- the call runs one second past the statement timeout, and the call fails as a timeout.

After a stop, the adapter asks the server to cancel the statement through a second connection. Then it closes the connection of the call, so no other call gets a connection in an unknown state.

### The error map

| Failure | Contract error |
| --- | --- |
| The server rejects the password | source unavailable, with the reason "credential rejected" |
| The server is not reachable, shuts down or has no free connection | source unavailable |
| A connection or a statement passes its time limit | timeout |
| A constraint violation | conflict |
| Each other SQL error, for example a write in a read adapter operation | internal |

When the adapter opens, it tries one connection. A rejected credential or a refused database then fails the open, and access management marks the adapter unavailable. If the server is not reachable, the open succeeds, and each call fails as source unavailable until the server returns.

### The database conformance suite

The testing module has one conformance suite for each kind of adapter. Each database adapter runs the database suite in its own tests, on a fake or an emulator of its system. The suite checks these rules:

- the adapter lists each adapter operation with an input schema and an effect;
- a listed adapter operation runs, and an unlisted adapter operation fails as internal;
- an input that fails the schema fails as invalid input;
- an aborted signal stops a call, before the call and during a long call;
- each sample failure maps to its contract error;
- a rejected credential fails the open as source unavailable.

The PostgreSQL adapter runs the suite on an embedded PostgreSQL in the test process. The embedded database checks no password and runs each statement in the thread of the test. So the tests fake a rejected password, a server that is not reachable and a long statement at the boundary of the database driver.

## Conclusion

The PostgreSQL adapter runs only the statements that its configuration lists, always binds values and returns contract errors. Read [Tools and data contexts](../README.md) next for the checks that run before a call reaches the adapter.
