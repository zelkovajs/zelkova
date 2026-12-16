---
title: Google Drive adapter
sources:
  - packages/adapter-gdrive/src/  # the adapter, the error map and the login command
  - packages/adapter-gdrive/test/  # the conformance run and the in-process fake of Drive
  - packages/core/src/testing/storage.ts  # the storage conformance suite
  - SPECS.md  # section "Shipped adapters", part "Google Drive"
---

# Google Drive adapter

```mermaid
flowchart TB
    client["File client: checked path"]
    subgraph adapter["Google Drive adapter"]
        key{"Credential: a service account key, or an authorized_user JSON?"}
        drive["Shared drive: find it by ID, else by name. My Drive: the root folder"]
        walk["Walk the folders of the path, below the root folder"]
        one{"One file with the name?"}
        read["get: download, or export as PDF"]
        write["put: create, or replace the content"]
        trash["delete: move to the trash"]
    end
    token["Google token endpoint"]
    api[("Drive API: the shared drive or My Drive")]
    login["login command: OAuth loopback flow or pasted redirect, scope drive.file"]
    login -->|"authorized_user JSON, stored as the secret"| key

    client --> walk --> one
    key -->|"no: credential rejected"| client
    key -->|"yes"| token --> drive --> api
    one -->|"two or more: conflict"| client
    one -->|"zero or one"| read & write & trash --> api
```

## Abstract

The Google Drive adapter is a [storage adapter](../../../terms/adapter/storage-adapter/README.md) that keeps files in a Google shared drive or in the My Drive of a person. In a shared drive, it signs in as a service account. In My Drive, it signs in as the person, with the `authorized_user` JSON of OAuth. It is a separate package, because it brings the Google client libraries. The package also has a `login` command that makes the `authorized_user` JSON.

## Introduction

Many organizations keep their reports in Google Drive. A [workflow](../../../terms/workflow/README.md) in the second milestone saves a report to a shared drive, where people read it. A shared drive belongs to the organization, not to a person. So a service account that is a member of the drive can write files there with no person signed in.

Only Google Workspace has shared drives. A personal Google account has only My Drive, and a service account has no storage there. So for a personal account, the [adapter](../../../terms/adapter/README.md) signs in as the person.

Drive is not a file system. It finds items by name and parent, and it allows two items with one name in one folder. Google Docs, Sheets and Slides also have no bytes of their own. The adapter maps these differences to the storage contract.

## Related Work

- [Tools and data contexts](../README.md) — the parent paper: the [file contexts](../../../terms/data-context/file-context/README.md) and the file clients that call this adapter.
- [File system adapter](../file-system-adapter/README.md) — the sibling paper: the storage adapter that keeps files below a mount.
- [PostgreSQL adapter](../postgresql-adapter/README.md) — the sibling paper: a separate adapter package with the same lifecycle.
- [Access management](../../access-management/README.md) — opens the adapter with its stored credential, and holds the instance.
- [Testing module](../../testing-module/README.md) — the storage conformance suite that the adapter passes.
- [Core contracts](../../core-contracts/README.md) — the error codes that the adapter returns.

## Description

### The configuration

The configuration has three values:

- the location: the shared drive, by its name or its ID, or `myDrive: true`;
- an optional root folder, a path of folders below the top of the location;
- the name of the stored secret that holds the credential.

The constructor refuses a config with both locations or with neither, an empty drive, a root folder that fails the path checks, a missing secret name and an unknown setting. Each problem gives invalid input.

### The open step

The open step reads the credential. The `type` of the JSON selects the kind.

| `type` | Fields | Sign-in |
| --- | --- | --- |
| `service_account` | `client_email`, `private_key` | A signed JWT, with the scope `drive` |
| `authorized_user` | `client_id`, `client_secret`, `refresh_token` | A refresh token grant. The refresh token holds its scope, `drive.file` |

If the secret is not JSON, has another type, or lacks a field, the open step fails as source unavailable with the reason "credential rejected". A service account key with `myDrive` fails the same way, because a service account has no storage in My Drive. The error quotes no part of the secret.

In My Drive, the open step gets an access token, so Google checks the refresh token there. The top folder is `root`, the ID that Drive gives to the root of My Drive.

In a shared drive, the adapter then finds the shared drive. It first tries the value as an ID, and then searches the drives of the service account by name. The first call to Drive also gets an access token, so the token endpoint checks the key here.

