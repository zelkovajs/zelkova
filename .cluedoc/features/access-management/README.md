---
title: Access management
sources:
  - packages/core/src/access/
  - packages/core/src/contracts/permissions.ts
---

# Access management

```mermaid
flowchart LR
    caller["Caller"]
    subgraph access["Access management"]
        eff["Effective permissions, cached in a scope"]
        req["Require: check, or deny and log"]
        op["Operation: check, then give the declared adapters"]
        ans["May answer: check a caller against the rule of a wait"]
    end
    identity["Identity: status and roles"]
    rolesfile["Roles file"]
    adapters["Outbound adapters"]
    secrets["Secret store: connection credentials"]

    caller --> req --> eff
    caller --> op --> req
    caller --> ans --> eff
    eff --> identity
    eff --> rolesfile
    op --> adapters
    secrets -->|"at startup and at each change"| adapters
```

## Abstract

Access management decides what each [caller](../../terms/caller/README.md) may do. It turns the [roles](../../terms/role/README.md) of an [account](../../terms/account/README.md) into effective [permissions](../../terms/permission/README.md), and it refuses a caller that lacks a permission. It also tells if a caller may answer a [wait](../../terms/wait/README.md). It also holds each outbound adapter, and it gives an [operation](../../terms/operation/README.md) only the [adapters](../../terms/adapter/README.md) that its [data context](../../terms/data-context/README.md) declares.

## Introduction

In Zelkova, the server is the only part with authority over data. A [workflow](../../terms/workflow/README.md) or a model reaches data only through a declared operation, and access management stands in front of each operation. So one part of the core makes each permission decision, and it logs each denial.

The roles file of the application defines the application roles. Identity stores which roles each account holds. Access management joins the two.

## Related Work

- [Zelkova](../../README.md) — the parent paper: the whole core.
- [Core contracts](../core-contracts/README.md) — defines the permission, the caller and the permission check.
- [Identity](../identity/README.md) — gives the status, the system role and the application roles of each account.
- [Logger](../logger/README.md) — records each denial as an access denial entry.
- [System store](../system-store/README.md) — keeps the connection credentials of the adapters.
- [Tools and data contexts](../tools-and-data-contexts/README.md) — defines the operations, the data clients and the adapters that access management checks and opens.
- [Workflow runs](../workflow-runs/README.md) — checks the permissions of a workflow before it admits a [run](../../terms/run/README.md).
- [Web server](../web-server/README.md) — opens one permission scope for each request.
- [Browser connections](../browser-connections/README.md) — checks the permission of the connection for the caller of the current operation before each browser operation.

## Description

### Roles and permissions

A role grants a list of permissions. Zelkova has two kinds of role.

| Kind | Roles | Grants |
| --- | --- | --- |
| system role | owner, admin, member | the built-in administrative permissions |
| application role | names from the roles file | application permissions only |

An admin gets the administrative permissions for accounts, roles, schedules, adapters, models, secrets, all runs and logs. An owner gets these permissions and also the permission to manage admins. A member gets no administrative permission. Only a system role grants a permission in the administrative namespace.

### Startup checks

Access management checks the roles file at startup. It reports each problem that it finds, not only the first.

1. Each role name is valid and is not a system role name. Each grant is a valid permission outside the administrative namespace.
2. Each granted permission has a declaration in a workflow, [tool](../../terms/tool/README.md), operation or model. This check finds typos. A workflow declares the permissions to start it, and the answer permissions that only its waits use.
3. At least one role grants each declared permission. A model permission without a role is only a warning.
4. If an account holds a role that the roles file does not define, access management logs a warning and ignores the role.
5. Each adapter reads its credential and opens. If this step fails, the adapter is unavailable, but the [instance](../../terms/instance/README.md) still starts.

Startup waits at most 5 seconds for the opens of the adapters. A host that gives no answer can hold an open until its connection timeout, for example 30 seconds for PostgreSQL. An adapter whose open has not ended after 5 seconds is unavailable until the open ends. Startup continues, so the server listens without that wait.

If a check of the role names, the grants or the declared permissions fails, the instance does not start.

### Effective permissions

```mermaid
flowchart TB
    start["Caller"] --> active{"Account active?"}
    active -->|"no"| none["No permissions"]
    active -->|"yes"| union["System role grants + application role grants"]
    union --> via{"Came through a session?"}
    via -->|"no"| strip["Remove the administrative permissions"]
    via -->|"yes"| grant
    strip --> grant{"Has a grant scope?"}
    grant -->|"yes"| narrow["Keep only the permissions in the scope"]
    grant -->|"no"| result["Effective permissions"]
    narrow --> result
```

