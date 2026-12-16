---
title: Identity
sources:
  - packages/core/src/identity/
  - SPECS.md  # section "Identity"
---

# Identity

```mermaid
flowchart TB
    owner["Create the first owner"]
    invite["Invitation: one-time token, 24 hours"]
    accept["Accept: set the password"]
    signin["Sign in: email and password, then TOTP if on; or a passkey"]
    factors["Factors: passkeys, TOTP, backup codes"]
    session["Session cookie"]
    caller["Caller for each request"]
    roles["Role reader, for access management"]
    reader["Account reader, for GET /v1/me"]
    admin["Administration: invite, roles, system roles, suspend"]
    oauth["OAuth server: code and tokens for an MCP client"]
    grants["Client grants: the ticked permissions of each consent"]
    bearer["Access token check: signature, resource, grant, account"]
    adapters["Adapter registrations: zka_ credential, hash only"]
    adaptercheck["Adapter check: registration, link, account"]
    links["Links: URL from the bot, six-digit code, verified email, or the sign-in of Slack, Discord or OpenID Connect"]
    services["Service accounts: up to two client credentials each"]

    owner --> invite --> accept --> session
    admin --> invite
    signin --> session
    session -->|"add and remove, fresh session for a passkey"| factors
    factors -.->|"second step"| signin
    session -->|"each request"| caller
    caller -.-> roles
    caller -.-> reader
    session -->|"sign-in and consent"| oauth
    oauth -->|"accepted consent"| grants
    session -->|"list and revoke"| grants
    oauth -->|"access token"| bearer
    bearer -.->|"each request reads"| grants
    bearer -->|"grant caller"| caller
    admin --> adapters
    adapters -->|"credential and platform user"| adaptercheck
    adaptercheck -->|"adapter caller"| caller
    links -->|"linked identity"| adaptercheck
    session -->|"confirm, list and remove"| links
    admin --> services
    services -->|"client_credentials token"| bearer
    bearer -.->|"each request reads"| services
```

## Abstract

Identity keeps the [accounts](../../terms/account/README.md) of the organization and turns a sign-in session, an OAuth access token or a [chat service adapter](../../terms/adapter/chat-service-adapter/README.md) credential into a [caller](../../terms/caller/README.md). It is also the OAuth authorization server for MCP clients and service accounts. It creates the first owner, accepts an invitation, signs a person in, and limits failed sign-ins. It records a client grant for each consent, and a person can revoke it. An administrator invites people, assigns [roles](../../terms/role/README.md), suspends accounts, creates service accounts and registers chat service adapters through identity. Access management reads the roles of each account through identity.

## Introduction

Each [run](../../terms/run/README.md) in Zelkova acts as an account, so each request needs a caller. Identity answers one question for the web server: which active account sent this request? It also answers one question for access management: which roles does this account hold?

Identity uses a sign-in library for passwords and sessions. Only one small internal port touches that library. A different library needs a new adapter at that port and no other change.

Zelkova has no public sign-up. A person gets an account only through an invitation. The first milestone builds the invitation of the first owner. The second milestone adds the administration of person accounts: invitations, application roles and suspension. The third milestone adds the OAuth authorization server: an MCP client gets an access token and a refresh token for a person. It also adds the client grants and the check of an access token on each request. A client grant holds the [permissions](../../terms/permission/README.md) that a person gives to a client at the consent.

The fourth milestone adds the chat service adapter registrations: a chat adapter, such as a Slack bot, acts for a linked platform user. The same milestone adds the links of chat accounts: a six-digit code or a verified email. The same milestone also adds service accounts: a program, such as a CI job, gets an access token with OAuth client credentials. Issue #509 adds the link with the Slack sign-in from My account. Issue #520 adds Discord and a generic OpenID Connect provider. The fifth milestone adds the change of a system role. Issue #484 adds passkeys and two-factor sign-in with TOTP and backup codes. Issue #485 adds the rule that an owner or an administrator needs a second factor, and the reset of the factors.

