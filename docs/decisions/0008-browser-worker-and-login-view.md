# 0008. The browser worker and the login view

- Issue: #407
- Date: 2026-12-10
- Status: decided, with one manual part still to do. The automated checks passed on
  2026-12-10. A person must still watch the login view and type with a real Korean
  input method (check 6). The part "Not checked" lists that part and the other gaps.

## Question

Milestone 7 automates a website through a real browser. Issues #408 to #418 build it.
They need answers to these questions first:

1. The worker image, the version rule between client and server, the start time and
   the memory of one context.
2. What the core gets when the worker process ends during a run.
3. How the worker accepts connections only from the core.
4. `storageState` with cookies, localStorage and IndexedDB, and how to keep only the
   state of the allowed origins.
5. How to block each request to an origin that is not on the list of a connection.
6. A CDP screencast of a page on a remote browser, with mouse, keys and Korean text
   relayed back.
7. The transport between the console and the core: `@fastify/websocket`, or
   server-sent events with `POST` for the input.
8. How the runtime runs a step again after a re-login wait, on DBOS and on the
   in-memory engine.
9. A download from the remote browser, with no copy on the worker.
10. Steel Browser beside plain `run-server`.

WHITEPAPER.md, section Milestones, part 7, and issue #407 state the checks.

## Result

| Check | Result |
| --- | --- |
| 1. Image, versions, start, memory | **`mcr.microsoft.com/playwright:v1.65.1-noble` with `playwright-core` 1.65.1 installed in it.** The client and the server must have the same major and minor version. The worker took 0.7 to 1.5 s from `docker run` to the first connect. One context with one page of the test site took 24 to 26 MiB. |
| 2. The end of the worker | **Pass.** The operation in progress fails within 0.3 s with `Target page, context or browser has been closed`. The core process continues, and no promise rejection stays unhandled. |
| 3. The protection of the worker | **A gate with a secret header in front of `run-server`, a private network with no published port, and no `--unsafe`.** A secret `--path` is not enough: `run-server` gives its path to `GET /json`. A process on the Docker host reaches the private network, so the gate is necessary. |
| 4. `storageState` | **Pass.** With `{ indexedDB: true }`, the state holds the HttpOnly cookie, localStorage and IndexedDB. A filter by cookie domain and by origin keeps only the allowed origins. |
| 5. The allowed origins | **A filter proxy in the worker container, one list for each context.** `context.route` does not see the second request of a redirect or a WebSocket. The proxy saw each HTTP request and each WebSocket of the trial. WebRTC goes around it. |
| 6. The screencast | **Pass.** About 60 frames each second with an animation, and none on a still page. From an input in the view to the next frame, the median was 26 to 72 ms on one computer. Korean text with `Input.insertText` reaches the page and shows correctly. |
| 7. The transport | **`@fastify/websocket`.** The delay of the two transports was the same within the noise. The WebSocket sends binary frames and keeps the input in order on one connection. |
| 8. The step after a re-login wait | **Pass on DBOS and on an in-memory engine with the rules of `memory-executor.ts`.** The attempt after the wait is `<step>#<n+1>`. The retry limit compares the attempts minus the re-login waits with `attempts`. |
| 9. A download | **Pass.** `download.createReadStream()` gives the bytes. After `download.delete()` or `context.close()`, the worker holds no copy. |
| 10. Steel Browser | **Not chosen.** Its API has no credential, it keeps one live session, it changes the user agent, and a download over CDP gave 0 bytes. |

The worker is plain `run-server` on the official Playwright image. The login view uses
the CDP screencast, not noVNC. The console and the core use a WebSocket.

## Versions

| Part | Version | Licence |
| --- | --- | --- |
| `playwright-core` (npm) | 1.65.1 (client and server) | Apache-2.0 |
| Chromium in the Playwright image | 159.0.8154.6 | BSD-3-Clause and others (Chromium) |
| Playwright image | `mcr.microsoft.com/playwright:v1.65.1-noble`, 3,670,146,822 bytes unpacked | Apache-2.0 (the Dockerfile). The image holds Ubuntu packages under their own licences. |
| `@fastify/websocket` (npm) | 11.3.8 | MIT |
| `ws` (npm, a dependency of `@fastify/websocket`) | 8.23.1 | MIT |
| `fastify` (npm) | 5.12.8, as in the core | MIT |
| Steel Browser | 0.5.6, image `ghcr.io/steel-dev/steel-browser@sha256:25b1a55e5d61…`, built 2026-12-09, 3,859,047,137 bytes unpacked, Chromium 156.0.8078.129 | Apache-2.0 |
| noVNC | Not installed. The trial read its licence only. | MPL-2.0 for the core library. BSD-2-Clause for the HTML and CSS files. |
| Browserless | Not installed, and not a dependency | SSPL-1.0 or a commercial licence |
| `@dbos-inc/dbos-sdk` | 5.7.0, as in the core | MIT |
| `@electric-sql/pglite` | 0.6.0, as in the core | Apache-2.0 |
| Node.js | v24.23.0 | MIT |
| Docker | 29.10.1 | Apache-2.0 |

The licences come from the `package.json` of each package, the `LICENSE` file of each
repository, and the GitHub API on 2026-12-10. Browserless states
`SSPL-1.0 OR Browserless Commercial License`. Zelkova does not use Browserless.

`@fastify/websocket` 11.3.8 depends on `ws`, `duplexify` and `fastify-plugin`. With
all their dependencies, it brings 13 packages, each under MIT or ISC. The lockfile of
the repository already has two of them, `fastify-plugin` and `inherits`.

## The trial

The trial is in `trials/0008-browser-worker/`. It has its own `package.json` and its
own lockfile, outside the pnpm workspace. `README.md` there states how to run it.