Access management caches the result inside a scope. An entry point opens one scope for each request, and the runtime opens one scope for each run execution. So a role change applies from the next request or the next execution, never in the middle of one. A permission check outside a scope is a bug, and it fails with an internal error.

### Administration needs a session

An administrative permission applies only to a person who signed in with a session. A client grant, an adapter, a service credential or a schedule never carries it, even for an owner. If a caller lacks such a permission only because it has no session, the denial gives the reason "session required".

### Denials

When a caller lacks a permission, access management does two things.

1. It writes an access denial entry. The entry names the caller, the missing permissions and the attempted action.
2. It throws "permission denied" with the list of missing permissions.

Some routes are for any administrator: a caller with at least one administrative permission. `requireAdministrator` checks this rule. A denial writes the same entry and throws the same error, but the error holds no permission list. `GET /v1/admin/contexts` uses it with the attempt `admin:contexts`.

### Operations and adapters

An operation belongs to a data context. The context declares the adapters that it uses.

```mermaid
sequenceDiagram
    participant Op as Operation
    participant A as Access management
    participant D as Data client
    Op->>A: run the operation for the caller
    A->>A: require the permissions of the operation
    A->>A: take a lease on each declared adapter, or fail if one is unavailable
    A->>Op: call the body with the declared adapters only
    Op->>D: query
    D->>A: find the adapters of the current operation
    D-->>Op: result
```

A data client holds no adapter. Each call finds the adapter set of the current operation. If the call comes from outside an operation, or after the operation ended, it fails. If the operation asks for an adapter that its context did not declare, it fails too.

The credentials stay inside access management. They leave only as the argument that opens an adapter.

### A change of a credential

Each adapter sits in a credential swap from the system store. When the [secret store](../../terms/adapter/secret-store/README.md) reports a changed value of a `connection.*` secret, access management opens a fresh adapter with the new value. A secret that gets its first value opens its adapter the same way, so the adapter becomes available with no restart.

```mermaid
sequenceDiagram
    participant S as Secret store
    participant A as Access management
    participant Old as Old adapter
    participant New as New adapter
    S->>A: onChange(connection.crm-db)
    A->>New: open(new credential)
    Note over A: later operations lease the new adapter
    Old-->>A: the last lease ends, or access.credentialDrainTimeout passes
    A->>Old: close
```

An operation takes a lease on each declared adapter when it starts, and it releases the leases when it ends. So a running operation finishes on the old adapter. The old adapter closes after its last lease, or after `access.credentialDrainTimeout` (default `30s`). If the new adapter does not open, the old adapter stays in use. Access management then writes an error line and keeps the code in `connections()`.

`connectionDetails` gives the facts of one adapter for the console (#949). The description comes from `describe` of the binding. An unavailable adapter has no open instance, so the binding makes a new instance and does not open it. The grants come from `grants` of the open instance, under a lease and for at most 5 seconds. A failed read gives only an error code, and the other facts stay.

### Answers to a wait

A wait has an answer rule. The rule tells who may answer the wait. `mayAnswer` checks a caller against the rule and returns true or false. It writes no denial entry, because the part that calls it gives the error.

| Rule | Who may answer |
| --- | --- |
| the starter | the starter of the run, while the account is active |
| a permission | each caller that holds the permission |
| a permission that excludes the starter | each caller that holds the permission, except the starter |
| an account (milestone 7) | that account, while it is active. The re-login wait of a [browser connection](../../terms/browser-connection/README.md) uses it for the owner. |

The permission "all runs" lets an administrator read and cancel each run. It does not let an administrator answer a wait for a different person.

A rule can also require a person. Then the caller must be a person account that came through a session or a [chat service adapter](../../terms/adapter/chat-service-adapter/README.md). A client grant, a service credential or a schedule cannot answer, because a model can act through a client grant. So a model cannot approve the action call that it made itself.

Access management defines the type of the rule, `AnswerRule`. The runtime imports it from access management for its waits and approvals, and exports it again. The runtime does not call `mayAnswer` yet.

## Conclusion

Access management makes each permission decision in one place, and it keeps the adapters out of reach of workflow code. Read [Workflow runs](../workflow-runs/README.md) next to see the first check that a request meets.
