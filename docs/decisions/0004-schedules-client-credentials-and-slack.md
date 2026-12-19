# 0004. Schedules, client credentials and Slack

- Issue: #388
- Date: 2026-12-05
- Status: decided.

## Question

Milestone 4 depends on three libraries and one choice of design. Do they do what
the specification expects?

1. A cron library with IANA time zones and clock changes, for the scheduler (#320).
2. The scheduled workflows of DBOS, or the tick of the specification, section "Scheduled
   tasks", part "The tick".
3. The `client_credentials` grant of `@better-auth/oauth-provider`, for service
   accounts (#389).
4. A Slack library in Socket Mode, for the Slack adapter (#398).

## Result

| Check | Result |
| --- | --- |
| 1. croner: due times in a time zone and on the two clock changes | **Pass** for acceptance test 7. croner 11.0.1 does not give the rule of the specification for a schedule with a wildcard, a step, a list or a range in the minute or the hour. The scheduler adds about 45 lines. The trial has them, and they pass. |
| 2. DBOS scheduled workflows against the tick of the specification | **The tick of the specification.** DBOS has schedules at run time and time zones. It has no `missed` policy with a limit, no `overlap` policy and no firing record. It does not run in the testing module. |
| 3. `select ... for update skip locked` on PGlite with one connection | **Pass.** |
| 4. `client_credentials` with `@better-auth/oauth-provider` 1.7.29 for `<url>/v1` | **Pass.** The server creates the client with `auth.api.adminCreateOAuthClient`. That endpoint is server-only, and it needs the session of an administrator and `clientPrivileges`. |
| 5. A Slack app in Socket Mode: a direct message, a mention, a thread reply, two buttons, a button press | **Pass** in the manual run of 2026-12-05 (parts `5a` to `5e`). |
| 6. The tokens, the scopes and the events | **Found** in the Slack documentation. Part `5h` of the manual run passed: `users.info` gave the email and `is_email_confirmed: true`. |
| 7. The largest `value` of a button | **2000 characters.** An action token of 200 characters fits. Part `5f` of the manual run passed. |
| 8. A second delivery, and the ID that finds a duplicate | **`event_id`.** A retry has a new `envelope_id`. Part `5g` of the manual run passed. |
| 9. The Slack library | **`@slack/web-api` with `@slack/socket-mode`,** not Bolt. |
| 10. The Slack app on a laptop reaches Zelkova at `http://localhost:8080`, with no public URL | **Pass** in the manual run (parts `10a` and `10b`). The app connected to Slack and reached Zelkova with no public URL and no open port. |

## Versions

| Part | Version | Licence |
| --- | --- | --- |
| `croner` | 11.0.1 | MIT |
| `@dbos-inc/dbos-sdk` | 5.7.0 (installed, check 2) | MIT |
| `@electric-sql/pglite` | 0.6.0 (installed, check 3) | Apache-2.0 |
| `better-auth` | 1.7.29 (installed) | MIT |
| `@better-auth/mcp` | 1.7.29 (installed) | MIT |
| `@better-auth/oauth-provider` | 1.7.29 (installed) | MIT |
| `@slack/web-api` | 8.5.0 | MIT |
| `@slack/socket-mode` | 3.2.0 | MIT |
| `@slack/bolt` | 5.1.0 (compared only, not installed) | MIT |
| Node.js | v24.22.2 | MIT |

The trial installs 61 packages. All are under MIT (56), ISC (3), Apache-2.0 (1) or
"MIT OR CC0-1.0" (1). The three new packages for `packages/core` are `croner`,
`@slack/web-api` and `@slack/socket-mode`. All three are under MIT.

## The trial

The trial is in `trials/0004-schedules-and-slack/`. It has its own `package.json` and
its own lockfile, outside the pnpm workspace.

- `checks.mjs` does checks 1 to 4. It needs no network and no secret.
- `slack.mjs` does checks 5 and 10 with a real Slack workspace. A person runs it.
- `slack-app-manifest.yaml` is the Slack app. #401 can copy it into the manual
  checklist.
- `README.md` states the steps of the manual run.

## Evidence

`node checks.mjs` gave 27 `PASS` lines and `RESULT: all checks passed`. These are the
lines, shortened:

```text
PASS check 1: 0 2 * * * in Asia/Seoul is 17:00Z on the day before ["2027-01-01T17:00:00.000Z","2027-01-02T17:00:00.000Z","2027-01-03T17:00:00.000Z"]
PASS check 1: 30 2 * * * in Europe/Berlin fires once at 03:00 local (01:00Z) on the spring day ["2027-03-28T01:00:00.000Z","2027-03-29T00:30:00.000Z"]
PASS check 1: 30 2 * * * in Europe/Berlin fires once (02:30 CEST, 00:30Z) on the autumn day ["2027-10-31T00:30:00.000Z","2027-11-01T01:30:00.000Z"]
PASS check 1: croner fires */30 * * * * on both 02:00 and both 02:30 of the autumn day (SPECS: once) ["2027-10-31T00:00:00.000Z","2027-10-31T00:30:00.000Z","2027-10-31T01:00:00.000Z","2027-10-31T01:30:00.000Z"]
PASS check 1: croner skips 02:15 of 15 * * * * on the spring day (SPECS: 03:00) ["2027-03-28T00:15:00.000Z","2027-03-28T01:15:00.000Z"]
PASS check 1: croner fires 30 1,2 * * * twice at 02:30 by default, and once with fixedTimeRule no-wildcard {...}
PASS check 1: croner throws on an unknown time zone at the first nextRun "CronDate: Failed to convert date to timezone 'Mars/Base'. Th"
PASS check 1: mode '5-part' refuses a pattern with seconds "CronPattern: mode '5-part' requires exactly 5 parts, but pat"
PASS check 1: nextDue of the scheduler gives SPECS (Scheduled tasks, Time) for 0 2 * * * in Asia/Seoul from 2027-01-01T00:00:00Z ["2027-01-01T17:00:00.000Z","2027-01-02T17:00:00.000Z"]
PASS check 1: nextDue of the scheduler gives SPECS (Scheduled tasks, Time) for 30 2 * * * in Europe/Berlin from 2027-03-27T12:00:00Z ["2027-03-28T01:00:00.000Z","2027-03-29T00:30:00.000Z"]
PASS check 1: nextDue of the scheduler gives SPECS (Scheduled tasks, Time) for 30 2 * * * in Europe/Berlin from 2027-10-30T12:00:00Z ["2027-10-31T00:30:00.000Z","2027-11-01T01:30:00.000Z"]
PASS check 1: nextDue of the scheduler gives SPECS (Scheduled tasks, Time) for */30 * * * * in Europe/Berlin from 2027-10-30T23:45:00Z ["2027-10-31T00:00:00.000Z","2027-10-31T00:30:00.000Z","2027-10-31T02:00:00.000Z"]
PASS check 1: nextDue of the scheduler gives SPECS (Scheduled tasks, Time) for 15 * * * * in Europe/Berlin from 2027-03-28T00:00:00Z ["2027-03-28T00:15:00.000Z","2027-03-28T01:00:00.000Z","2027-03-28T01:15:00.000Z"]
PASS check 1: nextDue of the scheduler gives SPECS (Scheduled tasks, Time) for */30 * * * * in Europe/Berlin from 2027-03-28T00:15:00Z ["2027-03-28T00:30:00.000Z","2027-03-28T01:00:00.000Z","2027-03-28T01:30:00.000Z"]
PASS check 1: nextDue of the scheduler gives SPECS (Scheduled tasks, Time) for 30 2 * * * in Europe/Berlin from 2027-10-31T01:10:00Z ["2027-11-01T01:30:00.000Z"]
PASS check 2: DBOS cronTimezone gives 0 2 * * * in Asia/Seoul ["2027-01-01T17:00:00.000Z","2027-01-02T17:00:00.000Z"]
INFO check 2: DBOS 30 2 * * * in Europe/Berlin from the spring day (SPECS: 2027-03-28T01:00Z) ["2027-03-29T00:30:00.000Z","2027-03-30T00:30:00.000Z"]
INFO check 2: DBOS 30 2 * * * in Europe/Berlin from the autumn day (SPECS: once on 2027-10-31) ["2027-10-31T00:30:00.000Z","2027-10-31T01:30:00.000Z","2027-11-01T01:30:00.000Z"]
INFO check 3: PGlite {"package":"0.6.0","version":"PostgreSQL 19.0 (PGlite 0.6.0) on wasm32-unknown-emscripten, ..."}
PASS check 3: select ... for update skip locked runs on PGlite and claims the due rows in order {"name":"first","ids":["sch_1","sch_2"]}
PASS check 3: a second tick at the same moment waits for the first, and then claims nothing {"name":"second","ids":[]}
INFO check 3: the plan of the claim "Limit | -> LockRows | -> Index Scan using schedules_due on schedules | Index Cond: (next_due_at <= now()) | Filter: enabled"
PASS check 4: adminCreateOAuthClient needs a session, and clientPrivileges refuses a member {"noSession":401,"asMember":401}
PASS check 4: auth.api.adminCreateOAuthClient makes a confidential client with only client_credentials {"grant_types":["client_credentials"],"token_endpoint_auth_method":"client_secret_basic","client_credentials_scopes":["zelkova"],"secretLength":32}
PASS check 4: HTTP gets 404 on /auth/admin/oauth2/create-client (SERVER_ONLY) and on the disabled /auth/oauth2/create-client {"admin":404,"createClient":404}
INFO check 4: the stored client {"userId":"<the administrator>","grantTypes":["client_credentials"],"clientCredentialsScopes":["zelkova"],"metadata":"{\"zelkovaAccountId\":\"acc_service_1\"}"}
PASS check 4: Better Auth stores the secret as base64url(SHA-256(secret)), not the secret {"storedLength":43}
PASS check 4: the token endpoint issues a JWT for the resource <url>/v1 with client_credentials {"status":200,"token_type":"Bearer","expires_in":3600,"scope":"zelkova","refresh":false}
INFO check 4: the claims of the token {"sub":"<client ID>","aud":"http://localhost:8080/v1","azp":"<client ID>","client_id":"<client ID>","scope":"zelkova","iss":"http://localhost:8080/auth","sid":null}
PASS check 4: sub, azp and client_id are all the client ID; the token names no user
INFO check 4: a client_credentials request for <url>/mcp, with the client linked only to /v1 {"status":200,"aud":"http://localhost:8080/mcp"}
INFO check 4: a client_credentials request with no resource {"status":200,"jwt":false}
PASS check 4: a wrong secret fails with invalid_client {"status":401,"error":"invalid_client"}
PASS check 4: client_credentials refuses the scope offline_access {"status":400,"error":"invalid_scope"}
PASS check 4: the client cannot use the authorization_code grant {"status":400,"error":"unauthorized_client"}
RESULT: all checks passed
```

The 2027 dates are the next clock changes in `Europe/Berlin`. Summer time starts on
28 March at 02:00 local time (01:00Z). Winter time starts on 31 October at 03:00
local time (01:00Z).

## Check 1: croner and the rule of the specification (Scheduled tasks, Time)

#320 installs `croner` 11.0.1. croner reads five fields with `mode: '5-part'`, and it
refuses a pattern with seconds. An unknown time zone throws at the first `nextRun`. So
the check on save calls `nextRun` once, and it gives `invalid_input` on an error.
croner joins the day of the month and the day of the week with OR, as Vixie cron does.

croner sorts each schedule into one of two kinds for a clock change:

- A fixed-time job has one value in the minute and one value in the hour, for example
  `30 2 * * *`. croner gives the rule of the specification for it. A local time in a gap fires at
  the end of the gap, and a local time that occurs twice fires once.
- An interval job has a wildcard, a step, a list or a range in the minute or the hour,
  for example `*/30 * * * *` or `15 * * * *`. croner skips a local time in a gap. It
  fires a local time that occurs twice on both occurrences.

The option `fixedTimeRule: 'no-wildcard'` moves a list and a range to the fixed-time
kind. A wildcard and a step stay in the interval kind.

So croner does not give these two rules of the specification (Scheduled tasks, Time) for an interval job:

1. "When a clock change skips a local time, that firing happens at the next valid
   minute." croner skips the firing.
2. "When a local time repeats, it fires once." croner fires it twice.

The scheduler adds code for both rules. `nextDue` in `checks.mjs` is that code, and
its seven cases pass. It runs croner with `timezone: 'UTC'` on the local clock times of
the zone. UTC has no clock change, so croner applies no rule of its own. Then
`instantOf` maps each local time to an instant:

- A local time that occurs twice maps to its first instant. The local clock time then
  only moves forward, so the second occurrence does not fire.
- A local time in a gap maps to the end of the gap. Two local times in one gap map to
  the same instant, and `nextDue` returns an instant only once.

#320 copies `wallOf`, `instantOf` and `nextDue` into the scheduler, with their test
cases. The tick then lists the due times with `nextDue`.

## Check 2: DBOS scheduled workflows against the tick of the specification

DBOS 5.7.0 has scheduled workflows of a new form. `DBOS.createSchedule`,
`updateSchedule`, `pauseSchedule` and `deleteSchedule` change a schedule at run time,
and DBOS keeps each schedule in its system database. The scheduler loop of one leader
instance fires each due time as an enqueued workflow.

| The specification needs | DBOS 5.7.0 |
| --- | --- |
| A schedule that an administrator creates at run time | **Yes:** `DBOS.createSchedule`. |
| A time zone | **Yes:** `cronTimezone`. The clock changes do not follow the specification: the trial shows that `30 2 * * *` in `Europe/Berlin` skips the spring day and fires twice on the autumn day. |
| `missed: 'skip'` with a `skipped-missed` record for each due time | **Partly.** With no backfill, a starting scheduler fires the due times of the last 30 seconds and drops the others. It records nothing. |
| `missed: 'catch-up'` up to `scheduler.maxCatchUp` | **Partly.** `automaticBackfill` enqueues each missed due time since `lastFiredAt`, with no limit. |
| `overlap`: `skip`, `queue` and `parallel` | **No.** Each due time enqueues a new workflow. That is `parallel` only. |
| A `schedule_firings` row with the outcome and the error code | **No.** |
| A firing as `runAs`, through `router.submit` with its checks | **No.** The scheduled function gets the due time and a context. A bridge to `router.submit` is still necessary. |
| The in-memory engine of the testing module, with `clock.advance` | **No.** DBOS does not run in the testing module (the specification, section "Testing module", and decision 0001). So no test can fire a DBOS schedule. |

**Decision: the scheduler uses the tick of the specification, not DBOS scheduled workflows.** DBOS
does not give the overlap policies, the limit on catch-up, the firing records or the
clock-change rule. Also, no test can run a DBOS schedule. A bridge that adds these
parts on DBOS has more code than the tick.

## Check 3: skip locked on PGlite

PGlite 0.6.0 runs `select ... where enabled and next_due_at <= now() order by
next_due_at for update skip locked limit 50` in a transaction. The plan has
`LockRows` over the partial index `schedules_due`.

PGlite has one connection. Its `transaction()` runs one transaction at a time, so two
ticks at the same moment run one after the other. The second tick sees the new
`next_due_at` of the first, and it claims nothing. So the tick needs no change for
the testing module. `skip locked` has an effect only on a PostgreSQL server with more
than one connection.

## Check 4: client credentials with Better Auth

### How #389 creates a client

1. Add `client_credentials` to `grantTypes` of `mcp()` in
   `packages/core/src/identity/engine/oauth.ts`.
2. Give `mcp()` the option `clientPrivileges`. Better Auth calls it for each client
   action, and `client_credentials_scopes` fails with `401` if the option is absent.
   The function returns true only for an administrator with `zelkova:accounts`.
3. In the admin API, call `auth.api.adminCreateOAuthClient` with the headers of the
   administrator's request. The body holds `grant_types: ['client_credentials']`,
   `response_types: []`, `token_endpoint_auth_method: 'client_secret_basic'`,
   `client_credentials_scopes: ['zelkova']` and `resources: ['<publicUrl>/v1']`.
4. Return `client_secret` once. Write the `service_credentials` row with
   `client_id` as `oauth_client_id`.

`adminCreateOAuthClient` has the metadata `SERVER_ONLY`, so Better Auth serves no HTTP
route for it: the trial got `404`. The client management endpoints stay off with
`disabledPaths`, as `OAUTH_DISABLED_PATHS` holds now. Without a session, and for a
member, `adminCreateOAuthClient` fails with `401`.

The client row gets the administrator's ID in `userId`. The token does not use that
field. The `service_credentials` row names the service account.

### The token

| Claim | Value |
| --- | --- |
| `sub` | The client ID. The token names no user. |
| `aud` | `<publicUrl>/v1` |
| `azp` and `client_id` | The client ID |
| `scope` | `zelkova` |
| `iss` | `<publicUrl>/auth` |
| `sid` | None |

The token is a JWT, signed with the keys of `jwt()`, and it lasts 3600 seconds. The
response has no refresh token. A request with `offline_access` fails with
`invalid_scope`. A request with no `resource` gets an opaque token, and
`Authenticator.bearer` refuses it. The client cannot use the `authorization_code`
grant. Better Auth also issues a token for `<publicUrl>/mcp`, because `/mcp` is the
default resource of `mcp()`. The specification allows both resources for a service account.

Better Auth stores the secret hashed: base64url of SHA-256 of the secret. The default
`storeClientSecret` is `hashed` while `jwt()` is on.

### How `Authenticator.bearer` tells the two kinds of token apart

The verifier returns `sub` as `subject` and `azp` as `clientId`.

- A token of a client grant has the account ID in `sub` and the client ID in `azp`.
  They differ. The client ID of such a client is an HTTPS URL, from its metadata
  document.
- A token of a client credential has the client ID in both `sub` and `azp`.

So `bearer` first reads the active `service_credentials` row where `oauth_client_id`
is `azp`. If the row exists and `sub` equals `azp`, the caller is the account of that
row, with `via: { kind: 'service-credentials' }`. Otherwise `bearer` does the checks of
a client grant, as it does now.

## Checks 6 to 9: Slack

### Check 6: the tokens, the scopes and the events

| Token | Prefix | Use |
| --- | --- | --- |
| Bot token | `xoxb-` | `@slack/web-api`: messages, buttons, `users.info`, `auth.test` |
| App-level token, with the scope `connections:write` | `xapp-` | `@slack/socket-mode`: `apps.connections.open` and the WebSocket |

The adapter registration holds both tokens as secrets.

| Bot scope | For |
| --- | --- |
| `app_mentions:read` | The `app_mention` event |
| `chat:write` | Replies, buttons and questions |
| `im:history` | The `message.im` event |
| `im:write` | `conversations.open`, for a question to a person in a direct message |
| `users:read` | `users.info` |
| `users:read.email` | The email in `users.info`. `users:read` alone does not give it. |

The bot events are `app_mention` and `message.im`. The app also turns on
interactivity, for the button presses, and the Messages tab of App Home. Socket Mode
delivers the events with the type `events_api` and the button presses with the type
`interactive`.

The adapter drops a `message` event that has `bot_id` or a `subtype`. The app's own
posts in a direct message come back as such events.

The user object has `is_email_confirmed`. The Slack documentation of `profile.email`
does not state that Slack verified it. So the adapter passes `verifiedEmail` only if
`is_email_confirmed` is true. This pull request adds that rule to the specification.

### Check 7: the value of a button

The Block Kit button allows a `value` of 2000 characters. The other limits are 75
characters for `text`, 255 for `action_id` and 3000 for `url`. An action token of 200
characters (the specification, section "Adapter kit", part "Action tokens") fits. The manual
run sends a value of 200 characters, and part `5f` checks that it comes back
unchanged.

### Check 8: a second delivery and duplicates

The app acknowledges each envelope with its `envelope_id` over the WebSocket. If the
app does not acknowledge it, Slack delivers the event again. Over HTTP, Slack tries
three more times: at once, after 1 minute and after 5 minutes. In Socket Mode, the
envelope of a retry holds `retry_attempt` and `retry_reason`. `@slack/socket-mode`
passes them on as `retry_num` and `retry_reason`.

A retry is a new envelope with a new `envelope_id`. The `event_id` of the event stays
the same, and Slack documents it as unique across all workspaces. So the adapter drops
a second delivery by `event_id`. A button press has no `event_id`. The adapter kit
already makes a second press harmless, because an answer to a wait applies once.

### Check 9: the library

**Decision: `@slack/web-api` 8.5.0 with `@slack/socket-mode` 3.2.0, not Bolt.**

- Bolt 5.1.0 installs 109 packages, with Express 5 and `@slack/oauth`. The two
  packages install 16. Zelkova uses no HTTP receiver of Bolt and no installer.
- The adapter kit already routes messages, buttons and answers. The router of Bolt
  adds a second layer for four kinds of input.
- `@slack/socket-mode` gives `ack`, the reconnect and the retry fields directly.
- WHITEPAPER.md, section "Writing adapters", already has the sample with these two
  packages.

This pull request changes the specification, section "Shipped adapters" (Slack), and the row
"First adapters" of WHITEPAPER.md, section "Tech stack".

**The test seam.** The Slack adapter takes its two clients from a factory, for
example `{ socket: SocketModeClient, web: WebClient }`. The default factory makes the
real clients from the two tokens. A test passes a fake:

- The fake socket is an `EventEmitter` with `start()` and `disconnect()`. The test
  emits `slack_event` with `{ type, body, ack, retry_num }`. `ack` records each call.
- The fake web client has `chat.postMessage`, `chat.update`, `users.info`,
  `conversations.open` and `auth.test`, and it records each call.

The adapter uses only these methods, so the fake stays small. A test of a duplicate
emits the same `event_id` twice.

## Check 10: no public URL

The Slack documentation states that Socket Mode works with no public request URL:
the WebSocket of the app replaces the request URL. The manifest has no
`request_url`, and `slack.mjs` opens no port.

The trial checked the request of part `10b` against a local instance. It started the
`api-client` example with `zelkova dev` and a local PostgreSQL, and `slack.mjs` gave
this line:

```text
PASS 10b: the app reaches Zelkova at http://localhost:8080/healthz {"status":200,"body":{"status":"ok"}}
```

Part `10a`, the connection to Slack, passed in the manual run. So the manual run of #401 needs no public URL.

## The manual run

`trials/0004-schedules-and-slack/README.md` states the steps. A person creates the
app from the manifest, copies the two tokens into the shell and starts a Zelkova
instance on port 8080. Then the person runs `node slack.mjs` and does six steps in
Slack. The script prints a `PASS` or `FAIL` line for each of the parts `5a` to `5h`,
`10a` and `10b`.

The user did the manual run on 2026-12-05, in a free test workspace. Each part passed:

```text
PASS 5a: the app receives a direct message
PASS 5b: the app receives a mention in a channel
PASS 5c: the app posts a reply in the thread of the message
PASS 5d: the app posts a message with two Block Kit buttons
PASS 5e: the app receives the press of a button
PASS 5f: a button value of 200 characters comes back unchanged (check 7)
PASS 5g: Slack delivers an event that the app does not acknowledge again, with the same event_id (check 8)
PASS 5h: users.info gives the email of the person, with is_email_confirmed (check 6)
PASS 10a: the app connects in Socket Mode and listens on no port
PASS 10b: the app reaches Zelkova at http://localhost:8080/healthz
RESULT: all parts passed
```

In Socket Mode, the retry of part `5g` came 3 seconds after the first delivery, with
`retry_num: 1` and `retry_reason: "timeout"`. This fits the first retry of the
schedule above, which comes at once. So the Slack adapter must expect a duplicate
within seconds.

## Consequences

- #320 installs `croner` 11.0.1 and uses the tick of the specification. It copies `nextDue` from
  `checks.mjs` for the clock-change rule.
- #389 adds `client_credentials` and `clientPrivileges` to `mcp()`, and it creates each
  credential with `auth.api.adminCreateOAuthClient`.
- #398 installs `@slack/web-api` and `@slack/socket-mode`, with the scopes, the
  events and the test seam above.
- #401 copies `slack-app-manifest.yaml` into the manual checklist.
