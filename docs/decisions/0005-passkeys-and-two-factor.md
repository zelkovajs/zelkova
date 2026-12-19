# 0005. Passkeys and two-factor

- Issue: #476
- Date: 2026-12-07
- Status: decided for the automated checks. The manual run with a real authenticator
  is still to do.

## Question

Milestone 5 adds passkeys and two-factor sign-in to identity (the specification, Identity,
parts 2, 3, 4 and 6, and acceptance test 4). How does Better Auth 1.7.29 give them?
Which parts must Zelkova add, and which gaps in the specification do the answers show? #484
builds the feature, and #479 changes the specification from this record.

## Result

| Check | Result |
| --- | --- |
| 1. The passkey plugin, its tables and a migration | **`@better-auth/passkey` 1.7.29, MIT.** It is a separate package. `twoFactor` is in `better-auth` itself. The generator gives `migration.sql` for the tables `auth_passkeys` and `auth_two_factors` and the column `auth_users.two_factor_enabled`. |
| 2. Passkeys on `http://localhost` and on the origin of `server.publicUrl` | **Pass.** The RP ID is the host of `server.publicUrl`, and the allowed origin is its origin. A browser refuses the RP ID `localhost` on `http://127.0.0.1`. |
| 3. A passkey as the first credential of an invitation | **Pass,** with `registration.requireSession: false`, `resolveUser` and `afterVerification` of the plugin. |
| 4. TOTP enrollment, TOTP sign-in and backup codes | **Pass.** Better Auth encrypts the TOTP secret and the backup codes with the auth secret (XChaCha20-Poly1305). |
| 5. No session for an administrator without a second factor | **Pass,** with the `session.create.before` database hook. The hook gets the endpoint path. Enrollment then needs an enrollment cookie and two endpoints of Zelkova. |
| 6. The TOTP step and passkey sign-in with `oauth_query` | **Pass.** Each step must carry `oauth_query`. The TOTP step without it starts a session, but the authorization does not continue. |
| 7. Tests | **Pass.** A CDP virtual authenticator in Chromium does each passkey ceremony. `Date.now()` under test control gives TOTP codes. |
| 8. The Content-Security-Policy of the console | **No change.** A QR code must be a canvas or an SVG element, not a `data:` image. |

## Versions

| Part | Version | Licence |
| --- | --- | --- |
| `better-auth` (with `twoFactor`) | 1.7.29 (installed) | MIT |
| `@better-auth/passkey` | 1.7.29 | MIT |
| `@simplewebauthn/server` | 13.3.3 (a dependency of `@better-auth/passkey`) | MIT |
| `@simplewebauthn/browser` | 13.3.0 (for the console) | MIT |
| `@better-auth/mcp`, `@better-auth/oauth-provider` | 1.7.29 (installed) | MIT |
| `@electric-sql/pglite` | 0.6.0 (installed) | Apache-2.0 |
| `playwright` | 1.65.1 (installed, a dev dependency) | Apache-2.0 |
| Node.js | v24.23.0 | MIT |

The trial installs 51 packages. All are under MIT (44), Apache-2.0 (4), 0BSD (2) or
BSD-3-Clause (1, `asn1js`, a dependency of `@simplewebauthn/server`). The two new
packages for `packages/core` are `@better-auth/passkey` and `@simplewebauthn/browser`.
Both are under MIT. The current Better Auth line also has 1.8.0 betas. This record
uses 1.7.29, the version of `packages/core`.

## The trial

The trial is in `trials/0005-passkeys-and-two-factor/`. It has its own `package.json`
and its own lockfile, outside the pnpm workspace. Run the automated checks with one
command in that directory:

    node checks.mjs

- `lib.mjs` is the trial server: Better Auth on PGlite, a small console and the CSP of
  the specification. Its plugin `zelkova-trial` holds the rules that #484 must build.
- `checks.mjs` does checks 1 to 8 with a virtual authenticator. It needs no network
  and no secret.
- `manual.mjs` does the manual run with a real authenticator and a real authenticator
  app. A person runs it.
- `README.md` states the install step and the steps of the manual run.

## Evidence

`node checks.mjs` gave 39 `PASS` lines, 4 `INFO` lines and `RESULT: all checks passed`.
These are the lines, shortened:

