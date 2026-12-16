---
title: Adapter operation
sources:
  - packages/adapter-kit/src/adapters.ts
---

# Adapter operation

```mermaid
flowchart LR
    op["Operation of a data context"] -->|"calls by name"| aop["Adapter operation"]
    aop --> pg["PostgreSQL adapter: one SQL statement"]
    aop --> http["HTTP API adapter: one HTTP request"]
    aop --> browser["Browser adapter: one script"]
```

## Abstract

An adapter operation is one named action that a database adapter lists, with an input schema and an effect.

## Introduction

A database adapter runs no arbitrary query. It lists each adapter operation, and a data context calls an adapter operation by its name. The type `AdapterOperation` in the adapter kit holds the schemas and the effect.

## Related Work

- [Term index](../README.md) — the list of each term.
- [Operation](../operation/README.md) — the term that is easy to confuse with this term.
- [Database adapter](../adapter/database-adapter/README.md) — the adapter that lists adapter operations.

The feature papers that use the term:

- [Tools and data contexts](../../features/tools-and-data-contexts/README.md)
- [PostgreSQL adapter](../../features/tools-and-data-contexts/postgresql-adapter/README.md)
- [HTTP API adapter](../../features/tools-and-data-contexts/http-api-adapter/README.md)
- [Browser adapter](../../features/browser-connections/browser-adapter/README.md)
- [Console](../../features/console/README.md)

## Description

### Properties

- An adapter operation has an input schema, an optional output schema and an effect: read or write.
- The adapter refuses the name of an adapter operation that it does not list. The call fails as internal.
- A read tool cannot reach a write adapter operation.

### Adapter operation and operation

An operation is one domain action of a data context, and access management checks its permissions. An adapter operation is one action of a database adapter, such as one SQL statement. One operation can call zero, one or more adapter operations.

## Conclusion

An adapter operation is the smallest unit of work that a database adapter runs.
