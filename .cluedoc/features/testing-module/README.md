---
title: Testing module
sources:
  - packages/core/src/testing/
  - packages/core/test/testing/
  - packages/core/src/runtime/memory-executor.ts  # the list of executions and their watchers
  - packages/core/src/scheduler/scheduler.ts  # the admin method that schedules.create calls
  - packages/core/src/config.ts               # configuration values in place of the file
  - packages/core/src/application.ts          # the wrapper of the tool set of each model call, the CIMD transport
  - docs/decisions/0001-dbos-on-pglite.md
  - examples/custom-console/test/  # a browser test that uses the test instance
  - examples/custom-adapter/test/  # the three conformance suites against the database, storage and model adapters of the example
  - examples/api-client/test/  # an HTTP client test that uses the test instance
  - packages/adapter-browser/src/testing.ts  # the fake site and the test worker (#418)
  - packages/adapter-browser/test/testing.test.ts  # the fake site, the test worker and a test instance
---

# Testing module

```mermaid
flowchart LR
    test["Test"]
    tm["Testing module"]
    subgraph app["Real application in the test process"]
        router["Router"]
        access["Access management"]
        engine["In-memory engine"]
        tools["Tools and operation proxy"]
        llm["LLM provider"]
    end
    db[("Embedded PostgreSQL")]
    clock["Test clock"]
    fakes["Fake contexts"]
    model["Scripted model"]

    test -->|"start, advance, answer, approve, decline, cancel, restart, schedules.create"| tm
    tm -->|"test caller, request"| router
    router --> access
    router --> engine
    engine --> tools
    tools --> fakes
    engine --> llm
    llm --> model
    tm -->|"drive until each run waits or ends"| engine
    tm --> clock
    clock -.->|"time for each module"| app
    app --> db
```

## Abstract

The testing module starts a real Zelkova application inside a test. It replaces only the edges: the [data contexts](../../terms/data-context/README.md), the models, the clock and the [caller](../../terms/caller/README.md). So a test shows the same steps, retries and [permission](../../terms/permission/README.md) checks as production. A second tool, the test instance, starts the application of a project behind a real web server, for a test through HTTP.

## Introduction

A [workflow](../../terms/workflow/README.md) test must not need a database server or a model vendor. It must also be deterministic, so a test must control time and the order of events. The testing module gives each test its own embedded PostgreSQL with every migration, and its own test clock.

A decision record states that the durable engine does not run on the embedded database. So the [runs](../../terms/run/README.md) execute on the in-memory engine of the runtime. The tables of Zelkova still use the embedded database.

## Related Work

- [Application and command line](../application/README.md) — the testing module starts the application with the same startup steps as production.
- [Workflow runs](../workflow-runs/README.md) — the in-memory engine and the [step](../../terms/step/README.md) rules that a test exercises.
- [Access management](../access-management/README.md) — the test caller gets real [roles](../../terms/role/README.md), and the real checks apply.
- [Tools and data contexts](../tools-and-data-contexts/README.md) — a fake context goes through the real [operation](../../terms/operation/README.md) proxy.
- [LLM provider](../llm-provider/README.md) — a scripted model takes the place of a [model adapter](../../terms/adapter/model-adapter/README.md).
- [Model adapter conformance](../llm-provider/model-adapter-conformance/README.md) — the conformance suites also live in the testing module. The storage suite is in [Tools and data contexts](../tools-and-data-contexts/README.md). The example `examples/custom-adapter` runs all three suites against adapters that a user writes, and the site guide "Write an [adapter](../../terms/adapter/README.md)" shows it.
- [Console](../console/README.md) — the browser test of the example console starts a test instance.
- [Web server](../web-server/README.md) — the test instance serves the console and the API through it.
- [Identity](../identity/README.md) — the test instance gives the OAuth server an in-process transport for Client ID Metadata Documents.
- [Browser adapter](../browser-connections/browser-adapter/README.md) — the test instance runs a [browser adapter](../../terms/adapter/database-adapter/browser-adapter/README.md) on a local worker against a fake site.