```text
PASS check 1: the passkey plugin is the package @better-auth/passkey, MIT {"name":"@better-auth/passkey","version":"1.7.29","license":"MIT",...}
PASS check 1: twoFactor is in better-auth itself (better-auth/plugins)
PASS check 1: the generator of Better Auth gives the committed migration.sql for the auth_ names
PASS check 1: after migration.sql, the generator finds no table or column to add {"toBeCreated":0,"toBeAdded":0}
PASS check 1: the tables are auth_passkeys and auth_two_factors, and auth_users has two_factor_enabled ["auth_passkeys","auth_two_factors"]
PASS check 8: the trial sends the CSP of the console unchanged "default-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'"
PASS check 3: an owner accepts an invitation with a passkey as the first credential, and gets a session "Signed in as alice@example.com."
PASS check 3: the user row has the account ID, one auth_passkeys row, no password, and the invitation is used {...}
PASS check 2: on http://localhost the RP ID is localhost, and the passkey is a discoverable credential {"rpId":"localhost","resident":true}
PASS check 3: the invitation URL then answers 404 404
PASS check 2: the owner signs in with the passkey on http://localhost, with no password and no TOTP "Signed in as alice@example.com."
PASS check 8: the passkey pages caused no CSP violation []
PASS check 2: the passkey plugin refuses a registration from a trusted origin other than publicUrl, with the same RP ID "Passkey registration failed: 400 FAILED_TO_VERIFY_REGISTRATION ..."
PASS check 2: the browser refuses the RP ID localhost on http://127.0.0.1 "Passkey registration failed in the browser: SecurityError: 127.0.0.1 is an invalid domain"
PASS check 5: an administrator who accepts with a password gets no session, and goes to enrollment {"status":200,"body":{"enroll":true},"cookies":["__Secure-better-auth.enroll"]}
PASS check 5: his password sign-in is refused with 403 enrollment_required, and no auth_sessions row exists {...}
PASS check 5: the 403 response carries the signed enrollment cookie ["__Secure-better-auth.enroll"]
PASS check 5: the enrollment endpoints refuse a request without the enrollment cookie 401
PASS check 4: TOTP enrollment gives an otpauth URI and 10 backup codes {"status":200,"uri":"otpauth://totp/Zelkova:bob%40example.com?secret=<secret>&issuer=Zelkova&digits=6&period=30","backupCodes":10}
PASS check 4: auth_two_factors.secret holds the secret encrypted with the auth secret, not the secret {"storedLength":144,"verified":false}
PASS check 4: auth_two_factors.backup_codes holds the backup codes encrypted
PASS check 5: a wrong first code fails, and the right code ends the enrollment and starts the session {"wrong":401,"enrolled":200}
PASS check 4: the enrollment sets auth_users.two_factor_enabled
PASS check 4: the password sign-in answers twoFactorRedirect with no session, and the TOTP step starts the session {...}
PASS check 4: the body of the TOTP step holds the session token, so withoutSessionToken of the engine must remove it ["token","user"]
PASS check 7: a code of the previous 30-second step still passes (window 1) 200
INFO check 4: the same code a second time in its window {"status":200,"accepted":true}
PASS check 7: the same code 90 seconds later fails with INVALID_CODE {"status":401,"code":"INVALID_CODE"}
PASS check 4: the trial refuses trustDevice, which skips TOTP for 30 days 400
PASS check 4: a backup code signs in once, and the same code then fails {"first":200,"again":401,"code":"INVALID_BACKUP_CODE"}
INFO check 4: six wrong TOTP codes in one challenge (rateLimit of Better Auth is off in Zelkova) [401,401,401,401,401,400]
PASS check 5: a member gets a session with only a password
PASS check 5: an administrator goes to /enroll after the password, registers a passkey there, and then gets a session "Signed in as carol@example.com."
PASS check 5: an enrollment cookie from before the first factor stops working after it 401
PASS check 5: an administrator with a passkey and no TOTP who signs in with a password gets 403 passkey_required and no enrollment cookie {"status":403,"code":"passkey_required","cookies":[]}
PASS check 8: a QR code drawn on a canvas or as an SVG element passes the CSP; a data: image breaks img-src {"canvasAndSvg":0,"dataImage":["img-src data"]}
PASS check 6: passkey sign-in with oauth_query continues the authorization to /consent {"signIn":"/sign-in","after":"/consent"}
PASS check 6: with oauth_query on both steps, the password step asks for TOTP, and the TOTP step answers { redirect, url: /consent } {...,"second":"/consent"}
PASS check 6: without oauth_query on the TOTP step, the session starts but the authorization does not continue {"status":200,"keys":["token","user"]}
PASS check 6: an administrator without a second factor gets 403 and no redirect, also with oauth_query {"status":403,"code":"enrollment_required"}
PASS check 2: on the origin of publicUrl https://zelkova.test, registration and sign-in pass with the RP ID zelkova.test {...,"rpId":"zelkova.test"}
RESULT: all checks passed
```

