# Build a custom console

This guide shows how to build a console of your own. The web server of the instance
then serves it in place of the built-in console. [The console](../concepts/console.md#a-custom-console)
explains the settings `console.root` and `console.enabled`, and the paths that the
server keeps.

The code samples come from the
[example console](https://github.com/zelkovajs/zelkova/tree/staging/examples/custom-console).
A browser test drives that console, so each sample works with this version. The
example uses Vite and TypeScript, and no framework. Any tool that writes static files
works too.

A console is one client of the HTTP API. [Workflows as APIs](../concepts/workflows-as-apis.md)
explains the API in general, and shows a client program on a server.

::: warning
The `/v1` API can change in a minor version before 1.0. The release notes name each
such change. Read them before you update Zelkova.
:::

A new version can add a field to a response. Ignore each field that the console
does not know.

## What the console must do

A custom console follows the same contract as the built-in console:

- It calls only `/v1` and `/auth` on its own origin, with the session cookie and with
  JSON bodies.
- It serves the page `/sign-in`. The console opens it after a `401` from `/v1`.
- It serves the page `/invite/<token>`. Each invitation URL points at it.
- It serves the page `/enroll`, where an owner or an administrator with no factor adds
  one. The section [Enrollment of an administrator](#enrollment-of-an-administrator)
  states the calls.
- It serves the page `/consent`. The OAuth server sends a person there to approve an
  MCP client. The next section states the calls.
- It puts no file and no page under a path that the server keeps, for example `/v1`
  or `/auth`.

The server sends `index.html` for each other `GET` path, so the console routes its
pages in the browser.

## Sign in and the session cookie

The sign-in page sends the email and the password to `POST /auth/sign-in/email`. A
`200` sets the session cookie. A `401` means a wrong email or a wrong password. A
`429` with the code `rate_limited` means too many failed sign-ins for the email.
Each password check in progress counts as a failure until it ends. So parallel
sign-ins for one email can also get a `429`.

<<< ../../../examples/custom-console/console/src/main.ts#sign-in

The cookie is `HttpOnly`, `Secure` and `SameSite=Lax`. A script cannot read it, and
no response body holds the session token. So the console keeps no token. The browser
sends the cookie with each request to the same origin. A browser accepts a `Secure`
cookie from `http://localhost` too, so the cookie works on a local instance.

The invitation page reads `GET /auth/invite/<token>`. That call returns the email, the
display name and the expiry time. A `404` means an unknown, used or expired
invitation. `POST /auth/invite/<token>` with `{ "password" }` sets the password and
the session cookie. Then the page opens `/`.

To sign out, send `POST /auth/sign-out` with the body `{}`.

### Two-factor sign-in

If the account has two-factor sign-in, `POST /auth/sign-in/email` answers `200` with
`{ "twoFactorRedirect": true, "twoFactorMethods": ["totp"] }`. That answer sets no
session cookie. It sets a cookie for the next step, valid for 10 minutes. Ask for the
code, and send one of these requests:

- `POST /auth/two-factor/verify-totp` with `{ "code" }`, for the code of the
  authenticator app;
- `POST /auth/two-factor/verify-backup-code` with `{ "code" }`, for a backup code.

A `200` sets the session cookie. A `401` with the code `INVALID_CODE` or
`INVALID_BACKUP_CODE` means a wrong code. One step accepts 5 wrong codes. After them,
the person signs in again. Do not send `trustDevice: true`. The server refuses it with
`400 invalid_input`.

### Passkeys

Use a WebAuthn library in the browser, for example `@simplewebauthn/browser`. The
built-in console uses it. Each step below takes the JSON of the server and gives the
JSON of the browser.

| Task | Calls |
| --- | --- |
| Sign in with a passkey | `GET /auth/passkey/generate-authenticate-options`. Give the options to `startAuthentication`. Send `POST /auth/passkey/verify-authentication` with `{ "response" }`. A `200` sets the session cookie |
| Accept an invitation with a passkey | `GET /auth/passkey/generate-register-options?context=invite:<token>`. Give the options to `startRegistration`. Send `POST /auth/passkey/verify-registration` with `{ "response", "createSession": true }`. A `200` sets the session cookie. A `404` means an unknown, used or expired invitation. After a `500` with no saved passkey, the invitation stays open, so the person can try again. If the server saved the passkey, the person signs in with it |
| List the passkeys of the person | `GET /auth/passkey/list-user-passkeys` |
| Add a passkey | `GET /auth/passkey/generate-register-options`, then `POST /auth/passkey/verify-registration` with `{ "response" }` |
| Remove a passkey | `POST /auth/passkey/delete-passkey` with `{ "id" }` |

A person adds a passkey only with a session younger than 10 minutes. Otherwise
`generate-register-options` answers `403` with the code `fresh_session_required`. Then
ask the person to sign in again. Send `POST /auth/sign-out`, and open `/sign-in` with
the page as `return`.

The RP ID of each passkey is the host name of `server.publicUrl`. The server accepts a
passkey ceremony only from the origin of `server.publicUrl`. `server.allowedOrigins`
does not change this rule. A browser also refuses the RP ID `localhost` on
`http://127.0.0.1`.

### Enrollment of an administrator

With `identity.requireMfaForAdmins` on, an owner or an administrator needs a passkey or
TOTP. These answers then give no session cookie:

- `POST /auth/sign-in/email` answers `403` with the code `enrollment_required` for a
  person with no factor. Open `/enroll` with the same query.
- `POST /auth/invite/<token>` answers `200` with `{ "enroll": true }`. Open `/enroll`.
- `POST /auth/sign-in/email` answers `403` with the code `passkey_required` for a
  person with a passkey and no TOTP. Ask for the passkey.

The first two answers set the enrollment cookie. It is valid for 10 minutes. On
`/enroll`, the person adds one factor:

| Factor | Calls |
| --- | --- |
| A passkey | `GET /auth/passkey/generate-register-options?context=enroll`. Give the options to `startRegistration`. Send `POST /auth/passkey/verify-registration` with `{ "response", "createSession": true }` |
| TOTP | `POST /auth/enroll/totp` with `{ "password" }` returns `{ "totpURI", "backupCodes" }`. Show the QR code, the key as text and the backup codes. Then send `POST /auth/enroll/totp/verify` with `{ "code" }` |

A `200` of the last call sets the session cookie. A `401` with the code
`enrollment_expired` means a missing, expired or used enrollment cookie. Then open
`/sign-in`. A `401` with the code `INVALID_CODE` means a wrong code. On **My account**,
the removal of the last factor answers `409 conflict`.

### Two-factor sign-in on My account

Each call below needs the session cookie:

| Task | Calls |
| --- | --- |
| Read the state | `GET /auth/get-session`. `user.twoFactorEnabled` is `true` when two-factor sign-in is on |
| Turn it on | `POST /auth/two-factor/enable` with `{ "password" }` returns `{ "totpURI", "backupCodes" }`. Show the QR code of `totpURI`, the `secret` value of the URI as text, and the 10 backup codes. Then send the first code of the app to `POST /auth/two-factor/verify-totp` with `{ "code" }` |
| Make new backup codes | `POST /auth/two-factor/generate-backup-codes` with `{ "password" }` returns `{ "backupCodes" }` |
| Turn it off | `POST /auth/two-factor/disable` with `{ "password" }` |

A wrong password answers `400` with the code `INVALID_PASSWORD`. Each one counts in the
limit of failed sign-ins for the email of the session. While the limit holds, the three
calls with a password answer `429` with the code `rate_limited`, also with the right
password. `POST /auth/enroll/totp` follows the same rule.

Draw the QR code as an SVG element or a canvas. The Content-Security-Policy refuses a
`data:` image. Show the backup codes only one time, and keep them only in memory.

### Sign-in and consent for an MCP client

The OAuth server sends a person with no session to `/sign-in` with a signed query. The
query holds `sig`. In that case, send the query of the page without the leading `?`
as `oauth_query` in the body of `POST /auth/sign-in/email`. Also send it in the
body of the last request of each other sign-in path. These are the code of two-factor
sign-in, the backup code, `POST /auth/passkey/verify-authentication` and the last
call of `/enroll`. Without it on the last request, the session starts, but the
authorization does not continue. The response of the last request is
`{ "redirect": true, "url" }`. Open that `url` with a full page load. It is `/consent`
or the client.

The page `/consent` gets the same kind of signed query. Do not change the query. Read
`client_id`, `scope`, `resource` and `redirect_uri` from it. Then follow these steps:

1. Read the client name from `GET /auth/oauth2/public-client?client_id=<client_id>`.
2. Read the permissions of the person from `GET /v1/me`. Leave out each `zelkova:`
   permission.
3. Send the decision to `POST /auth/oauth2/consent` with
   `{ "accept", "oauth_query", "zelkova_permissions" }`. `zelkova_permissions` is the
   list of the ticked permissions. A denial sends `accept: false`.
4. Open the `url` of the response `{ "redirect": true, "url" }`.

A changed or expired query fails with the code `invalid_signature`. Show the name and
the addresses of the client as text, because they come from the client.

### After a 401

Each page reads the session from `GET /v1/me`. If a `/v1` call returns `401`, the
session is not valid. The console then opens `/sign-in` and puts the current path in
the query value `return`.

<<< ../../../examples/custom-console/console/src/main.ts#guarded

After the sign-in, the console opens the `return` path. A `return` value can come
from a link on a different site. So the console opens it only if it is a console
path. Otherwise it opens `/`. This rule stops an open redirect.

<<< ../../../examples/custom-console/console/src/api.ts#return-path

## The Origin check on writes

A browser adds the `Origin` header to each `POST`. For each `/v1` request other than
`GET` and `HEAD`, the server compares that header with a list of origins. The list
holds the origin of `server.publicUrl` and each origin in `server.allowedOrigins`.

If the origin is not in the list, the server refuses the request with `403`. The
error code is `permission_denied`, and `details.reason` is `origin`. A request
without an `Origin` header gets the same answer. This check stops a different site
that tries to use the session cookie of a person.

A console on the origin of `server.publicUrl` needs no change. Add an origin to
`server.allowedOrigins` only for a dev server. The next section shows how.

## Develop with the Vite dev server

The Vite dev server reloads the console after each change. Its proxy sends `/v1` and
`/auth` to the instance, so the console, the API and the cookie share one origin.

<<< ../../../examples/custom-console/console/vite.config.ts#proxy

The proxy keeps the `Origin` header of the browser, `http://localhost:5173`. So the
instance must know this origin. Otherwise each write to `/v1` gets `403`. Give the
origin when you start the instance:

```sh
export ZELKOVA__SERVER__ALLOWED_ORIGINS=http://localhost:5173
pnpm exec zelkova dev
```

`console.root` must hold `index.html` before the instance starts. So run `pnpm build`
once first. Then start the dev server in a second terminal:

```sh
pnpm dev:console
```

Open the console at `http://localhost:5173`. A passkey does not work on the dev
server, because its origin is not the origin of `server.publicUrl`. Test passkeys on
the console that the instance serves. An invitation URL holds the address of
`server.publicUrl`. To open it on the dev server, change the port in the URL from
`8080` to `5173`.

Do not put the origin of a dev server in the configuration of a deployed instance.
The variable keeps it in the shell of your computer.

## The types

The package `@zelkovajs/core/contracts` exports the shared types, such as `RunId`,
`AccountId`, `Timestamp`, `Permission`, `Trigger` and `ErrorCode`. It also exports
the body type of each `/v1` route that a console reads:

| Route | Type |
| --- | --- |
| `GET /v1/me` | `Me` |
| `GET /v1/me/grants` | `ClientGrantList`, a list of `ClientGrant` |
| `GET /v1/me/links` | `LinkedIdentityList`, a list of `LinkedIdentity` |
| `GET /v1/me/link-challenges/<token>` | `LinkChallenge` |
| `POST /v1/me/link-challenges/<token>/confirm` | `LinkCode` |
| `GET /v1/workflows` | `StartableWorkflowList`, a list of `StartableWorkflow` |
| `POST /v1/workflows/<name>/runs` | `RunView` |
| `GET /v1/runs` | `RunPage` |
| `GET /v1/runs/<id>` | `RunView` |
| `GET /v1/runs/<id>/logs` | `LogPage` |
| `GET /v1/runs/<id>/steps` | `StepList`, a list of `StepView` |
| `GET /v1/runs/<id>/sections` | `SectionList`, a list of `SectionView` |
| `POST /v1/runs/<id>/answer` | `RunView` |
| `POST /v1/runs/<id>/cancel` | `RunView` |
| `GET /v1/admin/logs` | `LogPage` |
| `GET /v1/admin/accounts` | `AdminAccountPage`, a list of `ListedAdminAccount`: an `AdminAccount` with `factors` |
| `POST /v1/admin/accounts` | `InvitedAccount` |
| `POST /v1/admin/accounts/<id>/invitation` | `ReissuedInvitation` |
| `GET /v1/admin/roles` | `RoleList`, a list of `RoleView` |
| `GET /v1/admin/accounts/<id>/links` | `LinkedIdentityList`, a list of `LinkedIdentity` |
| `GET /v1/admin/link-blocks` | `LinkBlockPage`, a list of `LinkBlock` |
| `GET /v1/admin/system` | `SystemInfo` |

Import them with `import type`. Then the build of the console takes no server code.
The example console keeps no copy of these types:

<<< ../../../examples/custom-console/console/src/api.ts#types

## Errors

A `/v1` error and an `/auth` error have different bodies:

| Path | Body |
| --- | --- |
| `/v1` | `{ "error": { "code", "message", "details", "requestId" } }` |
| `/auth` | `{ "code", "message" }` |

The `code` is a `ZelkovaError` code. The `message` is text for a person. `details`
holds safe values, for example `details.missing` with the permissions that the caller
lacks. If an error names a run, the body holds `runId` and no `message`. An
`internal` error always has a general message, and the server writes the real message
to its log.

Each response has the header `Zelkova-Request-Id`. The body of a `/v1` error holds
the same ID in `requestId`. Show it for an error with the status 500, so a person can
give it to support.

| Code | Status | What it means |
| --- | --- | --- |
| `invalid_input` | 400 | The request is not valid. `details` names the part. A body over `server.maxBodyBytes` gets 413 |
| `unauthenticated` | 401 | No valid session. Open `/sign-in` |
| `permission_denied` | 403 | The caller lacks a permission, or the Origin check refused the write |
| `budget_exceeded` | 403 | A model budget is spent |
| `model_not_allowed` | 403 | The run cannot use the model |
| `not_found` | 404 | The item does not exist, or the caller cannot see it |
| `conflict` | 409 | The item changed. Read it again |
| `rate_limited` | 429 | Too many requests. If the `Retry-After` header is present, it gives the seconds to wait |
| `non_retryable` | 500 | A workflow or a tool stopped the retries |
| `internal` | 500 | An error in the server. Show the request ID |
| `source_unavailable` | 503 | A data source or a model is not available. Try again later |
| `timeout` | 504 | The operation took too long |

The `error.code` of a failed run uses the same codes. The codes `cancelled` and
`approval_refused` occur only in a run, not in a response.

The example reads both bodies in one function:

<<< ../../../examples/custom-console/console/src/api.ts#request

## Start a run

To start a run, send `POST /v1/workflows/<name>/runs` with the body `{ "input" }`.
Send an `Idempotency-Key` header with a new value for each form submission. The key
holds 1 to 255 printable ASCII characters.

<<< ../../../examples/custom-console/console/src/main.ts#start-run

The server answers `202` for a new run. If a run with the same key exists, the server
answers `200` and returns that run. So a retry after a lost answer starts no second
run. The `Location` header holds the path of the run.

## Follow a run

`GET /v1/runs/<id>` returns the run at once. Add `?wait=<seconds>` to wait on the
server for a change. The longest wait is 30 seconds, and a larger value counts as 30.

Also add `status=<status>`, with the status that the page shows. The server then
answers when the status differs, or when the run finishes. Without `status`, the
server answers when the run waits or finishes. In each case, the server answers with
the current run after the wait time.

<<< ../../../examples/custom-console/console/src/main.ts#follow-run

The loop sends the next request after each answer. It stops when the run finishes,
or when the person leaves the page. At a shutdown, the server ends each wait at once
with the current run.

The console shows each value from the API as text. A run result can hold text from a
model, so the console never writes it into the page as HTML.

## The Content-Security-Policy

The web server sends this policy with each file of the console:

```text
default-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'
```

The policy sets these limits on a console:

- The console loads scripts, styles, images, fonts and media only from its own origin.
- The page holds no inline script and no inline style. The browser refuses each one.
- The console cannot use `eval` or `new Function`.
- An asset in a `data:` URL does not load. So the example sets `assetsInlineLimit: 0`
  in its Vite build.
- No other site can show the console in a frame.

<<< ../../../examples/custom-console/console/vite.config.ts#build

If the console loads assets from a CDN, add the sources to `console.csp`. The setting
accepts `https` sources, hashes for scripts and styles, and `data:` for images, fonts
and media. It never accepts `'unsafe-inline'` or `'unsafe-eval'`.
[Assets from a different origin](../concepts/console.md#assets-from-a-different-origin)
states each rule.

## Deploy the console

Build the console files as a step of the application build. Put the directory in the
application image, and name it in `console.root`:

<<< ../../../examples/custom-console/zelkova.config.ts

The web server then serves the console on the origin of `server.publicUrl`. The
console uses the session cookie, and it needs no CORS and no token.
[Deploy an instance](./deploy.md) states the other steps.

The option `consoleRoot` of `startTestInstance` also names a console directory. That
option is for tests. A deployed application uses the setting `console.root`.
[Testing](./testing.md) states how a browser test starts an instance with the console.

### A console on a different origin

This version does not support a console on a different origin. The server sends no
CORS headers, so the browser does not let such a console read the responses. The
server accepts an OAuth access token for `<publicUrl>/v1`, but without CORS a browser
cannot send it from a different origin.

A later version plans CORS for the origins in `server.allowedOrigins`. Until then,
serve the console through `console.root`.

## Related pages

- [Workflows as APIs](../concepts/workflows-as-apis.md) explains how a program calls
  each workflow through the same API.
- [Testing](./testing.md) states how a test starts an instance with a custom console.
- [The console](../concepts/console.md) explains the built-in console and the
  settings of a custom console.
- [Identity and roles](../concepts/identity-and-roles.md) explains the accounts and
  the permissions that `GET /v1/me` returns.
- [Configuration](../reference/configuration.md#console) lists each `console` setting.