## Related Work

- [Zelkova](../../README.md) — the parent paper: the whole core.
- [Core contracts](../core-contracts/README.md) — defines the caller that identity returns.
- [System store](../system-store/README.md) — keeps the accounts and the sign-in secret.
- [Logger](../logger/README.md) — records each account change as an administrative entry.
- [Access management](../access-management/README.md) — reads the roles of each account through identity, and checks the permissions of each administration call.
- [Web server](../web-server/README.md) — sends each sign-in path and each OAuth path to identity, and asks identity for the caller of each request. It maps the `/v1/admin/accounts`, `/v1/admin/adapters`, `/v1/me/grants`, `/v1/me/links`, `/v1/me/links/callback` and `/v1/me/link-challenges` routes onto the methods of identity.
- [Console](../console/README.md) — shows a button such as "Connect Slack for chat" on My account, and serves the callback page of the sign-in.

## Description

### Accounts

An account is a person or a service. Each account has a status and a system role.

```mermaid
stateDiagram-v2
    [*] --> invited: create the owner
    [*] --> invited: invite
    invited --> active: accept the invitation
    invited --> suspended: suspend
    active --> suspended: suspend
    suspended --> active: reactivate, with a password
    suspended --> invited: reactivate, without a password
```

| Field | Values |
| --- | --- |
| kind | person, service |
| status | invited, active, suspended |
| system role | owner, admin, member |
| application roles | the names from the roles file |

A person has a lowercase email. A service account always has the system role "member".

The account reader gives one account with all its fields: the name, the email, the status, the roles and the creation time. The web server uses it for `GET /v1/me`. The reader gives no password and no session data, because the accounts table holds neither.

### The first owner

The create-owner logic makes an invited account with the system role "owner". It returns an invitation URL that stays valid for 24 hours.

- It works only while no active owner exists.
- An advisory lock lets only one of two parallel commands create the owner.
- If an invited account already has the email, the logic makes that account the owner and replaces its open invitations. So a second attempt after an expired invitation works.
- It can also give the owner application roles. It writes them in the same transaction as the account, and the assigner is null, because the system assigns them and no account acts. A null assigner always means the system.

The `accounts create-owner` command of the [application](../application/README.md) calls this logic. The command checks each role name against the roles file first.

### Invitations

An invitation from `invite` or `reissueInvite` stays valid for the time in the setting `identity.invitationTtl`, 7 days by default. An invitation of the first owner stays valid for 24 hours. An invitation token is 32 random bytes. Identity stores only the SHA-256 of the token, and the token goes only into the URL.

```mermaid
sequenceDiagram
    participant P as Person
    participant I as Identity
    P->>I: open the invitation link
    I-->>P: the name and the expiry time
    P->>I: send the new password
    I->>I: in one transaction: mark the invitation used, set the account active, write the admin entry
    I-->>P: a new session cookie
```

If the token is unknown, expired or used, identity answers "not found". The answer does not say which. A token of a suspended account also gets "not found".

`reissueInvite` ends the open invitations of the account and issues a new one. For an active account, the new invitation is the password reset of this version. Its acceptance replaces the password, and the same transaction deletes each session of the account.

### Administration

The `admin` part of identity changes accounts for an administrator. Identity starts before access management, so the application gives access management to identity after it starts. Each method checks the permissions of the actor first.

| Method | Needs | Change |
| --- | --- | --- |
| `invite` | `zelkova:accounts` | An invited person account and an invitation |
| `reissueInvite` | `zelkova:accounts` | A new invitation; for an active account, a password reset |
| `suspend` | `zelkova:accounts` | Status suspended; deletes the sessions; emits `account.suspended` after the commit. The runtime then cancels the unfinished runs of the account |
| `reactivate` | `zelkova:accounts` | Status active, or invited for a person without a password |
| `assignRole`, `removeRole` | `zelkova:roles` | One application role |
| `setSystemRole` | `zelkova:admins` | The system role. A change to admin or owner deletes the sessions of the account |
| `listAccounts` | `zelkova:accounts` | No change; filters by status, kind and role, with a cursor. Each person has `factors`, a service account `null`. The section "The factor rule for administrators" states the field |
| `createServiceAccount`, `issueServiceCredential`, `listServiceCredentials`, `revokeServiceCredential` | `zelkova:accounts` | A service account and its client credentials. The section "Service accounts" states them |