## Check 1: the plugin, the tables and the migration

`better-auth/dist/plugins/` has no passkey plugin. The plugin is the package
`@better-auth/passkey` 1.7.29, under MIT. It depends on `@simplewebauthn/server`
13.3.3 for the server checks. Its browser part is `@simplewebauthn/browser` 13.3.0.
`twoFactor` comes from `better-auth/plugins`.

The trial maps the models to the `auth_` names with the `schema` option of each
plugin. Each field gets its snake_case column, as `OAUTH_TABLES` does:

```ts
passkey({ schema: { passkey: { modelName: 'auth_passkeys', fields: { publicKey: 'public_key', userId: 'user_id',
  credentialID: 'credential_id', deviceType: 'device_type', backedUp: 'backed_up', createdAt: 'created_at' } } } })
twoFactor({ schema: { user: { fields: { twoFactorEnabled: 'two_factor_enabled' } },
  twoFactor: { modelName: 'auth_two_factors', fields: { backupCodes: 'backup_codes', userId: 'user_id',
  failedVerificationCount: 'failed_verification_count', lockedUntil: 'locked_until' } } } })
```

`getMigrations` of `better-auth/db/migration` compares these options with the tables
of Zelkova today. It gives this SQL, which the trial commits as `migration.sql`. #484
copies it into a new identity migration:

```sql
alter table "auth_users" add column "two_factor_enabled" boolean default false;
create table "auth_passkeys" ("id" text not null primary key, "name" text, "public_key" text not null, "user_id" text not null references "auth_users" ("id") on delete cascade, "credential_id" text not null, "counter" integer not null, "device_type" text not null, "backed_up" boolean not null, "transports" text, "created_at" timestamptz, "aaguid" text);
create table "auth_two_factors" ("id" text not null primary key, "secret" text not null, "backup_codes" text not null, "user_id" text not null references "auth_users" ("id") on delete cascade, "verified" boolean, "failed_verification_count" integer, "locked_until" timestamptz);
create index "auth_passkeys_user_id_idx" on "auth_passkeys" ("user_id");
create index "auth_passkeys_credential_id_idx" on "auth_passkeys" ("credential_id");
create index "auth_two_factors_secret_idx" on "auth_two_factors" ("secret");
create index "auth_two_factors_user_id_idx" on "auth_two_factors" ("user_id");
```

The index on `credential_id` is not unique. The plugin finds a passkey by
`credential_id` at sign-in. Two rows with one credential ID cannot come from one
authenticator, but #484 can make the index unique. The migration changes the table
`auth_users`, so the specification must name the new column too.

## Check 2: the RP ID and the allowed origin

The plugin takes the RP ID from `rpID` and the allowed origins from `origin`. Without
them, it uses the host and the origin of `baseURL`. Identity sets `baseURL` to
`server.publicUrl`. #484 sets both options explicitly:

- `rpID`: `new URL(publicUrl).hostname`. Under `zelkova dev` it is `localhost`.
- `origin`: `new URL(publicUrl).origin`, for example `http://localhost:8080`.

These facts follow:

- A browser accepts the RP ID `localhost` on `http://localhost`, with no TLS. So
  passkeys work under `zelkova dev`.
- A browser refuses the RP ID `localhost` on `http://127.0.0.1`. A person must open
  `zelkova dev` at `localhost`.
