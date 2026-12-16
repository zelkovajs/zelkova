---
title: Zelkova
sources:
  - packages/
  - SPECS.md
  - docs/decisions/
  - trials/
  - examples/monthly-sales-report/  # the scenarios of milestones 1 to 5 and 7
  - examples/custom-console/  # an example of a custom console
  - examples/custom-adapter/  # an example of three adapters that a user writes
  - examples/api-client/  # an example of a program that calls workflows through the HTTP API
  - docs/milestones/
---

# Zelkova

```mermaid
flowchart TB
    client["Web client or console"]
    consolefiles["Console: static files in the browser"]
    subgraph core["Zelkova core"]
        server["Web server"]
        identity["Identity"]
        access["Access management"]
        runs["Workflow runs"]
        tools["Tools and data contexts"]
        llm["LLM provider"]
        logger["Logger"]
        store["System store"]
    end
    keys["Master key"]
    pg[("PostgreSQL")]

    client -->|"HTTP request"| server
    consolefiles -->|"/v1 and /auth"| server
    server -->|"session"| identity
    server -->|"permission check"| access
    server -->|"start and read runs"| runs
    runs -->|"permission check"| access
    runs -->|"tool calls in steps"| tools
    tools -->|"operation check, adapters"| access
    access -->|"roles"| identity
    identity --> store
    runs --> store
    llm -->|"saved turns"| runs
    llm -->|"model keys"| store
    logger --> store
    store -->|"wrap and unwrap data keys"| keys
    store --> pg
    contracts["Core contracts: shared by all parts"]
    contracts -.- core
```

## Abstract

Zelkova is a framework for AI agent [workflows](terms/workflow/README.md). A small core takes in requests, runs named workflows, and controls each access to data. This paper is the entry point to the documentation of the core that exists now.

## Introduction

An agent [run](terms/run/README.md) can take minutes and many steps. A web request finishes in milliseconds. Zelkova keeps the layers of a web framework and adds what long, stateful runs need. The router returns a run ID at once, and the [caller](terms/caller/README.md) reads the run later for its result.

The code that exists now is the first milestone, "First run". A person signs in through the web server and starts a workflow. The workflow runs as durable [steps](terms/step/README.md), and the person reads the result. A step can call a [tool](terms/tool/README.md), and the tool reads a database through a [data context](terms/data-context/README.md). The LLM provider of this milestone gives a workflow text or structured output from a model, without tools. Later milestones add approvals, the MCP server, schedules and chat. This documentation describes only the parts that the code implements now.

One deployment serves one organization. The system store keeps all the state of that organization in PostgreSQL. The store encrypts each sensitive value with a key that a [master key](terms/master-key/README.md) protects.

## Related Work

The top-level features of the core:

- [Core contracts](features/core-contracts/README.md) — the shared vocabulary: IDs, callers, requests, [permissions](terms/permission/README.md), errors and log entries.
- [System store](features/system-store/README.md) — the PostgreSQL database, the schema migrations, the encryption and the secrets.
- [Logger](features/logger/README.md) — the structured log entries of each request, run and administrative change.
- [Identity](features/identity/README.md) — the [accounts](terms/account/README.md), the first owner, the invitations and the sign-in sessions.
- [Access management](features/access-management/README.md) — the [roles](terms/role/README.md), the permission checks and the outbound adapters.
- [Workflow runs](features/workflow-runs/README.md) — the router, the run record and the durable execution of steps.
- [Tools and data contexts](features/tools-and-data-contexts/README.md) — the tool registry, the domain [operations](terms/operation/README.md) and the [database adapters](terms/adapter/database-adapter/README.md).
- [LLM provider](features/llm-provider/README.md) — the one path from a workflow to a model, with saved turns and retries.
- [Chat session manager](features/chat-session-manager/README.md) — turns a chat conversation into one proposal, starts the run after a yes, and relays the run through an outbox.
- [Scheduler](features/scheduler/README.md) — starts workflows at set times, with the policies for missed and overlapping runs.
- [Browser connections](features/browser-connections/README.md) — the record, the encrypted session and the context leases of each website login, and their API.
- [Web server](features/web-server/README.md) — the HTTP API, the MCP server, the sign-in paths, the health checks and the console files.
- [Console](features/console/README.md) — the web client: sign-in, the workflow forms, the run lists and the run page.
- [Application and command line](features/application/README.md) — the configuration, the dependency injection, the startup order and the `zelkova` command.
- [Adapter kit](features/adapter-kit/README.md) — the contracts of each [adapter](terms/adapter/README.md) kind. It is also the library of a [chat service adapter](terms/adapter/chat-service-adapter/README.md), a service that connects a chat platform to Zelkova.
- [Testing module](features/testing-module/README.md) — a real application inside a test, with fake contexts, scripted models and a test clock. A test instance also serves a console for a browser test.

