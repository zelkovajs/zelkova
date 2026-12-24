---
title: Core contracts
sources:
  - packages/core/src/contracts/
  - packages/adapter-kit/src/errors.ts
  - packages/adapter-kit/src/duration.ts
---

# Core contracts

```mermaid
flowchart LR
    subgraph contracts["Core contracts"]
        ids["IDs"]
        names["Names"]
        clock["Clock"]
        duration["Durations"]
        request["Caller and internal request"]
        perms["Permissions"]
        errors["Error codes and rules"]
        log["Log entry"]
        output["Operational output line"]
        views["API response types"]
        values["API values"]
    end
    store["System store"] --> contracts
    logger["Logger"] --> contracts
    identity["Identity"] --> contracts
    access["Access management"] --> contracts
    runs["Workflow runs"] --> contracts
    server["Web server"] --> contracts
    console["Default console"] -->|"types, and values.ts only"| contracts
```

## Abstract

The core contracts are the shared vocabulary of Zelkova. They define the IDs, the [caller](../../terms/caller/README.md), the internal request, the [permissions](../../terms/permission/README.md), the error codes, the log entry and the response types of the API. Each other part of the core uses these definitions, and the contracts use no other part.

## Introduction

Many parts of the core must agree on the same facts. The router, the executor and the web server must give the same HTTP status and the same retry rule to one error. The logger and the runtime must agree on the shape of a log entry. The contracts hold each of these facts in one place.

The contracts hold almost no behavior. They hold types, patterns and small helper functions, such as the writer of an operational output line. So a change to a contract is a change to every part of the core.

## Related Work

- [Zelkova](../../README.md) — the parent paper: the whole core.
- [Logger](../logger/README.md) — writes the log entry that the contracts define.
- [Access management](../access-management/README.md) — implements the permission check that the contracts define.
- [Workflow runs](../workflow-runs/README.md) — reads the retry rule of each error code.
- [Web server](../web-server/README.md) — reads the HTTP status of each error code, and returns the response types.
- [Console](../console/README.md) — reads the response types, in the built-in console and in a custom console.

## Description

### IDs

Each ID has a short prefix, an underscore and a ULID. The prefix shows the kind of the thing, for example a [run](../../terms/run/README.md), an [account](../../terms/account/README.md) or a log entry. The ULID gives a time order, so two IDs from the same millisecond still sort in the order of creation.

```
 run_01JD3X8Q4V2N6M7K9P0R5S8T1W
 └┬┘ └───────────┬────────────┘
 prefix   ULID: time, then random part
```

IDs are opaque. Only one check reads an ID: the check of its prefix and of its ULID form. The ID generator takes its time from the clock.

One account ID is fixed: `MIGRATE_ACTOR`. `zelkova migrate` records it as the actor of its changes, because no account exists at the first migrate. Identity and the runtime both use it.

### Names, durations and the clock

- **Names.** A [workflow](../../terms/workflow/README.md), [tool](../../terms/tool/README.md), context, adapter, model or [role](../../terms/role/README.md) has a name of lowercase letters, digits, hyphens and underscores. The name starts with a letter and has 63 characters or fewer.
- **Secret names.** A stored secret has a name of one or more such parts, with a dot between them, for example `connection.crm-db`. The configuration check uses `isSecretName` for these names.
- **Durations.** The configuration writes each time span as a whole number and a unit, for example 30s, 10m or 3d. Startup parses each duration once and stops on a bad value. The logger, the runtime, the LLM provider and the web server share one check, `positiveDuration`. It refuses a duration of 0ms, and its error names the setting.
- **Clock.** No part of the core reads the system time directly. Each part takes a clock, so a test can control the time.

### The caller and the internal request

Each entry point turns an outside call into one internal request for the router. The request names the workflow explicitly, so the router never guesses.

```mermaid
classDiagram
    class InternalRequest {
        request ID
        received at
        trigger: api, mcp, chat or schedule
        caller
        workflow name
        input
        idempotency key, optional
    }
    class Caller {
        account ID
        account kind: person or service
        via: session, grant, adapter, service credentials or schedule
        grant scope, optional
    }
    InternalRequest --> Caller
```

The caller always has an account. Zelkova has no anonymous runs. The "via" field records how the request arrived. Access management reads it for one rule: administrative permissions need a session.

### Permissions

A permission has two parts: a namespace and an action, for example "crm:read". The contracts define the permission check that access management implements. The check gives the effective permissions of a caller, and it refuses a caller that lacks a permission.

### Error codes

Each error in the core carries one code from a fixed list. The code alone decides two facts: whether a [step](../../terms/step/README.md) retries the error, and which HTTP status a client gets.