- `site.mjs` is the test site on `localhost`, with three origins:
  `portal.localhost`, `sso.localhost` and `other.localhost`.
- `worker.mjs` runs checks 1 to 5 and 9 against `run-server` in Docker.
- `filter-proxy.mjs` is the filter proxy of check 5.
- `gate.mjs` is the gate of the worker port of check 3.
- `screencast.mjs` runs checks 6 and 7. A local headless Chromium plays the person.
- `relogin.mjs` runs check 8 on DBOS on PGlite and on an in-memory engine.
- `steel.mjs` runs check 10.
- `checks.mjs` runs the four scripts.

The trial uses no real website and no real account. Each published port of each
container binds 127.0.0.1 only. The worker of the private network in check 3 publishes
no port. It listens on its address in that network. For check 10, the test site
listens on the address of the Docker bridge on the host. The trial changes no file in
`packages/`.

## Evidence

`node checks.mjs` ran on 2026-12-10 on one Linux computer with 12 CPU threads and
31 GiB of memory. Other work ran on the same computer at the same time, so each time
below is a sample, not a benchmark. Each script gave `RESULT: all checks passed`.
These are the lines. Each PASS line and each long INFO line has no JSON detail at its
end. `...` marks a cut INFO line:

```text
== worker.mjs
INFO check 1: the image {"image":"mcr.microsoft.com/playwright:v1.65.1-noble","bytes":3670146822,"client":"playwright-core 1.65.1"}
INFO check 1: the browser of the worker {"version":"159.0.8154.6"}
INFO check 1: the time from docker run to the first connect, playwright-core installed, ms {"runs":[1490,1345,1359]}
INFO check 1: the time from docker run to the first connect, npx -y playwright-core, ms {"ms":3576}
PASS check 1: client 1.65.1 and server 1.65.2 work (the rule: the same major and minor version)
PASS check 1: client 1.65.1 and server 1.64.1 fail (the rule: the same major and minor version)
INFO check 1: the RSS of the processes in the worker with five contexts, MiB by command (the node lines are run-server and the filter proxy of check 5) ...
INFO check 1: the memory of the worker container, MiB (docker stats) ...
INFO check 1: the memory of one context with one page of the test site, MiB {"first":26,"meanOfNextFour":24}
PASS check 2: the operation in progress fails at once when the worker ends
PASS check 2: the browser reports disconnected
PASS check 2: a later call on the old browser fails
PASS check 2: a new connect to the stopped worker fails
PASS check 2: the process continues, and no promise rejection is unhandled
PASS check 3: a connect with a different path fails
PASS check 3: a connect to / fails
INFO check 3: a plain HTTP GET of the secret path {"status":200}
PASS check 3: run-server answers GET /json with its secret path, so the path is not a secret
PASS check 3: run-server prints its URL with the secret path to stdout
PASS check 3: gate: a connect with the secret in the Authorization header works
PASS check 3: gate: a connect without the secret fails
PASS check 3: gate: a connect with a wrong secret fails
PASS check 3: gate: GET /json gets 404
PASS check 3: gate: the stdout of the worker holds no secret
PASS check 3: run-server without --unsafe ignores the args of a client (no debug port opens)
PASS check 3: a process on the Docker host reaches the container address on the internal network, and gets a browser with the secret
PASS check 3: a process on the Docker host without the secret does not get a browser
PASS check 3: a container on the same internal network reaches the worker
PASS check 3: a container on the default bridge does not reach the worker
PASS check 4: the state holds the HttpOnly cookie
PASS check 4: the state holds localStorage
PASS check 4: the state holds IndexedDB only with { indexedDB: true }
INFO check 4: the size of the state, bytes of JSON {"withoutIndexedDB":511,"withIndexedDB":719,"allowedOriginsOnly":483}
PASS check 4: the filter removes the cookie and the localStorage of other.localhost
INFO check 4: a cookie names a host, not a port {"domain":"portal.localhost"}
PASS check 4: the loaded cookie logs the new context in
PASS check 4: the loaded localStorage is there
PASS check 4: the loaded IndexedDB record is there
PASS check 4: the new context has no cookie of other.localhost
PASS check 5: context.route alone does not stop the second hop of a redirect (a navigation and an image)
PASS check 5: context.route alone does not stop a WebSocket
PASS check 5: a CDP Fetch session on the page stops each hop of a redirect
PASS check 5: proxy: a redirect to a different origin gets no request through
PASS check 5: proxy: an image, an image behind a redirect and a fetch get no request through to a different origin
PASS check 5: proxy: a navigation to a different origin gets the 403 of the proxy, not the page
PASS check 5: proxy: a popup with a redirect to a different origin gets no request through
PASS check 5: proxy with <-loopback>: a page cannot reach a port on 127.0.0.1 of the worker
PASS check 5: proxy: a login through sso.localhost fails when sso.localhost is not on the list
PASS check 5: proxy: the same login works when the list has both origins
INFO check 5: the cookies after a login through two origins ["sso@sso.localhost","sid@portal.localhost"]
PASS check 5: proxy: the fetch of a service worker gets no request through to a different origin
INFO check 5: with serviceWorkers block, the registration {"state":null}
PASS check 5: proxy: the WebSocket to the same origin works, and the one to a different origin never connects
PASS check 5: proxy: a list without the right password gets no request through
INFO check 5: the lines of the proxy log ...
INFO check 9: download.path() on a remote browser {"error":"Path is not available when connecting remotely. Use saveAs() to save a local copy."}
PASS check 9: createReadStream gives the bytes of the file
PASS check 9: the worker holds the file before download.delete() and no file after it
PASS check 9: a stream that stops at a size limit, then delete(), leaves no file
PASS check 9: context.close() removes a download that nobody deleted
RESULT: all checks passed
== screencast.mjs
PASS check 6: context.newCDPSession(page) works on a browser of chromium.connect
PASS check 7: the WebSocket refuses a different Origin with 403
PASS check 7: the WebSocket accepts its own origin
INFO check 6: the browser of the viewer (local) and of the worker {"viewer":"159.0.8154.6","worker":"159.0.8154.6"}
PASS check 6 [ws round 1]: keys with Input.dispatchKeyEvent reach the page ("abc" and Backspace give "ab")
PASS check 6 [ws round 1]: Korean text with Input.insertText reaches the page
INFO check 6: the last frame after the Korean text is in korean-frame.jpg {"bytes":17625}
PASS check 6 [ws round 1]: an input method composition in the hidden textarea of the view gives its text on the page
PASS check 6 [ws round 1]: a paste in the view reaches the page as text
PASS check 6 [ws round 1]: Ctrl+A with the modifier bit selects the whole field
PASS check 6 [ws round 1]: Enter submits the form
PASS check 6 [ws round 1]: a double click with clickCount 2 selects a word
PASS check 6 [ws round 1]: a drag with mouseMoved selects text
PASS check 6 [ws round 1]: the wheel with mouseWheel scrolls the page
INFO check 6 [ws round 1]: the time from a key event in the viewer to the next frame on its screen, ms {"n":30,"median":49,"p90":55,"max":64}
INFO check 6 [ws round 1]: the time from a mouse event (move, down or up) in the viewer to the next frame on its screen, ms ...
PASS check 6 [ws round 1]: each click with Input.dispatchMouseEvent reaches the page
INFO check 6 [ws round 1]: frames on the viewer with an animation {"perSecond":59.6,"meanFrameBytes":19492}
INFO check 6 [ws round 1]: frames on the viewer with no change on the page {"perSecond":0,"meanFrameBytes":0}
PASS check 7 [ws round 1]: the viewer works under the Content-Security-Policy of the console, with no violation
PASS check 6 [sse round 1]: keys with Input.dispatchKeyEvent reach the page ("abc" and Backspace give "ab")
PASS check 6 [sse round 1]: Korean text with Input.insertText reaches the page
PASS check 6 [sse round 1]: an input method composition in the hidden textarea of the view gives its text on the page
PASS check 6 [sse round 1]: a paste in the view reaches the page as text
PASS check 6 [sse round 1]: Ctrl+A with the modifier bit selects the whole field
PASS check 6 [sse round 1]: Enter submits the form
PASS check 6 [sse round 1]: a double click with clickCount 2 selects a word
PASS check 6 [sse round 1]: a drag with mouseMoved selects text
PASS check 6 [sse round 1]: the wheel with mouseWheel scrolls the page
INFO check 6 [sse round 1]: the time from a key event in the viewer to the next frame on its screen, ms {"n":30,"median":48,"p90":65,"max":71}
INFO check 6 [sse round 1]: the time from a mouse event (move, down or up) in the viewer to the next frame on its screen, ms ...
PASS check 6 [sse round 1]: each click with Input.dispatchMouseEvent reaches the page
INFO check 6 [sse round 1]: frames on the viewer with an animation {"perSecond":59.2,"meanFrameBytes":19666}
INFO check 6 [sse round 1]: frames on the viewer with no change on the page {"perSecond":0,"meanFrameBytes":0}
PASS check 7 [sse round 1]: the viewer works under the Content-Security-Policy of the console, with no violation
PASS check 6 [ws round 2]: keys with Input.dispatchKeyEvent reach the page ("abc" and Backspace give "ab")
PASS check 6 [ws round 2]: Korean text with Input.insertText reaches the page
INFO check 6 [ws round 2]: the time from a key event in the viewer to the next frame on its screen, ms {"n":30,"median":46,"p90":60,"max":66}
INFO check 6 [ws round 2]: the time from a mouse event (move, down or up) in the viewer to the next frame on its screen, ms ...
PASS check 6 [ws round 2]: each click with Input.dispatchMouseEvent reaches the page
INFO check 6 [ws round 2]: frames on the viewer with an animation {"perSecond":59.3,"meanFrameBytes":27424}
INFO check 6 [ws round 2]: frames on the viewer with no change on the page {"perSecond":0,"meanFrameBytes":0}
PASS check 7 [ws round 2]: the viewer works under the Content-Security-Policy of the console, with no violation
PASS check 6 [sse round 2]: keys with Input.dispatchKeyEvent reach the page ("abc" and Backspace give "ab")
PASS check 6 [sse round 2]: Korean text with Input.insertText reaches the page
INFO check 6 [sse round 2]: the time from a key event in the viewer to the next frame on its screen, ms {"n":30,"median":52,"p90":69,"max":70}
INFO check 6 [sse round 2]: the time from a mouse event (move, down or up) in the viewer to the next frame on its screen, ms ...
PASS check 6 [sse round 2]: each click with Input.dispatchMouseEvent reaches the page
INFO check 6 [sse round 2]: frames on the viewer with an animation {"perSecond":58.1,"meanFrameBytes":27424}
INFO check 6 [sse round 2]: frames on the viewer with no change on the page {"perSecond":0,"meanFrameBytes":0}
PASS check 7 [sse round 2]: the viewer works under the Content-Security-Policy of the console, with no violation
RESULT: all checks passed
== relogin.mjs
PASS check 8 [memory, case A]: the step result is the result of the attempt after the login
PASS check 8 [memory, case A]: the replay during the wait runs no attempt again
PASS check 8 [memory, case A]: the attempts after the wait continue the numbers, with attempts: 1
PASS check 8 [memory, case B]: the step result is the result of the attempt after the login
PASS check 8 [memory, case B]: the replay during the wait runs no attempt again
PASS check 8 [memory, case B]: the attempts after the wait continue the numbers, with attempts: 2
PASS check 8 [DBOS, case A]: the step result is the result of the attempt after the login
PASS check 8 [DBOS, case A]: the restart during the wait runs no attempt again
PASS check 8 [DBOS, case A]: the attempts after the wait continue the numbers, with attempts: 1
INFO check 8 [DBOS]: the step names of the workflow in case A ...
PASS check 8 [DBOS, case B]: the step result is the result of the attempt after the login
PASS check 8 [DBOS, case B]: the restart during the wait runs no attempt again
PASS check 8 [DBOS, case B]: the attempts after the wait continue the numbers, with attempts: 2
RESULT: all checks passed
== steel.mjs
INFO check 10: the Steel image ...
INFO check 10: the time from docker run to /v1/health ok, ms {"ms":3131}
INFO check 10: the memory of the Steel container, idle, MiB {"idle":385}
INFO check 10: POST /v1/sessions with no credential ...
PASS check 10: the Steel API accepts a request with no API key
INFO check 10: GET /v1/sessions {"count":1}
INFO check 10: chromium.connectOverCDP {"ms":164,"version":"156.0.8078.129","contexts":1}
PASS check 10: storageState over CDP holds the cookie, localStorage and IndexedDB
INFO check 10: what a page sees in the Steel browser ...
INFO check 10: the memory of the Steel container with one session and one page, MiB {"used":542}
PASS check 10: createReadStream of a download over CDP to Steel gives 0 bytes
INFO check 10: GET /v1/sessions/{id}/files after the download {"data":[]}
INFO check 10: the live view sessionViewerUrl with no credential {"url":"/","status":200,"type":"application/json; charset=utf-8"}
INFO check 10: the live view debugUrl with no credential {"url":"/v1/sessions/debug","status":200,"type":"text/html; charset=utf-8"}
INFO check 10: a second POST /v1/sessions while the first one is live ...
RESULT: all checks passed
RESULT: all scripts passed
```

