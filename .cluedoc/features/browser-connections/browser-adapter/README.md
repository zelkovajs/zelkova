---
title: Browser adapter
sources:
  - packages/adapter-browser/src/adapter.ts  # the decorators, the call of an adapter operation and the driver
  - packages/adapter-browser/src/worker.ts  # the shared connection to the worker and the proxy credentials
  - packages/adapter-browser/src/errors.ts  # the map of the errors
  - packages/adapter-browser/src/login.ts  # the command zelkova-browser login
  - packages/adapter-browser/src/install-chromium.ts  # the install commands of the Chromium build
  - packages/adapter-browser/test/adapter.test.ts  # the conformance suite, the allowed origins, the session, the downloads and the errors of a call
  - packages/adapter-browser/test/login.test.ts  # the arguments, the ticket, the Chrome start, a scripted login to a session file, and --cdp-url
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

The command `zelkova-browser login` runs on the computer of the person. It sends no request to the instance. The console gives one command with one ticket. The ticket holds the connection, the instance URL, the login address, the origins, a one-time public key and the expiry, with a checksum. It holds no secret.

```mermaid
sequenceDiagram
    participant U as Person
    participant P as Console
    participant C as Command
    participant B as Installed Chrome
    U->>P: Log in on your computer
    P-->>U: npx ... login --ticket with the instance version
    U->>C: run the command
    C->>C: check the ticket, the expiry, the origins and the path
    C->>B: start with a new profile and a debugging port, then connect over CDP
    U->>B: log in, with 2FA if the site asks
    U->>C: press Enter
    C->>B: read the session
    C->>C: keep the allowed origins, encrypt, write the file with 0600
    C->>B: stop the browser, delete the profile
    U->>P: drop the file into the dialog
```

The command checks the ticket before it starts the browser. A cut or changed copy fails on the checksum. A bad public key fails with a message that states the expected form of the key. An expired ticket fails before the sign-in. The command refuses a path that exists and a path without the JSON extension. By default, it writes the file to the Downloads folder. It keeps no plain copy of the session in a file after its end, and no output holds a cookie. It refuses plain HTTP to a different computer.

The command starts the installed Google Chrome or Chromium as a normal process. It does not use the browser start of `playwright-core`, because some sign-in pages refuse that browser. It looks in `PATH` on Linux, in the Applications folders on macOS and in the program folders on Windows. Without a browser, it names `--executable-path` and `--cdp-url`. The browser gets a temporary profile and a debugging port that Chrome chooses on 127.0.0.1. It also gets a basic password store, so it does not wait for a keyring. The command reads the address of the port from the standard error of the browser. At the end, also after an error, the command stops the process and deletes the profile.

The flags of the person choose the login browser (#805). `--executable-path` chooses a browser program, and each `--browser-arg` adds one argument. `--no-device-bound-sessions` turns off the Chrome features of device-bound session credentials (DBSC) in the constant `DEVICE_BOUND_SESSION_FEATURES`. A bound session needs a key on the login computer, so the session copy on the worker expires. No value from the instance chooses the browser or an argument. Chromium uses only the last `--disable-features` switch, so `browserArgs` merges each list with the DBSC features into one switch. The login view of the console does not use these options, because it runs in the browser of the worker.

With `--cdp-url`, the command starts no browser (#896). It connects to a Chrome that the person started, with `chromium.connectOverCDP`. The address must be on `localhost`, `127.0.0.1` or `[::1]`, because the debugging port gives full control of the browser. The command opens its own context with `newContext`, so it does not read the default profile. `browser.close()` then removes only that context and disconnects. The start flags do not work together with `--cdp-url`.

The login browser can open any page, so the command adds no argument that turns off the sandbox (#830). The command refuses a `--browser-arg` that holds the text `sandbox` or `single-process`. If the browser stops before its port opens and its error text names the sandbox, the command gives a sandbox error. It does not try again without the sandbox. On Ubuntu 23.10 and later, AppArmor blocks the sandbox of a Chromium without an AppArmor profile. Google Chrome has its own AppArmor profile and works.

If Chromium is not on the computer, `startTestWorker` gives the install commands. Each command names the exact version of `playwright-core`, one for npm and one for pnpm.

## Conclusion

The adapter keeps each [run](../../../terms/run/README.md) in its own context and keeps the session fresh. Read the [parent paper](../README.md) for the port, and the guide `docs/site/guides/browser-adapter.md` for the developer view.