## Description

### Start of a testing module

The testing module does these steps for each new module:

1. It makes an application module from the workflows, [tools](../../terms/tool/README.md), contexts and models of the test.
2. It makes one role for each declared permission. The answer permissions of each workflow are declared permissions too. If the test gives roles, the real startup checks run on those roles first.
3. It creates a new embedded PostgreSQL, and applies every migration.
4. It starts the application with the test clock, the in-memory engine and no console.

The configuration of the test takes the place of the configuration file. The testing module sets the [instance](../../terms/instance/README.md) limit to 100 runs, and the logger writes each entry at once.

The embedded PostgreSQL has one session, so an advisory lock does not block a second client. The PGlite connection gives each pool client its own session for `pg_try_advisory_lock` only. So the lock on the instance ID works in a test, and two applications on one database can show the refusal. A test can also end the session of a lock, as the database does after a network cut. The test then shows how the instance finds the loss. The check of the lock uses the system clock, not the test clock, because the drive of the runs must not wait for it.

### The drive of the runs

Nothing runs in the background. Each action of the test drives the affected runs forward, and then returns. The drive ends when each run that executes waits in a sleep, or when no run executes.

```mermaid
flowchart TD
    a["Action of the test"] --> s["Settle: wait until each executing run sleeps or ends"]
    s -- "no progress for the limit" --> x["Fail, and name each run and step"]
    s --> q{"A timer is due, or a run sleeps?"}
    q -- "yes" --> f["Fire the first timer, in time order"]
    f --> s
    q -- "no" --> r["Read each run record again"] --> e["Return to the test"]
```

In milestone 1, each sleep inside a run is a retry backoff. So the drive moves the clock past the backoff without a request from the test. A step timeout, a run timeout or a [wait](../../terms/wait/README.md) timeout fires only when the test advances the clock. A run at a wait sets a timer of the test clock, not a sleep. So the drive does not move the clock past the wait. The jitter of each backoff is zero, so a test knows each delay.

A step can wait on a promise outside Zelkova, for example a real network call. Such a step never sleeps and never ends, so the drive has a limit of real time with no progress. The default limit is two seconds, and the test can change it. Each start, attempt and end of a step is progress, and so is each change of an execution. When the limit passes, the action of the test fails. The error names each run that made no progress and its current step.

The limit does not change the result of a run that Zelkova controls, because such a run makes progress in milliseconds. A later drive does not wait for a stalled run. A step that waits for its own timeout makes no progress either, so the test advances the clock within the limit.

The engine abandons a run only at its next step. Workflow code that waits outside a step never reaches one, so its run never ends. So the close of the testing module waits for the runs for the same limit at most. Then it writes a warning that names each such run, and the close returns.

### Test callers

A test caller becomes a real [account](../../terms/account/README.md). The account gets the roles of its permissions, so it holds exactly those permissions. The caller can arrive through a session, a client grant, a chat adapter or service credentials. A caller name that the test gives again acts as the same account.

### Fakes and scripted models

- A fake context has the name, the schemas, the permissions and the effects of the real context. Only the bodies come from the test. An operation without a body fails as internal, and the error names the operation.
- A fake [file context](../../terms/data-context/file-context/README.md) is a real file context with one route to an in-memory [storage adapter](../../terms/adapter/storage-adapter/README.md). The key of the contexts option gives its name, and the adapter takes the name "fake-files-" plus that name. So the path checks, the permissions and the effects apply. The test reads and writes its files directly, with no check.
- A body that fails a given number of times throws a Zelkova error. So the retry rules of the error code apply.
- A scripted model returns its turns in order, with zero tokens. A call after the last turn fails as internal, and the error names the step.
- The testing module and the test instance allow each registered model, as `zelkova dev` does. The permission `model:<name>` still applies to the caller.

### What a test can read

