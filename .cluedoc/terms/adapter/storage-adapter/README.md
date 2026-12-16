---
title: Storage adapter
sources:
  - packages/adapter-kit/src/adapters.ts
  - packages/core/src/data/fs-storage.ts
  - packages/adapter-gdrive/
---

# Storage adapter

```mermaid
flowchart LR
    fc["File context"] -->|"route"| fs["File system adapter"]
    fc -->|"route"| gd["Google Drive adapter"]
    test["Testing module"] --> mem["In-memory storage adapter"]
```

## Abstract

A storage adapter is an adapter that reads and writes files under paths, for a file context.

## Introduction

A report or an export is a file, not a row. A storage adapter gives the file contexts one contract for each file store.

## Related Work

- [Term index](../../README.md) — the list of each term.
- [Adapter](../README.md) — the parent entry.
- [File context](../../data-context/file-context/README.md) — a related term.

The feature papers that use the term:

- [Adapter kit](../../../features/adapter-kit/README.md)
- [LLM provider](../../../features/llm-provider/README.md)
- [Testing module](../../../features/testing-module/README.md)
- [Tools and data contexts](../../../features/tools-and-data-contexts/README.md)
- [File system adapter](../../../features/tools-and-data-contexts/file-system-adapter/README.md)
- [Google Drive adapter](../../../features/tools-and-data-contexts/google-drive-adapter/README.md)
- [Web server](../../../features/web-server/README.md)

## Description

### Properties

- It gets, lists, puts and deletes files under relative paths.
- Its file client checks each path, the size of a file and the size of a list page.
- Each storage adapter must pass the storage conformance suite of the testing module.

### Examples

The core holds the file system adapter. The Google Drive adapter is a separate package.

## Conclusion

A storage adapter is one file store behind the routes of a file context.