- A target with the system role admin or owner also needs `zelkova:admins`. An invitation of an admin or an owner needs it too. Only an owner holds it.
- An invitation with application roles also needs `zelkova:roles`.
- `assignRole` and `invite` refuse a role that the roles file does not define. `removeRole` accepts it, so an administrator can remove a role that a deploy removed.
- An email that a different account uses gives "conflict".
- A suspension or a demotion of the last active owner gives "conflict". Both changes hold the lock of create-owner, so two changes at once cannot end the last owner.
- Only an owner can change a system role, also for an invited or a suspended account. An owner can demote themself when a second active owner exists.
- A change of the system role to admin or owner deletes each session of the account, so the person signs in again. A change to member keeps the sessions, because access management reads the role at the next request.
- A service account keeps the system role member. A different role gives "invalid input".
- A change that does not change the data, such as a second assignment of the same role, writes no entry.

```mermaid
sequenceDiagram
    participant A as Administrator
    participant I as Identity
    participant M as Access management
    participant D as Database
    A->>I: suspend the account
    I->>M: check the permissions
    I->>D: in one transaction: set suspended, delete the sessions, write the admin entry
    I-->>I: after the commit: emit account.suspended
```

Each change writes one admin entry in its transaction. The entry holds the actor, the target, and the value before and after. A failed change rolls back its entry too. The reason of a suspension is free text, so it goes into the encrypted data of the entry.

### Sessions

Identity serves only a few sign-in paths: sign in with an email, sign out, read the session, and the two invitation paths. It also serves the passkey and two-factor paths of the section "Passkeys and two-factor sign-in", and the OAuth paths of the next section. It refuses each other path of the library with "not found". So no path of the library can change an account outside the rules of identity.

- A session lasts 7 days by default.
- The session extends when it is older than 1 day by default.
- Each request reads the session row, so a suspension applies at once.
- Identity takes each session time from the injected clock, not from the system time. So a test can move the clock past the expiry or the extension.
- When identity extends a session, it gives a new session cookie with the new expiry. The entry point sends that cookie with its response, so the browser cookie lasts as long as the session row.
- Only the `HttpOnly` session cookie carries the session token. Identity removes the token from each response body of the sign-in paths, because a page script can read a body.

When a request arrives, identity finds the account of the session cookie. An invited account gets "unauthenticated". A suspended account gets "permission denied" with the reason "suspended". Identity creates no session for a suspended account, so a sign-in after a suspension also gets "permission denied".

### Passkeys and two-factor sign-in

Decision 0005 adds two plugins of the library: `@better-auth/passkey` and `twoFactor`. `engine/factors.ts` builds them, and one plugin of identity, `zelkova-factors`, adds the rules of Zelkova. The tables `auth_passkeys` and `auth_two_factors` are migrations of identity, and `auth_users` gets `two_factor_enabled`.

```mermaid
flowchart TB
    pw["POST /auth/sign-in/email"] -->|"two-factor off"| session["session cookie"]
    pw -->|"two-factor on: twoFactorRedirect"| step["cookie of the second step, 10 minutes"]
    step -->|"verify-totp or verify-backup-code"| session
    pk["passkey: generate-authenticate-options, verify-authentication"] --> session
    inv["invitation: generate-register-options?context=invite:token"] -->|"verify-registration: new user row, completeInvitation"| session
```

