# 0009. 1Password as a secret store adapter

- Issue: #497
- Date: 2026-12-10
- Status: decided. The automated checks passed on 2026-12-10. On 2026-12-12, one
  person ran the manual check against a real 1Password vault two times. The first run
  used the code of the trial. The second run used the package `@zelkovajs/secrets-op`
  (issue 589). Both runs passed. The parts "The manual run of 2026-12-12" and "The
  manual run of the package, 2026-12-12" below state the results.

The issue names the number `0008`. The browser worker trial (#407) has that number,
so this record and its trial use `0009`.

## Question

The user decided these points on 2026-12-07. Zelkova stores no user credentials. Each
secret stays in a secret store outside Zelkova, and the Zelkova database holds only a
reference to it. The contract of the secret store is in `@zelkovajs/adapter-kit`.
1Password is the first secret store. How does a secret store adapter read secrets from
1Password?

1. The client: `@1password/sdk` with a service account, or a 1Password Connect server.
   The licence, the install size and the terms of use.
2. The reference form, for example `op://<vault>/<item>/<field>`. Vault and item IDs or
   names.
3. Read only, or also create and replace.
4. The rate limits of a service account, and what a Connect server changes. How many
   reads an instance makes at startup and after that.
5. How Zelkova sees a change in 1Password.
6. Errors: a wrong token, a missing item, a rate limit, a network failure.
7. Tests: a fake secret store for the automated tests, and the manual check.

## Result

| Check | Result |
| --- | --- |
| 1. The client | **`@1password/sdk` 0.6.0 with a service account.** It installs 2 packages and 15.4 MB, both MIT. 15.2 MB of that is one WebAssembly file. A Connect server needs two containers and a volume in each deployment. |
| 2. The reference form | **`op://<vault>/<item>/[section/]<field>`, with names or IDs.** The parser of the SDK checks the form with no network. Names match without case. The adapter refuses a query, such as `?attribute=otp`. |
| 3. Read only | **Read only.** The adapter calls only `secrets.resolveAll` and `vaults.list`. The service account gets the read permission on one vault. |
| 4. Rate limits and reads | **One call reads all references.** Startup makes a sign-in, one `vaults.list` and one `resolveAll`. After that, each check makes one `vaults.list`. The manual run measures the HTTP requests of each call. |
| 5. A change in 1Password | **A check of the vault content version, and a manual reload.** Only a new content version reads the references again. Only a changed value calls `onChange`. |
| 6. Errors | **Pass** with the fake. Each failure has a code. Only a network failure, a timeout and an unavailable service get a retry. No message holds the token. |
| 7. Tests | **A fake secret store from a map** for the tests of the core, and **a fake SDK client** for the tests of the package. A fake server over HTTP cannot answer the SDK. |
| 8. The manual run against a real vault | **Pass** on 2026-12-12, with the code of the trial and the fixes of issue 717. The first three runs found four defects. The part "The manual run of 2026-12-12" below states the result. |
| 9. The manual run of the package | **Pass** on 2026-12-12, with `@zelkovajs/secrets-op` 0.8.0 (issue 589). The sign-in made 2 more HTTP requests than with the code of the trial. The part "The manual run of the package, 2026-12-12" below states the result. |

## Versions

| Part | Version | Licence |
| --- | --- | --- |
| `@1password/sdk` | 0.6.0 (installed) | MIT |
| `@1password/sdk-core` | 0.6.0 (installed, a dependency) | MIT |
| `@1password/connect` | 1.4.3 (measured only, not used) | MIT |
| 1Password Connect API | 1.8.1 (the OpenAPI file of 1Password) | |
| Node.js | v24.23.0 | MIT |

`@1password/sdk` installs 2 packages and 15,413,966 bytes. `core_bg.wasm` of
`@1password/sdk-core` is 15,240,546 bytes of that. `@1password/connect` installs 30
packages and 3.4 MB. It pulls in `axios`, `lodash.clonedeep`, `slugify` and `uuid`. The
sizes count the files in `node_modules/.pnpm` of a clean install with pnpm 11.28.5.

## The trial

The trial is in `trials/0009-1password/`. It has its own `package.json` and its own
lockfile, outside the pnpm workspace.

- `secret-1password.mjs` is a sketch of a secret store adapter package.
- `secret-watch.mjs` is a sketch of the code in the core that reads the secrets and
  sees a change.
- `fake-1password.mjs` is a fake SDK client. Its error texts come from the strings in
  `core_bg.wasm` of `@1password/sdk-core` 0.6.0.
- `checks.mjs` does checks 1 to 8. It needs no network, no account and no token.
  Check 8 runs `manual.mjs` against the fake.
- `manual.mjs` does check 8 against a real vault. A person runs it.
- `README.md` states the steps of the manual run.

The trial had no 1Password account. Checks 1 and 2 use the real SDK, because the SDK
checks a token and a reference with no network. Checks 3 to 7 use the fake SDK client.

## Evidence

`node checks.mjs` gave 43 `PASS` lines, 4 `INFO` lines and `RESULT: all checks
passed`. These are the lines, with the long lists of messages cut:

```text
INFO check 1: @1password/sdk {"version":"0.6.0","packages":2,"licences":["MIT","MIT"],"bytes":15413966}
INFO check 1: the import of the SDK in a fresh process {"importMs":136,"rssMb":29}
PASS check 1: the real SDK refuses a token of a wrong form with no HTTP request {"sent":0,"messages":[...]}
PASS check 1: a missing OP_SERVICE_ACCOUNT_TOKEN fails before any call, and names the variable "OP_SERVICE_ACCOUNT_TOKEN is missing. Give the token of a 1Password service account."
PASS check 1: create() connects to nothing; the first call signs in
PASS check 1: the adapter imports only @1password/sdk ["@1password/sdk"]
PASS check 2: the parser of the SDK accepts names with spaces, a section and IDs
PASS check 2: the SDK accepts ?attribute=otp, but the adapter refuses each query "The 1Password secret reference \"op://Zelkova/crm-db/one-time password?attribute=otp\" has a query. Give the reference of a field with no query."
PASS check 2: the parser refuses a reference with 2 or 5 parts, a "$", an upper-case "OP://" and a different scheme, with invalid_input [...]
PASS check 2: names match without case
PASS check 2: two items with the same title fail with conflict, and the message asks for the ID "1Password cannot read \"op://Zelkova/twin/password\" (tooManyItems). Two or more matched. Use the ID in place of the name."
PASS check 2: the ID form reads one of the two items
PASS check 2: a read gives the vault ID and the item ID
PASS check 3: the adapter calls only the sign-in, secrets.resolveAll and vaults.list ["signIn","resolveAll","vaults.list"]
PASS check 3: the adapter has no method that writes ["id","validate","read","revision","status"]
PASS check 4: startup with 5 names makes a sign-in, one vaults.list and one resolveAll ["signIn","vaults.list","resolveAll"]
PASS check 4: use() makes no call
PASS check 4: a check with no change makes one vaults.list ["vaults.list"]
PASS check 4: a check after a change makes one vaults.list and one resolveAll ["vaults.list","resolveAll"]
INFO check 4: the checks for each day of one instance, for each interval {"1 min":1440,"5 min":288,"15 min":96,"60 min":24}
INFO check 4: the read limits of a service account {"hourlyPerToken":{"business":10000,"teams, families, individual":1000},"dailyPerAccountReadAndWrite":{"business":50000,"teams":5000,"families, individual":1000}}
PASS check 5: startup reads each name
PASS check 5: a check after a new value gives each name of that reference, and no other name ["connection.crm-db","connection.crm-db-copy","connection.reports"]
PASS check 5: use() then gives the new value
PASS check 5: a change of a different field in the vault calls onChange for no name
PASS check 5: while the read fails, the old value stays in use [[null,"source_unavailable"]]
PASS check 5: the next check reads again, because the revision stayed old ["model.anthropic"]
PASS check 5: a reload reads at once and gives the changed names
PASS check 5: an instance that starts after the delete has no value for the name
PASS check 5: an instance that read the value before the delete keeps the old value
PASS check 6: a wrong token fails with unauthenticated, with no retry {"attempts":1,"message":"1Password read failed: invalid service account token, please make sure you provide a valid service account token as parameter:  service account deserialization failed, please create another token"}
PASS check 6: "you are not authenticated" fails with unauthenticated, with no retry
PASS check 6: an expired session signs in again once, and the read succeeds
PASS check 6: a rate limit fails with rate_limited, with no retry "1Password read failed: rate limit exceeded"
PASS check 6: status() then gives unavailable and the code, with no call
PASS check 6: a permission failure fails with permission_denied
PASS check 6: a missing item fails with not_found for that reference only; a wrong form is not sent
PASS check 6: two network failures, then a success on the third attempt
PASS check 6: a service that stays unavailable fails with source_unavailable after 3 attempts
PASS check 6: a failed sign-in is not kept; the next attempt signs in again
PASS check 6: a call with no answer times out, and all attempts end within the deadline {"ms":251,"attempts":3}
PASS check 6: a message never holds the token "1Password read failed: bad request with <token> in it"
PASS check 7: the fake store gives a change, and an unreachable store keeps the old value
PASS check 7: a failed onChange goes to onError, and the next name still gets onChange {"notified":["connection.a","connection.b"],"failed":[["connection.a","replace failed"]]}
PASS check 7: a check and a reload at the same time run one after the other "c"
PASS check 8: manual.mjs main passes against the fake {"lines":20,"last":"RESULT: all checks passed"}
PASS check 8: manual.mjs after-change passes against the fake {"lines":4,"last":"RESULT: all checks passed"}
RESULT: all checks passed
```

## Check 1: the client

**The SDK with a service account.** A service account needs no infrastructure. The
deployment gives its token in `OP_SERVICE_ACCOUNT_TOKEN`, the variable that the
1Password documents use. `createClient` signs in, and the client then reads with the
same session. So the adapter keeps one client for the life of the process.

The SDK has these properties:

- The core of the SDK is Rust, compiled to WebAssembly. The import compiles it. In a
  fresh process, the import took 136 ms and added 29 MB of resident memory.
- The SDK sends each HTTP request with the global `fetch` of Node.js. So behind a
  proxy, the deployment needs `NODE_USE_ENV_PROXY=1`, as decision 0006 states.
- `createClient` has no option for a timeout or an `AbortSignal`. The adapter puts its
  own timeout around each call. A call that times out still runs in the core.
- The SDK checks the form of a token before it sends a request. A token of a wrong form
  fails with no HTTP request.
- The SDK is at version 0. The 1Password documents say that version 0 is ready for
  production. A new minor version, for example 0.7.0, can break the interface. Each
  version gets three months of support. So the package pins the exact version.
- `createClient` also takes `oidcFetcher`, for workload identity. 1Password calls it a
  public preview. It needs no long-lived token. The trial did not test it.

**A Connect server.** A Connect server is two containers, `1password/connect-api` and
`1password/connect-sync`, with a shared volume. It keeps an encrypted copy of the
vaults, and it has no rate limits after the first fetch. It needs a credentials file
and an access token. Its REST API is small: `GET /v1/vaults`, `GET
/v1/vaults/{vault}/items` with a `title eq` filter, and `GET
/v1/vaults/{vault}/items/{item}`. `fetch` can send these calls, so a Connect mode needs
no dependency. The Connect API does not read an `op://` reference, so the adapter must
parse it.

**The choice.** The package uses the SDK with a service account. A Connect mode can
come later, when a user asks for it. The user asked for 1Password as the first secret
store, and a service account works on each plan with no added infrastructure.

**The terms of use.** The SDK code is MIT. The 1Password API and SDK Terms of Service
govern the use of the API and the credentials. The page showed "June 16, 2026" as the
last update. These points apply to Zelkova:

- Do not put a credential in an open-source project. Use a separate credential for
  each application.
- Keep within the rate limits. 1Password can throttle or block requests.
- Keep 1Password data only to the minimum extent that the function needs.
- Section 7.2(b): do not use the 1Password marks in a product name without written
  consent. The name of the package, for example `@zelkovajs/secret-1password`,
  possibly needs a check. The part "Open questions" states it.

## Check 2: the reference form

A reference has the form `op://<vault>/<item>/[section/]<field>`. Each part is a name
or an ID. An ID has 26 lowercase letters and digits. The parser of the SDK,
`Secrets.validateSecretReference`, checks the form with no network:

- A name can hold letters, digits, `-`, `_`, `.` and spaces. A part with a different
  character, for example `$`, needs the ID.
- Names match without case. `OP://` in upper case fails.
- The parser throws a JSON string, not an `Error`. The adapter reads its `message`.

`resolveAll` gives the vault ID and the item ID of each reference. So the console can
show the IDs after the first good read.

A name causes two problems that an ID does not have:

- Two items with the same title give `tooManyItems`. The adapter gives `conflict`, and
  its message asks for the ID.
- A new title in 1Password breaks a reference by name. The next read gives
  `itemNotFound`.

**The adapter refuses a query.** The SDK accepts `?attribute=otp`, which gives a
one-time password. That value changes on each read, so each check would see a change.
Zelkova reads the value of a field only.

The Zelkova database holds the name, the kind and the reference of each secret. A
reference is not a secret, but it names a vault and an item.

## Check 3: read only

The SDK can create, replace and delete an item, with the `write_items` permission. The
adapter does not use these methods. It calls only `secrets.resolveAll` and
`vaults.list`, and it has no method that writes. An administrator writes each secret in
1Password, as the user prefers.

The service account gets the read permission on one vault. 1Password cannot change
the permissions of a service account later.

A read-only store has two effects on the rest of Zelkova:

- `PUT /v1/admin/secrets/{name}` takes a reference, not a value.
- Zelkova cannot create its internal secrets, `identity.auth-secret` and
  `runtime.idempotency-key`, in 1Password. #498 item 5 decides where they go.

## Check 4: rate limits and the reads of an instance

These are the limits on 2026-12-10, from the 1Password documents:

| Limit | 1Password Business | Teams | 1Password and Families |
| --- | --- | --- | --- |
| Reads for each hour, for each token | 10,000 | 1,000 | 1,000 |
| Writes for each hour, for each token | 1,000 | 100 | 100 |
| Reads and writes for each day, for the account | 50,000 | 5,000 | 1,000 |

The daily limit applies to all service accounts of the account together. Each request
to 1Password counts. A limit gives HTTP 429. The hourly window starts at the first
request. `op service-account ratelimit` shows the use of each limit.

A Connect server has no rate limits and no request quotas. The limits apply only when
it fetches the vaults from 1Password.

An instance makes these calls:

- **Startup:** one sign-in, one `vaults.list` and one `resolveAll` for all references.
  The references are the `connection.*`, `model.*` and `adapter.*` secrets.
- **Each check:** one `vaults.list`. After a change, one `resolveAll` too.
- **`use(name)`:** no call. The watch keeps the last good value in memory.
- **The health check:** no call. `status()` gives the result of the last call.

The manual run measures the HTTP requests of each call. The trial cannot count them
without an account.

Note of 2026-12-12: the manual run measured 9 requests for a startup and 1 request for
a check with no change. The part "The manual run of 2026-12-12" states the numbers.
The manual run of the package measured 11 requests for a startup. The part "The manual
run of the package, 2026-12-12" states the difference.

Each instance checks on its own. So the number of checks for each day is the number of
instances, multiplied by 1,440 divided by the interval in minutes. With three instances
and an interval of 5 minutes, the checks alone use 864 calls each day. That is near the
daily limit of 1,000 of the 1Password and Families plans. With 15 minutes, three
instances use 288 calls each day. So the default interval is 15 minutes.

A process that restarts again and again signs in at each start. A loop of one start in
10 seconds makes 360 sign-ins each hour, and possibly hits the hourly limit.

## Check 5: a change in 1Password

1Password sends no notice of a change to Zelkova. The trial did not test the 1Password
Events API.

**The check.** `vaults.list` gives `contentVersion` for each vault. The SDK documents
that it increases when an item in the vault changes. The adapter makes a revision text
from the ID and the content version of each vault. The watch compares the revision with
the last one. A new revision reads all references in one call. The watch then compares
the SHA-256 of each value, and calls `onChange` only for a changed value.

**The manual reload.** An administrator changes a value in 1Password and starts a
reload. The reload reads at once. Each instance must reload, so the core sends the
reload to the other instances with `NOTIFY zelkova_secrets`, the channel that the
store uses now.

**A failure.** A failed read keeps the old value in use. The watch keeps the old
revision, so the next check reads again. This is the rule of the credential swap now.
A failed `onChange` goes to `onError`, and the other names still get `onChange`.

**One read at a time.** A check and a reload run one after the other. Otherwise the
slow answer of an earlier check can put an old value back after a reload.

**A deleted item.** An instance that read the value before the delete keeps the old
value until it restarts. An instance that starts after the delete has no value. The
part "Gaps in the specification" states it.

The manual run (part `8k`) checks the content version with a real change. The trial
does not know how fast `contentVersion` increases after a change.

Note of 2026-12-12: in the manual run, the content version increased after a change
of a value. The run did not measure the delay.

## Check 6: errors

| Case | What the SDK gives | Code | Retry |
| --- | --- | --- | --- |
| A token of a wrong form | `invalid service account token, ...`, before any request | `unauthenticated` | no |
| A wrong or deleted token | probably `you are not authenticated` (manual run `8f`) | `unauthenticated` | no |
| An expired session | `AuthExpiredError` | none: a new sign-in, then one more try | once |
| No permission | `you don't have the right permissions to access this resource` | `permission_denied` | no |
| A rate limit | `RateLimitExceededError`, `rate limit exceeded` | `rate_limited` | no |
| A missing vault, item, section or field | `vaultNotFound`, `itemNotFound`, `noMatchingSections`, `fieldNotFound` for that reference | `not_found` | no |
| Two vaults, items or fields match | `tooManyVaults`, `tooManyItems`, `tooManyMatchingFields` | `conflict` | no |
| A network failure | `TypeError: fetch failed` from `fetch` (manual run `8g`) | `source_unavailable` | yes |
| The service is unavailable | `the service is temporarily unavailable` | `source_unavailable` | yes |
| No answer | none: the adapter stops the wait | `timeout` | yes |

The texts in the table come from the strings of `@1password/sdk-core` 0.6.0. The
manual run shows the texts of a real run.

Note of 2026-12-12: the manual run gave different texts for a network failure and
for an HTTP 503. The part "The manual run of 2026-12-12" states the real texts.

Each call of the adapter follows these rules. They are the rules of decision 0006, with 3
attempts in place of 4:

- Each attempt has a timeout of 10 seconds.
- The call tries up to 3 times, with exponential backoff from 250 ms and jitter. A
  sign-in again after an expired session does not count.
- All attempts of one call end within 30 seconds.
- The adapter does not keep a failed sign-in. The next attempt signs in again.

A rate limit gets no retry, because the hourly window resets only after one hour. One
missing reference does not fail the other references of the same call. The adapter
removes the token from each message.

## Check 7: the tests

- **The tests of the core** use a fake secret store that reads from a map, as check 7
  does. `reachable = false` makes each call fail. It belongs in
  `@zelkovajs/adapter-kit/testing`.
- **The tests of the package** use a fake SDK client, as `fake-1password.mjs` does.
  The package takes `createClient` as an option. The SDK signs in with SRP and decrypts
  the vault data itself. So a fake server over HTTP cannot answer it.
- **The manual check** runs `manual.mjs` against a real vault.

## The manual run

Note of 2026-12-12: the next sentence is no longer true. The part "The manual run of
2026-12-12" below states the run.

No person ran `manual.mjs` against a real vault yet. The run needs a 1Password account,
a test vault and a service account with read access to that vault. `README.md` of the
trial states the steps. The run covers these parts:

| Part | What it checks |
| --- | --- |
| `8a` | The sign-in and one `vaults.list`; the HTTP requests of both |
| `8b` | One read of the test reference; the vault ID and the item ID; the HTTP requests |
| `8c` | The ID form and an upper-case vault name give the same value; the requests of one read of three references |
| `8d` | A missing vault, item and field fail with `not_found` one by one, and the good reference still reads. |
| `8e` | Two revisions with no change are equal; the requests of each revision |
| `8f` | A wrong token fails with `unauthenticated`. A deleted service account also fails, if the person gives its token. |
| `8g` | A network failure after the sign-in: three attempts, then `source_unavailable`; the error of the SDK |
| `8h` | HTTP 401, 429 and 503 answers from the script: the code of the adapter and the error of the SDK |
| `8i` | A request with no answer: the timeout of the adapter, and whether the SDK stops the request within 65 seconds |
| `8j` | After the failures, the same client reads again. |
| `8k` | After a person changes the value: a new revision and the new value |

Parts `8g` to `8j` replace the `fetch` of Node.js after the sign-in. So the answers in
part `8h` come from the script, not from 1Password.

After the run, add its output to this record, and change the status to "decided".

Note of 2026-12-12: the part below holds the output of the run. Issue 589 then ran
the same check against the package. After that run, the status changed to "decided".

## The manual run of 2026-12-12

One person ran `manual.mjs` against a test vault of a real 1Password account. The
service account had only the read permission on that vault. The run used
`@1password/sdk` 0.6.0 and Node.js v24.23.0. The optional part of `8f`, with the token
of a deleted service account, did not run.

### The four defects

The first three runs found four defects. Issue 717 fixed them in the package and in
the trial. The last run used the code of issue 717.

1. `resolveAll` gives `error: null` for a good read, not an absent `error`. The sketch
   and the package took `null` as an error, so each real read failed. The fakes left
   `error` out, so no test found the defect.
2. An HTTP 401 during a session gave this text:
   `bad credentials, please retry: failed to authenticate`. The adapter gave
   `internal`. Now it gives `unauthenticated` and signs in again one time.
3. An HTTP 503 gave `unexpected status code in response: 503 Service Unavailable`. The
   adapter gave `internal`. Now each 5xx text gives `source_unavailable`, with a retry.
4. Only the sketch had this defect. A sign-in with no answer stayed as the client after
   the timeout, so the sketch never read again (`8j`). Now the sketch drops it. The
   package dropped it already.

Issue 718 then decided the rule for the text `you are not authenticated`. The text
gives `unauthenticated`, and the store does not sign in again, because a failed
sign-in gives this text. The store does not keep a failed sign-in, so the next call
signs in again.

The harness of the trial also had two defects, and issue 717 fixed them. A `Response`
that the script made had an empty `url`, and the SDK then threw outside the promise.
The 65-second timer of `8i` had `unref()`, so Node.js ended the script early.

### The output of the last run

The block is a copy from the comment on the issue. It holds all `PASS` lines and some
`INFO` lines, and it groups the `INFO` lines after the first `RESULT` line. So its
order is not the order of the script. The block cuts the `INFO 8a` line. It shows
`<vault-id>`, `<item-id>` and `<id>` in place of the IDs.

```text
PASS 8a: the sign-in and the first revision succeed {"ms":3034}
PASS 8b: the read of the test reference gives a value {"ms":899,"length":15,"sha256":"3248420e0d53e88a","vaultId":"<vault-id>","itemId":"<item-id>"}
PASS 8c: the ID form and an upper-case vault name give the same value {"ms":902,"digests":["3248420e0d53e88a","3248420e0d53e88a","3248420e0d53e88a"]}
PASS 8d: the good reference still reads in the same call
PASS 8d: a reference with vaultNotFound fails with not_found {"code":"not_found","message":"1Password cannot read \"op://zelkova-trial-no-vault/x/password\" (vaultNotFound)."}
PASS 8d: a reference with itemNotFound fails with not_found {"code":"not_found","message":"1Password cannot read \"op://Zelkova Trial/zelkova-trial-no-item/password\" (itemNotFound)."}
PASS 8d: a reference with fieldNotFound fails with not_found {"code":"not_found","message":"1Password cannot read \"op://Zelkova Trial/trial-secret/zelkova-trial-no-field\" (fieldNotFound)."}
PASS 8e: two revisions with no change are equal {"revision":"<vault-id>:2"}
PASS 8f: a wrong token fails with unauthenticated, and the message holds no token {"code":"unauthenticated","attempts":1,"message":"1Password revision failed: invalid service account token, please make sure you provide a valid service account token as parameter:  service account deserialization failed, please create another token","requests":0}
PASS 8g: a network failure is retried, then fails with source_unavailable {"ms":331,"code":"source_unavailable","attempts":3,"message":"1Password read failed: error resolving secret reference: unable to retrieve vaults: request library compatibility issue, check that the your environment uses compatible versions: reqwest library: error sending request"}
PASS 8h: an HTTP 401 answer fails with unauthenticated {"ms":9,"code":"unauthenticated","attempts":1,"message":"1Password read failed: authentication error: you are not authenticated"}
PASS 8h: an HTTP 429 answer fails with rate_limited {"ms":3,"code":"rate_limited","attempts":1,"message":"1Password read failed: authentication error: rate limit exceeded"}
PASS 8h: an HTTP 503 answer fails with source_unavailable {"ms":198,"code":"source_unavailable","attempts":3,"message":"1Password read failed: authentication error: unexpected status code in response: 503 Service Unavailable"}
PASS 8i: a request with no answer fails with timeout within the deadline {"ms":15005,"code":"timeout","attempts":3}
PASS 8j: after the failures, the same client reads again
PASS 8: no output line holds a token or a secret value
RESULT: all checks passed

INFO 8a: the HTTP requests of the sign-in and one vaults.list {"count":6,"requests":["POST my.1password.com/api/v3/auth/start","POST my.1password.com/api/v2/auth","POST my.1password.com/api/v2/auth/confirm-key","POST my.1password.com/api/v2/auth/complete","GET my.1password.com/api/v1/vaults","GET my
INFO 8b: the HTTP requests of one read {"count":3,"requests":["GET my.1password.com/api/v1/vaults","GET my.1password.com/api/v1/vault/<id>/items/overviews","POST my.1password.com/api/v3/vault/<id>/items/batch"]}
INFO 8c: the HTTP requests of one read of three references {"count":3,"requests":["GET my.1password.com/api/v1/vaults","GET my.1password.com/api/v1/vault/<id>/items/overviews","POST my.1password.com/api/v3/vault/<id>/items/batch"]}
INFO 8d: the HTTP requests of one read of four references {"count":3,"requests":["GET my.1password.com/api/v1/vaults","GET my.1password.com/api/v1/vault/<id>/items/overviews","POST my.1password.com/api/v3/vault/<id>/items/batch"]}
INFO 8e: the HTTP requests of two revisions {"count":2,"requests":["GET my.1password.com/api/v1/vaults","GET my.1password.com/api/v1/vaults"]}
INFO 8i: the SDK itself with a request that gets no answer {"ms":65067,"result":"no answer in 65 s"}

PASS 8k: the revision changed after the change in 1Password {"before":"<vault-id>:2","after":"<vault-id>:3"}
PASS 8k: the read gives the new value {"before":"3248420e0d53e88a","after":"74fb6f657ab9be95"}
PASS 8: no output line holds a token or a secret value
RESULT: all checks passed
```

### The answers of the run

**1. The client.** `@1password/sdk` 0.6.0 signed in with a read-only service account,
and it read the test reference on Node.js v24.23.0. No output line held the token or a
secret value.

**2. The reference form.** The ID form, the name form and an upper-case vault name gave
the same value (`8c`). A missing vault, item and field each gave `not_found` for that
reference only (`8d`). The good reference in the same call still gave its value.

**3. Read only.** The read permission on one vault was sufficient for each call of the
adapter.

**4. The HTTP requests.** The run measured these numbers:

| Call | Time | HTTP requests |
| --- | --- | --- |
| The sign-in and the first `vaults.list` (`8a`) | 3,034 ms | 6: four `POST` requests to the `auth` paths, then two `GET` requests |
| One `resolveAll` of one reference (`8b`) | 899 ms | 3: `GET /api/v1/vaults`, `GET /api/v1/vault/<id>/items/overviews` and `POST /api/v3/vault/<id>/items/batch` |
| One `resolveAll` of three references (`8c`) | 902 ms | 3, the same requests |
| One `resolveAll` of four references, with one missing vault (`8d`) | not measured | 3, the same requests |
| One `vaults.list` for the revision (`8e`) | not measured | 1: `GET /api/v1/vaults` |

So a startup makes 9 requests: 6 for the sign-in and the `vaults.list`, and 3 for the
`resolveAll`. A check with no change makes 1 request. A check after a change makes 4
requests. More references in one vault did not add a request. The run did not measure
references in two or more vaults.

The estimate of check 4 holds, because each check with no change is one request. Three
instances with an interval of 15 minutes make 288 requests each day for the checks.

**5. A change in 1Password.** Two revisions with no change were equal (`8e`). After the
person changed the value in 1Password, the revision changed from `<vault-id>:2` to
`<vault-id>:3` (`8k`). The next read gave the new value. The run did not measure the
time from the change to the new content version.

**6. Errors.** The SDK gave these texts. The adapter puts each text after
`1Password read failed:` or `1Password revision failed:`.

| Part | Failure | Text of the SDK | Code | Attempts |
| --- | --- | --- | --- | --- |
| `8f` | A token with one changed character | `invalid service account token, ... service account deserialization failed, please create another token`, with no HTTP request | `unauthenticated` | 1 |
| `8d` | A missing vault, item or field | `vaultNotFound`, `itemNotFound`, `fieldNotFound` | `not_found` | |
| `8g` | `fetch` throws after the sign-in | `error resolving secret reference: unable to retrieve vaults: request library compatibility issue, ... reqwest library: error sending request` | `source_unavailable` | 3 |
| `8h` | An HTTP 401 | `authentication error: you are not authenticated` | `unauthenticated` | 1 |
| `8h` | An HTTP 429 | `authentication error: rate limit exceeded` | `rate_limited` | 1 |
| `8h` | An HTTP 503 | `authentication error: unexpected status code in response: 503 Service Unavailable` | `source_unavailable` | 3 |
| `8i` | No answer | none | `timeout` | 3 |

- The answers of `8h` come from the script, not from 1Password.
- The table of check 6 estimated `TypeError: fetch failed` for a network failure. The
  SDK puts the failure of `fetch` in its own text. The adapter finds
  `error sending request` in that text.
- The table of check 6 estimated `the service is temporarily unavailable` for an
  unavailable service. An HTTP 503 gives a different text, and defect 3 came from it.
- The SDK checks the token before it sends a request. So a token with one changed
  character fails with no HTTP request. The run did not show the text for the token of
  a deleted service account.
- In the earlier runs, an HTTP 401 in a live session gave this text:
  `bad credentials, please retry: failed to authenticate`. In the last run, each text
  of `8h` has the prefix `authentication error:`. Issue 718 found that a failed sign-in
  gives `you are not authenticated`. The store does not keep a failed sign-in. So the
  429 and 503 parts probably met a new sign-in, not a call in a live session.

**The SDK has no timeout of its own.** The SDK alone did not end a request with no
answer in 65 seconds (`8i`). The adapter used the short limits of `manual.mjs`: 5
seconds for each attempt and 15 seconds for the call. It ended with `timeout` after
15,005 ms and 3 attempts. The script replaced `fetch` with a function that never
answers. So the run does not show the limits of the `fetch` of Node.js itself. After
the failures, the same store read again (`8j`).

**7. The tests.** The fakes followed the types of the SDK, not its real answers. So no
automated test found defect 1. Issue 717 changed the fakes: they give `null` in the
field that does not apply, as the real SDK does. A fake cannot replace the manual run.
Issue 589 ran the manual check against the package. The part "The manual run of the
package, 2026-12-12" states the result.

### Gaps in the specification that the run shows

Issues 717 and 718 put the answers of `resolveAll`, the 401 and 5xx texts and the rule
for `you are not authenticated` in the specification. This record changes the part "1Password"
of the specification for the measured request counts. These gaps stay:

1. **A restart loop.** A startup makes 9 requests. At one start each 10 seconds, an
   instance uses the hourly limit of 1,000 requests for each token in about 19
   minutes. On the Families and Individual plans, it also uses the daily limit of the
   account in the same time. All service accounts of the account share that limit. So
   each deployment of the account loses access until the daily window resets. The specification
   does not state this risk to the operator. The restart policy of the deployment sets
   the delay between starts, so the gap needs text, not code. Issue 724 adds the
   warning.
2. **The token of a deleted service account.** The run did not show its text, so
   the specification keeps it as an estimate. The run of the package (issue 589) did not run the
   optional part of `8f` either.
3. **The delay of `contentVersion`.** The run did not measure it, so the specification keeps it
   as an estimate. With a check every 15 minutes, a delay of some seconds has no effect.
4. **The message of a network failure.** The SDK text tells the administrator to check
   the versions of a request library. That advice is wrong for a network failure.
   The specification does not state the message of a network failure. Issue 723 adds a clear
   message to the package.

## The manual run of the package, 2026-12-12

Issue 589 added a package mode to `manual.mjs`. One person ran it with
`TRIAL_ADAPTER=package` against the same test vault, at commit 7099e61. The script
loaded the built package `@zelkovajs/secrets-op` 0.8.0 from `packages/secrets-op/dist`.
The package used its own `createClient` and its own copy of `@1password/sdk` 0.6.0. The
run used Node.js v24.23.0. All parts passed.

The optional part of `8f`, with the token of a deleted service account, did not run.
So the text of that token stays an estimate.

### The output of the package run

The block is a copy from the comment on issue 589, in the order of the script. It
shows `<vault-id>` and `<id>` in place of the IDs.

```text
INFO 8: the adapter package {"file":"packages/secrets-op/dist/index.js","version":"0.8.0"}
INFO 8: mode {"adapter":"package","fake":false,"sdk":"@1password/sdk 0.6.0","node":"v24.23.0"}
PASS 8a: the sign-in and the first revision succeed {"ms":3679}
INFO 8a: the HTTP requests of the sign-in and one vaults.list {"count":8,"requests":["POST my.1password.com/api/v3/auth/start","POST my.1password.com/api/v1/device","POST my.1password.com/api/v3/auth/start","POST my.1password.com/api/v2/auth","POST my.1password.com/api/v2/auth/confirm-key","POST my.1password.com/api/v2/auth/complete","GET my.1password.com/api/v1/vaults","GET my.1password.com/api/v2/account/keysets"]}
PASS 8b: the read of the test reference gives a value {"ms":861,"length":15,"sha256":"74fb6f657ab9be95"}
INFO 8b: the HTTP requests of one read {"count":3,"requests":["GET my.1password.com/api/v1/vaults","GET my.1password.com/api/v1/vault/<id>/items/overviews","POST my.1password.com/api/v3/vault/<id>/items/batch"]}
INFO 8b: the state file for after-change "/tmp/zelkova-trial-0009-package.json"
INFO 8c: the package gives no IDs, so a direct call of the SDK got them {"found":true}
PASS 8c: the ID form and an upper-case vault name give the same value {"ms":855,"digests":["74fb6f657ab9be95","74fb6f657ab9be95","74fb6f657ab9be95"]}
INFO 8c: the HTTP requests of one read of three references {"count":3,"requests":["GET my.1password.com/api/v1/vaults","GET my.1password.com/api/v1/vault/<id>/items/overviews","POST my.1password.com/api/v3/vault/<id>/items/batch"]}
PASS 8d: the good reference still reads in the same call
PASS 8d: a reference with vaultNotFound fails with not_found {"code":"not_found","message":"1Password cannot read \"op://zelkova-trial-no-vault/x/password\" (vaultNotFound)."}
PASS 8d: a reference with itemNotFound fails with not_found {"code":"not_found","message":"1Password cannot read \"op://Zelkova Trial/zelkova-trial-no-item/password\" (itemNotFound)."}
PASS 8d: a reference with fieldNotFound fails with not_found {"code":"not_found","message":"1Password cannot read \"op://Zelkova Trial/trial-secret/zelkova-trial-no-field\" (fieldNotFound)."}
INFO 8d: the HTTP requests of one read of four references {"count":3,"requests":["GET my.1password.com/api/v1/vaults","GET my.1password.com/api/v1/vault/<id>/items/overviews","POST my.1password.com/api/v3/vault/<id>/items/batch"]}
PASS 8e: two revisions with no change are equal {"revision":"<vault-id>:3"}
INFO 8e: the HTTP requests of two revisions {"count":2,"requests":["GET my.1password.com/api/v1/vaults","GET my.1password.com/api/v1/vaults"]}
PASS 8f: a wrong token fails with unauthenticated, and the message holds no token {"code":"unauthenticated","attempts":1,"message":"1Password revision failed: invalid service account token, please make sure you provide a valid service account token as parameter:  service account deserialization failed, please create another token","requests":0}
INFO 8f: no ZELKOVA_TRIAL_REVOKED_TOKEN, so the check of a deleted service account did not run null
PASS 8g: a network failure is retried, then fails with source_unavailable {"ms":271,"code":"source_unavailable","attempts":3,"message":"1Password read failed: error resolving secret reference: unable to retrieve vaults: request library compatibility issue, check that the your environment uses compatible versions: reqwest library: error sending request"}
INFO 8g: the error of the SDK itself {"class":"Error","message":"error resolving secret reference: unable to retrieve vaults: request library compatibility issue, check that the your environment uses compatible versions: reqwest library: error sending request"}
PASS 8h: an HTTP 401 answer fails with unauthenticated {"ms":12,"code":"unauthenticated","attempts":1,"message":"1Password read failed: authentication error: you are not authenticated"}
INFO 8h: the error of the SDK itself for HTTP 401 {"class":"Error","message":"error resolving secret reference: unable to retrieve vaults: bad credentials, please retry: failed to authenticate"}
PASS 8h: an HTTP 429 answer fails with rate_limited {"ms":4,"code":"rate_limited","attempts":1,"message":"1Password read failed: authentication error: rate limit exceeded"}
INFO 8h: the error of the SDK itself for HTTP 429 {"class":"Error","message":"error resolving secret reference: performing a vault operation: rate limit exceeded"}
PASS 8h: an HTTP 503 answer fails with source_unavailable {"ms":257,"code":"source_unavailable","attempts":3,"message":"1Password read failed: authentication error: unexpected status code in response: 503 Service Unavailable"}
INFO 8h: the error of the SDK itself for HTTP 503 {"class":"Error","message":"error resolving secret reference: unable to retrieve vaults: unexpected status code in response: 503 Service Unavailable"}
PASS 8i: a request with no answer fails with timeout within the deadline {"ms":15005,"code":"timeout","attempts":3}
INFO 8i: the SDK itself with a request that gets no answer {"ms":65010,"result":"no answer in 65 s"}
PASS 8j: after the failures, the same client reads again
PASS 8: no output line holds a token or a secret value
RESULT: all checks passed

INFO 8: the adapter package {"file":"packages/secrets-op/dist/index.js","version":"0.8.0"}
PASS 8k: the revision changed after the change in 1Password {"before":"<vault-id>:3","after":"<vault-id>:4"}
PASS 8k: the read gives the new value {"before":"74fb6f657ab9be95","after":"2c6fbee74a15576b"}
PASS 8: no output line holds a token or a secret value
RESULT: all checks passed
```

### The two runs side by side

| Part | Trial code | Package |
| --- | --- | --- |
| `8a`: the sign-in and the first `vaults.list` | 3,034 ms, 6 requests | 3,679 ms, 8 requests |
| `8b`: one read of one reference | 899 ms, 3 requests | 861 ms, 3 requests |
| `8c`: one read of three references | 902 ms, 3 requests | 855 ms, 3 requests |
| `8d`: one read of four references | 3 requests | 3 requests |
| `8e`: two revisions | 2 requests | 2 requests |
| `8g`: a network failure | 331 ms, 3 attempts | 271 ms, 3 attempts |
| `8h`: an HTTP 401 | 9 ms, 1 attempt | 12 ms, 1 attempt |
| `8h`: an HTTP 429 | 3 ms, 1 attempt | 4 ms, 1 attempt |
| `8h`: an HTTP 503 | 198 ms, 3 attempts | 257 ms, 3 attempts |
| `8i`: no answer, with the adapter | 15,005 ms, 3 attempts | 15,005 ms, 3 attempts |
| `8i`: no answer, with the SDK alone | no answer in 65,067 ms | no answer in 65,010 ms |
| `8k`: the revision after the change | `<vault-id>:2` to `<vault-id>:3` | `<vault-id>:3` to `<vault-id>:4` |

Each code, each number of attempts and each message of the adapter was the same in
the two runs. No output line held the token or a secret value.

### The differences from the run of the trial code

1. **The sign-in made 2 more requests.** The package sent `POST /api/v1/device` and a
   second `POST /api/v3/auth/start`. So the startup of the package made 11 requests,
   not 9. The run does not show the cause. It also does not show whether each start
   sends the 2 requests.
2. **A restart loop reaches the limit sooner.** With 11 requests for each start, one
   start each 10 seconds uses the hourly limit of 1,000 requests in about 15 minutes,
   not 19. Gap 1 of the part above states the risk.
3. **The package gives no IDs.** A read of the package gives the value only. It gives
   no vault ID and no item ID. So part `8c` got the IDs with one direct call of the
   SDK, outside the package. Check 2 states that `resolveAll` gives the IDs. The
   package does not pass them on.
4. **The content version started at 3.** The run of the trial code changed the value
   one time, so the version was 3, not 2. The edit then changed it to 4, and the next
   read gave the new value.
5. **The SDK texts in a live session.** The record of the first run does not hold the
   `INFO 8h` lines. In the package run, they show the text of the SDK alone, with a
   client that stayed signed in. That client gave these texts:
   - HTTP 401: `bad credentials, please retry: failed to authenticate`.
   - HTTP 429: `performing a vault operation: rate limit exceeded`.
   - HTTP 503: `unable to retrieve vaults: unexpected status code in response: 503 Service Unavailable`.

   The messages of the package have the prefix `authentication error:`. So the 429
   and 503 parts of the package met a new sign-in, as the part above estimated.
6. **The times.** The sign-in took 645 ms more. Each other time differed by less than
   70 ms. One run of each mode cannot show whether the package is slower.

These points stay open after the two runs:

- the text of the token of a deleted service account (`8f`);
- the delay from a change of a value to a new `contentVersion`;
- the requests of a read of references in two or more vaults;
- the cause of the 2 added requests of the sign-in.

## Gaps in the specification

#498 adds these to the specification.

1. **Adapter kit, part 2.** The kit adds the `SecretStoreAdapter` contract and the
   `SecretStoreModule` contract. The block after this list states a proposal.
2. **Configuration.** `ZELKOVA_SECRET_STORE` selects the adapter, for example
   `1password`. The core finds the package from the project root, as decision 0006
   states for a key provider. `OP_SERVICE_ACCOUNT_TOKEN` comes from the environment
   only. `zelkova config` prints `<secret>` in place of the token.
3. **System store, part "Secrets".** The `secrets` table holds `name`, `kind` and
   `ref`, and no value. The store refuses a reference that the adapter refuses.
4. **System store, part "Secrets".** `use(name)` reads the value from memory. The watch
   fills it at startup, at each check and at each reload. `store.secretCacheTtl` goes
   away. Acceptance test 8 changes: the other instance gets the new value after the
   next check or reload.
5. **System store, part "Secrets".** A new setting gives the interval of the check, for
   example `store.secretCheckInterval`, with the default `15m`. The specification must state the
   reload endpoint, its permission and its `admin` log entry.
6. **System store, part "Secrets".** A failed read keeps the old value. The specification must
   state what Zelkova does after an administrator deletes an item in 1Password. The proposal: keep the
   old value, and show `not_found` on the Secrets page. An administrator revokes a
   credential at the system that issued it.
7. **System store, parts 4 and 5.** The health check reads `status()` of the adapter,
   and makes no call to 1Password. A load balancer can probe each few seconds, and each
   call counts against the limits.
8. **Startup.** An instance starts while 1Password is not reachable. Each adapter whose
   secret has no value is unavailable, as step 5 of access management states now. The
   watch reads again at the next check.
9. **Internal secrets.** The adapter only reads, so `identity.auth-secret` and
   `runtime.idempotency-key` cannot go to 1Password. #498 item 5 decides their place.
10. **Shipped adapters.** A part for the 1Password package: the exact version of the
    SDK, the service account and its read permission, the limits, the timeouts and
    retries, the proxy and the terms of use.

```ts
/** A secret store: it reads each secret from a store outside Zelkova. */
export interface SecretStoreAdapter {
  readonly id: string;                         // e.g. '1password'
  /** Throws `invalid_input` for a reference of a wrong form. It connects to nothing. */
  validate(ref: string): void;
  /** Reads each reference in one call. One failed reference does not fail the others. */
  read(refs: readonly string[]): Promise<Map<string, { value: string } | { error: ZelkovaError }>>;
  /** A text that changes when a value can have changed. It holds no secret value. */
  revision(): Promise<string>;
  /** The result of the last call. It makes no call. */
  status(): { state: 'ok' | 'unavailable' | 'unknown'; code: ErrorCode | null; at: string | null };
}

/** What a secret store package exports as `secretStore`. */
export interface SecretStoreModule {
  readonly kind: string;                       // the value of ZELKOVA_SECRET_STORE
  create(settings: { env: Readonly<Record<string, string | undefined>> }): SecretStoreAdapter;
}
```

## Choices made by the agent

The user was away during the trial. The agent made these choices. Each one is the
smallest option that fits the specification and WHITEPAPER.md.

- The SDK with a service account, not a Connect server. A Connect mode can come later.
- Read only. The service account gets the read permission on one vault.
- The adapter refuses a reference with a query.
- A check of the content version every 15 minutes, and a manual reload.
- A failed read and a deleted item keep the old value in use.

## Open questions

- **The name of the package.** Section 7.2(b) of the 1Password API and SDK Terms of
  Service forbids the 1Password marks in a product name without written consent. Does
  a package name such as `@zelkovajs/secret-1password` need that consent? The user
  decides, possibly with a question to 1Password.

  Note of 2026-12-12: the user decided the name. The package is
  `@zelkovajs/secrets-op` (issue #715), and its name holds no 1Password mark. The store
  ID `1password` of `ZELKOVA_SECRET_STORE` does not change. It names the service that
  the store reads, not a product of Zelkova.

## Consequences

- #498 states the contract, the configuration, the references, the watch and the
  health check in the specification from this record.
- A later issue builds the package with `@1password/sdk` 0.6.0. It can copy the
  adapter, the watch and the fake of the trial.
- The core does not depend on `@1password/sdk`.
- A deployment needs a 1Password account and a service account with the read
  permission on the vault of Zelkova.
- Item 7 of #497 stays open until a person runs `manual.mjs` against a real vault.
  Note of 2026-12-12: a person ran it, and the run passed. Issue 589 then ran the
  same check against the package, and that run passed too.
