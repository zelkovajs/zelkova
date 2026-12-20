---
title: Database adapter
aliases: [data adapter]
sources:
  - packages/adapter-kit/src/adapters.ts
  - packages/adapter-postgres/
  - packages/adapter-http/
---

# Database adapter

```mermaid
flowchart TB
    db["Database adapter: runs only its listed adapter operations"]
    pg["PostgreSQL adapter: named SQL statements"]
    http["HTTP API adapter: named requests to a REST API"]
    browser["Browser adapter: scripts on a website"]
    db --> pg
    db --> http
    db --> browser
```

## Abstract

A database adapter is an adapter that runs only the named [adapter operations](../../adapter-operation/README.md) that it lists, on one outside system.

## Introduction

A workflow must not send an arbitrary query. So a database adapter lists each statement or request that it can run, and a data context calls them by name. The name "database" is the name of the contract: the system can also be a REST API or a website.

## Related Work

- [Term index](../../README.md) — the list of each term.
- [Adapter](../README.md) — the parent entry.
- [Browser adapter](browser-adapter/README.md) — a child entry.
- [Operation](../../operation/README.md) — a related term.
- [Adapter operation](../../adapter-operation/README.md) — a related term.
- [Data context](../../data-context/README.md) — a related term.

The feature papers that use the term:

- [Zelkova](../../../README.md)
- [Browser connections](../../../features/browser-connections/README.md)
- [Browser adapter](../../../features/browser-connections/browser-adapter/README.md)
- [Tools and data contexts](../../../features/tools-and-data-contexts/README.md)
- [File system adapter](../../../features/tools-and-data-contexts/file-system-adapter/README.md)
- [HTTP API adapter](../../../features/tools-and-data-contexts/http-api-adapter/README.md)
- [PostgreSQL adapter](../../../features/tools-and-data-contexts/postgresql-adapter/README.md)

## Description

### Properties

- Each adapter operation has an input schema and an effect: read or write.
- The adapter reads the secret `connection.<name>` as its credential.
- Each database adapter must pass the database conformance suite of the testing module.

### Database adapter and storage adapter

A database adapter runs named adapter operations for a data context. A storage adapter reads and writes files under paths for a file context.

## Conclusion

A database adapter runs a fixed list of reviewed adapter operations, and nothing else.
