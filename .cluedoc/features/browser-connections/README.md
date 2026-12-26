---
title: Browser connections
sources:
  - packages/core/src/browser/
  - packages/adapter-kit/src/browser.ts  # the port, the driver contract and the session filter
  - packages/core/src/contracts/browser.ts  # the wire types of /v1/browser-connections
  - packages/core/src/access/current.ts  # the caller of the current operation
  - packages/core/src/server/api.ts  # the routes of /v1/browser-connections
  - packages/core/src/application.ts  # the checks at step 2, the bind at step 6 and the start at step 7
  - packages/adapter-kit/src/session-file.ts  # the encryption of a session file
  - docs/decisions/0008-browser-worker-and-login-view.md
  - docs/decisions/0012-session-file.md
---

# Browser connections

```mermaid
flowchart LR
    code["Application module: browser adapters"]
    person["Owner or administrator"]
    cli["Command line: session file"]
    subgraph module["Browser module"]
        sync["Start: sync the rows"]
        api["Connection records: list, read, change, log out"]
        files["Session file keys: X25519, 30 minutes, one use"]
        check["Upload check: lease, then session check"]
        port["Port: lease, read, write, mark"]
        leases["Context leases: limit and queue"]
        view["Login view: screencast and input"]
    end
    adapter["Browser adapter"]
    access["Access management: connections:name"]
    rows[("browser_connections: session encrypted")]
    leaseRows[("browser_leases")]
    codeRows[("browser_upload_codes")]

    code --> sync --> rows
    person -->|"/v1/browser-connections"| api --> rows
    person --> files --> codeRows
    cli -->|"encrypted file, uploaded by the person"| files --> check --> api
    check -->|"driver of the adapter"| adapter
    adapter --> port
    port -->|"permission check"| access
    port --> leases --> leaseRows
    port -->|"version check"| rows
    person -->|"WebSocket"| view --> leases
    view -->|"save as a login"| rows
```

## Abstract

The browser module keeps the record and the session of each [browser connection](../../terms/browser-connection/README.md). A browser connection is one login to a website that has no API. The module gives each [browser adapter](../../terms/adapter/database-adapter/browser-adapter/README.md) a port for the session, and it limits the live browser contexts of each connection.

## Introduction

A website with no API needs a browser and a login session. The session is a credential that changes: a site can refresh its cookie on each page. So the [secret store](../../terms/adapter/secret-store/README.md), which only reads, cannot hold it. The browser module writes the session itself, in the system store, encrypted with a [data key](../../terms/data-key/README.md).

Many sites end the other sessions of one account. So the module lets only a set number of browser contexts live for one connection, across all [instances](../../terms/instance/README.md). A person gives a new session through the web API, an encrypted session file of the command line, or the login view. #912 removed the upload code of the command line. When a session expires during a [run](../../terms/run/README.md), the module gives the runtime the rule of a [re-login wait](../../terms/wait/README.md), and a saved session ends that wait. With the scheduler, the module also runs the session check on a schedule. This paper describes the part of milestone 7 that exists now. The [browser adapter](browser-adapter/README.md) package uses the port.

