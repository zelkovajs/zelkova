---
title: Browser adapter
sources:
  - packages/adapter-browser/src/adapter.ts  # the decorators, the call of an adapter operation and the driver
  - packages/adapter-browser/src/worker.ts  # the shared connection to the worker and the proxy credentials
  - packages/adapter-browser/src/errors.ts  # the map of the errors
  - packages/adapter-browser/src/login.ts  # the command zelkova-browser login
  - packages/adapter-browser/src/install-chromium.ts  # the install commands of the Chromium build
  - packages/adapter-browser/test/adapter.test.ts  # the conformance suite, the allowed origins, the session, the downloads and the errors of a call
  - packages/adapter-browser/test/login.test.ts  # a scripted login, and a session that fails the check
  - packages/adapter-browser/test/worker-idle.test.ts  # the idle close and the maximum age of the worker connection (#806, #807)
  - packages/adapter-browser/test/worker-reconnect.test.ts  # the one reconnect at newContext (#807)
  - packages/adapter-browser/test/worker-unanswered.test.ts  # the limit on the wait for newContext (#870)
  - packages/adapter-browser/test/worker-half-open.test.ts  # a real half-open WebSocket to the worker (#870)
  - packages/adapter-browser/src/testing.ts  # the fake site and the test worker (#418)
  - packages/adapter-browser/src/local-worker.ts  # the worker script on the local Chromium
  - packages/core/src/data/adapters.ts  # the bind hook of each binding
  - packages/core/src/application.ts  # the browser module before access management at step 6
  - docs/site/guides/browser-adapter.md
---

# Browser adapter

```mermaid
sequenceDiagram
    participant D as Data context
    participant A as Browser adapter
    participant P as Port of the browser module
    participant W as Browser worker
    D->>A: execute(operation, input)
    A->>P: lease, then read the session and its version
    A->>W: new context with the session and the filter proxy
    A->>W: isLoggedIn(page)
    alt the check fails
        A->>P: markExpired(version)
        A-->>D: source_unavailable, credential_rejected
    else the check passes
        A->>P: markActive(version)
        A->>W: the script of the adapter operation
        A->>P: write the new session with the version check
        A-->>D: the result
    end
    A->>W: close the context
    A->>P: release the lease
```

## Abstract

The [browser adapter](../../../terms/adapter/database-adapter/browser-adapter/README.md) package turns a class with a session check and Playwright scripts into a [database adapter](../../../terms/adapter/database-adapter/README.md). Each call runs in a new browser context on the browser worker, with the session of its connection. The package also gives the core a driver for the checks and the login view. Its command line login lets a person log in on their own computer.

## Introduction

A website with no API needs a real browser and the session of a person. The developer writes only the session check and the scripts. The [adapter](../../../terms/adapter/README.md) does the rest: the lease, the session, the context, the filter of the origins, the write-back and the errors. Issue #410 built it.

## Related Work

- [Browser connections](../README.md) — the parent paper: the records, the sessions, the port and the leases.
- [Tools and data contexts](../../tools-and-data-contexts/README.md) — the [data context](../../../terms/data-context/README.md) calls the adapter through `@DataSource`.
- [Adapter kit](../../adapter-kit/README.md) — the contracts `BrowserConnectionAdapter`, `BrowserDriver` and `filterStorageState`.
- [Application](../../application/README.md) — startup step 6 binds each browser adapter.

## Description

### The decorators

`@BrowserAdapter({ kind })` gives back a new database adapter class. Each instance of it makes one instance of the class of the developer, and calls `isLoggedIn` and the methods of the [adapter operations](../../../terms/adapter-operation/README.md) on it. So the name of an adapter operation cannot clash with a method of the adapter. `@BrowserOperation` records the input schema, the output schema and the effect of each method.

### The bind at startup

```
  step 6                                   step 7
  ┌───────────────────────────────┐        ┌────────────────────────┐
  │ create the browser module     │        │ browser.start()        │
  │ access management opens each  │        │ data contexts, runtime │
  │ adapter: bind(port, worker,   │        └────────────────────────┘
  │ settings), then open(null)    │
  │ the driver goes to            │
  │ browser.drivers               │
  └───────────────────────────────┘
```