| Reader | Content |
| --- | --- |
| Step calls | How often the function of each step ran |
| Tool calls | Each tool call of a workflow or of a model, with its input, its outcome and whether a model made it |
| Model calls | Each request that a model received |
| Logs | The log entries in the database, with their data decrypted |
| Run | The status, the result, the error and the open wait of each run |

A restart of a run acts as a crash of the instance. The engine abandons the execution, and then recovers the run from its saved steps. A run at a wait waits again at the same wait.

### Answers and cancels

A test run answers its open wait and cancels itself through the real run service. So the answer rule, the answer schema and the cancel rule apply. The starter of the run acts by default, and the test can give a different caller. After the action, the testing module drives the runs, so the test reads the result at once. The open wait of a run shows what the starter sees, for example the question and whether the starter may answer.

The engine holds a run at a wait with a timer of the test clock. So a wait timeout fires only when the test advances the clock, and it needs no real delay.

### Schedules

The scheduler takes the timer of its tick from the test clock. So `clock.advance` fires the ticks, and the drive waits for the end of each tick before the runs move. The testing module sets `scheduler.tick` to `1h`, so a drive over days stays fast. A due time waits up to one tick, so the testing module also sets `scheduler.missedGrace` to `1h`. With the default grace of five minutes, the scheduler skips most due times.

`schedules.create` creates a schedule through the admin method of the scheduler, so the real checks apply. A test caller cannot hold a `zelkova:` permission. So the testing module creates one account with the system role admin, and that account creates each schedule. The field `runAs` is a test caller, and it becomes a real account as for `start`. The default is the default caller of the module.

A test sets a model budget with `budgets.set`. The same admin account calls the admin method of the LLM provider, so the real checks and the admin log entry apply. A test caller as the target becomes its account. A budget applies only to a model with a price, and a scripted model reports zero tokens. So the option `prices` gives each model name its price, and a limit of 0 refuses the next call.

After each drive, the testing module reads each run in the database, also a run that a schedule started. So `run(id)` gives a current state for such a run. The request log entry of the run holds its ID.

### Approvals of a model's tool calls

A scripted model can call an action tool. The real tool loop then opens an approval wait, and the run waits, as in production. A test run approves or declines that wait. Each method answers through the real run service, so the approval rule applies.

```mermaid
flowchart LR
    m["Scripted model: action tool call"] --> c["Check of the call"]
    c -->|"refused"| r1["Record: the error code"]
    c -->|"needs approval"| p["Pending call of the run"]
    p --> w["Approval wait"]
    w -->|"approve"| run["Run of the tool"] --> r2["Record: ok or the error code"]
    w -->|"decline"| r3["Record: approval_refused"]
```

- The default approver is the starter of the run. The test can give a different caller.
- Only a person can approve. A caller through a client grant or service credentials gets "permission denied". So does a caller that the rule of the wait does not allow, and the message names the wait.
- A run without an open approval wait gives "conflict". A wait whose answer is not an approve flag counts as no approval wait.

The application takes an optional wrapper for the tool set of each model call. The testing module gives a wrapper that records each call of a model. A call that waits for its approval stays pending, and it enters the tool calls only after the answer. A check is a saved sub-step, so a restart of the run does not record a call twice.

### The test instance

The testing module starts no web server, and nothing runs in the background. So it does not fit a browser test of a console. The test instance fills that gap with the public entry point only.

```mermaid
flowchart LR
    test["Browser test"] -->|"application module, console directory"| ti["Test instance"]
    ti -->|"free local port"| web["Web server"]
    web --> console["Console files"]
    web --> api["HTTP API"]
    api --> engine["In-memory engine, system clock"]
    ti --> db[("Embedded PostgreSQL")]
    browser["Chromium"] -->|"public URL"| web
```

The test instance does these steps:

1. It finds a free port, and sets the public URL and the port of the server to it.
2. It starts the application module of the project. It reads the configuration file of the project, if one exists.
3. It applies every migration to a new embedded PostgreSQL.
4. It starts the web server. The console directory of the test takes the place of the console setting.