Each adapter gets a port that accepts only the name of its own connection (#824). A call with a different name fails with `internal`, and it reads and writes nothing.

## Related Work

- [Zelkova](../../README.md) — the parent paper: the whole core.
- [Browser adapter](browser-adapter/README.md) — the child paper: the [adapter](../../terms/adapter/README.md) package that calls the port.
- [Access management](../access-management/README.md) — the check of the [permission](../../terms/permission/README.md) of the connection before each browser [operation](../../terms/operation/README.md).
- [System store](../system-store/README.md) — the data keys that encrypt the session, the advisory locks and the retention job.
- [Tools and data contexts](../tools-and-data-contexts/README.md) — a browser adapter is a [database adapter](../../terms/adapter/database-adapter/README.md) of a [data context](../../terms/data-context/README.md).
- [Adapter kit](../adapter-kit/README.md) — the shared contracts: the port, the driver and the filter of a session.
- [Web server](../web-server/README.md) — the routes.
- [Logger](../logger/README.md) — the admin entries of each change.
- [Application](../application/README.md) — the checks at startup and the order of the modules.
- [Workflow runs](../workflow-runs/README.md) — the re-login wait: the runtime opens it, and a saved session ends it.
- [Console](../console/README.md) — the Connections page, the "Log in" link of a re-login wait, and the expired connections in the Inbox.
- [Chat session manager](../chat-session-manager/README.md) — `notify` adds the re-login notice to the outbox of each linked registration.
- [Scheduler](../scheduler/README.md) — the record of the session check of each connection, and the tick that starts its run.

## Description

### The record of a connection

The code declares the name, the adapter, the allowed origins, the login address and the context limit of each connection. The record adds the owner, the status, the check setting, the last check and the session. A connection name has no underscore, because the permission of the connection must match the permission pattern.

```
  code (each start)               record (each change)
  ┌──────────────────────┐        ┌──────────────────────────────┐
  │ name, adapter        │──sync─►│ owner        status          │
  │ allowed origins      │        │ check        last check      │
  │ login address        │        │ session (encrypted), version │
  └──────────────────────┘        │ in use                       │
                                  └──────────────────────────────┘
```

At startup step 2, the module checks each browser adapter: the name, each origin, and the login address on an allowed origin. It refuses a login address that holds a user or a password, because the API and the console show that address (#950). It declares one permission for each connection, so a [role](../../terms/role/README.md) must grant it. At the start of step 7, the module adds a row with the status "needs-login" for each new connection. It marks each row that the code no longer declares as not in use, and it keeps the session of that row. It also removes a user and a password from each stored login address, because an older release accepted them (#953).

An `http:` origin sends the session cookies from the worker to the site in clear text. So, after step 2, the instance writes one warning for each `http:` origin of each connection (#823). An origin of a loopback host gives no warning. The warning names the connection and the origin, and the instance still starts. The [browser worker](../application/browser-worker/README.md) paper states what a loopback host is.

### The status

```mermaid
stateDiagram-v2
    [*] --> needs_login: new connection
    needs_login --> active: a person saves a session
    active --> expired: mark expired, same version
    expired --> active: mark active, same version
    expired --> active: a person saves a session
    active --> needs_login: log out
    expired --> needs_login: log out
```

### The version of the session

Each save adds 1 to the version of the session. A write-back from a run gives the version that it read. If a different run or a login saved first, the write fails with a conflict, and the stored session stays. The port writes a conflict log entry with the connection name. A save from a person has no version check, because a login replaces each older session. A log out also adds 1, so a run that read the old session cannot mark the connection active again.

### The filter of a session

Before each save, the module keeps only the state of the allowed origins. It keeps a cookie if the host of an allowed origin matches the cookie domain by the rule of RFC 6265. It keeps a local storage entry if its origin is on the list. The adapter package uses the same filter.

### The context leases

```mermaid
sequenceDiagram
    participant A as Browser adapter
    participant P as Port
    participant L as Leases
    participant DB as browser_leases
    A->>P: lease(connection)
    P->>P: check connections:name for the caller of the operation
    loop until a context is free
        P->>L: try
        L->>DB: advisory lock, delete expired, count
        alt count below the limit
            L->>DB: insert the lease
        else
            L-->>L: wait for a release notice or one second
        end
    end
    A->>L: release
    L->>DB: delete, notify
```

A lease waits up to the queue timeout. While a login view of the connection is open, it waits up to the login view timeout instead. If a login view is open and no context is free, the check lease of an upload fails at once. The holder renews its lease every third of the lease life. A lease of an instance that stopped ends at its expiry time. Only one login view lease can exist for one connection.

### The session file

The command line writes the session to an encrypted file (#887). The owner or an administrator then uploads the file in the console, in a session. [Decision 0012](../../../docs/decisions/0012-session-file.md) states the design.

```mermaid
sequenceDiagram
    participant P as Person
    participant C as Console
    participant I as Instance
    participant K as Command
    C->>I: POST .../session-file-keys
    I->>I: an X25519 key pair, the private key encrypted in browser_upload_keys
    I-->>C: the public key and a ticket
    P->>K: the command with the ticket
    K->>K: log in, keep the allowed origins, encrypt, write the file with 0600
    P->>C: drop the file into the dialog
    C->>I: PUT .../session-file
    I->>I: mark the code used, decrypt, then the check of an upload
    I->>I: delete the private key
```

- The code row of a file has the SHA-256 of its public key as `code_hash`. The private key lives in `browser_upload_keys`, bound to that row. The table `browser_upload_codes` keeps its name from the upload code mode that #912 removed.
- The key works for one upload of one connection, for `SESSION_FILE_TTL_MS`: 30 minutes. A wrong connection does not use the key. A changed file uses it.
- After the upload, the module deletes the private key. With no lease or no worker, the key and the code stay valid. The retention job deletes a key at its next run after the expiry.
- The encryption is X25519, HKDF-SHA256 and AES-256-GCM of `node:crypto`. The associated data holds the connection name.
- The ticket holds the connection, the public URL, the public key, the login address, the origins and the expiry, with a checksum of four bytes. It holds no secret. The reply also holds the command, with the version of the instance.

### The check of an upload

The module saves an uploaded session only after the session check of the adapter passes on the browser worker. Each upload goes through the check: a session file, or a `storageState` in a session.

```mermaid
flowchart TD
    up["An upload arrives"] --> used["Session file: mark the key used"]
    used --> lease["Take a check lease for the person"]
    lease -->|"no free context, an open login view or no worker"| back["Make the key valid again: 503"]
    lease --> run["Session check on the worker"]
    run -->|"fails"| bad["Save nothing: 400 invalid_input"]
    run -->|"passes"| save["Save the filtered state, answer the re-login waits"]
```

A failed check keeps the stored session and the status. The key of a session file stays used, so the person logs in again with a new command line. If the module gets no lease or no worker, the key becomes valid again, and the person uploads the file again. An open login view that holds the last free context gives the 503 at once, so the upload does not wait for the view. A connection that the code no longer declares has no session check, so its upload is invalid.

### The re-login wait

At startup step 7, the module gives its rule source to the runtime. When a session check fails in a [step](../../terms/step/README.md), the runtime asks the source, in the transaction of the insert of the wait. The source locks the row of the connection `for share` and gives one of these results:

| Result | When |
| --- | --- |
| `null` | The name is not a declared connection. The error stays an ordinary error. |
| `'retry'` | The stored version is newer than the version in the error: a person saved a session after the failed check. |
| `{ account: <owner>, humanOnly: true }` | The connection has an owner, and the [account](../../terms/account/README.md) of the owner is active. |
| `{ permission: 'zelkova:adapters', humanOnly: true }` | The connection has no owner, or the owner is suspended. The `wait` entry holds `noOwner: true`. |

Each save of a session from a person calls `relogins.answer` in its transaction. So the save and the answers of the open re-login waits of the connection commit together. After the commit, the module calls `relogins.wake`, and the runtime wakes each run. A write-back of a run never answers a wait.

### The re-login notice

At startup step 7, the application gives `chat.notify` to the module. Only the change of a connection from `active` to `expired` sends the notice:

1. `markExpired` changes the row only if the status is `active` and the version matches. It sets `expired_at`.
2. If the row changed and the connection has an owner, the module calls `notify` for the owner.
3. The text is "Log in to <connection> again.", and the link is the login view.
4. The key is `relogin:<connection>:<expired_at>`, so one expiry gives one notice, also for many waiting runs.

A failed `notify` writes a `warn` line, and the operation goes on. A suspended owner gets no item, because `notify` skips an account that is not active. A connection with the status `needs-login` gets no notice, because its row never changes to `expired`. The notice holds no session data.

### The login view

`login-view.ts` runs one login view (#417). The server route opens it for the owner or `zelkova:adapters`, in a session, from an allowed origin. The view gets the stored session only for the person of the last login, in the column `session_login_by`. Each other person starts with an empty context, so the view never shows the account of a different person (#816).

The right of the person can go while the view is open (#822). So every 5 seconds, and before each save, the view checks the person again. The server route gives the check of the session. The module checks that the account is active and that the person is the owner or holds `zelkova:adapters`. If the check fails or throws, the view ends with `error`, saves nothing and releases its lease. The check does not wait for the session check of the site.

```mermaid
sequenceDiagram
    participant C as Console
    participant M as Browser module
    participant D as Driver of the adapter
    C->>M: openLoginView(viewport)
    M->>M: lease "login-view", start entry
    M->>D: openLoginView(session of this person or null, viewport)
    M->>D: Page.startScreencast
    loop each frame
        D-->>M: frame
        M->>D: Page.screencastFrameAck
        M-->>C: JPEG
    end
    C->>M: input event
    M->>D: Input.* call, in order
    M->>D: loggedIn(), after a navigation and every 5 seconds
    D-->>M: filtered state
    M->>M: save as a login, end entry "saved"
    M-->>C: saved
```

- The lease allows one view for each connection. A different person gets `busy` with the display name of the holder. A new view of the same person on this instance replaces the old one, for example after a reload of the page.
- The view ends at a saved session, a cancel, a closed WebSocket, `browser.loginViewTimeout` or an error. At each end, it closes the context, writes the end entry with the result and releases the lease.
- A new frame listener gets the last frame at once, because a still page sends no new frame.
- A popup of the site becomes the page of the view until it closes. The [browser adapter](browser-adapter/README.md#the-page-of-the-login-view) moves the screencast and the input (#884).
- After each navigation, the view reads `Page.getNavigationHistory` and sends `page` with the URL and the history in each direction. After each frame, it reads `Page.getLayoutMetrics` and sends `scroll` with the scroll position and the size of the page. It sends only a change, and a new listener gets the last ones at once (#885). Chromium can send the navigation event before its history shows the new entry, or refuse the read for a moment. So the view reads the history again every 50 ms until it changes, for at most 2 seconds (#906).
- `back` and `forward` move the page to the next entry of its own history with `Page.navigateToHistoryEntry`. The console gives no URL, and the filter proxy still refuses each origin that the connection does not allow. The history leaves out the `about:blank` entries before the first page of the site.
- `scroll` from the console runs `window.scrollTo(x, y)`. The core makes the script from two numbers that the input schema checks.
- `copy` from the console reads the selected text of the page with one fixed `Runtime.evaluate` script, in the order of the input events (#910). The view answers with `copied`. A focused `input` or `textarea` gives the selected part of its value, and a password field gives no text. The view cuts the text to `LOGIN_VIEW_MAX_TEXT`. It reads the selection only after a `copy`. The input schema refuses a `copied` message from the console.
- `close` of the module closes each open view before it releases the leases.
- No entry holds a frame, a key, a pasted or copied text or the session.

### The session check on a schedule

The check setting of a connection is a cron expression and a time zone. For a connection with a check setting, an owner and `in_use`, the module keeps one record `browser:<connection>` through the [scheduler](../scheduler/README.md). The record runs the built-in [workflow](../../terms/workflow/README.md) `zelkova.browser.check-session` as the owner, with `missed: 'skip'` and `overlap: 'skip'`. `setCheck` and `setOwner` change the record in their transaction. `setOwner` with a different owner also deletes the session, as a log out does, because the session is the login of the old owner (#817). At startup step 7, `useSchedules` makes each record agree with its row.

A suspension of the owner pauses the record, and a reactivation does not turn it on again. The view of the connection then shows `check.paused: true`. The module reads it from the `schedules` row of the record, so the view needs no column of its own (#607). A save of the check setting or of the owner, or a start, turns the record on again while the owner is active.

```
 tick ── router.submit(managedBy: 'browser') ── run as the owner
                                                   |
 step "check": lease 'check' → read → BrowserDriver.check(state)
     state passes ─→ last_check ok → write back → markActive
     state fails  ─→ last_check failed → markExpired → credential_rejected
                                                   |
                                     the runtime opens a re-login wait
```

The step needs no `connections:<name>`, because it runs only the session check. With no session, the check fails with no context. A `conflict` of the write-back keeps the newer session and its status. An error of the driver leaves the status and the last check, and the step retries. The router lists the built-in workflow to nobody, and starts it only from its record.

### The secrecy of the session

The session appears in no log entry, no reply and no error. A reply gives only the time and the account of the last save. An error of a bad state names only the paths of the problems, not the values.

## Conclusion

The browser module is the store and the gate of each website login. Read [Access management](../access-management/README.md) for the permission check.
