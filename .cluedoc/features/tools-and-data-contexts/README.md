---
title: Tools and data contexts
sources:
  - packages/core/src/tools/  # also model-loop.ts, the tool loop of a model
  - packages/core/src/data/
  - packages/adapter-postgres/src/
  - packages/core/src/testing/storage.ts  # the storage conformance suite
  - packages/core/src/testing/memory-storage.ts
  - packages/core/src/data/fs-storage.ts  # the file system adapter
  - packages/adapter-gdrive/src/  # the Google Drive adapter
  - packages/adapter-http/src/  # the HTTP API adapter
---

# Tools and data contexts

```mermaid
flowchart TB
    wf["Workflow step"]
    llm["Tool loop: a tool call by a model"]
    subgraph tools["Tools"]
        modelset["Model tool set: definitions, check, run"]
        call["Tool call: step check, input check, permission check, log entry"]
        unsafe["Unsafe-call record, for a repeatSafe: false tool"]
        scope["Call scope: tool, effect, caller"]
        handler["Class tool handler, or one operation"]
    end
    subgraph data["Data contexts"]
        proxy["Operation proxy: scope check, input check, effect check"]
        op["Operation body"]
        restrict["Restriction of the run: restricted context only"]
        client["Data client"]
        fclient["File client: path checks, limits"]
    end
    access["Access management"]
    adapter["Database adapter"]
    storage["Storage adapter"]
    system[("Organization system")]

    llm -->|"check, then run after an approval"| modelset --> call
    wf -->|"call a tool by name"| call --> unsafe --> scope --> handler --> proxy
    proxy -->|"permission check"| access
    access -->|"the declared adapters only"| op
    op -->|"commits before the result returns"| restrict
    op --> client -->|"listed adapter operation, checked input"| adapter --> system
    op --> fclient -->|"checked path"| storage --> system
```

## Abstract

[Tools](../../terms/tool/README.md) and [data contexts](../../terms/data-context/README.md) are the only road from a [run](../../terms/run/README.md) to organization data. A [workflow](../../terms/workflow/README.md) calls a tool by name. A tool calls one [operation](../../terms/operation/README.md) of a data context, or a class tool calls operations from its own code. [Database adapters](../../terms/adapter/database-adapter/README.md) and [storage adapters](../../terms/adapter/storage-adapter/README.md) reach the systems. Each layer checks the call before it gives the call to the layer below.

## Introduction

A workflow must not send arbitrary queries to a database, and it must not hold a connection credential. So Zelkova puts three layers between workflow code and data. The tool registry lists each tool that the runtime can call. A data context turns adapters into domain operations, such as "the customer of an email address". An [adapter](../../terms/adapter/README.md) reaches one system, and it runs only the [adapter operations](../../terms/adapter-operation/README.md) that it lists.

The first milestone builds tools that only expose one operation each. The second milestone adds storage adapters, [file contexts](../../terms/data-context/file-context/README.md) and `@Tool` classes with their own logic. The third milestone adds the tool set that a model calls, and the tool loop of a model uses it. The fifth milestone adds restricted contexts. The core holds the file system adapter. The Google Drive adapter and the HTTP API adapter are separate packages. The other shipped storage adapters arrive in separate issues.

## Related Work

- [Zelkova](../../README.md) — the parent paper: the whole core.
- [PostgreSQL adapter](postgresql-adapter/README.md) — the child paper: the database adapter that runs named SQL statements, and the database conformance suite.
- [HTTP API adapter](http-api-adapter/README.md) — the child paper: the database adapter that sends named requests to a REST API.
- [File system adapter](file-system-adapter/README.md) — the child paper: the storage adapter that keeps files below a mount.
- [Google Drive adapter](google-drive-adapter/README.md) — the child paper: the storage adapter that keeps files in a Google shared drive or in My Drive.
- [Access management](../access-management/README.md) — checks the [permissions](../../terms/permission/README.md) of each tool and each operation, and holds the adapter instances.
- [LLM provider](../llm-provider/README.md) — sends each turn of the tool loop to the model.
- [Workflow runs](../workflow-runs/README.md) — gives each run its tool caller, and retries a [step](../../terms/step/README.md) that fails with a transient error.
- [Logger](../logger/README.md) — records one tool call entry for each call.
- [Core contracts](../core-contracts/README.md) — defines the permissions, the error codes and the log entry.

## Description

### Startup

The application builds the three layers in order. Each layer checks all its entries and reports every problem before the [instance](../../terms/instance/README.md) starts.

| Layer | Checks |
| --- | --- |
| Adapters | each name is valid; each class carries the database or the storage adapter decorator |
| Contexts | names are unique; each data source names a registered adapter; each operation has an input schema; each file context route names a storage adapter, and its write adapter is the adapter of a route; each approved model of a restricted context is a registered model |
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
    or the operation, check the output    6. restricted context: narrow the models
    and the size                             of the run, also after a failed body
 6. write one tool call entry             7. check the output