The round 3 review changed three checks after this run. A second `node checks.mjs`
on the same day passed each check but one. The service worker check then also asked
for the text `sw blocked`, and the page got `sw reached other`. The cause is the opaque
reply of the proxy. So the check now reads the proxy log. After that change,
`node worker.mjs` passed each check. These are the new lines of the two runs:

```text
PASS check 5: proxy with <-loopback>: the proxy blocks a request of a page to a port on 127.0.0.1 of the worker
PASS check 5: proxy: the proxy blocks the fetch of a service worker to a different origin
PASS check 8 [memory, case A]: the run calls the operation once for each attempt
PASS check 8 [memory, case B]: the run calls the operation once for each attempt
PASS check 8 [DBOS, case A]: the run calls the operation once for each attempt
PASS check 8 [DBOS, case B]: the run calls the operation once for each attempt
```

## Check 1: the image, the versions, the start and the memory

**The image.** The official image `mcr.microsoft.com/playwright:v1.65.1-noble` has
Chromium, Firefox, WebKit and Node.js 26.13.1. It has no Playwright npm package. The
documentation of Playwright starts the server with `npx -y playwright@<version>
run-server`, so each start downloads the package. In the trial, that start took 1.9 to
3.9 s, and it needs the npm registry. With `playwright-core` already in the container,
the start took 0.7 to 1.5 s. So #411 installs `playwright-core` of the same version
into the image of the worker.