A different process can take the free port before step 4. Then the web server stops with `EADDRINUSE`. The test instance stops the application and starts again from step 1 on a new free port. It tries three ports. After the third `EADDRINUSE`, it closes the database and gives the error to the test.

The new start keeps the embedded PostgreSQL and the master key of the first start. Step 3 then finds no pending migration. A new embedded PostgreSQL takes several seconds on a busy machine, so a new one for each port made a test time out (#888). Only the first database of a test process runs `initdb`. Each later one starts from a copy of that empty data directory (#943).

The runs execute in the background on the in-memory engine, with the system clock. So a console sees each run as on a deployed instance. The environment of the instance holds only the variables that the test gives. The test invites the first person through the identity module of the started application.

The [master key](../../terms/master-key/README.md) is an `env` key with a new random value. A test can give a different key provider instead, for example the `gcp-kms` provider on a fake KMS. The milestone 5 scenario test of the example does that.

### OAuth clients of the test instance

A test never fetches a Client ID Metadata Document from the network. The test instance gives the OAuth server an in-process transport in place of the real one.

```mermaid
flowchart LR
    test["Test"] -->|"access token: email, password, resource"| ti["Test instance"]
    ti -->|"authorize, sign-in, consent, token over HTTP"| auth["OAuth server of identity"]
    auth -->|"client ID"| tr["In-process transport"]
    tr -->|"host under .test"| docs["Documents of the test"]
    tr -.->|"each other host: refused"| net["Network"]
```

- The transport always serves the document of one test client, on the host `clients.zelkova.test`. A test can add more documents. Each client ID must be an HTTPS URL on a host under `.test`, or the start fails.
- An unknown client ID on a `.test` host gets "not found". Each other host gets an error, so no test reads the network.
- The access token method does the flow of an MCP client over HTTP: the authorization request with PKCE, the sign-in, the consent and the token request. It gives a token for the MCP resource or the API resource. If a step fails, the error names that step.
- The account must exist and have a password. The test invites it and accepts the invitation first.

Node's fetch does not act as a browser navigation. So the authorization endpoint answers with a JSON body that holds the next URL, and the method reads both that body and a redirect.

### Browser connections of the test instance

A test of a browser adapter never reaches a real website. The adapter package gives two helpers, and the test instance gives the sessions. Issue #418 added them.

```mermaid
flowchart LR
    test["Test"] -->|"seed, expireSession, completeLogin"| ti["Test instance"]
    ti -->|"worker URL, secret, proxy"| adapter["Browser adapter"]
    adapter --> worker["Test worker: run-server, local Chromium"]
    worker -->|"filter proxy"| site["Fake site on 127.0.0.1"]
```

- The fake site has a login form, an optional one-time code, a cookie session, pages and files. The test can end each session of the site. With `refreshCookie`, each logged-in reply sets a new session cookie, as some sites do.
- The test worker runs the worker script of the package with the local Chromium, on free ports of the loopback address. Its filter proxy is on a free port too. So the test instance gives the proxy to the bind of each adapter, through an option of the application.
- A different process can take a free port before the test worker listens on it. The worker then ends with `EADDRINUSE`, and the test worker starts again on three new free ports. It tries three times (#654).
- The test worker has an IPC channel to the test process. If the test process ends before the close, the worker and its `run-server` stop too (#621).
- A seed writes the owner and the session with no check on the worker. A new owner also changes the record of the scheduled session check in the same transaction (#623). An expiry writes an empty session, so the next session check fails and the run opens a re-login wait.
- A completed login saves the session through the same path as a login of a person, but with no check on the worker. So it answers each re-login wait of the connection in its transaction, and wakes the runs.
- The owner and the person of a login are account IDs. The test instance has no role for each permission, so a test caller cannot become such an account.

## Conclusion

The testing module gives a test the real rules of Zelkova, with only the edges replaced. Two modules in one test file share nothing. A test drives a model through an approval with the same rules as production. A test gets an OAuth access token through the real flow, with no network.
