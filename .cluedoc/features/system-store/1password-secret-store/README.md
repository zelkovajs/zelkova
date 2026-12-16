---
title: 1Password secret store
sources:
  - packages/secrets-op/
  - docs/decisions/0009-1password.md  # the trial that chose the client, the reference form and the limits
  - trials/0009-1password/  # the sketch, the fake client and the manual run (of the sketch or the package)
  - docs/site/guides/1password.md  # the guide for users
  - SPECS.md  # section "Shipped adapters", part "1Password"
---

# 1Password secret store

```mermaid
flowchart LR
    store["System store"]
    subgraph adapter["1Password secret store"]
        check["Reference check, with no network"]
        client["One client for the process"]
        retry["Attempts, timeouts and the error map"]
    end
    subgraph op["1Password"]
        vaults["Vault list, with content versions"]
        resolve["Batch read of references"]
    end

    store -->|"check a reference"| check
    store -->|"revision"| client
    store -->|"read all references"| client
    client --> retry
    retry -->|"one call"| vaults
    retry -->|"one call"| resolve
    retry -->|"Zelkova error, with no token"| store
```

## Abstract

The 1Password secret store is a [secret store](../../../terms/adapter/secret-store/README.md) in a separate package. It reads the value of each secret from a 1Password vault with a service account. It only reads. An administrator writes each value in 1Password.

## Introduction

With this [adapter](../../../terms/adapter/README.md), Zelkova keeps no credential that an administrator sets. The system store keeps only the name and the reference of each secret. A production deployment selects this adapter with an environment variable, and gives the token of the service account in a second variable.

The trial of decision record 0009 chose the official SDK of 1Password with a service account. A Connect server needs added containers in each deployment, so the adapter does not use it.

## Related Work

- [System store](../README.md) — the parent paper: it loads the adapter, keeps the values in memory and runs the checks.
- [Database secret store](../database-secret-store/README.md) — the default store, which keeps each value in the database.
- [Adapter kit](../../adapter-kit/README.md) — holds the contract of a secret store, and the fake store of the tests of the core.
- [Core contracts](../../core-contracts/README.md) — the error codes that the adapter gives.

## Description

### The calls

The adapter makes only two kinds of call. Both are reads.

| Call | 1Password call | When |
| --- | --- | --- |
| Revision | One list of the vaults | At the start, and at each check |
| Read | One batch read of all references | At the start, after a new revision, and at a reload |
| Status | None | At each health check |

The revision is a text of the ID and the content version of each vault. A content version increases when an item in its vault changes. So a check with no change makes one call only.

The adapter connects to nothing when the [instance](../../../terms/instance/README.md) makes it. The first call signs in. The adapter then keeps the client for the life of the process.

### The reference

A reference has the form `op://<vault>/<item>/[section/]<field>`. Each part is a name or an ID. The parser of the SDK checks the form with no network call.

- Names match without case.
- The adapter refuses a reference with a query, because such a value changes at each read.
- Two items with the same name give a conflict error, and the message asks for the ID.
- The adapter does not send a reference of a wrong form. That reference gets its own error.

### Attempts and errors

```text
 call ──► attempt 1 ──(timeout or network failure)──► wait ──► attempt 2 ──► ... ──► attempt 3
           │ 10 s limit, with the sign-in                                              │
           └──────────────────────── all attempts end within 30 s ─────────────────────┘
```

- Only a timeout, a network failure, an unavailable service and an HTTP 5xx get a retry. The wait doubles at each attempt, with jitter.
- A rate limit gets no retry, because the hourly window of 1Password resets only after one hour.
- An expired session or an HTTP 401 signs in again once, and that new attempt does not count.
- The SDK has no timeout of its own, so the 10 s limit of the adapter ends a request with no answer.
- The adapter drops a failed sign-in and a sign-in with no answer. The next attempt signs in again.
- The text `you are not authenticated` does not sign in again. A failed sign-in gives this text, and the next call signs in again anyway.
- The adapter removes the token from each message.

| Failure | Code |
| --- | --- |
| A wrong or revoked token, a second HTTP 401, or a sign-in that fails with `you are not authenticated` | unauthenticated |
| No permission | permission_denied |
| A rate limit | rate_limited |
| A network failure, an unavailable service or an HTTP 5xx | source_unavailable |
| No answer | timeout |
| A missing vault, item, section or field, for one reference | not_found |
| Two matches for a name, for one reference | conflict |

### The tests

The tests use a fake SDK client, because the SDK signs in with SRP and decrypts the vault data itself. A fake server over HTTP cannot answer it. One test starts the real system store on the adapter. It counts the calls of a start and of a check. The fake gives `null` in the field of a read that does not apply, as the real SDK does.

On 2026-12-12, a person ran the manual run of the trial against the package and a real vault, and it passed (issue 589). The start made 11 HTTP requests, and a check with no change made 1. Decision record 0009 states the result.

## Conclusion

The adapter keeps the load on 1Password small. The start makes one sign-in, one vault list and one batch read. Each check makes one vault list. Read the [System store](../README.md) paper for the check interval, the reload and the change listeners.
