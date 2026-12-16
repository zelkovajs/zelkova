---
title: Secret store
aliases: [secret store adapter]
sources:
  - packages/adapter-kit/src/secret-store.ts
  - packages/core/src/store/
  - packages/secrets-op/
---

# Secret store

```mermaid
flowchart LR
    store["System store: name, kind and reference of each secret"] -->|"read references"| ss["Secret store"]
    ss --> db["Database secret store: encrypted in the database (default)"]
    ss --> op["1Password secret store: a vault"]
```

## Abstract

A secret store is an adapter that reads the value of each secret from its reference, for the system store.

## Introduction

Connection credentials and model keys must not live in the code. The system store keeps the name, the kind and the reference of each secret, and the secret store holds the values.

## Related Work

- [Term index](../../README.md) — the list of each term.
- [Adapter](../README.md) — the parent entry.
- [Data key](../../data-key/README.md) — a related term.

The feature papers that use the term:

- [Access management](../../../features/access-management/README.md)
- [Adapter kit](../../../features/adapter-kit/README.md)
- [Browser connections](../../../features/browser-connections/README.md)
- [Console](../../../features/console/README.md)
- [LLM provider](../../../features/llm-provider/README.md)
- [1Password secret store](../../../features/system-store/1password-secret-store/README.md)
- [System store](../../../features/system-store/README.md)
- [Database secret store](../../../features/system-store/database-secret-store/README.md)
- [Web server](../../../features/web-server/README.md)

## Description

### Properties

- An environment variable selects the secret store of an instance. Without it, the instance uses the database secret store.
- A secret has one of three kinds: connection, model and adapter.
- A secret store only reads. The database secret store is the one exception: it also writes the value that an administrator gives.
- A periodic check finds a new revision, and each changed value reaches its adapter with no restart.

### Secret store and system store

The system store is the PostgreSQL database of the deployment. The secret store is the adapter that holds the values of the secrets. The session of a browser connection changes often, so the browser module keeps it in the system store, not in the secret store.

## Conclusion

The secret store holds the values of the secrets, and the system store holds only their references.
