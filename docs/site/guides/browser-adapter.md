# Automate a website

`@zelkovajs/adapter-browser` connects a data context to a website that has no API. A
browser adapter declares a session check and its operations as Playwright scripts. No
model drives the browser. Install the package first:

```sh
npm install @zelkovajs/adapter-browser @zelkovajs/adapter-kit
```

The scripts run in a browser worker, a separate container with Chromium. [Deploy an
instance](./deploy.md#_8-run-a-browser-worker) states how to run it. `zelkova dev`
starts a local worker for you.

A person logs in to the site, and the instance keeps the session of the browser
connection. [Secrets and connections](../concepts/secrets-and-connections.md#browser-connections)
states the connection, its permission and its owner.

## Write the adapter

Give the class the decorator `@BrowserAdapter({ kind })`, and two kinds of method:

- `isLoggedIn(page)` is the session check. It opens one page and returns `true` when
  the session is valid. Keep it cheap, because it runs before each operation.
- Each method with `@BrowserOperation({ input, output, effect })` is one operation.
  The method name is the operation name. The method gets the page, the input and a
  context.

This adapter reads a table and downloads a file:

<<< ../../../packages/adapter-browser/test/adapter.test.ts#browser-adapter

The decorator gives the class a static `configure`. TypeScript does not see it, so
declare it in the class as the example does. The adapter makes one instance of your
class with no constructor argument.

## Register the adapter

The application module names the browser connection, not a secret:

<<< ../../../packages/adapter-browser/test/adapter.test.ts#configure

| Config | What it does |
| --- | --- |
| `connection` | The name of the browser connection. It matches `^[a-z][a-z0-9-]{0,62}$` |
| `origins` | The allowed origins, for example `https://portal.supplier.example`. The browser reaches no other origin |
| `loginUrl` | The page where a person logs in. It is on an allowed origin |
| `maxContexts` | Optional. The limit of live browser contexts of the connection across all instances. The default is `1` |

The code declares the allowed origins, so a change to them goes through a review and
a deploy. If a site logs in through a second origin, such as a single sign-on page,
list both origins.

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

## Downloads

`ctx.download(action)` runs the action and waits for its download. It gives the bytes,
the content type and the file name. The worker keeps no copy of the file.

A download larger than `browser.maxDownloadBytes` fails with `invalid_input`. The
default is 100 MiB. The adapter stops such a download on the worker before the whole
file arrives. A data context does not call a file context. So the tool that
calls the operation writes the bytes to a file context.

## Errors

| Situation | Code | `details.reason` |
| --- | --- | --- |
| `isLoggedIn` returns `false`, or the connection has no session | `source_unavailable` | `credential_rejected` |
| The script fails, and a second `isLoggedIn` returns `false` | `source_unavailable` | `credential_rejected` |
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
`isLoggedIn` itself does not change the status. A step retries `source_unavailable` with `connection_failed`.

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

## Log in with the command line

A person logs in to the site on their own computer. The command `zelkova-browser login`
then sends the session to the instance. The owner of the connection or an
administrator can do this. Do these steps:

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
The command keeps no copy of the session in a file. [The zelkova-browser
command](../reference/zelkova-browser.md) states its options and its exit codes.

## Test the adapter

Run the database adapter conformance suite against a local worker and a fake site.
Never run it against the real site. For a browser adapter, give `rejectedSession`
in place of `rejectedCredential`. [Write an adapter](./write-an-adapter.md#the-database-suite)
states the options.

`@zelkovajs/adapter-browser/testing` gives a fake site and a local worker for these
tests. [Testing](./testing.md#test-a-browser-adapter) states the helpers.