```

The tool call entry records the tool, the effect, the [caller](../../terms/caller/README.md), the duration and the outcome. It records a refused call too. The input goes into the encrypted part of the entry.

### Tool calls by a model

`tools.forModel(names, options)` gives the tool loop a model tool set. The set holds the definition of each offered tool: the name, the description and the input schema as JSON Schema. A name that the registry does not have stops the call with "invalid_input".

The tool loop is in `model-loop.ts`, in the runtime group. It sends each turn to the [LLM provider](../llm-provider/README.md). A [wait](../../terms/wait/README.md) cannot happen inside a step. So the loop handles a tool call of a model in three parts, and it puts `check` and `run` in sub-steps of their own.

```mermaid
flowchart LR
    model["Model tool call"] --> check{"check"}
    check -->|"unknown tool or invalid input"| invalid["invalid_input to the model"]
    check -->|"no permission"| denied["permission_denied to the model"]
    check -->|"read tool, or action tool in autoApprove"| run["run"]
    check -->|"other action tool"| approval["Approval question and rule"]
    approval -->|"approved"| run
    run -->|"permission check again, then the handler"| result["Result to the model"]
    run -->|"retryable error"| retry["The sub-step retries"]
```

`check` finds the tool, and checks the input and the tool permissions. It returns a problem to the model as a result, so the model can correct the call. A tool outside the set is an unknown tool. The tool call entry of a refused check is the one entry of that call.

For an action tool that is not in the `autoApprove` list of the workflow, `check` returns an approval. The question names the tool, quotes its description, and shows the input as indented JSON in a code block. If the JSON text is longer than `tools.approvalInputPreview` characters, the question shows only the start and states the cut. The question ends with `Do you approve this call?`, which the answer buttons of a chat answer. The rule is `options.approval.from` or the starter, and it always has `humanOnly: true`.

`run` checks the permissions again, because [roles](../../terms/role/README.md) can change during the wait. Then it records the call of a `repeatSafe: false` tool, runs the handler and writes the tool call entry. It returns "invalid_input", "not_found" and "permission_denied" to the model. A result over `tools.maxResultBytes` becomes "invalid_input", with a request for a narrower call. Each other error throws. The sub-step then applies the retry rule of the error code. For example, it retries "source_unavailable", and it does not retry a "timeout" of an adapter call. The tool call entry has `meta.model` as true, and the approver when the loop gives one.

### Restricted contexts

A data context, or a file context, can approve a list of models. After a run calls any operation of such a context, the run can use only those models. The rule applies to a read and to a write, and also to an operation that fails, because each one can carry data.

```mermaid
flowchart LR
    none["No restriction: each model"] -->|"first restricted context"| first["The models of that context"]
    first -->|"next restricted context"| both["The models in both lists"]
    both -->|"no model in common"| empty["No model"]
```

The operation proxy gives the runtime the name of the context and its models. The runtime narrows the restricted models of the run. At the first read of each context, it also adds the context, with the models after the read, to a second list. One update in its own transaction changes both columns, so the change does not wait for the step. Thus the restriction stays when the step fails later, or when the instance stops. A second call for the same context changes nothing. The [LLM provider](../llm-provider/README.md) reads both lists before each model call of the run.

The run view shows both lists to each caller who can see the run, because they hold only model names and context names. The test run of the testing module shows the same lists. The description of the contexts, for the console, gives the approved models of each context.

### Effects

A tool has an effect: read or action. A tool on a read operation is a read tool, and a tool on a write operation is an action tool. A class tool declares its effect. The call scope keeps the effect of the tool. If a read tool reaches a write operation, or a write adapter operation, the call fails as an internal error. The check runs before the operation, so the operation writes nothing.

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
    policy -->|"fail"| error["The operation fails; the step retries an unavailable adapter or a rate limit, not a timeout"]
    policy -->|"partial"| empty["No value; the adapter goes in the unavailable list"]
    call -->|"other error"| error2["The operation fails"]
```

The partial policy does not catch a failed session check of a [browser adapter](../../terms/adapter/database-adapter/browser-adapter/README.md): "source_unavailable" with the reason `credential_rejected` and a connection. The operation fails, so the step can open a re-login wait, and the run gets the full data after the login.

For a storage adapter, a failed get gives no file, and a failed list gives no items. A failed put or delete still fails the operation. A partial operation returns its value with two more fields: whether the result is incomplete, and which adapters were unavailable. If access management marked an adapter unavailable at startup, a partial operation still runs, and it treats each call to that adapter as a failed call.

## Conclusion

Workflow code reaches data only through a tool. A tool reaches data only through an operation, and an operation reaches a system only through a listed adapter operation. A restricted context also limits the models that the run can use after the operation. Read [Access management](../access-management/README.md) next for the permission check of each operation.
