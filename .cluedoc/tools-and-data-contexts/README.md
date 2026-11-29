---
title: Tools and data contexts
sources:
  - packages/core/src/tools/
  - packages/core/src/data/
  - packages/adapter-postgres/src/
  - SPECS.md  # section "Tools, data contexts, and adapters"
---

# Tools and data contexts

```mermaid
flowchart TB
    wf["Workflow step"]
    subgraph tools["Tools"]
        call["Tool call: step check, input check, permission check, log entry"]
        scope["Call scope: tool, effect, caller"]
    end
    subgraph data["Data contexts"]
        proxy["Operation proxy: scope check, input check, effect check"]
        op["Operation body"]
        client["Data client"]
    end
    access["Access management"]
    adapter["Database adapter"]
    system[("Organization system")]

    wf -->|"call a tool by name"| call --> scope --> proxy
    proxy -->|"permission check"| access
    access -->|"the declared adapters only"| op
    op --> client -->|"listed operation, checked input"| adapter --> system
```

## Abstract

Tools and data contexts are the only road from a run to organization data. A workflow calls a tool by name. The tool calls one operation of a data context, and the operation reaches its systems through database adapters. Each layer checks the call before it gives the call to the layer below.

## Introduction

A workflow must not send arbitrary queries to a database, and it must not hold a connection credential. So Zelkova puts three layers between workflow code and data. The tool registry lists each tool that the runtime can call. A data context turns adapters into domain operations, such as "the customer of an email address". An adapter reaches one system, and it runs only the operations that it lists.

The first milestone builds tools that only expose one operation each. Class tools with their own logic, file contexts, storage adapters, model tool calls and restricted contexts arrive in later milestones.

## Related Work

- [Zelkova](../README.md) — the parent paper: the whole core.
- [PostgreSQL adapter](./postgresql-adapter/README.md) — the child paper: the database adapter that runs named SQL statements, and the database conformance suite.
- [Access management](../access-management/README.md) — checks the permissions of each tool and each operation, and holds the adapter instances.
- [Workflow runs](../workflow-runs/README.md) — gives each run its tool caller, and retries a step that fails with a transient error.
- [Logger](../logger/README.md) — records one tool call entry for each call.
- [Core contracts](../core-contracts/README.md) — defines the permissions, the error codes and the log entry.

## Description

### Startup

The application builds the three layers in order. Each layer checks all its entries and reports every problem before the instance starts.

| Layer | Checks |
| --- | --- |
| Adapters | each name is valid; each class carries the database adapter decorator |
| Contexts | names are unique; each data source names a registered database adapter; each operation has an input schema |
| Tools | names are unique and valid; each tool names an existing operation; each schema converts to JSON Schema |
| Placement | a data source outside a context constructor fails startup |

Each adapter becomes a connection binding for access management. If its configuration names credentials, the binding reads the secret "connection." plus that name. Each permission that an operation or a tool declares goes to the startup check of the roles file.

### A tool call

A workflow calls a tool only inside a step, because a tool call is a side effect.

```
 tool call                                operation call
 ─────────                                ──────────────
 1. refuse a call outside a step          1. refuse a call outside a call scope
 2. find the tool, check the input        2. refuse a write operation in a read scope
 3. check the tool permissions            3. check the input
 4. open the call scope of the tool       4. access management checks the permissions
 5. call the operation, check the size    5. run the body with the declared adapters
 6. write one tool call entry             6. check the output
```

The tool call entry records the tool, the effect, the caller, the duration and the outcome. It records a refused call too. The input goes into the encrypted part of the entry.

### Effects

A tool has an effect: read or action. A tool on a read operation is a read tool, and a tool on a write operation is an action tool. The call scope keeps the effect of the tool. If a read tool reaches a write operation, or a write operation of an adapter, the call fails as an internal error.

### Data clients

A data client holds no adapter. Each call finds the current operation and its adapter set. A call from a method that is not an operation fails, and it touches no adapter. The client also refuses an adapter operation that the adapter does not list, and it checks the input against the schema of the adapter operation.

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

A partial operation returns its value with two more fields: whether the result is incomplete, and which adapters were unavailable. If access management marked an adapter unavailable at startup, a partial operation still runs, and it treats each call to that adapter as a failed call.

## Conclusion

Workflow code reaches data only through a tool, a tool reaches data only through an operation, and an operation reaches a system only through a listed adapter operation. Read [Access management](../access-management/README.md) next for the permission check of each operation.