The vocabulary of the papers:

- [Terms](terms/README.md) — the term index: one entry for each word that has a specific meaning in Zelkova.

## Description

### The parts and their dependencies

Each part of the core depends only on the parts below it in this table. The core contracts depend on no other part.

| Layer | Feature | Depends on |
| --- | --- | --- |
| 1 | Core contracts | nothing |
| 2 | System store | core contracts |
| 3 | Logger | system store |
| 4 | Identity | system store, logger |
| 5 | Access management | identity, logger, system store |
| 6 | Workflow runs | access management, logger, system store |
| 7 | Tools and data contexts | access management, workflow runs, logger |
| 7 | LLM provider | workflow runs, logger, system store |
| 8 | Chat session manager | workflow runs, identity, LLM provider, system store |
| 8 | Scheduler | workflow runs, identity, access management, system store |
| 8 | Web server | identity, access management, workflow runs, system store |
| 9 | Console | the web server, through the API only |
| 10 | Application and command line | every part above |

### The four groups of the core

The [documentation site](../docs/site/overview/architecture.md#the-four-groups-of-the-core) sorts the parts of the core in four groups. The groups exist only in the documents. The code has one folder for each part and no folder for a group. No lint rule checks the imports between the groups.

| Group | Parts | Job |
| --- | --- | --- |
| Intake | the web server, with the MCP server | Turns each call into a request for the router |
| Runtime | the workflow runs, with the router and the workflows; the tools | Decides what to do. It holds no credential |
| Governance | identity, access management, the logger, the system store | Checks each call out of the core, and keeps the state and the secrets |
| Outbound | the data contexts and their adapters; the LLM provider | Reaches outside with a credential |

The paper [Tools and data contexts](features/tools-and-data-contexts/README.md) covers two groups. The tools are in the runtime, and the data contexts are in the outbound group. A data context and the LLM provider each ask access management before each call out of the core.

### The npm packages

One npm package holds every part of the core in the table above. It also holds the console and the testing module. Each part of the core is a folder in that package, so a new part adds no package.

```
@zelkovajs/core                  every part of the core, the console, the testing module
 ├─ entry: application code      what an application imports
 ├─ entry: testing               the testing module and the conformance suites
 └─ entry: contracts             the shared types, such as the API response types
@zelkovajs/cli                   the command line
create-zelkova                   the starter of a new project
@zelkovajs/adapter-postgres  ─┐  one package for each integration;
@zelkovajs/adapter-http      ─┤  each one has the adapter kit as a peer dependency
@zelkovajs/adapter-gdrive    ─┤
@zelkovajs/model-anthropic   ─┤
@zelkovajs/model-openai      ─┘
@zelkovajs/adapter-kit           the adapter contracts, and the library of a chat service adapter;
 └─ entry: contracts             no dependency on the core. The core depends on it.
@zelkovajs/adapter-slack         the Slack chat service adapter; depends on the adapter kit only
```

An integration has its own third-party dependency, such as a database driver or a vendor SDK, so it is a separate package. It imports its contracts from `@zelkovajs/adapter-kit/contracts`, and it names the kit as a peer dependency. The core depends on the kit. Thus a project holds one copy of the kit, and the core sees the decorator of each adapter. Issue #472 made this change.

### The path of one request

The sequence below shows how a person starts a workflow and reads its result.

```mermaid
sequenceDiagram
    participant C as Client
    participant W as Web server
    participant I as Identity
    participant A as Access management
    participant R as Router
    participant E as Executor
    C->>W: start a workflow, with the session cookie
    W->>I: find the caller of the session
    W->>R: submit the request
    R->>A: check the permissions of the workflow
    R->>R: check the input, write the run record
    R->>E: give the queued run to the engine
    W-->>C: 202, the run ID
    E->>E: execute the steps, save each result
    C->>W: read the run
    W-->>C: the status and the result
```

### State and startup

Each part that keeps state gives its schema migrations to the system store. An operator applies the migrations with one migrate command before the [instances](terms/instance/README.md) start. An instance refuses to start if the database lacks a migration of its code.

```
 migrate command                     open the system store
 ───────────────                     ─────────────────────
 1. lock the migrations              1. refuse a test master key in production
 2. apply each new migration         2. wait for PostgreSQL
 3. run the upgrade hooks            3. refuse if the database lacks a migration
    (sign-in secret, engine tables)  4. unwrap the data keys into memory
 4. release the lock
```

The [application module](features/application/README.md) starts each part in the order of the layer table above, and it stops them in the reverse order.

### Tests

The automated tests use an embedded PostgreSQL in memory. By default, they never connect to a database server. A decision record states that the durable engine does not run on that embedded database. So the tests run the run rules on a small engine in memory. The [testing module](features/testing-module/README.md) gives an application test this setup.

Four opt-in tests run the real DBOS on a local PostgreSQL server. They test the recovery by the sweeper, the [waits](terms/wait/README.md), the scheduler with two instances and two `zelkova migrate` commands at the same time. They run only when `ZELKOVA_TEST_POSTGRES_URL` names a server on this computer. They never use a cloud database.

### The scenarios of milestones 1 to 5 and the supplier portal

The example project `monthly-sales-report` holds the scenarios of the first five milestones. It has the `crm` data context over the PostgreSQL tables `sales`, `customers` and `invoice_reminders`, and the `reports` [file context](terms/data-context/file-context/README.md). It also has five tools, two roles, two models and two workflows. The `crm` context approves only the self-hosted model `private`, on an OpenAI-compatible runtime such as Ollama. The model `default` is a hosted model.

```
 Alice (sales-analyst), in the console, from Claude over MCP or from a chat thread
 or the schedule "0 2 * * *" Asia/Seoul, as the service account (sendReminders: false)
   | start
   v
 month (only without a month) --> load-sales --> supplier-report (only with supplier: true)
   (crm-db)       |                  (supplier-portal: browser, file saved below supplier/)
                  v
                draft-report (model "private" by default, up to 10 turns)
                  | lookup_customer        (read tool: runs at once)
                  | send_invoice_reminder  (action tool)
                  |    wait ".../approval" <-- Alice approves in the console (humanOnly)
                  v
                wait "approve" <-- Bob (report-approver) answers { approve }
                excludeStarter, 3d   |
                  | approve          | no answer in 3d
                  v                  v
                save-report      failed: timeout
                (reports-store)
```

The workflow `monthly-sales-report` has version 6. The input `model` chooses the model of the draft, with the default `private`. With `default`, the LLM provider refuses the draft, because the run read the restricted `crm` context. Without a month in the input, a step saves the current month in the time zone of the region. It loads the sales of one month in a step, and a model drafts the summary. The model can call `lookup_customer` and `send_invoice_reminder`. With `sendReminders: false`, as in the nightly schedule, the model gets only `lookup_customer`, because a service account cannot approve a reminder. The reminder tool adds a row to `invoice_reminders`, with the idempotency key of the call, so a repeat adds no second row. The starter approves each reminder in the console. An MCP client cannot approve it. Then it waits for a person with `reports:approve`, but not the starter. After the approval, the action tool `save_report` saves the draft as `monthly/<region>/<month>.md`. The workflow `read-report` reads the file back.

Version 6 adds the supplier portal of milestone 7. The portal has no API, so a [browser adapter](terms/adapter/database-adapter/browser-adapter/README.md) reads it through the [browser connection](terms/browser-connection/README.md) `supplier-portal`. The input `supplier` has the default `false`, so an instance without the portal runs as before. With `true`, the step `supplier-report` calls the action tool `save_supplier_report`. The tool downloads the CSV report of the month through the `supplier` context and saves it as `supplier/<month>.csv` in the `reports` context. The report then ends with a table of the supplier numbers and their total.

```
 SupplierAppModule = AppModule + the supplier portal
   browser connection "supplier-portal" --> origin of the portal (fixed in the code)
   context "supplier"   --> operation: the report of a month (permission supplier:read)
   tool save_supplier_report --> supplier context, then reports context
   role "supplier-reader" --> supplier:read, connections:supplier-portal
```

A second module adds these parts to `AppModule`, and a second entry file starts it. `AppModule` stays without a browser adapter, so `zelkova start` of it needs no browser worker. `zelkova dev` reads the module of the entry, so it starts a local worker only for the second module (#633). The adapter takes the origin of the portal as a parameter, so a test can give the origin of a fake portal. The example has a fake supplier portal with a test account and a one-time code. A script starts it on the origin that the code declares, for a manual run.

The `reports` context routes `monthly/` to the adapter `reports-store`. `AppModule` puts the file system adapter there, and `GoogleDriveAppModule` puts the Google Drive adapter there. The script `dev:gdrive` starts the second module.

The supplier report test replaces the `supplier` context with a fake and needs no browser. The supplier portal test runs the real browser adapter on the fake portal and a local browser worker. It also ends the session and checks the re-login wait. Two more tests run the example. The unit test uses fake contexts and a scripted model: Alice starts, Bob approves, and the file exists. The scenario test uses the real contexts, the real PostgreSQL adapter on the embedded database and the file system adapter on a temporary directory. It checks each sentence of the scenario. Examples are the restart while the run waits, the starter who cannot approve, the approver who cannot start and the timeout. The scenario test also runs milestone 3 with `createTestingModule`: the lookup, the reminder approval and a restart while the run waits for Bob. The MCP scenario test starts the example on `startTestInstance`. It acts as Claude Code on `/mcp` with a bearer token, and as the console with a session. It also checks that `tasks/update` cannot approve, that a revoked grant gets `401`, and that a disallowed model gives `model_not_allowed`. The unit test also fires a schedule at 02:00 in Seoul with the test clock. The chat scenario test starts the example on `startTestInstance` with a chat service adapter of the adapter kit over a chat platform in memory. It fires a schedule as a service account, links Alice and Bob with the six-digit code, and lets Alice start the report from a thread. Bob then approves with a button in the same thread. It also checks that Alice cannot approve, that a second press of Start starts nothing, and that a revoked registration stops the adapter. The safe scenario test starts the example on `startTestInstance`. It uses the real `private` adapter on a fake runtime, and the `gcp-kms` key provider on a fake KMS. It checks the restriction of `crm` and the refusal of the hosted model. It also checks the account budget of Alice, a run of Bob after her refusal, and the second factor of the administrators. At the end, it reads each table of the database and finds no [data key](terms/data-key/README.md) and no run data in plain text. The browser scenario test runs milestone 7 on `startTestInstance`, the fake portal and a local browser worker. The owner makes Alice the owner of `supplier-portal` with a morning check. Alice logs in with an upload code, and a scheduled report downloads the supplier file and saves the refreshed cookie. The portal then ends the session. The morning check fails, and Alice gets one notice in a chat platform in memory. The next report waits, and one login of Alice ends both waits. Bob, without `connections:supplier-portal`, cannot run the report with the portal. Six checklists in `docs/milestones/` repeat the scenarios by hand, with a PostgreSQL server in Docker and a real model. Milestone 2 adds a real Google Drive, and milestone 3 adds Claude Code. Milestone 4 adds a real Slack workspace, and milestone 5 adds Ollama and a real Cloud KMS key. Milestone 7 adds a browser worker on the host network and the fake supplier portal, not a real website.

## Conclusion

Zelkova is a core of eight parts that share one vocabulary and one encrypted store. The application module wires the parts together. Start with the [core contracts](features/core-contracts/README.md) for the shared names. Then follow one request through the [web server](features/web-server/README.md) and the [workflow runs](features/workflow-runs/README.md).