- With an explicit `origin`, the plugin refuses each other origin, also an origin in
  `trustedOrigins`. So `server.allowedOrigins` gives no passkey access to a console on
  a different origin.
- An HTTPS origin behind a proxy that ends TLS works. The trial served
  `https://zelkova.test` through Playwright, and both ceremonies passed with the RP ID
  `zelkova.test`.
- A passkey belongs to its RP ID. If the host of `server.publicUrl` changes, each
  passkey stops working. A person then signs in with the password and TOTP, or gets a
  new invitation.

## Check 3: a passkey for an invitation

The plugin registers a passkey without a session when `registration.requireSession`
is `false`. The flow then has three hooks:

1. `GET /auth/passkey/generate-register-options?context=invite:<token>`. The plugin
   calls `resolveUser({ ctx, context })`. The hook finds the open invitation and
   returns `{ id: <account ID>, name: <email> }`. The plugin keeps `context` and the
   user in the verification row of the challenge, on the server.
2. The browser creates the credential with `startRegistration` of
   `@simplewebauthn/browser`.
3. `POST /auth/passkey/verify-registration` with `{ response, createSession: true }`.
   After the check of the attestation, the plugin calls `afterVerification`. The hook
   creates the `auth_users` row with the account ID and marks the invitation used.
   Then the plugin writes the passkey and starts the session, in one transaction.

The passkey was the only credential: `auth_credentials` had no row for the account.
The same hooks serve the enrollment of check 5, with `context=enroll`.

`requireSession: false` also removes the fresh-session middleware of the plugin for a
signed-in person. So a person with an old session can add a passkey. #484 must check
the age of the session itself on these two paths, or accept the rule.

## Check 4: TOTP and backup codes

- `POST /auth/two-factor/enable` with `{ password }` needs a session. It writes an
  unverified `auth_two_factors` row and returns `totpURI` and 10 backup codes.
- `POST /auth/two-factor/verify-totp` with the first code marks the row verified and
  sets `auth_users.two_factor_enabled`.
- A password sign-in then deletes its new session at once and answers
  `{ "twoFactorRedirect": true, "twoFactorMethods": ["totp"] }`. It sets a signed
  two-factor cookie that is valid for 10 minutes.
- `POST /auth/two-factor/verify-totp` with `{ code }` starts the session.
  `POST /auth/two-factor/verify-backup-code` does the same with a backup code. Each
  backup code works once.

Better Auth encrypts `auth_two_factors.secret` and `auth_two_factors.backup_codes`
with `symmetricEncrypt`. The cipher is XChaCha20-Poly1305 with the key
SHA-256(auth secret). This agrees with the specification: a new auth secret makes the
two-factor secrets unreadable.

These facts are not in the specification:

- A code is valid in its 30-second step and in the step on each side. The same code
  passes a second time in its window. Better Auth keeps no record of used codes.
- One two-factor challenge accepts 5 wrong codes, and the sixth request ends the
  challenge. After 10 wrong codes in a row, the plugin locks the account for 15 minutes.
  These are the defaults of `accountLockout`.
- The rate limit of the plugin (3 requests in 10 seconds on `/two-factor/*`) is off,
  because identity turns off the rate limit of Better Auth. The limit of failed
  sign-ins of the specification counts only `/sign-in/email`.
- `trustDevice: true` on the TOTP step skips TOTP for 30 days on that browser. The
  trial refuses it with a before hook.
- The bodies of `verify-totp` and `verify-backup-code` hold `token`, and the bodies of
  the passkey endpoints hold `session.token`. `withoutSessionToken` of the engine
  already removes both.

## Check 5: no session without a second factor

Better Auth issues each session through `internalAdapter.createSession`. The database
hook `session.create.before(session, ctx)` runs for each one, and `ctx.path` names
the endpoint. Identity already has this hook for suspended accounts. For an owner or
an administrator, the trial allows a new session only on the paths that prove a
factor:

- `/two-factor/verify-totp` and `/two-factor/verify-backup-code`;
- `/passkey/verify-authentication` and `/passkey/verify-registration`;
- `/enroll/totp/verify`, the end of the TOTP enrollment;
- `/sign-in/email` when `two_factor_enabled` is true. The `twoFactor` plugin deletes
  that session in the same request and asks for the code.