The image runs as `pwuser` with `--init`. Chromium needs a larger `/dev/shm` than the
Docker default. The trial used `--shm-size=1g`, not `--ipc=host`, because
`--ipc=host` shares the IPC namespace of the host.

**The version rule.** The server compares the major and the minor version of the
client with its own. A different minor version gets `428 Precondition Required` with
`Playwright version mismatch`. The patch version can differ: a 1.65.1 client worked
with a 1.65.2 server.

| Server | Client | Result |
| --- | --- | --- |
| 1.65.2 | 1.65.1 | The connect and a page load work. |
| 1.64.1 | 1.65.1 | `428 Precondition Required`, `Playwright version mismatch: server version: v1.64, client version: v1.65` |

So `@zelkovajs/adapter-browser` pins `playwright-core` to one minor version. The tag of
the worker image has the same minor version. An upgrade of the minor version changes
both together. The deploy guide of #411 states this rule.

**The memory.** In the default mode, `run-server` starts one Chromium for each client
connection. The browser closes when the connection closes. The core keeps one
connection to the worker and opens one context for each operation.

`docker stats` gave these numbers in MiB. The container also ran the filter proxy of
check 5. In an earlier run without the proxy, the first value was 75 MiB.

| State | MiB |
| --- | --- |
| `run-server` and the filter proxy, no client | 91 |
| One client connection, so one Chromium | 135 |
| One context with one page of the test site | 161 |
| Five such contexts | 257 |
| After the close of four contexts | 180 |

One context with one page of the test site took 26 MiB. The next four took 24 MiB
each. A real website takes more. The trial did not measure one.

## Check 2: the end of the worker during a run

The script started `page.goto` on a page that answers after 15 s. Then it ran
`docker kill` on the worker.

- The `goto` failed after 87 to 257 ms. The message follows:
  `page.goto: Target page, context or browser has been closed`.
- The browser sent `disconnected`, and `isConnected()` gave false.
- A later call on the old browser failed with the same message.
- A new `chromium.connect` failed in 1 to 5 ms with `connect ECONNREFUSED`.
- The Node.js process continued, and no promise rejection stayed unhandled.

