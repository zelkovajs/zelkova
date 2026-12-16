---
title: Browser connection
sources:
  - packages/core/src/browser/
---

# Browser connection

```mermaid
stateDiagram-v2
    [*] --> needs_login: new connection
    needs_login --> active: a person saves a session
    active --> expired: the session check fails
    expired --> active: a person saves a session
    active --> needs_login: log out
```

## Abstract

A browser connection is one login to a website that has no API, with its record, its owner and its encrypted session.

## Introduction

A browser adapter needs a session of a website, and the site can refresh that session on each page. So the browser module keeps the session in the system store, encrypted with a data key.

## Related Work

- [Term index](../README.md) — the list of each term.
- [Browser adapter](../adapter/database-adapter/browser-adapter/README.md) — a related term.
- [Wait](../wait/README.md) — a related term.
- [Permission](../permission/README.md) — a related term.

The feature papers that use the term:

- [Zelkova](../../README.md)
- [Access management](../../features/access-management/README.md)
- [Browser connections](../../features/browser-connections/README.md)
- [Chat session manager](../../features/chat-session-manager/README.md)
- [Console](../../features/console/README.md)
- [Scheduler](../../features/scheduler/README.md)

## Description

### Properties

- The code declares the name, the adapter, the allowed origins, the login address and the context limit.
- The record adds the owner, the status, the session check and the session with its version.
- Each browser connection declares the permission `connections:<name>`.
- The context limit sets how many browser contexts can live at once, across all instances.

### Terms that are easy to confuse

A **connection credential** is the secret `connection.<name>` that a database adapter or a storage adapter reads from the secret store. It does not change by itself. A browser connection is a different thing: a login with an owner and a session that changes.

## Conclusion

A browser connection is a login that a person owns and that the runs share.
