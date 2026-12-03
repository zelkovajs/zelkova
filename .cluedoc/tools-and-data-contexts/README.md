---
title: Tools and data contexts
sources:
  - packages/core/src/tools/
  - packages/core/src/data/
  - packages/adapter-postgres/src/
  - packages/core/src/testing/storage.ts  # the storage conformance suite
  - packages/core/src/testing/memory-storage.ts
  - packages/core/src/data/fs-storage.ts  # the file system adapter
  - packages/adapter-gdrive/src/  # the Google Drive adapter
  - packages/adapter-http/src/  # the HTTP API adapter
  - SPECS.md  # section "Tools, data contexts, and adapters"
---

# Tools and data contexts

```mermaid
flowchart TB
    wf["Workflow step"]
    subgraph tools["Tools"]
        call["Tool call: step check, input check, permission check, log entry"]
        unsafe["Unsafe-call record, for a repeatSafe: false tool"]
        scope["Call scope: tool, effect, caller"]
        handler["Class tool handler, or one operation"]
    end
    subgraph data["Data contexts"]
        proxy["Operation proxy: scope check, input check, effect check"]
        op["Operation body"]
        client["Data client"]
        fclient["File client: path checks, limits"]
    end
    access["Access management"]
    adapter["Database adapter"]
    storage["Storage adapter"]
    system[("Organization system")]

    wf -->|"call a tool by name"| call --> unsafe --> scope --> handler --> proxy
    proxy -->|"permission check"| access
    access -->|"the declared adapters only"| op
    op --> client -->|"listed operation, checked input"| adapter --> system
    op --> fclient -->|"checked path"| storage --> system
```

## Abstract

Tools and data contexts are the only road from a run to organization data. A workflow calls a tool by name. A tool calls one operation of a data context, or a class tool calls operations from its own code. Database adapters and storage adapters reach the systems. Each layer checks the call before it gives the call to the layer below.

## Introduction

A workflow must not send arbitrary queries to a database, and it must not hold a connection credential. So Zelkova puts three layers between workflow code and data. The tool registry lists each tool that the runtime can call. A data context turns adapters into domain operations, such as "the customer of an email address". An adapter reaches one system, and it runs only the operations that it lists.

The first milestone builds tools that only expose one operation each. The second milestone adds storage adapters, file contexts and `@Tool` classes with their own logic. Model tool calls and restricted contexts arrive in later milestones. The core holds the file system adapter. The Google Drive adapter and the HTTP API adapter are separate packages. The other shipped storage adapters arrive in separate issues.

## Related Work

- [Zelkova](../README.md) — the parent paper: the whole core.
- [PostgreSQL adapter](./postgresql-adapter/README.md) — the child paper: the database adapter that runs named SQL statements, and the database conformance suite.
- [HTTP API adapter](./http-api-adapter/README.md) — the child paper: the database adapter that sends named requests to a REST API.
- [File system adapter](./file-system-adapter/README.md) — the child paper: the storage adapter that keeps files below a mount.
- [Google Drive adapter](./google-drive-adapter/README.md) — the child paper: the storage adapter that keeps files in a Google shared drive or in My Drive.
- [Access management](../access-management/README.md) — checks the permissions of each tool and each operation, and holds the adapter instances.
- [Workflow runs](../workflow-runs/README.md) — gives each run its tool caller, and retries a step that fails with a transient error.
- [Logger](../logger/README.md) — records one tool call entry for each call.
- [Core contracts](../core-contracts/README.md) — defines the permissions, the error codes and the log entry.

## Description

### Startup

The application builds the three layers in order. Each layer checks all its entries and reports every problem before the instance starts.

| Layer | Checks |
| --- | --- |
| Adapters | each name is valid; each class carries the database or the storage adapter decorator |
| Contexts | names are unique; each data source names a registered adapter; each operation has an input schema; each file context route names a storage adapter, and its write adapter is the adapter of a route |
| Tools | names are unique and valid; each `fromOperation` names an existing operation; each class has `@Tool`, an effect and a `handle` method; each `@Context` names a registered context; a read tool declares `repeatSafe` only as true; each schema converts to JSON Schema |
| Placement | a data source outside a context constructor fails startup; a `@Context` outside a tool constructor fails startup |

Each adapter becomes a connection binding for access management. If its configuration names credentials, the binding reads the secret "connection." plus that name. Each permission that an operation or a tool declares goes to the startup check of the roles file.