So the adapter of #410 drops its browser object at `disconnected`, and it connects
again at the next call. It maps each of these errors to `source_unavailable` with the
reason `connection_failed`. A step then retries, as for each other source that is
down.

## Check 3: the protection of the worker

`run-server` accepts a WebSocket only on the path of `--path`. A connect to a
different path, or to `/`, gets `400 Bad Request`. **But the path is not a secret.**
`run-server` answers `GET /json` on its port with `{"wsEndpointPath": "<the path>"}`,
for each client that asks. It also prints its URL with the path to stdout, so the log
of the container holds it. The first round of review found this, and the trial then
checked it.

**The rule for #411:**

1. Start `run-server` on 127.0.0.1 of the container, with no `--path`. No process
   outside the container reaches it.
2. Run a gate on the network port of the container. `gate.mjs` of the trial is the
   prototype. It passes on only a WebSocket upgrade with the header
   `Authorization: Bearer <secret>`. Each other request gets `404`, and a wrong secret
   gets `401`.
3. The secret is 32 random bytes as hex. The core keeps it in a secret setting of its
   own, apart from the worker URL. No log entry holds it.
4. Put the worker on a private Docker network with the core. Do not publish its port.
5. Do not start `run-server` with `--unsafe`.
6. Run the filter proxy of check 5 in the same container, on 127.0.0.1 only.

`chromium.connect(url, { headers })` sends the header. The gate sets the `Host` header
to the loopback address, because `run-server` on 127.0.0.1 refuses a different `Host`
with `403`.

The trial checked each part:

- Without the header, or with a wrong secret, the connect failed with `401`.
- With the secret, the connect worked, and a page loaded.
- `GET /json` on the gate got `404`.
- The stdout of the worker held no secret.
- A container on the same `--internal` network reached the worker.
- A container on the default bridge network did not reach it.
- A process on the Docker host reached the container address on the internal network,
  and got a browser with the secret. Without the secret, it got `401`. On Linux, the
  host has a route to each Docker network. So the network alone does not keep out a
  process on the host, and the gate is necessary.
- Without `--unsafe`, `run-server` drops the launch options `args`,
  `executablePath`, `ignoreDefaultArgs` and `chromiumSandbox` of a client. A client
  asked for `--remote-debugging-port=9333`, and no port opened.

The secret travels without TLS on the private network. A worker on a different host
needs TLS, but milestone 7 leaves out a pool of workers across hosts.

The worker browser also needs a way to the websites. A Docker `--internal` network has
no route out. The trial did not check a worker on two networks. Part "Not checked"
lists it.

## Check 4: `storageState`

The script logged in on `portal.localhost` and then opened `other.localhost`. Both
sites set a cookie and a localStorage value. The portal also wrote an IndexedDB
record.

- `context.storageState()` held the HttpOnly cookie `sid` and the localStorage value.
- It held IndexedDB only with `context.storageState({ indexedDB: true })`.
- The script opened a new context on a new connection with
  `newContext({ storageState })`. The portal showed that context as logged in. The
  context had the localStorage value and the IndexedDB record.

**The size.** For the test site, the state had 511 bytes of JSON without IndexedDB,
719 bytes with it, and 483 bytes after the filter. A real website gives more. The
trial did not measure one.

**The rule to keep only the allowed origins:**

- Keep each entry of `origins` whose `origin` is on the list. Compare the
  `new URL(...).origin` of each list item, because the state has no trailing slash and
  no default port.
- Keep each cookie whose domain matches the host name of an allowed origin. Use the
  domain match of RFC 6265: the same host, or a parent domain for a cookie with a
  leading dot.
- A cookie names a host, not a port or a scheme. A cookie of `portal.localhost` was
  `portal.localhost`, with no port. So the filter compares host names only.