The port must exist before access management opens the adapters. Access management must exist before the port checks a [permission](../../../terms/permission/README.md). The browser module therefore reads access management only in a call, after startup.

Each adapter gets a port for its own connection only (#824). A call with a different connection name fails with `internal`, and it reads and writes nothing. So a defect in one adapter cannot read or change the session of a different connection.

### The worker connection

All adapters of one process share one connection for each worker address and secret. At a disconnect, the adapter drops the browser, and the next call connects again. The last adapter that closes also closes the connection. A refused connection names the status 401 or 428, never the secret.

Each adapter operation, each session check and each open login view holds the connection. With `browser.workerIdleTimeout`, the connection closes after that time with no hold. The close drops the browser first, so a new call opens a new connection. Without the setting, the connection stays open, and a serverless worker never scales to zero. `browser.workerConnectTimeout` limits each connect. A core before 0.12 sends neither value, and the adapter then waits 30 s for a connect (#806).

```mermaid
stateDiagram-v2
    [*] --> Closed
    Closed --> Open: the first call connects
    Open --> Idle: the last hold ends, with browser.workerIdleTimeout
    Idle --> Open: a new call
    Idle --> Closed: the idle time ends
    Open --> Closed: a disconnect, or the last adapter closes
    Open --> Old: a new call after browser.workerMaxAge
    Old --> Closed: the last hold on it ends
```

With `browser.workerMaxAge`, a new call after that age gets a new connection. Each hold keeps the connection that it got, so an open login view stays on the old connection. The old connection closes after its last hold. For a short time, two connections can be open, and `release` closes both. If `newContext` fails on a browser that lost its connection, the call connects again once. No work of the call started yet (#807).

A platform can end the WebSocket without a close. Playwright sends no keepalive, so it then sees no disconnect, and `newContext` waits forever. So the worker must answer `newContext` within `browser.workerConnectTimeout`. At that limit, the call closes the browser, and the call connects again once. If the new browser does not answer either, the call fails with `connection_failed`. An abort ends the wait at once, and a context that comes later closes (#870).

### The page of the login view

The driver gives the core one page of the login view. The core sends each CDP call to that page, for example the screencast and the input. Some sites open the login form in a popup window. So the driver relays the last open page of the view (#884):

```
 the login page ── window.open ──→ the popup: the screencast and the input move to it
       ↑                                │
       └──────── the popup closes ──────┘  the screencast moves back
```

The driver keeps the parameters of the last `Page.startScreencast`. At each move, it stops the screencast of the old page and starts it on the new page. A late frame of the old page does not go to the core. A navigation of each open page starts the session check. A move to a new page also counts as a navigation, so the core reads the URL of the new page (#885). A popup is a page of the same context, so the filter proxy of the allowed origins applies to it too.

### Errors

A failed session check marks the connection expired and gives `credential_rejected`, with the version that the adapter read. After a script error, a second check on a new page tells an ended session from the other errors. The class can give `signInUrls`, the sign-in pages of its site. An error of `isLoggedIn` or of the script on such a page is also a failed check. So the result is "logged out", not an outage (#835). A page matches when its origin is the same and its path starts with the path of the sign-in URL. The query does not count, so a crafted query cannot fake a match. A network error or a lost browser is `connection_failed`, so a [step](../../../terms/step/README.md) retries. No error holds the text of a Playwright error, because that text can quote the page.

### Test helpers

The entry point `testing` of the package gives a fake site and a local test worker. The test worker runs the same worker script as the container, with the local Chromium and free ports. The fake site takes a free port, or a fixed port for a manual run. The example project uses a fixed port for its fake supplier portal. The [testing module paper](../../testing-module/README.md) states how a test instance uses them.

### Downloads

`ctx.download` reads the file into memory up to `browser.maxDownloadBytes`, and then deletes it on the worker. The content type comes from the reply of the site, because Playwright gives none.

The read starts only after the worker has the whole file. So the adapter stops a larger download on the worker before the file is complete:

- If the reply states a larger length, the adapter cancels the download at once.
- If the reply states no length, the adapter watches the download progress that the browser reports about each 500 ms. At the first report over the limit, it cancels the download.
- One action can start more than one download. Only the progress of the download that the call returns counts. The adapter finds it by its URL.

The worker can thus hold about half a second of the download more than the limit.

After the cancel, Chromium closes its connection to the filter proxy. The proxy then closes its connection to the site, so the site stops the reply (#629).

### The command line login

The command `zelkova-browser login` runs on the computer of the person. It uses the one-time upload code, not a session cookie.

```mermaid
sequenceDiagram
    participant U as Person
    participant C as Command
    participant B as Local Chromium
    participant I as Instance
    U->>C: the upload code, with hidden input
    opt --identity-proxy
        C->>B: open the instance URL in a separate context
        U->>B: sign in to the identity proxy
        U->>C: press Enter
    end
    C->>I: read the connection with the code
    I-->>C: the login address and the allowed origins
    C->>B: open a headed window at the login address
    U->>B: log in, with 2FA if the site asks
    U->>C: press Enter
    C->>B: read the session
    C->>I: send the session of the allowed origins
    alt 503
        I-->>C: no free context or no worker
        U->>C: press Enter to send again
    else other reply
        I-->>C: the new status, or the error
        C->>B: close the window
    end
```

With `--session-file` (#887), the command reads no code and sends no request. The console command line gives it the login address, the origins and a one-time public key. The command encrypts the session of the allowed origins to that key, and writes the file with the mode `0600`. It refuses a path that exists. The person then uploads the file in the console. Without `--session-file`, the command keeps no copy of the session in a file. It prints only its own messages and the messages of the [instance](../../../terms/instance/README.md), so no output holds a cookie or the code. It refuses plain HTTP to a different computer, because the code and the session go over the connection.

An identity proxy, for example Google Cloud IAP, can protect the instance. With `--identity-proxy` (#813), the command first opens the instance URL in a separate browser context, and the person signs in to the proxy there. Each request to the instance then carries the cookies of that context for the request URL. The separate context keeps the proxy cookies out of the session of the site. The command follows no redirect, so the code and the proxy cookies go only to the instance URL.

The flags of the person choose the login browser (#805). `--channel` or `--executable-path` chooses an installed browser, for example Google Chrome, and each `--browser-arg` adds one launch argument. `--no-device-bound-sessions` turns off the Chrome features of device-bound session credentials (DBSC) in the constant `DEVICE_BOUND_SESSION_FEATURES`. A bound session needs a key on the login computer, so the session copy on the worker expires. No value from the instance chooses the browser or an argument. Chromium uses only the last `--disable-features` switch and the last `--enable-features` switch. So `launchOptions` merges the lists of each name with the list of `playwright-core` into one switch. The login view of the console does not use these options, because it runs in the browser of the worker.

With `--cdp-url`, the command starts no browser (#896). It connects to a Chrome that the person started, with `chromium.connectOverCDP`, because some sites refuse a sign-in in a browser that `playwright-core` starts. The address must be on `localhost`, `127.0.0.1` or `[::1]`, because the debugging port gives full control of the browser. The command opens its own context with `newContext`, so it does not read the default profile. `browser.close()` then removes only that context and disconnects. The launch flags do not work together with `--cdp-url`.

The login browser can open any page, so `launchOptions` sets `chromiumSandbox: true` for each browser (#830). Without it, `playwright-core` adds `--no-sandbox`. The command refuses a `--browser-arg` that holds the text `sandbox` or `single-process`. If the launch error holds the sandbox text of `playwright-core` or of Chromium, the command gives a sandbox error. It does not try again without the sandbox. On Ubuntu 23.10 and later, AppArmor blocks the sandbox of the Chromium of `playwright-core`. Google Chrome with `--channel chrome` has its own AppArmor profile and works.

An API reply of 401 means that the code is not valid, because the API takes no other credential. A redirect, 401 or 403 with no API error comes from a server in front of the instance, and its error names `--identity-proxy`. With the flag, the error asks for a new sign-in to the proxy. For a 401 reply, the command prints its own message, and the message asks for a new code one time (#709). If Chromium does not start, the command and `startTestWorker` give the same install commands. Each command names the exact version of `playwright-core`, one for npm and one for pnpm.

## Conclusion

The adapter keeps each [run](../../../terms/run/README.md) in its own context and keeps the session fresh. Read the [parent paper](../README.md) for the port, and the guide `docs/site/guides/browser-adapter.md` for the developer view.
