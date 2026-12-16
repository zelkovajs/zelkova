---
title: Data key
sources:
  - packages/core/src/store/
---

# Data key

```
 master key ──wraps──► data key ──encrypts──► value in a row
 (outside the database)  (in the database)      (table | column | row ID)
```

## Abstract

A data key is a key in the database that encrypts the sensitive values, and the master key wraps it.

## Introduction

Run inputs, run results, log data and stored secrets must stay unreadable in a copy of the database. The system store encrypts each such value with the current data key.

## Related Work

- [Term index](../README.md) — the list of each term.
- [Master key](../master-key/README.md) — a related term.
- [Secret store](../adapter/secret-store/README.md) — a related term.

The feature papers that use the term:

- [Zelkova](../../README.md)
- [Adapter kit](../../features/adapter-kit/README.md)
- [Application and command line](../../features/application/README.md)
- [Browser connections](../../features/browser-connections/README.md)
- [Chat session manager](../../features/chat-session-manager/README.md)
- [Console](../../features/console/README.md)
- [Scheduler](../../features/scheduler/README.md)
- [System store](../../features/system-store/README.md)
- [Database secret store](../../features/system-store/database-secret-store/README.md)
- [Web server](../../features/web-server/README.md)
- [Workflow runs](../../features/workflow-runs/README.md)

## Description

### Properties

- The store encrypts with AES-256-GCM, and each blob names its data key and binds its row.
- Each instance makes a new data key when the active key is older than 30 days, by default.
- Old data keys stay for reads.
- Each data key records the master key that wraps it.

## Conclusion

A data key encrypts the data, and only the master key can unwrap it.