The core runs this filter before it saves a session (#409, #417). The function
`keepAllowed` in `worker.mjs` is the prototype.

## Check 5: the allowed origins

The script tried three ways to block each request to an origin that is not on the
list.

| Way | Redirect to another origin | Image behind a redirect | WebSocket | Service worker | Popup |
| --- | --- | --- | --- | --- | --- |
| `context.route` | **Not blocked** | **Not blocked** | **Not blocked** | Not checked | Not checked |
| CDP `Fetch` on the page | Blocked | Blocked | Not checked | Not checked | Not checked |
| The filter proxy | Blocked | Blocked | Blocked | Blocked | Blocked |

**`context.route` alone is not enough.** Playwright calls the handler only for the
first URL of a redirect. The page at `/redirect-out` reached `other.localhost/landing`,
and the handler never saw that URL. `context.route` also never sees a WebSocket.
`context.routeWebSocket` can close a WebSocket, but it does not fix the redirect.

**A CDP `Fetch` session on a page** sees each request of a redirect chain. But it
works for one page. A popup or a worker needs its own session, and a popup can start
its first request before the adapter attaches. The trial did not check that race.

**The filter proxy** is the decision. `filter-proxy.mjs` runs in the worker container
on 127.0.0.1. Each context of the adapter uses it:

```js
browser.newContext({
  storageState,
  proxy: { server: 'http://127.0.0.1:3128', bypass: '<-loopback>', username, password },
});
```

- `username` is the JSON list of the allowed origins, as base64url.
- `password` is an HMAC-SHA256 of `username` with the worker secret. So a page cannot
  choose its own list, and a client without the secret cannot either.
- The proxy compares the host and the port of each request with the list. A request
  through `CONNECT`, as a WebSocket or HTTPS, names the host and the port too.
- `bypass: '<-loopback>'` sends the loopback hosts through the proxy too. Without it,
  Chromium sends them direct, and a page reaches each port of the worker container.

With the proxy, each of these passed:

- A redirect, an image behind a redirect, an image, a `fetch` and a navigation to
  `other.localhost`: the site got no request.
- A popup that opened a redirect to `other.localhost`: the site got no request.
- A `fetch` from a page to the port of `run-server` on 127.0.0.1: the proxy logged
  `blocked GET http://127.0.0.1:<port>`. The page result alone does not show the
  block, because a cross-origin `fetch` fails in each case.
- A login through `sso.localhost`: it failed with only `portal.localhost` on the
  list. It worked with both origins on the list.
- A service worker with the default `serviceWorkers: 'allow'`: its `fetch` to
  `other.localhost` got no request through, and the proxy logged one more blocked
  line. The `no-cors` fetch got the 403 as an opaque reply, so the page result does
  not show the block.
- A WebSocket: the one to `portal.localhost` worked, and the one to `other.localhost`
  never connected.
- A context with a wrong password: each request got `407`.

So a connection that logs in through a second origin, such as a single sign-on page,
lists both origins. The proxy answers a blocked request with `403`. The page then
shows the text of the proxy, and the operation fails at its next step.

**WebRTC goes around the proxy.** Chromium sends the UDP traffic of WebRTC direct,
not through an HTTP proxy. So a page on an allowed origin can reach a TURN or STUN
server on any host. The launch flag
`--force-webrtc-ip-handling-policy=disable_non_proxied_udp` stops that. `run-server`
drops the `args` of a client, so the worker must set the flag on its own side. #411
finds that way, for example a managed policy file of Chromium or a launch wrapper. The
trial checked neither the gap nor a fix.

The proxy ignores the scheme of an origin. So `https://portal.example` also allows
`http://portal.example:443`. The trial checked only `http` origins.

## Check 6: the screencast

`context.newCDPSession(page)` works on a browser of `chromium.connect`. The relay in
`screencast.mjs` plays the part of the core:

1. It calls `Page.startScreencast` with JPEG, quality 70, and at most 1280 × 720.
2. It acknowledges each frame with `Page.screencastFrameAck` before it sends the
   frame on. Chromium sends the next frame only after the acknowledgement.
3. It sends each frame to the view.
4. It maps each input of the view to `Input.dispatchMouseEvent`,
   `Input.dispatchKeyEvent` or `Input.insertText`.

The view draws each frame on a canvas with `createImageBitmap`. It runs under
the exact Content-Security-Policy of the console (the specification, section Console), and the
browser reported no violation. That policy allows no `blob:` or `data:` image, so the
view does not use an `<img>` element.

**The input.** The view takes the keys in a hidden `<textarea>`, not on the canvas. An
input method composes text only in an editable element. The view sets the style of
the textarea through CSSOM, because the policy blocks a `style` attribute. The view
sends these events, and the relay maps each one to CDP:

| Event in the view | CDP call on the page |
| --- | --- |
| `keydown`, with the modifier bits Alt 1, Ctrl 2, Meta 4 and Shift 8 | `Input.dispatchKeyEvent`, `keyDown` with `text`, or `rawKeyDown`, then `keyUp`. Enter has the text `\r`. |
| `compositionend` of the textarea | `Input.insertText` with the committed text |
| `paste` of the textarea | `Input.insertText` with the text of the clipboard of the person |
| `mousedown`, `mouseup`, with `button`, `buttons` and `clickCount` from `detail` | `Input.dispatchMouseEvent`, `mousePressed` or `mouseReleased` |
| `mousemove`, with `buttons` | `Input.dispatchMouseEvent`, `mouseMoved` |
| `wheel` | `Input.dispatchMouseEvent`, `mouseWheel` |

Each of these reached the page on the worker, on both transports:

- The keys `a`, `b`, `c` and Backspace gave `ab` in the input field.
- `Input.insertText` with `안녕하세요 비밀번호 123` gave that text.
- An input method composition in the textarea gave `안녕`. CDP of the view browser
  emulated the composition with `Input.imeSetComposition`.
- A paste event in the view gave its text.
- Ctrl+A selected the whole field, and Enter submitted the form.
- A double click selected a word, and a drag selected text.
- The wheel scrolled the page by 600 pixels.
- 20 clicks gave 20 `click` events on the page.

The Playwright image has the font WenQuanYi Zen Hei. The agent looked at one saved
frame: the Korean text shows correctly in the field and below it.

During an input method composition, the view sends no key. At `compositionend`, it
sends the text with `Input.insertText`. An emulated composition is not a real Korean
input method, so a person must still check this part. The clipboard of the worker is
not the clipboard of the person, so the view sends a paste as text.

**The frame rate.** With an animation on the page, the view got 57 to 60 frames each
second, for both transports. Each frame had 19 to 27 KB, so up to 1.6 MB each second.
On a still page, the view got no frame. The login view can lower the rate with
`everyNthFrame` or a smaller `maxWidth`.

**The delay.** The view sent 30 key presses and 20 clicks, 150 ms apart. It measured
the time from the input event in the view to the next frame on its screen. The relay
marks the first frame after the CDP call of the input returns.

The last run of `checks.mjs` gave these numbers. Each round used a new view:

| Round | Transport | Key, median / 90th percentile / max (ms) | Mouse, median / 90th percentile / max (ms) |
| --- | --- | --- | --- |
| 1 | WebSocket | 49 / 55 / 64 | 56 / 72 / 78 |
| 1 | SSE and `POST` | 48 / 65 / 71 | 61 / 80 / 86 |
| 2 | WebSocket | 46 / 60 / 66 | 56 / 77 / 81 |
| 2 | SSE and `POST` | 52 / 69 / 70 | 67 / 78 / 86 |

A mouse event is a move, a down or an up. Seven earlier runs gave medians from 26 to
72 ms for each transport, and a 90th percentile of up to 114 ms. In those runs, the
transport that ran first was often the slower one, whichever transport it was. One
earlier run had a maximum of 225 ms with SSE. Each run had the person, the core and
the worker on one computer. So these numbers hold no network delay between the person
and the core. A real person adds the round trip of their network.

The screencast is enough for a login with a form, a one-time code, a paste, and a
CAPTCHA that asks for clicks or a drag. So the login view needs no noVNC fallback. noVNC would also need a
display server and a VNC server in the worker.

## Check 7: the transport

**Decision: `@fastify/websocket`.** The delay was the same within the noise (check 6).
The other facts decide:

- A WebSocket sends each frame as binary. Server-sent events send text, so each frame
  grows by a third in base64.
- A WebSocket keeps the input events in order on one connection. With `POST`, each key
  and each mouse event is one HTTP request, with its own session check.
- One stream of server-sent events holds one of the six HTTP/1.1 connections of the
  browser to the origin.

The costs:

- The core gets a new run-time dependency: `@fastify/websocket` 11.3.8. It adds 11
  packages to the lockfile, with `ws` 8.23.1. Each is under MIT or ISC.
- No CORS rule protects a WebSocket. So the upgrade route checks the `Origin` header
  itself, as `server/authenticate.ts` does for a `POST`. In the trial, a
  `preValidation` hook gave `403` to a different origin and `101` to the same origin.
- The upgrade request carries the session cookie, so the route checks the session as
  each other route does.
- `connect-src` of the console falls back to `default-src 'self'`. Chromium 159
  accepted `ws://` to the same host under it. The trial did not check Firefox or
  Safari.

## Check 8: the step after a re-login wait

`relogin.mjs` holds `stepWithRelogin`, a copy of the attempt loop of `ctx.step` in
`packages/core/src/runtime/execution.ts`, cut down to this check. It runs on the
`Durable` contract of the core. The script runs it on two engines:

- DBOS 5.7.0 on PGlite, with the settings of the core;
- an in-memory engine with the rules of `memory-executor.ts`.

**The flow.** Each attempt is one engine step, `<step>#<n>`, as in the core.

1. The attempt `fetch-report#1` fails with `source_unavailable`, the reason
   `credential_rejected` and `details.connection = 'portal'`.
2. The loop opens the wait `relogin:portal:1` outside the attempt. The core refuses a
   wait inside a step, and the loop runs outside the attempt, so this fits.
3. The wait has the engine steps of each other wait: `$wait:relogin:portal:1#open`,
   `#read-<n>` and `#close`, with `recv` on its topic.
4. After the answer, the loop runs the attempt `fetch-report#2`.

**The retry limit.** The loop counts the re-login waits of the step. It compares the
attempt number minus that count with `attempts`. So a re-login wait never uses a
retry. Case A used `attempts: 1`: the step failed once with `credential_rejected` and
then gave the result of attempt 2. Case B used `attempts: 2`: an expired session, then
a worker that was down, then a result in attempt 3.

**The replay.** On DBOS, the script shut DBOS down while the run waited, and launched
it again. On the in-memory engine, it started a second execution on the same memory.
In each case, the replay ran no attempt again, and the attempt names stayed the same.

The step names of case A on DBOS:

```text
fetch-report#1
$wait:relogin:portal:1#open
$wait:relogin:portal:1#read-1
DBOS.recv
DBOS.sleep
$wait:relogin:portal:1#read-2
$wait:relogin:portal:1#close
fetch-report#2
```

**The wait name.** `relogin:<connection>:<k>` uses a counter of the run, not of the
step. Each execution starts the counter at 0, as the core does with `unnamedWaits`. So
a replay gives each wait the same name. A user wait can have the same name today, and
the run then fails with `The run uses the wait name ... twice`. So #413 reserves the
prefix `relogin:` and refuses it in `ctx.waitForInput`.

**Not settled here:** a step that started a `repeatSafe: false` tool. The core marks
the attempt unsafe before the tool runs, so the session check of the adapter comes
after the mark. A tool can also call two browser operations. So the core cannot tell
if an effect happened before the failed check. The prototype does not handle this
case. #408 decides it. The safe default keeps the rule of v0: such a step fails with
`non_retryable` and gets no re-login wait.

**Not settled here: `onSourceFailure: 'partial'`.** In an operation with this
setting, the adapter client in `packages/core/src/data/data.ts` catches a
`source_unavailable` failure. The operation then gives a partial result. So the
failure with `credential_rejected` does not get to the attempt loop, and the loop
opens no re-login wait. The trial did not run
this case. #408 states the order: the re-login wait first, or the partial result
first.

**Other parts of the attempt loop.** The prototype changes only the stop condition.
In the core, `attempt()` sets `willRetry` from `n < attempts`. The `retry` field of the
step log and the metric `stepRetried` come from it. `backoffMs()` uses `n` for the
exponential delay. #413 gives each of them `n - relogins` in place of `n`. Otherwise,
the log shows a wrong `retry` value after a re-login, and the delay grows.

**A limit on re-login waits.** The prototype has no limit on the re-login waits of one
step. A website that refuses each new session then gives a new wait after each login.
The trial did not run this case. #413 sets a limit for each step and fails the step
after it, or #408 states that no limit is necessary.

## Check 9: a download

- `download.path()` fails on a remote browser. The message starts with
  `Path is not available when connecting remotely`.
- `download.createReadStream()` gave the 4 MiB file with the same SHA-256. The stream
  gave one chunk of 1 MiB at a time.
- The worker held the file in `/tmp/playwright-artifacts-*` until
  `download.delete()`. After it, the worker held no file.
- A stream that stopped after the first chunk, followed by `delete()`, left no file.
  So a size limit works, with a step of 1 MiB.
- A download with no `delete()` went away at `context.close()`.

So the adapter of #410 reads the stream into memory up to the size limit, then calls
`delete()`. It closes the context in each case. The bytes then go to a file context.

## Check 10: Steel Browser

`steel.mjs` ran Steel Browser 0.5.6 with its ports on 127.0.0.1 of the host.

| Part | Plain `run-server` | Steel Browser |
| --- | --- | --- |
| Protocol of the client | The Playwright protocol, `chromium.connect` | CDP, `chromium.connectOverCDP` |
| Credential | None of its own. The gate of check 3 adds a secret header. | None. Each request to the API worked with no credential. |
| Sessions | One browser for each connection, many contexts | One live session. After a second `POST /v1/sessions`, the list held one live session. |
| Live view | None. The core builds the login view. | `/v1/sessions/debug`, with no credential |
| Browser | Chromium 159.0.8154.6 | Chromium 156.0.8078.129 |
| What a page sees | The real browser | The user agent of an older Chrome: 142 in one run, 145 in another. Steel injects a fingerprint by default. |
| Download | `createReadStream` gave the file | A download in a new context gave 0 bytes, and the files API listed no file |
| Image | 3.67 GB unpacked, user `pwuser` | 3.86 GB unpacked, user `root` |
| Memory, idle | 75 to 91 MiB | 380 to 417 MiB |
| Memory, one context with one page | 145 to 162 MiB | 528 to 546 MiB |
| Start to ready | 0.7 to 1.5 s | 1.5 to 3.1 s |
| Version | Same version as the client, from Microsoft | 0.5.x, tagged `beta` |
| Upkeep | 102,177 stars, a push on 2026-12-09 | 8,080 stars, 63 commits in the last 3 months, 99 open issues |

**Decision: plain `run-server`.** Each of the two needs a gate in front of it. The one
live session of Steel does not fit the context limit of a connection. Its fingerprint
injection is a step toward stealth, which milestone 7 leaves out. The download over
CDP did not work in the trial. The trial did not look for the cause.

## The seam between the core and the adapter package

The core has no Playwright dependency. Only `@zelkovajs/adapter-browser` depends on
`playwright-core`.

- **The `BrowserSessions` port** is in the core (#409). The adapter package uses it
  for four jobs. It reads a session with its version, and it writes a session with
  the version check. It marks a connection `expired` or `active`. It takes a context
  lease.
- **The `BrowserDriver`** is in the adapter package (#410). The core uses it for the
  session check (#414), the CLI login check (#412) and the login view (#417). It opens
  a context for a connection with the filter proxy, runs `isLoggedIn`, and reads the
  filtered `storageState`. For the login view, it also gives a CDP session of the page:
  `send(method, params)` and the event `Page.screencastFrame`. So the core can relay
  the screencast with no Playwright type.
- **The worker URL and the worker secret** are two settings of the core, in the
  configuration that #408 states (part 6). The secret is a secret setting. The core
  gives both to the driver of the adapter at startup. So the startup check of #411 and
  `zelkova dev` read the same settings. The driver sends the secret in the
  `Authorization` header. It also derives the password of the filter proxy from it.

## Not checked

- **A person watches the login view (check 6).** The delay as a person feels it, and
  the use of a real Korean input method. `README.md` of the trial states the steps.
- A real website: the size of its state and the memory of one of its pages.
- An `https` origin through the filter proxy. The trial used `http` only.
- A worker on two Docker networks: a private one with the core, and one with a route
  to the websites. The trial used the host network for the browser checks, and an
  `--internal` network for check 3 only.
- A popup with a CDP `Fetch` session, and a service worker or a WebSocket with it.
- `sessionStorage`. `storageState` does not hold it. The trial did not check a site
  that needs it.
- Two steps of one run with a re-login wait each. The prototype names the waits with
  a counter of the run, but no case runs two steps.
- A smaller worker image with only Chromium.
- The cause of the empty download on Steel Browser.
- The view in Firefox and Safari, and `ws://` under the policy of the console there.
- WebRTC through the worker, and a way to set the WebRTC policy of Chromium on the
  worker (check 5).
- Touch input, and a right click with a context menu on the page.

## Consequences

- #408 writes the section "Browser connections" of the specification from this record. It states
  the filter proxy, the version rule, the seam above, and the rule for
  `repeatSafe: false`.
- #409 runs the filter of check 4 before it saves a session.
- #410 builds the adapter on `playwright-core` 1.65.x with `chromium.connect`. Each
  context uses the filter proxy. A download uses `createReadStream` and `delete()`.
  The end of the worker gives `source_unavailable` with `connection_failed`.
- #411 builds the worker image from `mcr.microsoft.com/playwright:v1.65.1-noble`, with
  `playwright-core` 1.65.1, `filter-proxy.mjs` and the gate. It runs `run-server` on
  127.0.0.1 with no `--unsafe`, behind the gate, on a private network with no
  published port. It also sets
  the WebRTC policy `disable_non_proxied_udp` of Chromium on the worker side.
- #413 opens the re-login wait in the attempt loop of `ctx.step`, as check 8 states,
  and reserves the wait name prefix `relogin:`.
- #417 builds the login view on the CDP screencast with `@fastify/websocket`. The view
  draws on a canvas and takes the keys in a hidden textarea. It sends the events of
  the table in check 6. The upgrade route checks the `Origin` header and the session.