- **The RP ID.** The RP ID is the host name of `server.publicUrl`, and the only origin of a ceremony is its origin. `server.allowedOrigins` does not add an origin.
- **Invitation.** A registration without a session needs the context `invite:<token>` of an open invitation. Without it, identity answers "unauthenticated". An unknown token gives "not found". After the verification, identity creates the user row and completes the invitation, as a password acceptance does. So a passkey can be the only credential of an account. Better Auth then writes the passkey outside that transaction. If the account then has no passkey, an after hook reopens the invitation and writes the entry `invitation.reopen`.
- **A fresh session.** With a session, a new passkey needs a session younger than 10 minutes on the Clock of identity. An older session gets 403 `fresh_session_required`.
- **TOTP.** The library makes the secret and 10 backup codes, and it keeps both encrypted with the sign-in secret. The library reads `Date.now()` for the code, not the Clock. `trustDevice` gets "invalid input", so each sign-in asks for the code. The second step accepts `oauth_query`, so an MCP sign-in continues to the consent page.
- **Closed paths.** Identity serves only the paths that the console uses. The paths of email and SMS codes, `get-totp-uri` and `update-passkey` give "not found".
- **Admin entries.** An after hook writes `factor.add`, `factor.remove` or `factor.renew-backup-codes` with the factor, in its own transaction. No entry holds a secret, a code or a public key.

### The factor rule for administrators

The setting `identity.requireMfaForAdmins` is true by default. Then an owner or an administrator gets a session only with a passkey or a TOTP code. The `session.create.before` hook of the library checks the rule for each new session. `checkFactor` in `engine/factors.ts` holds the rule.

```mermaid
flowchart TB
    new["a new session of an owner or an administrator"] --> path{"path of the session"}
    path -->|"passkey, verify-totp, verify-backup-code, /enroll"| ok["session"]
    path -->|"/sign-in/email, account with TOTP"| ok2["second step, as before"]
    path -->|"other: no factor"| enroll["403 enrollment_required, enrollment cookie, 10 minutes"]
    path -->|"other: a passkey only"| refuse["403 passkey_required"]
    enroll -->|"verify-registration?context=enroll, or /auth/enroll/totp and /verify"| ok
```