### A tool call

A workflow calls a tool only inside a step, because a tool call is a side effect.

```
 tool call                                operation call
 ─────────                                ──────────────
 1. refuse a call outside a step          1. refuse a call outside a call scope
 2. find the tool, check the input        2. refuse a write operation in a read scope
 3. check the tool permissions            3. check the input
 4. record a repeatSafe: false call       4. access management checks the permissions
 5. open the call scope, run the handler  5. run the body with the declared adapters
    or the operation, check the output    6. check the output
    and the size
 6. write one tool call entry
```

The tool call entry records the tool, the effect, the caller, the duration and the outcome. It records a refused call too. The input goes into the encrypted part of the entry.

### Effects

A tool has an effect: read or action. A tool on a read operation is a read tool, and a tool on a write operation is an action tool. A class tool declares its effect. The call scope keeps the effect of the tool. If a read tool reaches a write operation, or a write operation of an adapter, the call fails as an internal error. The check runs before the operation, so the operation writes nothing.

### Class tools

The tools module makes one instance of each `@Tool` class at start. Each constructor parameter carries `@Context`, and it gets the proxy of that data context. The `handle` method receives the checked input and a tool context: the run, the starter, the signal and the idempotency key. If the class declares an output schema, the module checks the result against it.

### Tools that must never repeat

An action tool can declare `repeatSafe: false`. Before its handler runs, the tools module calls `RunHooks.markUnsafe`. The runtime then commits a row in `run_unsafe_calls`. A step that started such a tool does not retry. A second attempt of the step finds the row, and the run fails with "non_retryable". [Workflow runs](../workflow-runs/README.md) states the rule of the runtime.

### Data clients

A data client holds no adapter. Each call finds the current operation and its adapter set. A call from a method that is not an operation fails, and it touches no adapter. The client also refuses an adapter operation that the adapter does not list, and it checks the input against the schema of the adapter operation.

### File contexts

A file context is a data context class that the module makes. It has four operations: get and list are reads, and put and delete are writes. The context's read permission covers the reads, and its write permission covers the writes. Its routes map path prefixes to storage adapters.

```mermaid
flowchart LR
    path["Path"] --> check{"Path checks"}
    check -->|"fail"| invalid["invalid_input; no adapter call"]
    check -->|"pass"| route{"Longest matching prefix"}
    route -->|"no route"| missing["not_found"]
    route -->|"get or list"| any["Adapter of the route"]
    route -->|"put or delete, write adapter"| write["Write adapter"]
    route -->|"put or delete, other adapter"| readonly["invalid_input: the route is read-only"]
```

A path is relative, and "/" separates its parts. It has no empty, "." or ".." part, no control character, NFC form, and 1,024 bytes or fewer. A list page leaves out each file that routes to a different adapter. So a file is always read from the adapter that wrote it.

The file client of a storage adapter does the path checks too. So a data context class can also inject a storage adapter. The client converts a text body to bytes, refuses a body over the file limit, and gives a list the default page size or caps it at the largest. A read tool cannot put or delete through it.

Each storage adapter must pass the storage conformance suite of the testing module. The suite checks put then get, paged lists, delete, a missing file as no value, path handling, an aborted signal, error mapping and a rejected credential. An in-memory storage adapter in the testing module passes it, and the fake file context uses that adapter.

### The failure policy

Each operation has a failure policy: fail or partial.

```mermaid
flowchart LR
    call["Adapter call"] -->|"success"| value["Value"]
    call -->|"unavailable, timeout or rate limit"| policy{"Failure policy"}
    policy -->|"fail"| error["The operation fails; the step retries it"]
    policy -->|"partial"| empty["No value; the adapter goes in the unavailable list"]
    call -->|"other error"| error2["The operation fails"]
```

For a storage adapter, a failed get gives no file, and a failed list gives no items. A failed put or delete still fails the operation. A partial operation returns its value with two more fields: whether the result is incomplete, and which adapters were unavailable. If access management marked an adapter unavailable at startup, a partial operation still runs, and it treats each call to that adapter as a failed call.

## Conclusion

Workflow code reaches data only through a tool, a tool reaches data only through an operation, and an operation reaches a system only through a listed adapter operation. Read [Access management](../access-management/README.md) next for the permission check of each operation.