The class `ZelkovaError` and the type `ErrorCode` come from `@zelkovajs/adapter-kit/contracts`, and `errors.ts` exports them again. So an error that an [adapter](../../terms/adapter/README.md) throws is a `ZelkovaError` in the core too. The [adapter kit](../adapter-kit/README.md) also owns `parseDuration`. The table of rules stays in the core.

| Code | Retry | HTTP status |
| --- | --- | --- |
| invalid input | never | 400 |
| unauthenticated | never | 401 |
| permission denied | never | 403 |
| not found | never | 404 |
| conflict | never | 409 |
| budget exceeded, model not allowed | never | 403 |
| approval refused, cancelled | never | none |
| source unavailable | always | 503 |
| rate limited | always | 429 |
| timeout | step timeout only | 504 |
| non-retryable, internal | never | 500 |
| unsupported client | never | 400 |

An error has a message and optional details. The message can hold organization data, so the core stores it encrypted. The details hold safe metadata only. Any other thrown value becomes an internal error, and the original value becomes its cause.

### The log entry

A log entry has a kind, an outcome and optional IDs of the request, the run and the account. The kinds cover requests, run status changes, steps, tool calls, model calls, waits, access denials, administrative changes and conflicts. Safe metadata goes into a plain field. Organization data goes into a separate data field, and the logger encrypts it.

### The response types of the API

A console reads the body of each `/v1` route. A custom console cannot import the server code, so the contracts export the type of each body. The `@zelkovajs/core/contracts` entry point holds them.

| Route | Type |
| --- | --- |
| GET /v1/me | `Me`: the account, how the request arrived, the permissions and the console links |
| GET /v1/workflows | `StartableWorkflowList` |
| POST /v1/workflows/{name}/runs, GET /v1/runs/{id} | `RunView` |
| GET /v1/runs | `RunPage` |
| GET /v1/runs/{id}/logs, GET /v1/admin/logs | `LogPage` |
| GET /v1/runs/{id}/steps | `StepList`: the steps of a run, each a `StepView` |
| GET /v1/runs/{id}/sections | `SectionList`: the sections of a run, each a `SectionView` |
| GET /v1/admin/accounts | `AdminAccountPage`: each item is an `AdminAccount`, an `Account` with `unknownRoles` |
| POST /v1/admin/accounts | `InvitedAccount`: the `AdminAccount` and its invitation URL |
| POST /v1/admin/accounts/{id}/invitation | `ReissuedInvitation`: the new invitation URL |
| GET /v1/admin/roles | `RoleList`: each role is a `RoleView` with its permissions and its holders |
| GET /v1/admin/link-blocks | `LinkBlockPage`: each item is a `LinkBlock`, a blocked chat account with the account of the removed link and the account that removed it |
| GET /v1/admin/contexts | `ToolsDescription`: what `tools.describe()` returns, each context and each tool in name order |

The contracts own these types. The runtime, identity, access management and the web server export them again under the same names. The compatibility rule of the public interfaces covers each type.

### The values of the API

A console also needs some values of the API. `values.ts` holds them, and `@zelkovajs/core/contracts` exports them.

| Value | Module that exports it again |
| --- | --- |
| `RUN_STATUSES`, `FINISHED_STATUSES` | runtime |
| `CANCEL_REASONS` and the type `CancelReason` | none: the runtime checks its reasons against the list |
| `LOG_KINDS`, `LOGS_PERMISSION` | logger |
| `ACCOUNTS_PERMISSION`, `ROLES_PERMISSION`, `ADMINS_PERMISSION` | identity |
| `SYSTEM_ROLES`, from `member` to `owner` | access management |
| `REQUEST_ID_HEADER` | web server |

The default console bundles `values.ts`. So `values.ts` imports only types, and it imports no server module and no package. The other files of the contracts can import a package: `ids.ts` imports `ulid`. A console must not import a value from the entry point for that reason. The typecheck fails if `RUN_STATUSES` or `LOG_KINDS` misses a member of its type.

### The operational output line

A module writes an operational message to standard output as one JSON line. Examples are a warning about a lost connection and the message "Zelkova started.". Each module calls the same `writeLine` helper, and gives its own module name.

```
{"level":"warn","module":"store","msg":"The secret listener cannot connect. The store tries again."}
 └─ info, warn or error  └─ module      └─ message, then the safe fields
```

The line has the level, the module name and the message, in this order. The safe fields follow. A field of the same name replaces the module name: the application names the module that failed to stop this way. A test gives its own `OutputLine` function and reads the lines.

## Conclusion

The core contracts give each part of Zelkova the same names for the same things. Read the error table first, because it drives the retries of the [workflow runs](../workflow-runs/README.md) and the responses of the [web server](../web-server/README.md).