- **The enrollment cookie.** Identity issues it only to an owner or an administrator with no factor. It names a verification row that expires after 10 minutes on the Clock. Each use checks the row, the role and that the account still has no factor. Otherwise identity answers 401 `enrollment_expired`.
- **The enrollment.** `POST /auth/enroll/totp` checks the password and starts TOTP. `POST /auth/enroll/totp/verify` checks the first code, deletes the enrollment and starts the session. A passkey uses the registration context `enroll`. Both last requests accept `oauth_query`, so an MCP sign-in continues to the consent page.
- **An invitation.** If the new account needs a factor, the acceptance with a password answers `{ enroll: true }` with the enrollment cookie, and no session.
- **A promotion.** The change of a system role ends the sessions of the account. The next sign-in then follows the rule.
- **An old session.** The hook checks only a new session, so a session from before the rule stays. At step 5 of each start, `endSessionsWithoutFactor` in `engine/factors.ts` deletes each session of an owner or an administrator with no factor. One transaction also writes an `account.end-sessions` entry for each account, with the actor `MIGRATE_ACTOR`.
- **The last factor.** An owner or an administrator cannot remove the last factor. Identity answers 409 `conflict`.
- **The factors in the account list (#542).** `listAccounts` gives each person `factors: { passkeys, totp, required }`. `passkeys` counts the `auth_passkeys` rows, and `totp` is `two_factor_enabled`. `required` is true when the rule applies to the role of the person. One query for each table reads the factors of a whole page. The field holds only counts and flags, never an ID, a key or TOTP data. The Administrators page of the console shows it.
- **A reset.** The acceptance of a reissued invitation deletes the sessions, the passkeys and the TOTP of the account, for a member too. The entry `invitation.accept` counts the deleted factors. `resetFactors(email)` issues such an invitation for a sole owner. The command `zelkova accounts reset-factors --email <email>` calls it, and it writes the entry `account.reset-factors`.

### The OAuth authorization server

Identity is the OAuth 2.1 authorization server of the MCP authorization profile. The issuer is the public URL followed by `/auth`. An MCP client, such as Claude Code, uses it to act for a person.

```mermaid
sequenceDiagram
    participant C as MCP client
    participant I as Identity
    participant P as Person
    C->>I: read the server metadata
    C->>I: authorization request with PKCE S256 and a resource
    I->>C: fetch the client metadata document
    I-->>P: the sign-in page, then the consent page
    P->>I: sign in and consent
    I-->>C: redirect with the code
    C->>I: code and verifier
    I-->>C: a JWT access token for the resource, and a refresh token
```

- **Clients.** A client ID is the HTTPS URL of a client metadata document. Identity reads the document at the first request and keeps the client. It refuses a client ID on a local or private address. Dynamic client registration is off.
- **Client management.** The library also has endpoints that create and change clients. Identity turns each of them off, because a signed-in person could otherwise create a client.
- **Scopes and resources.** The only scopes are `zelkova` and `offline_access`. The client names one resource: the MCP server or the HTTP API. The access token is valid only for that resource.
- **Lifetimes.** An access token lasts 1 hour, and a refresh token lasts 30 days. Two settings change these times. A refresh token works once, and each use gives a new one.
- **Keys and secrets.** The library signs each access token with a key that it keeps encrypted with the sign-in secret. It stores a hash of each refresh token. An access token makes no row.

The tables of the OAuth server are ordinary migrations of identity, with the `auth_` prefix and a column name in snake case for each field. A test gives identity an in-process transport for the client metadata documents, so no test reads the network. The next section states the check of a token on each request.

### The check of an access token

`Authenticator.bearer(token, resource)` turns an access token into a caller. The web server calls it for the resource `api` on `/v1`. The MCP server will call it for the resource `mcp`.

```mermaid
flowchart TB
    token["Bearer token"] --> jwt{"JWT signature, issuer, audience, expiry with 60 s leeway?"}
    jwt -->|no| unauth["unauthenticated"]
    jwt -->|"yes, sub differs from azp"| grant{"Active grant for the subject and the client?"}
    jwt -->|"yes, sub equals azp"| cred{"Active service credential for the client?"}
    cred -->|no| unauth
    cred -->|yes| account
    grant -->|no| unauth
    grant -->|yes| account{"Account status"}
    account -->|invited or unknown| unauth
    account -->|suspended| denied["permission_denied, reason suspended"]
    account -->|active| used["last use time, at most once a minute"]
    used --> caller["caller: via grant with its scope, or via service-credentials"]
```

- **Keys.** The check reads the public keys from the key table of the library, and keeps them in memory. A token with an unknown key ID reads the table again, at most once in 30 seconds of the Clock. Within that interval, an unknown key ID fails without a query, so random key IDs cannot flood the store. When the library writes a new key in this [instance](../../terms/instance/README.md), the next unknown key ID reloads at once. A key from a different instance works after 30 seconds at the latest. An opaque token is not a JWT, so it fails.
- **Clock.** The expiry check takes the time from the Clock of identity, so a test can move it.
- **Two kinds of token.** A token of a client grant names the account in `sub` and the client in `azp`. A token of client credentials names the client in both. So the check reads a service credential when the two are equal, and a grant otherwise.
- **Grant or credential.** Each request reads the grant or the credential, so a revoke applies at once. The caller gets the grant scope only when the scope is not "all".
- **Last use.** One conditional update sets the last use time. The condition skips the write when the last use is less than a minute old.

### Client grants

A client grant is the record that a person allowed one client to act for them. The consent page sends the ticked permissions in the field `zelkova_permissions` of the consent request. Two hooks of identity on the consent path decide the grant.

```mermaid
sequenceDiagram
    participant P as Person
    participant I as Identity
    participant M as Access management
    participant L as Library
    P->>I: consent: accept, signed query, ticked permissions
    I->>M: the permissions of the account
    I->>I: before hook: each ticked value is a permission of the account
    I->>L: store the consent, make the code
    I->>I: after hook: write or replace the grant
    I-->>P: redirect to the client with the code
```

- **The list.** The permissions of the account are its permissions in a session, without the `zelkova:` namespace. A missing list, or a value outside these permissions, gives "invalid input". The library then stores no consent.
- **The scope.** If the person keeps each permission, the scope is null and follows the roles of the account. If the person clears one, the scope is the ticked list, and a later role does not widen it.
- **One active grant.** Each account has one active grant for each client. A second consent replaces the scope of that grant.
- **The consent row.** The library skips the consent page while its consent row exists. So a revoke deletes that row, and a failed grant write deletes it too. The next authorization then shows the consent page again.
- **A denial.** A denial needs no list and writes no grant.

`Grants` lists and revokes the grants. Each method needs a session. A person acts on their own grants, and an administrator with `zelkova:accounts` acts on any grant. For other callers, a list of a different account gives "permission denied", and a revoke of its grant gives "not found".

A revoke sets the revoke time and the actor. In the same transaction, it deletes the refresh tokens, the access token rows and the consent row of the client for the account, and writes an admin entry. A refresh with a deleted token then fails.

### Service accounts

A service account is an account for a program, such as a CI job. It is active at once and always has the system role "member". An administrator with `zelkova:accounts` creates it in a session, with a unique service name and optional application roles.

Each credential is an OAuth client of the library with only the `client_credentials` grant, for the resource `<publicUrl>/v1`. The library returns the secret once and stores only its hash. A service account holds at most two active credentials, so one can replace the other without a gap.

```mermaid
sequenceDiagram
    participant A as Administrator
    participant I as Identity
    participant L as Library
    participant D as Database
    A->>I: issue a credential
    I->>I: check zelkova:accounts and the limit of two
    I->>L: start a short session for the administrator
    I->>L: create the client with that session cookie
    L-->>I: client ID and secret
    I->>L: delete the session
    I->>D: in one transaction: lock the account, count again, write the credential row and the admin entry
    I-->>A: credential ID, client ID, secret
```

- **The session.** The server-only endpoint of the library reads the administrator from a session cookie. The admin methods get a caller, not the request headers, so identity starts a session for the call and deletes it after.
- **The privilege hook.** The library asks a hook of identity for each client action. The hook allows only an account with `zelkova:accounts`.
- **A failed write.** If the transaction fails, for example for a third credential at the same moment, identity deletes the new client.
- **A revoke.** A revoke sets the revoke time and deletes the client, so the token endpoint gives it no new token and no secret hash stays. The check of a token reads the credential, so a token that has not expired fails too.

### Chat service adapter registrations

A chat service adapter, such as a Slack bot, brings the messages of a chat platform to Zelkova. An administrator with `zelkova:adapters` registers each [adapter](../../terms/adapter/README.md) in a session. The registration returns a credential once: `zka_` and 32 random bytes in base64url. Identity stores only the SHA-256 of the credential.

| Method | Change |
| --- | --- |
| `registerAdapter` | A new active registration with a name, a provider and a tenant. A name that a different registration holds gives "conflict", also for a revoked one |
| `rotateAdapterCredential` | A new credential hash. The old credential fails at once. A revoked registration gives "conflict" |
| `revokeAdapter` | Status revoked. The next request fails. A second revoke changes nothing |
| `listAdapters` | No change; each registration, the newest first, without a credential |

Each change writes one admin entry in its transaction. No entry holds a credential. The spec does not name `listAdapters`, so it is an addition for `GET /v1/admin/adapters`.

The adapter sends the credential as a Bearer token and the platform user in the `Zelkova-Platform-User` header. The web server tries this credential first, before a different Bearer token and the session cookie.

```mermaid
flowchart TB
    cred["zka_ credential and platform user"] --> reg{"Active registration for the hash?"}
    reg -->|no| unauth["unauthenticated"]
    reg -->|yes| link{"Link on the provider and the tenant of the registration?"}
    link -->|no| email{"autoLinkByEmail, no block, and one active person with the verified email?"}
    email -->|no| notlinked["unauthenticated, reason not_linked"]
    email -->|yes| newlink["new link, email-policy"] --> account
    link -->|yes| account{"Account status"}
    account -->|invited or unknown| unauth
    account -->|suspended| denied["permission_denied, reason suspended"]
    account -->|active| used["last use time, at most once a minute"]
    used --> caller["caller: via adapter, adapter ID, platform user ID"]
```

- **Links.** The check reads the link on each request, so a removal applies from the next request. The next section states how a link starts.
- **Without a platform user.** `adapterOnly` checks only the registration and returns it. The outbox endpoints of a later issue use it.
- **Administration.** An adapter caller has no session, so it gets no `zelkova:` permission, also for an owner.

### Links of chat accounts

A link connects one platform user to one account. Identity creates a link only after the person proves that they hold both accounts. The file `links.ts` builds `Links` and the shared insert of a link.

```mermaid
sequenceDiagram
    participant U as Platform user U1
    participant B as Chat bot
    participant I as Identity
    participant P as Person in the browser
    U->>B: a message, no link yet
    B->>I: startFromChannel(adapter, U1)
    I-->>B: URL /link/token, 15 minutes
    B-->>U: the URL
    P->>I: open the URL, sign in, confirm
    I-->>P: six-digit code
    U->>B: the code
    B->>I: confirmFromChannel(adapter, U1, code)
    I-->>B: linked, verified via channel-code
```

The person can also start the link in the console, with the sign-in of the chat service. The setting of the link providers lists each chat service: Slack, Discord or a generic OpenID Connect provider. The diagram shows Slack.

```mermaid
sequenceDiagram
    participant P as Person in the browser
    participant C as Console
    participant I as Identity
    participant S as Slack sign-in
    P->>C: Connect Slack for chat
    C->>I: start the link from the web
    I->>I: store the hash of a new state, 10 minutes
    I-->>C: URL of the Slack sign-in
    C->>S: open the URL
    S-->>C: callback page with state and code
    C->>I: end the link with state and code
    I->>I: delete the state of this account
    I->>S: exchange the code with the client secret
    S-->>I: ID token: user ID, team ID, nonce
    I-->>C: linked, verified via oauth
    C-->>P: My account shows the new link
```

- **The state.** The state works one time, for 10 minutes, and only for the account that started it. A wrong, used or expired state gives "not found" and makes no link.
- **The ID token.** Identity gets the ID token straight from the token endpoint over TLS, so it does not check the signature. It checks the issuer, the audience, the expiry and the nonce. The nonce comes from the state.
- **The chat account.** The Slack user ID is the external ID, and the team ID is the tenant. So the link matches the registration of the Slack adapter.
- **Discord.** Discord is not an OpenID Connect provider. Identity asks for the scope `identify`, exchanges the code for an access token and reads the user from the Discord API. The Discord user ID is the external ID, and the tenant is empty, because Discord user IDs are global.
- **A generic OpenID Connect provider.** The provider is `oidc`. The `sub` claim is the external ID, and the `iss` claim is the tenant, because `sub` is unique only inside one issuer.
- **The client secret.** Identity reads it from the values in memory of the system store at each callback. The store refuses to delete a secret that a link provider names.

- **One challenge for each platform user.** A new URL deletes the older challenge of the same platform user. So the wrong codes count against one challenge.
- **The code.** Only a code from the same platform user matches. The fifth wrong code deletes the challenge. A code from a different platform user gives `no-match` and does not count.
- **The page.** `challenge` and `confirmOnWeb` need a session. A challenge that a different account confirmed gives "not found". The same account can confirm again and gets a new code.
- **By email.** If the registration has `autoLinkByEmail`, the adapter check links a platform user whose verified email matches one active person account. The link has `verified_via = 'email-policy'`. A block of the chat account stops this link.
- **Conflict.** A platform user with a link to a different account gives "conflict". The message does not name that account, and the rollback keeps the old link.
- **List and remove.** A person lists and removes their own links. An administrator with `zelkova:accounts` acts on the links of any account. A link of a different account gives "not found" to a remove without that permission.
- **The block.** A removal stores a row in `link_blocks` for the chat account: the provider, the tenant and the external ID. The row also holds the display name of the chat account and the account of the removed link. A row from before issue #510 has no name and no account. While the row exists, the link by email does not link that chat account. A link with the code or with the sign-in deletes the row, because the person starts it.
- **The list of blocks.** An administrator with `zelkova:accounts` reads the blocks with `listBlocks`, the newest first, a page at a time. Each item names the account of the link and the account that removed it. The administrator deletes a row with `unblock`, through `DELETE /v1/admin/link-blocks` or the People page of the console.

```mermaid
stateDiagram-v2
    [*] --> Linked: link by email, by code or by sign-in
    Linked --> Blocked: remove
    Blocked --> Blocked: message with the verified email, not_linked
    Blocked --> Linked: link by code or by sign-in
    Blocked --> Open: unblock by an administrator
    Open --> Linked: message with the verified email
```

Identity stores only the SHA-256 of the token and of the code. Each new link, each removal and each `unblock` that deletes a row writes an admin entry in its transaction.

### The limit of failed sign-ins

If an email has 10 failed sign-ins within 15 minutes, identity refuses each sign-in for that email for 15 minutes. A refused sign-in does not check the password, so it does not count as a failure.

Three paths of a signed-in person also check the password: `/two-factor/enable`, `/two-factor/disable` and `/two-factor/generate-backup-codes`. Each wrong password on them counts in the same limit, with the email of the session. While the limit holds, identity refuses them with `429 rate_limited`. `/enroll/totp` calls `/two-factor/enable`, so the rule applies to it too. So a person with a stolen session cannot guess the password without a limit.

Each path reserves its password check before the check starts (#539). `SignInLimit.reserve` takes a transaction advisory lock for the email, reads the failures and inserts the reservation row. So parallel requests, also on two instances, wait for each other and read each reservation. The row counts as a failure. The after hook keeps it for a wrong password and removes it for each other result.

### The sign-in secret

The library signs its cookies with a secret. On the first migrate, the upgrade hook of identity creates this secret as an internal key in the system store. Identity reads the secret at startup.

### Retention

Identity gives eight retention targets to the retention job of the [system store](../system-store/README.md). Each target table has a purge time, and the database computes it from the other fields of the row.

| Table | Purge time | Deleted |
| --- | --- | --- |
| Invitations | 30 days after the expiry, only if nobody used the invitation | An unused invitation, 30 days after it expires |
| Library sessions | The expiry | An expired session, at once |
| Library verifications | The expiry | An expired verification, at once |
| Client grants | One year after the revoke, only for a revoked grant | A revoked grant, one year after the revoke |
| Service credentials | One year after the revoke, only for a revoked credential | A revoked credential, one year after the revoke |
| Adapter registrations | One year after the revoke, only for a revoked registration | A revoked registration, one year after the revoke |
| Link challenges | One day after the expiry | A link challenge, one day after it expires |
| Link states | One day after the expiry | A state of a sign-in from My account, one day after it expires |

```mermaid
flowchart LR
    write["identity or the library writes a row"] --> pg["the database computes the purge time"]
    pg --> job["the retention job deletes the row after its purge time"]
```

The library writes its own tables, so neither identity nor the library sets the purge time. When the library extends a session, the purge time moves with the expiry. A used invitation has no purge time, so it stays. The job never deletes an account, because runs and logs refer to accounts.

## Conclusion

Identity turns a session cookie, an access token or a chat service adapter credential into a caller. It keeps the accounts and their roles, and gives tokens to MCP clients. It records the permissions of each client grant, and a revoke ends the refresh tokens of the client. Its administration invites people, creates service accounts and their credentials, changes roles and suspends accounts. Each change writes an admin entry. Read [Access management](../access-management/README.md) next. It turns those roles into permissions.
