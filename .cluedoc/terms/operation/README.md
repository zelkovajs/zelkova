---
title: Operation
sources:
  - packages/core/src/data/contexts.ts
  - packages/core/src/data/scope.ts
---

# Operation

```mermaid
sequenceDiagram
    participant T as Tool
    participant O as Operation of a data context
    participant A as Access management
    participant D as Database adapter
    T->>O: call with the input
    O->>A: check the permissions, lease the declared adapters
    O->>D: call an adapter operation
    D-->>O: result
    O-->>T: checked output
```

## Abstract

An operation is one named domain action of a data context, with an input schema and permissions.

## Introduction

A workflow or a model reaches data only through a declared operation. Access management stands in front of each operation. It checks the permissions and gives the operation only the adapters that its data context declares.

## Related Work

- [Term index](../README.md) — the list of each term.
- [Data context](../data-context/README.md) — a related term.
- [Tool](../tool/README.md) — a related term.
- [Adapter operation](../adapter-operation/README.md) — a related term that is easy to confuse with this term.
- [Database adapter](../adapter/database-adapter/README.md) — a related term.

The feature papers that use the term:

- [Zelkova](../../README.md)
- [Access management](../../features/access-management/README.md)
- [Browser connections](../../features/browser-connections/README.md)
- [Console](../../features/console/README.md)
- [Testing module](../../features/testing-module/README.md)
- [Tools and data contexts](../../features/tools-and-data-contexts/README.md)
- [Web server](../../features/web-server/README.md)

## Description

### Properties

- An operation is a read or a write. A read tool cannot reach a write operation.
- An operation has a failure policy: "fail" or "partial". A partial operation returns the data of the adapters that answered.
- An operation of a restricted data context narrows the models of the run, also when it fails.

### Terms that are easy to confuse

An **[adapter operation](../adapter-operation/README.md)** is a named action that a database adapter lists, such as one reviewed SQL statement or one HTTP request. An operation of a data context calls adapter operations. An adapter runs only the adapter operations that it lists.

## Conclusion

An operation is the smallest unit of data access that access management checks.