On each other path, the hook throws a `403`. No session row and no session cookie
exist. So the OAuth hook cannot continue an authorization,
also for a client that has a consent already. The trial checked this with
`oauth_query`.

For an account with no passkey, the error code is `enrollment_required`, and the hook
sets the enrollment cookie. For an account with a passkey and no TOTP, a password
sign-in gets `passkey_required` and no enrollment cookie.

Warning: do not give the enrollment cookie to an account that has a factor. With the
cookie, a person who knows only the password can enroll a new TOTP and get a session.
The first review of this trial found that bypass, and the trial now has a check for it.
The enrollment endpoints also check that the account still has no factor when they
read the cookie. So an old cookie stops at the first factor.

The enrollment cookie is a signed cookie of Better Auth. It names a verification row
that holds the account ID for 10 minutes. With the cookie, the person enrolls one
factor at `/enroll`:

- A passkey: the registration of check 3 with `context=enroll`.
- TOTP: `POST /auth/enroll/totp` with `{ password }`, then
  `POST /auth/enroll/totp/verify` with `{ code }`. Both are endpoints of the identity
  plugin. Each one calls `auth.api.enableTwoFactor` or `auth.api.verifyTOTP` with a
  session that only the process sees. The engine does the same for
  `adminCreateOAuthClient`. Then the second endpoint deletes that session and starts
  the real session.

An invitation for an owner or an administrator with a password starts no session
either. `POST /auth/invite/<token>` answers `{ "enroll": true }` and sets the
enrollment cookie. A member gets a session with a password only.

## Check 6: `oauth_query` on each step

The before hook of `@better-auth/oauth-provider` reads `oauth_query` from the body of
each request. The after hook continues the authorization when the response sets the
session cookie. So if the last request of a sign-in path carries `oauth_query`, the
path continues the authorization:

| Path | Requests | `oauth_query` in |
| --- | --- | --- |
| Password | `POST /auth/sign-in/email` | its body |
| Password and TOTP | `POST /auth/sign-in/email`, then `POST /auth/two-factor/verify-totp` | both bodies. The second one is necessary. |
| Password and backup code | `POST /auth/sign-in/email`, then `POST /auth/two-factor/verify-backup-code` | both bodies |
| Passkey | `GET /auth/passkey/generate-authenticate-options`, then `POST /auth/passkey/verify-authentication` with `{ response, oauth_query }` | the second body |

The response is then `{ "redirect": true, "url" }`, and the `url` is `/consent` or the
client. The plugin keeps the OAuth state for one request only. Without `oauth_query`
on the TOTP step, the session starts, but the authorization does not continue.
`/enroll/totp/verify` sets the session cookie too, so it can carry `oauth_query` as
well. The trial did not check that path.

## Check 7: tests

- **Passkeys.** Chromium of Playwright 1.65.1 has a virtual authenticator over CDP:
  `WebAuthn.enable` and `WebAuthn.addVirtualAuthenticator` with `protocol: 'ctap2'`,
  `transport: 'internal'`, `hasResidentKey`, `hasUserVerification`, `isUserVerified`
  and `automaticPresenceSimulation`. `WebAuthn.getCredentials` shows the RP ID of each
  credential. The console tests of `packages/core` already use Playwright 1.65.1.
- **TOTP.** Better Auth reads `Date.now()` for TOTP, not the Clock of Zelkova. The
  trial sets `Date.now` to a fixed time and computes each code with RFC 6238. A
  vitest test can use `vi.setSystemTime`. The test reads the secret from the `secret`
  parameter of `totpURI`. The parameter holds base32 of the secret, and Better Auth
  uses the UTF-8 bytes of the secret as the key.
- **The Clock.** The plugins also read the system time for the passkey challenge (5
  minutes), the two-factor cookie (10 minutes) and `auth_passkeys.created_at`. The
  existing session hook moves only the session times to the Clock.

## Check 8: the Content-Security-Policy

The policy of the specification needs no change:

