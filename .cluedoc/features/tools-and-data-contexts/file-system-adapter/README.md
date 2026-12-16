---
title: File system adapter
sources:
  - packages/core/src/data/fs-storage.ts
  - packages/core/test/data/fs-storage.test.ts
  - packages/core/src/testing/storage.ts  # the storage conformance suite
  - SPECS.md  # section "Shipped adapters", part "File system"
---

# File system adapter

```mermaid
flowchart TB
    client["File client: checked path"]
    subgraph adapter["File system adapter"]
        root{"Mount: exists, a directory, readable?"}
        locate["Resolve the symbolic links of the path"]
        inside{"Real path below the mount?"}
        read["get: open one handle, stat, read"]
        write["put: temporary file, sync, rename"]
        walk["list: walk the folder of the prefix, sort, page"]
    end
    disk[("Directory, for example a NAS mount")]

    client --> root
    root -->|"no: source unavailable"| client
    root -->|"yes"| locate --> inside
    inside -->|"no: invalid input"| client
    inside -->|"yes"| read & write & walk --> disk
```

## Abstract

The file system adapter is a [storage adapter](../../../terms/adapter/storage-adapter/README.md) that keeps files in one directory of the local file system, the mount. It serves a NAS mount and local development. It is part of `@zelkovajs/core`, because it has no third-party dependency.

## Introduction

An organization often keeps its documents on a network drive that the server mounts. A [file context](../../../terms/data-context/file-context/README.md) needs those files, but a path must not reach a file outside the mount. A symbolic link in the mount can point anywhere, so a check of the path text is not sufficient. The [adapter](../../../terms/adapter/README.md) therefore checks the real path after the links resolve.

A reader must also not see a half-written file. So the adapter writes each file in full before the file gets its name.

## Related Work

- [Tools and data contexts](../README.md) — the parent paper: the file contexts and the file clients that call this adapter.
- [PostgreSQL adapter](../postgresql-adapter/README.md) — the sibling paper: a [database adapter](../../../terms/adapter/database-adapter/README.md) with the same lifecycle.
- [Google Drive adapter](../google-drive-adapter/README.md) — the sibling paper: a storage adapter for a Google shared drive or My Drive.
- [Testing module](../../testing-module/README.md) — the storage conformance suite that the adapter passes.
- [Core contracts](../../core-contracts/README.md) — the error codes that the adapter returns.

## Description

### The configuration

The configuration has one value, `mount`: an absolute directory. A relative or empty value stops the adapter at construction, with invalid input. The adapter needs no credential. The open step does not check the mount, so the [instance](../../../terms/instance/README.md) starts when the NAS is down.

### The mount check

Each call first resolves the real path of the mount. If the mount is missing, is not a directory or is not readable, the call fails as source unavailable, with the reason "mount unavailable". So the calls work again when the NAS returns, with no new open.

### Path resolution

The data module already checked the path text. The adapter joins the path to the real mount. Then it resolves the deepest part of the path that exists, and adds the missing parts after it.

```
 mount/escape/new.txt     escape -> /elsewhere
        │
        ▼ realpath of the deepest part that exists
 /elsewhere/new.txt  ──  not below the mount  ──►  invalid input
```

`put` resolves the folder again after it creates the missing folders. So a link that changed between the two steps still fails the check.

### get

`get` opens one file handle, and reads the size, the time and the body through that handle. A rename by a `put` at the same time does not change an open handle. So the reader gets the old file or the new file. A missing file or a folder gives no file.

### put

`put` writes the body to a temporary file in the folder of the target, syncs it, and renames it to the target. A rename in one folder replaces the old file in one step. If the write fails or the signal aborts, the adapter removes the temporary file. A temporary file has a name that starts with `.zelkova-tmp-`. A list does not show such a file, and a call with such a name fails as invalid input.

The file system keeps no content type, so the content type is always no value. The version tag joins the inode, the modification time and the size. Each `put` makes a new file, so each `put` gives a new tag.

### list

`list` walks the folder part of the prefix, and enters only the folders that can hold a match. It keeps each file whose path starts with the prefix and comes after the cursor. Then it sorts the paths in code-unit order and cuts one page. The cursor is the last path of the page.

The walk leaves out a temporary file and a name that fails the path checks. It shows a symbolic link to a file in the mount. It does not enter a symbolic link to a folder, so a loop of links cannot stop the walk.

### The error map

| Failure | Contract error |
| --- | --- |
| The mount is missing, is not a directory or is not readable | source unavailable, with the reason "mount unavailable" |
| A path leaves the mount through a symbolic link | invalid input, with the reason "outside mount" |
| No permission, an I/O error, a stale NAS handle, a full disk | source unavailable |
| A file and a folder have the same path, for example a `put` on a folder | conflict |
| The abort signal aborts | cancelled |
| Each other error | internal |

### Tests

The adapter passes the storage conformance suite on a temporary directory. Its own tests cover a link to a file and a link to a folder out of the mount, and readers during a `put` of a large file.

## Conclusion

The file system adapter keeps each path below its mount after the links resolve, and it replaces a file in one step. Read [Tools and data contexts](../README.md) next for the checks that run before a call reaches the adapter.
