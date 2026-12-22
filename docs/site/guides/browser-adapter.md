# Automate a website

`@zelkovajs/adapter-browser` connects a data context to a website that has no API. A
browser adapter declares a session check and its operations as Playwright scripts. No
model drives the browser. Install the package first:

```sh
npm install @zelkovajs/adapter-browser @zelkovajs/adapter-kit
```

The scripts import the type `Page` from `playwright-core`. With pnpm, add
`playwright-core` to the dev dependencies too. Use the version that
`@zelkovajs/adapter-browser` uses.

The scripts run in a browser worker, a separate container with Chromium. [Deploy an
instance](./deploy.md#_8-run-a-browser-worker) states how to run it. `zelkova dev`
starts a local worker for you.

A person logs in to the site, and the instance keeps the session of the browser
connection. [Secrets and connections](../concepts/secrets-and-connections.md#browser-connections)
states the connection, its permission and its owner.

## When to use a browser adapter

Use a browser adapter only when the site gives no other way in. Check these points
first:

- If the site has an HTTP API, use the [HTTP API adapter](./http-api.md). An API is
  faster, and it does not change with the layout of the pages.
- If you can reach the database of the application, use a database adapter.
- A person must be able to log in to the site, and the session must last for some
  days. Each expired session stops the runs until a person logs in again.
- Read the terms of service of the site. Some sites do not allow automated access.

## The example: a supplier portal

The example project [`monthly-sales-report`](https://github.com/zelkovajs/zelkova/tree/main/examples/monthly-sales-report)
reads a supplier portal that has no API. The monthly report downloads the supplier
report of the month, saves the file and adds its numbers to the report. Each code
sample on this page comes from that example.

The example has a fake supplier portal with a test account. It is not a real website.
Start it in the directory of the example:

```sh
pnpm run portal
```

The portal listens on `http://127.0.0.1:4310`, and it prints the user name, the
password and the one-time code. The default local worker of `zelkova dev` cannot reach
that address. So start a worker on the host network first, as [The browser
worker](#the-browser-worker) states. Then run `pnpm run dev:supplier` to start the
example with the supplier portal.

## Write the adapter

Give the class the decorator `@BrowserAdapter({ kind })`, and two kinds of method:

- `isLoggedIn(page)` is the session check. It opens one page and returns `true` when
  the session is valid. Keep it cheap, because it runs before each operation.
- Each method with `@BrowserOperation({ input, output, effect })` is one operation.
  The method name is the operation name. The method gets the page, the input and a
  context. `output` is optional.

The class can also have the field `signInUrls`: the URLs of the sign-in pages of the
site. Use it when the site sends a logged-out visitor to a sign-in page. For example,
a Google site sends the visitor to `https://accounts.google.com/v3/signin/...`. Set
`signInUrls` to `['https://accounts.google.com/v3/signin/']` for that site.

If `isLoggedIn` or an operation fails on a sign-in page, the adapter reports a logged-out session.
The result is then `credential_rejected`, not an error of the script. Without the field,
an `isLoggedIn` that waits for the page fails with `timeout`, and the status does not
change.

A page matches a sign-in URL when two rules are true:

- The page has the same origin: the scheme, the host and the port.
- The path of the page starts with the path of the sign-in URL.

The query and the fragment do not count. So a sign-in URL in the query of a different
page does not match. A redirect to a sign-in page on an origin that is not on the list
also matches, although the filter proxy refuses the page. Each entry must be an
`http:` or `https:` URL. The field is code of the adapter, as `isLoggedIn` is.

The adapter of the supplier portal has one operation. It downloads the report of a
month:

<<< ../../../examples/monthly-sales-report/src/adapters/supplier-portal.adapter.ts#browser-adapter

The decorator gives the class a static `configure`. TypeScript does not see it, so
declare it in the class as the example does. The adapter makes one instance of your
class with no constructor argument. So the example puts the class in a function that
takes the origin. A test can then give the origin of a fake site.

## Declare the browser connection

The application module names the browser connection, not a secret. The example adds
the connection `supplier-portal` to the parts of its application module:

<<< ../../../examples/monthly-sales-report/src/supplier.module.ts#connection

| Config | What it does |
| --- | --- |
| `connection` | The name of the browser connection. It matches `^[a-z][a-z0-9-]{0,62}$` |
| `origins` | The allowed origins, for example `https://portal.supplier.example`. The browser reaches no other origin |
| `loginUrl` | The page where a person logs in. It is on an allowed origin |
| `maxContexts` | Optional. The limit of live browser contexts of the connection across all instances. The default is `1` |

The code declares the allowed origins, so a change to them goes through a review and
a deploy. If a site logs in through a second origin, such as a single sign-on page,
list both origins.

Use an `https:` origin where the site has TLS. With an `http:` origin, the session
cookies go from the worker to the site in clear text. A host on the same network
can then read them. An `http:` origin is safe in two cases:

- The site is at a loopback host, such as `localhost` or `127.0.0.1`.
- The site and the worker are on a private network that no other host and no other
  tenant shares.

At startup, the instance writes one warning to its log for each `http:` origin of
each connection. An origin of a loopback host gives no warning. The warning names
the connection and the origin. The instance still starts, because a site on a private
network can have no TLS. No setting hides the warning, so read it against the two
cases above.

The instance declares the permission `connections:<name>` for each connection. A role
must grant it to each person whose runs use the connection. The example adds the role
`supplier-reader` with `supplier:read` and `connections:supplier-portal`.

## Call the operation from a workflow

A data context calls the browser adapter through `@DataSource`, as for each other
data adapter:

<<< ../../../examples/monthly-sales-report/src/contexts/supplier.context.ts#context

A data context does not call a different context. So a tool takes the file from the
`supplier` context, and writes it to the `reports` file context. The tool reads the
numbers of the file too:

<<< ../../../examples/monthly-sales-report/src/tools/save-supplier-report.tool.ts#save-tool

The workflow calls the tool in its own step. Version 6 of `monthly-sales-report` does
this only when the input has `supplier: true`:

<<< ../../../examples/monthly-sales-report/src/workflows/monthly-sales-report.workflow.ts#supplier-step

## What a call does

Each call of an operation does these steps:

1. It checks the permission `connections:<name>` of the caller, and waits for a free
   browser context of the connection.
2. It opens a new browser context on the worker with the session of the connection.
3. It runs `isLoggedIn`, and then the operation.
4. It saves the session again if the site changed it, for example a refreshed cookie.
5. It closes the browser context. It also closes it after an error and after an abort.

Each call gets its own browser context, so two runs never share a page. A filter proxy
in the worker blocks each request to an origin that is not on the list. The page gets
`403` from the proxy and no reply from that origin.

If a different run or a login saved a session first, the call keeps that session. The
result of the operation still stands.

## Downloads

`ctx.download(action)` runs the action and waits for its download. It gives the bytes,
the content type and the file name. The worker keeps no copy of the file. If the action
starts more than one download, the call gives the first one. The limit below applies
only to that download.

A download larger than `browser.maxDownloadBytes` fails with `invalid_input`. The
default is 100 MiB. The adapter stops such a download on the worker before the whole
file arrives. A data context does not call a file context. So the tool that
calls the operation writes the bytes to a file context, as `save_supplier_report`
does.

## An operation that is unsafe to repeat

Zelkova runs each step at least once. A step runs again after an error, after a crash
of the instance and after a re-login wait. A read, such as the download of the example,
is safe to repeat.

A browser operation has no flag of its own for an unsafe write. Declare
`repeatSafe: false` on the tool that calls it. For example, a script that submits an
order to the site must not run twice. With `repeatSafe: false`, Zelkova never runs
the tool again:

- If the step fails or stops after the tool started, the run fails with
  `non_retryable`.
- If the session check fails in that step, the run opens no re-login wait. It fails
  with `non_retryable`, and the error keeps `credential_rejected` and the connection.
  The owner still gets the re-login notice.

[Write an action tool](./action-tools.md#when-to-set-repeatsafe-false) states the rule.

## Errors

| Situation | Code | `details.reason` |
| --- | --- | --- |
| `isLoggedIn` returns `false`, or the connection has no session | `source_unavailable` | `credential_rejected` |
| `isLoggedIn` fails on a page of `signInUrls` | `source_unavailable` | `credential_rejected` |
| The script fails, and a second `isLoggedIn` returns `false` | `source_unavailable` | `credential_rejected` |
| The script fails on a page of `signInUrls` | `source_unavailable` | `credential_rejected` |
| The worker is down, or it stops during the call | `source_unavailable` | `connection_failed` |
| The page cannot reach the site (`net::ERR_...`) | `source_unavailable` | `connection_failed` |
| A wrong worker secret, or a different Playwright version | `source_unavailable` | `connection_failed`, with `details.status` `401` or `428` |
| A Playwright timeout | `timeout` | |
| A download over `browser.maxDownloadBytes` | `invalid_input` | `download_too_large` |
| A `ZelkovaError` that the script throws | Its own code | |
| Each other error of the script | `internal` | |

After `credential_rejected`, an `active` connection becomes `expired`. A connection
with no session stays `needs-login`. If the first `isLoggedIn` fails, the operation
script does not start. If the second check fails, the script ran already. An error of
`isLoggedIn` itself does not change the status, except on a page of `signInUrls`. A step retries `source_unavailable` with `connection_failed`.

No error and no log entry holds a cookie, a storage value or the text of the page. So
the message of an `internal` error names only the kind of the error.

## Rules for a script

- Do not return a cookie or a storage value from an operation. The session is a
  credential.
- A step runs at least once. If a tool calls a write operation that is unsafe to
  repeat, declare `repeatSafe: false` on the tool.
- Give each wait a timeout, for example `locator.waitFor({ timeout: 5_000 })`. The
  timeout of the step also stops the call.
- A site that needs `sessionStorage` does not work, because the session does not
  hold it.

## The browser worker

The browser worker runs Chromium for each instance. The instances connect to it over
WebSocket with the worker secret. [Run a browser worker](./deploy.md#_8-run-a-browser-worker)
states the image, the secret, the private network, the Chromium sandbox and the health
check of the image.

`zelkova dev` starts a local worker in Docker. The worker must reach each allowed
origin. In a container, `127.0.0.1` is the container itself. So a site on
`127.0.0.1` of your computer needs a worker on the host network. Build the image as
that section states. Then start the worker on Linux:

```sh
docker run --rm --network host --shm-size 1g \
  --security-opt seccomp=node_modules/@zelkovajs/adapter-browser/worker/seccomp.json \
  -e ZELKOVA_BROWSER_WORKER_SECRET -e ZELKOVA_WORKER_HOST=127.0.0.1 zelkova-browser-worker
```

Then set `browser.workerUrl` to `ws://127.0.0.1:3000/`, and give the instance the same
`ZELKOVA_BROWSER_WORKER_SECRET`.

## Log in with the command line

A person logs in to the site on their own computer. The command `zelkova-browser login`
then sends the session to the instance. This is the CLI login. The owner of the
connection or an administrator can do this. Do these steps:

1. Create an upload code for the connection on the Connections page of the console.
   The page shows the code once. The code is valid for 10 minutes.
2. Run the command on your own computer:

   ```sh
   npx @zelkovajs/adapter-browser login portal --url https://zelkova.example.com
   ```

3. Paste the upload code, and press Enter. The terminal does not show the code.
4. Log in to the site in the Chromium window that opens. Give the 2FA code if the
   site asks for it.
5. Press Enter in the terminal.

The command sends the session of the allowed origins, closes the window and prints
the new status. The instance runs `isLoggedIn` on the session before it saves it. If
the check fails, the stored session does not change. Then create a new code, and log
in again.

If the browser holds no session of the site, the command does not send it. It asks
you to log in and press Enter again. If no browser context is free, the command asks
you to press Enter to send again.
In this mode, the command keeps no copy of the session in a file. [The zelkova-browser
command](../reference/zelkova-browser.md) states its options and its exit codes.

### An instance behind an identity proxy

An identity proxy, for example Google Cloud IAP, can protect the instance. The proxy
refuses a request that has no sign-in of the proxy. Then add `--identity-proxy` to the
command:

```sh
npx @zelkovajs/adapter-browser login portal --url https://zelkova.example.com --identity-proxy
```

The command then opens the instance URL in Chromium before the login to the site. Sign
in to the proxy in that window, and press Enter in the terminal. Then do steps 4 and 5
above in the second window.

- The command sends the proxy cookies only to the origin of the instance URL.
- The command keeps the proxy cookies only in memory. No file, no error and no output
  line holds them.
- The proxy sign-in uses a separate browser context. So the session of the site does
  not hold the proxy cookies.

A redirect, `401` or `403` that is not an error of Zelkova possibly comes from a proxy.
For such a reply, the error of the command names `--identity-proxy`. With the flag, the
error asks you to sign in to the proxy again.

### Log in with a session file

In some setups, the identity proxy refuses the command also with `--identity-proxy`.
The login view of the console can also fail, for example on a site that refuses an
automated browser. Then use a session file. The command sends no request to the
instance. It writes the session to an encrypted file, and you upload the file in the
console. Do these steps:

1. On the page of the connection in the console, click **Log in with a session file**.
2. Copy the command from the dialog, and run it on your own computer.
3. Log in to the site in the Chromium window that opens. Then press Enter in the
   terminal.
4. On the page of the connection, choose the file in **Upload a session file**.
5. Delete the file from your computer.

The command line holds a one-time public key of the instance. The command encrypts the
session to that key, so only the instance can read the file. The file works for one
upload to this connection, in the next 30 minutes. After the upload or the expiry, the
instance deletes its key. A copy of the file is then useless.

- The command keeps only the allowed origins before the encryption.
- The command writes the file with the mode `0600`. It refuses a path that exists.
- The console reads the file only in memory. It keeps no copy.
- The instance runs `isLoggedIn` on the session before it saves it, as for each login.

The flags `--channel`, `--executable-path`, `--browser-arg` and
`--no-device-bound-sessions` work in this mode too.

### Use the installed Chrome

Some sites refuse a sign-in in the Chromium of `playwright-core`. Then use the installed
Google Chrome with `--channel chrome`, or give the path of a browser program with
`--executable-path`. `--browser-arg` adds one launch argument to the browser. [The
zelkova-browser command](../reference/zelkova-browser.md) states each flag.

```sh
npx @zelkovajs/adapter-browser login portal --url https://zelkova.example.com --channel chrome
```

Some sites, for example Google, refuse a sign-in also in Chrome that `playwright-core`
starts. Then start Chrome yourself, and connect the command to it with `--cdp-url`.
[Use a browser that you started](../reference/zelkova-browser.md#use-a-browser-that-you-started)
states the steps and the security rules.

The command starts each browser with the Chromium sandbox. On Ubuntu 23.10 and later,
the Chromium of `playwright-core` cannot start with the sandbox. Use `--channel chrome`
there. [The Chromium sandbox](../reference/zelkova-browser.md#the-chromium-sandbox)
states each limit.

### Device-bound sessions

Chrome can bind a session to a key on your computer. This is device-bound session
credentials (DBSC). For example, a Google sign-in in Chrome makes such a session. The
browser worker does not have the key, so the site ends the session on the worker after
a short time. Then add `--no-device-bound-sessions` to the command. The command then
turns off the Chrome features of DBSC in the login browser.

These options apply only to the command line login. The login view of the console uses
the browser of the browser worker.

## Log in in the console

The login view shows the screen of the site in the console. The site runs in a browser
on the browser worker, so the person needs no browser of their own. Only the owner and
a person with `zelkova:adapters` can open it. Only one person at a time can have the
login view of a connection open.

Open the page of the connection, and click **Log in in the console**. Then log in to
the site with the user name, the password and the one-time code. When the session
check passes, Zelkova saves the session. [Log in in the
console](../concepts/console.md#log-in-in-the-console) states the view.

## When a session expires

A site can end a session at any time. When the session check fails in a step, the run
opens a re-login wait. The run waits until a person saves a new session with the login
view or the CLI login. Then the step runs again, and the run continues.

At the change to `expired`, the owner gets one re-login notice in each linked chat
service. The console Inbox of the owner also shows the wait. [A session that expires
during a run](../concepts/secrets-and-connections.md#a-session-that-expires-during-a-run)
states the rules of the wait and of the notice.

## Check the session on a schedule

A session can expire while no run uses it. Give the connection a check setting, and
the instance runs `isLoggedIn` at these times. For example, an administrator sends
this request for a check at 07:00 each morning in Seoul:

```http
PATCH /v1/browser-connections/portal
Content-Type: application/json

{ "check": { "cron": "0 7 * * *", "timezone": "Asia/Seoul" } }
```

The connection must have an owner, and the check runs as the owner. If the check
fails, the connection becomes `expired`, and the owner gets a re-login wait. So the
owner logs in before the next run needs the session. [The session check on a
schedule](../concepts/secrets-and-connections.md#the-session-check-on-a-schedule)
states the rules.

## Safety rules

Zelkova applies these rules to each browser connection:

- **The allowed origins.** The code declares them. The filter proxy of the worker
  blocks each request to a different origin, also after a redirect.
- **One context for each run.** Each operation gets a new browser context, and the
  context closes after the operation. No run sees the page of a different run.
- **The context limit.** `maxContexts` limits the live browser contexts of a
  connection across all instances. Many sites end the other sessions of one account.
- **The access to the login view.** Only the owner of the connection and a person
  with `zelkova:adapters` can open the login view or create an upload code. Each start
  and each end of the login view writes an admin entry.
- **Downloads.** A download stops at `browser.maxDownloadBytes`. The worker keeps no
  copy of a file.
- **The session secret.** The instance encrypts the session in its database. No log
  entry, run result, error or API reply holds it. A script gets the page, not the
  session.

## What Zelkova does not do

The browser adapter automates a site for a person who may use it. It does not hide
the automation from an anti-bot check. Zelkova has:

- no stealth mode;
- no user agent option for each connection;
- no launch arguments for the worker browser from a connection or an adapter;
- no bypass of an anti-bot check;
- no CAPTCHA solver;
- no AI browsing: no model drives the browser.

The worker runs Chromium in headless mode. Headless Chromium sends `HeadlessChrome` in
its user agent, and some sites refuse that browser. So the adapter gives each browser
context the user agent of a normal Chrome on Linux. `<major>` is the major version of
the worker browser:

```text
Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/<major>.0.0.0 Safari/537.36
```

The adapter sets only the user agent. It does not hide the other signs of
automation. The browser of `zelkova-browser login` is not headless, and it sends its own
user agent.

Read the terms of service of the website before you automate it. If the site does not
allow automated access, do not use a browser adapter.

The browser adapter also has these limits:

- Each connection has one shared session. A session for each person is not
  available.
- One browser worker serves the instances. A pool of workers across hosts is not
  available.
- The login view works only with Chromium. It has no live view for Firefox and
  WebKit.

## Test the adapter

A test never reaches the real website. The example tests the new step in two ways.

A workflow test with `fakeContext` replaces the `supplier` context. It needs no browser
and no worker:

<<< ../../../examples/monthly-sales-report/test/supplier-report.test.ts#fake-context-test

A test of the adapter itself runs the scripts on a fake site. The fake supplier portal
of the example uses `startFakeSite` with a login form and a one-time code:

<<< ../../../examples/monthly-sales-report/test/support/supplier-portal.ts#fake-portal

The test `supplier-portal.test.ts` of the example starts that portal, a local worker
with `startTestWorker` and the example on `startTestInstance`. It runs the report with
the supplier report, and it ends the session to test the re-login wait.
[Testing](./testing.md#test-a-browser-adapter) states the helpers.

You can also run the database adapter conformance suite against a local worker and a
fake site. For a browser adapter, give `rejectedSession` in place of
`rejectedCredential`. [Write an adapter](./write-an-adapter.md#the-database-suite)
states the options.
