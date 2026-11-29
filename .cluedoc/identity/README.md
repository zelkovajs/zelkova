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

    owner --> invite --> accept --> session
    signin --> session
    session -->|"each request"| caller
    caller -.-> roles
    caller -.-> reader
```

## Abstract

Identity keeps the accounts of the organization and turns a sign-in session into a caller. It creates the first owner, accepts an invitation, signs a person in, and limits failed sign-ins. Access management reads the roles of each account through identity.

## Introduction

Each run in Zelkova acts as an account, so each request needs a caller. Identity answers one question for the web server: which active account sent this request? It also answers one question for access management: which roles does this account hold?

Identity uses a sign-in library for passwords and sessions. Only one small internal port touches that library. A different library needs a new adapter at that port and no other change.

Zelkova has no public sign-up. A person gets an account only through an invitation. The first milestone builds the invitation of the first owner. The administration of accounts, linked channel accounts, client grants and service credentials arrives in later milestones.

## Related Work

- [Zelkova](../README.md) — the parent paper: the whole core.
- [Core contracts](../core-contracts/README.md) — defines the caller that identity returns.
- [System store](../system-store/README.md) — keeps the accounts and the sign-in secret.
- [Logger](../logger/README.md) — records each account change as an administrative entry.
- [Access management](../access-management/README.md) — reads the roles of each account through identity.
- [Web server](../web-server/README.md) — sends each sign-in path to identity, and asks identity for the caller of each request.

## Description

### Accounts

An account is a person or a service. Each account has a status and a system role.

```mermaid
stateDiagram-v2
    [*] --> invited: create the owner
    invited --> active: accept the invitation
    active --> suspended: a later milestone
    suspended --> active: a later milestone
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

An invitation token is 32 random bytes. Identity stores only the SHA-256 of the token, and the token goes only into the URL.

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

If the token is unknown, expired or used, identity answers "not found". The answer does not say which.

### Sessions

Identity serves only a few sign-in paths: sign in with an email, sign out, read the session, and the two invitation paths. It refuses each other path of the library with "not found". So no path of the library can change an account outside the rules of identity.

- A session lasts 7 days by default.
- The session extends when it is older than 1 day by default.
- Each request reads the session row, so a suspension applies at once.
- Identity takes each session time from the injected clock, not from the system time. So a test can move the clock past the expiry or the extension.
- When identity extends a session, it gives a new session cookie with the new expiry. The entry point sends that cookie with its response, so the browser cookie lasts as long as the session row.
- Only the `HttpOnly` session cookie carries the session token. Identity removes the token from each response body of the sign-in paths, because a page script can read a body.

When a request arrives, identity finds the account of the session cookie. An invited account gets "unauthenticated". A suspended account gets "permission denied".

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

Identity turns a session cookie into a caller, and it keeps the accounts and their roles. Read [Access management](../access-management/README.md) next. It turns those roles into permissions.
