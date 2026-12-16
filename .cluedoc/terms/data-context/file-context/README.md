---
title: File context
sources:
  - packages/core/src/data/files.ts
---

# File context

```mermaid
flowchart LR
    path["Path"] --> route{"Longest matching prefix"}
    route -->|"get or list"| a1["Storage adapter of the route"]
    route -->|"put or delete"| w["Write adapter"]
```

## Abstract

A file context is a data context that the module makes for files, with routes from path prefixes to storage adapters.

## Introduction

A workflow reads and writes files, such as reports, through a file context. The file context checks each path before an adapter sees it.

## Related Work

- [Term index](../../README.md) — the list of each term.
- [Data context](../README.md) — the parent entry.
- [Storage adapter](../../adapter/storage-adapter/README.md) — a related term.

The feature papers that use the term:

- [Zelkova](../../../README.md)
- [Testing module](../../../features/testing-module/README.md)
- [Tools and data contexts](../../../features/tools-and-data-contexts/README.md)
- [File system adapter](../../../features/tools-and-data-contexts/file-system-adapter/README.md)
- [Google Drive adapter](../../../features/tools-and-data-contexts/google-drive-adapter/README.md)

## Description

### Properties

- It has four operations: get and list are reads, and put and delete are writes.
- Its read permission covers the reads, and its write permission covers the writes.
- Each route maps a path prefix to a storage adapter. Only the write adapter takes a put or a delete.
- Like each data context, it can approve a list of models.

### File context and storage adapter

A storage adapter reaches one file system or one service. A file context joins one or more storage adapters under one set of paths and permissions.

## Conclusion

A file context gives the files of several storage adapters one checked set of paths.
