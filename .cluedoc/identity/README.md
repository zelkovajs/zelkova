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
    signin["Sign in: email and password"]
    session["Session cookie"]
    caller["Caller for each request"]
    roles["Role reader, for access management"]
    reader["Account reader, for GET /v1/me"]
    admin["Administration: invite, roles, suspend"]

    owner --> invite --> accept --> session
    admin --> invite
    signin --> session
    session -->|"each request"| caller
    caller -.-> roles
    caller -.-> reader
```

## Abstract

Identity keeps the accounts of the organization and turns a sign-in session into a caller. It creates the first owner, accepts an invitation, signs a person in, and limits failed sign-ins. An administrator invites people, assigns roles and suspends accounts through identity. Access management reads the roles of each account through identity.

## Introduction

Each run in Zelkova acts as an account, so each request needs a caller. Identity answers one question for the web server: which active account sent this request? It also answers one question for access management: which roles does this account hold?

Identity uses a sign-in library for passwords and sessions. Only one small internal port touches that library. A different library needs a new adapter at that port and no other change.

Zelkova has no public sign-up. A person gets an account only through an invitation. The first milestone builds the invitation of the first owner. The second milestone adds the administration of person accounts: invitations, application roles and suspension. The system-role change, linked channel accounts, client grants and service credentials arrive in later milestones.

## Related Work

- [Zelkova](../README.md) — the parent paper: the whole core.
- [Core contracts](../core-contracts/README.md) — defines the caller that identity returns.
- [System store](../system-store/README.md) — keeps the accounts and the sign-in secret.
- [Logger](../logger/README.md) — records each account change as an administrative entry.
- [Access management](../access-management/README.md) — reads the roles of each account through identity, and checks the permissions of each administration call.
- [Web server](../web-server/README.md) — sends each sign-in path to identity, asks identity for the caller of each request, and maps the `/v1/admin/accounts` routes onto the admin methods.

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
| `listAccounts` | `zelkova:accounts` | No change; filters by status, kind and role, with a cursor |

- A target with the system role admin or owner also needs `zelkova:admins`. An invitation of an admin or an owner needs it too. Only an owner holds it.
- An invitation with application roles also needs `zelkova:roles`.
- `assignRole` and `invite` refuse a role that the roles file does not define. `removeRole` accepts it, so an administrator can remove a role that a deploy removed.
- An email that a different account uses gives "conflict".
- A suspension of the last active owner gives "conflict". The suspension holds the lock of create-owner, so two changes at once cannot end the last owner.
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

Identity serves only a few sign-in paths: sign in with an email, sign out, read the session, and the two invitation paths. It refuses each other path of the library with "not found". So no path of the library can change an account outside the rules of identity.

- A session lasts 7 days by default.
- The session extends when it is older than 1 day by default.
- Each request reads the session row, so a suspension applies at once.
- Identity takes each session time from the injected clock, not from the system time. So a test can move the clock past the expiry or the extension.
- When identity extends a session, it gives a new session cookie with the new expiry. The entry point sends that cookie with its response, so the browser cookie lasts as long as the session row.
- Only the `HttpOnly` session cookie carries the session token. Identity removes the token from each response body of the sign-in paths, because a page script can read a body.

When a request arrives, identity finds the account of the session cookie. An invited account gets "unauthenticated". A suspended account gets "permission denied" with the reason "suspended". Identity creates no session for a suspended account, so a sign-in after a suspension also gets "permission denied".

### The limit of failed sign-ins

If an email has 10 failed sign-ins within 15 minutes, identity refuses each sign-in for that email for 15 minutes. A refused sign-in does not check the password, so it does not count as a failure.

### The sign-in secret

The library signs its cookies with a secret. On the first migrate, the upgrade hook of identity creates this secret as an internal secret in the system store. Identity reads the secret at startup.

### Retention

Identity gives three retention targets to the retention job of the [system store](../system-store/README.md). Each target table has a purge time, and the database computes it from the other fields of the row.

| Table | Purge time | Deleted |
| --- | --- | --- |
| Invitations | 30 days after the expiry, only if nobody used the invitation | An unused invitation, 30 days after it expires |
| Library sessions | The expiry | An expired session, at once |
| Library verifications | The expiry | An expired verification, at once |

```mermaid
flowchart LR
    write["identity or the library writes a row"] --> pg["the database computes the purge time"]
    pg --> job["the retention job deletes the row after its purge time"]
```

The library writes its own tables, so neither identity nor the library sets the purge time. When the library extends a session, the purge time moves with the expiry. A used invitation has no purge time, so it stays. The job never deletes an account, because runs and logs refer to accounts.

SPECS.md also names link challenges, revoked grants, revoked service credentials and revoked adapter registrations. These have no tables yet, so they have no target.

## Conclusion

Identity turns a session cookie into a caller, and it keeps the accounts and their roles. Its administration invites people, changes application roles and suspends accounts, with an admin entry for each change. Read [Access management](../access-management/README.md) next. It turns those roles into permissions.
