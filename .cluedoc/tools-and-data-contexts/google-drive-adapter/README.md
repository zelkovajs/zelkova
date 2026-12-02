---
title: Google Drive adapter
sources:
  - packages/adapter-gdrive/src/
  - packages/adapter-gdrive/test/  # the conformance run and the in-process fake of Drive
  - packages/core/src/testing/storage.ts  # the storage conformance suite
  - SPECS.md  # section "Shipped adapters", part "Google Drive"
---

# Google Drive adapter

```mermaid
flowchart TB
    client["File client: checked path"]
    subgraph adapter["Google Drive adapter"]
        key{"Service account key: JSON, a private key?"}
        drive["Find the shared drive: by ID, else by name"]
        walk["Walk the folders of the path, below the root folder"]
        one{"One file with the name?"}
        read["get: download, or export as PDF"]
        write["put: create, or replace the content"]
        trash["delete: move to the trash"]
    end
    token["Google token endpoint"]
    api[("Drive API: the shared drive")]

    client --> walk --> one
    key -->|"no: credential rejected"| client
    key -->|"yes"| token --> drive --> api
    one -->|"two or more: conflict"| client
    one -->|"zero or one"| read & write & trash --> api
```

## Abstract

The Google Drive adapter is a storage adapter that keeps files in a Google shared drive. It signs in as a service account, with the JSON key of that account as the credential. It is a separate package, because it brings the Google client libraries.

## Introduction

Many organizations keep their reports in Google Drive. A workflow in the second milestone saves a report to a shared drive, where people read it. A shared drive belongs to the organization, not to a person. So a service account that is a member of the drive can write files there with no person signed in.

Drive is not a file system. It finds items by name and parent, and it allows two items with one name in one folder. Google Docs, Sheets and Slides also have no bytes of their own. The adapter maps these differences to the storage contract.

## Related Work

- [Tools and data contexts](../README.md) — the parent paper: the file contexts and the file clients that call this adapter.
- [File system adapter](../file-system-adapter/README.md) — the sibling paper: the storage adapter that keeps files below a mount.
- [PostgreSQL adapter](../postgresql-adapter/README.md) — the sibling paper: a separate adapter package with the same lifecycle.
- [Access management](../../access-management/README.md) — opens the adapter with its stored credential, and holds the instance.
- [Testing module](../../testing-module/README.md) — the storage conformance suite that the adapter passes.
- [Core contracts](../../core-contracts/README.md) — the error codes that the adapter returns.

## Description

### The configuration

The configuration has three values:

- the shared drive, by its name or its ID;
- an optional root folder, a path of folders in the shared drive;
- the name of the stored secret that holds the service account key.

The constructor refuses an empty drive, a root folder that fails the path checks, a missing secret name and an unknown setting. Each problem gives invalid input.

### The open step

The open step reads the key. If the secret is not JSON, is not a service account key, or has no valid private key, the open step fails as source unavailable with the reason "credential rejected". The error quotes no part of the secret.

Then the adapter finds the shared drive. It first tries the value as an ID, and then searches the drives of the service account by name. The first call to Drive also gets an access token, so the token endpoint checks the key here.

| Result | Effect |
| --- | --- |
| Google rejects the key | The open step fails: source unavailable, "credential rejected" |
| No shared drive with the value | The open step fails: source unavailable, "shared drive not found" |
| Two shared drives with the name | The open step fails: conflict |
| Drive is down or limits the rate | The open step ends. The first call finds the drive |

### Path resolution

A path is a chain of folder names and a file name below the root folder. The adapter searches each folder by name in its parent. Each search asks Drive for all the pages of the result. Drive compares names without regard to case, so the adapter keeps only an exact match.

```
 root folder  zelkova/out
 path         2026/12/report.md
              │
              ▼
 shared drive ─► zelkova ─► out ─► 2026 ─► 12 ─► report.md
              (one search for each name; put creates a missing folder)
```

If a parent holds two folders or two files with one name, the call fails as conflict. The adapter never chooses one of them.

### get

`get` finds the one file and downloads its content. A Google Doc, Sheet or Slide has no bytes, so the adapter exports it as PDF and reports the PDF content type. The adapter refuses each other Google type, such as a form, with invalid input. If a delete removes the file before the download, `get` gives no file.

### put

`put` creates each missing folder, and then finds the file. If the folder has no such file, the adapter creates one. If it has one file, the adapter replaces the content of that file, so Drive keeps one file and increases its version. The adapter refuses to write a Google type or to replace a Google file.

One adapter instance runs the puts and deletes of one path one after the other. It also creates one folder name at a time. So two calls in one instance make one file and one folder. Two instances can still make two files at the same moment. A later read then fails as conflict.

### list

`list` walks the folder part of the prefix and enters only the folders that can hold a match. It keeps each file whose path starts with the prefix and comes after the cursor. Two files with one path give one item. The list leaves out a name with a "/", a name that fails the path checks, and a Google type without a PDF export.

A Google Doc, Sheet or Slide shows the size 0 and the PDF content type. The version tag joins the file ID and the Drive version.

### delete

`delete` moves the file to the trash of the shared drive. A content manager can move a file to the trash, but only a manager can delete a file at once. Drive deletes the file from the trash after 30 days.

### The error map

| Failure | Contract error |
| --- | --- |
| The token endpoint rejects the key, or Drive answers 401 | source unavailable, with the reason "credential rejected" |
| Drive answers 429, or 403 with a rate limit reason | rate limited, with the retry delay when Drive sends one |
| Drive answers 404 | not found; get and delete turn it into no file |
| The export is too large | invalid input |
| Drive answers 403 for other reasons | source unavailable, with the reason "access refused" |
| Drive answers 5xx, or the network fails | source unavailable |
| The abort signal aborts | cancelled |

The adapter turns off the retries of the Google client. The runtime retries a transient error by its own rules.

### Tests

The tests use an in-process fake of the Drive API and of the token endpoint, so no test calls Google. The fake checks the signature of each token request against a key that the test makes at each run. It gives small pages, so the adapter must read each page. The adapter passes the storage conformance suite against the fake. Its own tests cover two files with one name, the export of a Google Doc, and errors that hold no part of the key.

## Conclusion

The Google Drive adapter maps paths to folders in a shared drive, and refuses to choose between two items with one name. Read [Tools and data contexts](../README.md) next for the checks that run before a call reaches the adapter.