| Result | Effect |
| --- | --- |
| Google rejects the key or the refresh token | The open step fails: source unavailable, "credential rejected" |
| No shared drive with the value | The open step fails: source unavailable, "shared drive not found" |
| Two shared drives with the name | The open step fails: conflict |
| Drive is down, limits the rate or answers 408 | The open step ends. The first call finds the drive |

### Path resolution

A search in a shared drive uses the corpus of that drive. A search in My Drive uses the corpus of the person. A path is a chain of folder names and a file name below the root folder. The adapter searches each folder by name in its parent. Each search asks Drive for all the pages of the result. Drive compares names without regard to case, so the adapter keeps only an exact match.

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

One adapter instance runs the puts and deletes of one path one after the other. It also creates one folder name at a time. So two calls in one [instance](../../../terms/instance/README.md) make one file and one folder. Two instances can still make two files at the same moment. A later read then fails as conflict.

### list

`list` walks the folder part of the prefix and enters only the folders that can hold a match. It keeps each file whose path starts with the prefix and comes after the cursor. Two files with one path give one item. The list leaves out a name with a "/", a name that fails the path checks, and a Google type without a PDF export.

A Google Doc, Sheet or Slide shows the size 0 and the PDF content type. The version tag joins the file ID and the Drive version.

### The scope drive.file

The login command asks for the scope `drive.file`. With it, Drive shows the adapter only the files and the folders that the adapter created. A file that a person made in the Drive UI is not visible: `get` gives no file, and `list` leaves it out. So the adapter creates each folder of the root folder itself.

### The login command

The command `zelkova-gdrive login --client <client-secret.json>` reads the client secret JSON of an OAuth client of the type "Desktop app". It starts a server on `127.0.0.1` on a free port, and prints the authorization URL. The person opens the URL, and Google sends the browser back with a code. The command exchanges the code, with PKCE, for a refresh token. It writes the `authorized_user` JSON to standard output, and each other text to standard error. An error message holds no secret, code or token.

The browser of a remote person cannot reach `127.0.0.1` of the computer that runs the command. For that case, the command has the flag `--manual`. With it, the command starts no server. The redirect URI stays `http://127.0.0.1:<port>` on a random port, because a "Desktop app" client allows only a loopback address. The browser shows an error page, and the person pastes its address on standard input. The command checks the state, and refuses an address with `error` or with no code. Without `--manual`, the command also prints the `ssh -L` command that forwards its port.

### delete

`delete` moves the file to the trash of the shared drive or of My Drive. A content manager can move a file to the trash, but only a manager can delete a file at once. Drive deletes the file from the trash after 30 days.

### The error map

| Failure | Contract error |
| --- | --- |
| The token endpoint rejects the key or the refresh token, or Drive answers 401 | source unavailable, with the reason "credential rejected" |
| Drive answers 429, or 403 with a rate limit reason | rate limited, with the retry delay when Drive sends one |
| Drive answers 404 | not found; get and delete turn it into no file |
| The export is too large | invalid input |
| The storage of the account is full | source unavailable, with the reason "storage quota exceeded" |
| Drive answers 403 for other reasons | source unavailable, with the reason "access refused" |
| Drive answers 5xx, or the network fails | source unavailable |
| Drive answers 408 | source unavailable, with the reason "request timeout" |
| The abort signal aborts | cancelled |

The adapter turns off the retries of the Google client. The runtime retries a transient error by its own rules.

A contract error does not keep the error of the Google client as its cause. That error holds the request, and the redactor of the client does not hide a refresh token.

### Tests

The tests use an in-process fake of the Drive API and of the token endpoint, so no test calls Google. The fake checks the signature of each JWT against a key that the test makes at each run. It also checks the client and the refresh token of a refresh token grant, and the PKCE verifier of a code grant. A token of a person sees no item that a person made in the UI. The fake gives small pages, so the adapter must read each page.

The adapter passes the storage conformance suite three times: a service account in a shared drive, and a person in My Drive and in a shared drive. Its own tests cover two files with one name, the export of a Google Doc, a revoked refresh token, a full quota, and errors that hold no secret. The login tests drive the flow with a fake browser step. The tests of `--manual` paste the redirect address on a fake standard input.

## Conclusion

The Google Drive adapter maps paths to folders in a shared drive or in My Drive, and refuses to choose between two items with one name. Read [Tools and data contexts](../README.md) next for the checks that run before a call reaches the adapter.