- WebAuthn is a browser API. No directive of CSP covers it.
- The console bundles `@simplewebauthn/browser`, so `script-src 'self'` covers it.
- Each request goes to `/auth` on the same origin, so `connect-src` needs no source.
- A QR code for TOTP must not be a `data:` image, because `img-src` falls back to
  `default-src 'self'`. A canvas or an SVG element passes. The console can draw the
  QR code with a library that makes an SVG element. It can also show the key as text.

The trial pages caused no CSP violation in each ceremony.

## The manual run

`trials/0005-passkeys-and-two-factor/README.md` states the steps. A person runs
`node manual.mjs`, opens two invitation URLs in a real browser and uses a real
passkey provider and a real authenticator app. The script prints a `PASS` line for
each of the parts `M1` to `M6`.

The manual run is still to do. A virtual authenticator does not show the behaviour of
a real provider: a synced passkey (`backed_up`), the AAGUID, and a cross-device sign-in
with a phone.

## Gaps in the specification

#479 changes the specification for each gap below.

1. Identity, part 2: the passkey plugin is the package `@better-auth/passkey`, not a
   plugin in `better-auth`. Add it to the packages of the same version.
2. Identity, part 3: the migration adds `auth_users.two_factor_enabled`. The table of
   Better Auth's tables names only `auth_passkeys` and `auth_two_factors`.
3. Identity, part 4, Invitations, step 4: "A session starts" is not true for an owner
   or an administrator who sets a password. That person goes to enrollment first. Step
   2 must also name the passkey path of check 3.
4. Identity, part 4, Sign-in: The specification does not say how a person enrolls with no
   session. Add the enrollment cookie, its 10 minutes and the two endpoints
   `/auth/enroll/totp` and `/auth/enroll/totp/verify`.
5. Identity, part 4, Sign-in: The specification does not say what an administrator with a
   passkey and no TOTP gets after a password. The trial answers `passkey_required`.
   The open question below asks for the decision.
6. Identity, part 4: The specification has no rule for a used TOTP code in its window, for the
   limit of wrong codes, or for `trustDevice`. The trial refuses `trustDevice`.
7. Identity, part 5: add the errors `enrollment_required` and `passkey_required`, both
   with the status 403.
8. Identity, part 6: The specification does not state the RP ID and the allowed origin. Both
   come from `server.publicUrl`, and `server.allowedOrigins` does not add an origin.
   A change of the host ends each passkey.
9. Console, the contract between identity and a console: add the `/enroll` page. Add
   the passkey and TOTP calls of `/sign-in` and `/invite/<token>`. Add `oauth_query`
   on the TOTP step and on the passkey step. Extend the list of served `/auth` paths.
10. Console, part 4: state that a QR code is a canvas or an SVG element, so the CSP
    stays the same.
11. Testing module: TOTP tests control `Date.now()`, because Better Auth does not read
    the Clock. Passkey tests use a CDP virtual authenticator.
12. Identity, part 4: The specification does not state the recovery of an administrator who
    loses each factor. `reissueInvite` replaces only the password. The trial did not
    check a recovery. #485 needs the rule, for example: `reissueInvite` also deletes
    the passkeys and the TOTP row, and the person enrolls again.

## Open question for the user

An administrator has a passkey and no TOTP, and signs in with a password. Must
identity refuse the session and ask for the passkey, as the trial does? The other
choice: the passkey counts as enrolled, and the password alone gives a session.
The specification says that an administrator "must use a passkey or a second factor", which
supports the trial's choice.

## Consequences

- #484 installs `@better-auth/passkey` 1.7.29, and the console installs
  `@simplewebauthn/browser` 13.3.0. #484 copies `migration.sql` into a new identity
  migration.
- #484 sets `rpID` and `origin` from `server.publicUrl`, and `registration` with
  `requireSession: false`, `resolveUser` and `afterVerification`. It refuses
  `trustDevice`.
- #484 builds the passkey and TOTP parts of `/sign-in`, `/invite/<token>`, `/enroll`
  and **My account**. Each final sign-in request carries `oauth_query`.
- #485 adds the factor rule to the `session.create.before` hook, the enrollment cookie
  and the two enrollment endpoints. Only an account with no factor gets the cookie, and
  each use of the cookie checks that rule again. It also adds the invitation with a password and no
  session for an owner or an administrator.
- #479 changes the specification for each gap above.
