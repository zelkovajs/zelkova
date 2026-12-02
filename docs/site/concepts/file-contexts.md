# File contexts

A file context gives the tools of an application access to files. It routes each
file path to one storage adapter, for example a network drive or a cloud drive. A
workflow does not call a file context directly. It calls a tool, and the tool calls
the context.

## Declare a file context

`fileContext` takes a name and four options:

| Option | What it does |
| --- | --- |
| `routes` | Path prefix to the name of a storage adapter. The empty prefix `''` matches each path |
| `writeTo` | The one adapter that takes `put` and `delete`. It must be the adapter of a route |
| `permissions` | The `read` permission and the `write` permission of the context |
| `restricted` | Not available yet. Restricted contexts arrive in a later milestone |

This context reads old reports from a network drive, and it writes new reports to a
cloud drive:

<<< ../../../packages/core/test/testing/files.test.ts#file-context

Put the context in `contexts` of the application module. Put each storage adapter in
`adapters`, with the same names as the routes.

## Routes

The longest prefix that matches a path selects the adapter. In the example above,
`archive/2020.md` goes to `nas`, and `monthly/2026-10.md` goes to `drive`. A prefix
is plain text, so the prefix `archive` also matches `archive2/x.md`. End a prefix
with `/` to match one folder only.

If no route matches a path, the call fails with `not_found`.

A list call routes its prefix in the same way. A page shows only the files that route
to the same adapter as the prefix. So a list of `''` in the example above does not
show the `archive/` files on `drive`.

## Operations

Each file context has four operations:

| Operation | Input | Effect | Permission |
| --- | --- | --- | --- |
| `get` | `path` | read | `read` |
| `list` | `prefix`, and optional `cursor` and `limit` | read | `read` |
| `put` | `path`, `body`, and optional `contentType` | write | `write` |
| `delete` | `path` | write | `write` |

`get` returns `null` for a missing file. `list` returns `items` and, when more files
remain, `next`. Give `next` as the `cursor` of the next call.

`put` and `delete` work only on a path that routes to `writeTo`. On each other route
they fail with `invalid_input`, and the message names the route as read-only. So a
tool always reads a file back from the adapter that wrote it.

A read tool cannot call `put` or `delete`. Make each tool that writes files an action
tool. `fromOperation` makes a tool from one operation, and it copies the effect:

<<< ../../../packages/core/test/testing/files.test.ts#file-tools

## Path checks

Zelkova checks each path before a storage adapter sees it. A path must obey these
rules:

- It is relative, and it uses `/` between its parts.
- It has no empty part, no `.` part and no `..` part.
- It has no control character.
- It is in Unicode NFC form.
- It has 1,024 bytes or fewer in UTF-8.

If a path fails a check, the call fails with `invalid_input`. No adapter receives
the path. For example, `monthly/../secrets.txt` fails the check.

## Limits

Three settings limit the file calls. The [configuration reference](../reference/configuration.md)
lists each setting.

| Setting | Default | What it limits |
| --- | --- | --- |
| `data.maxFileBytes` | 100 MiB | The largest body of a `put`. A larger body fails with `invalid_input` |
| `data.list.defaultLimit` | 100 | The page size of a `list` call that gives no `limit` |
| `data.list.maxLimit` | 1,000 | The largest page size. A larger `limit` becomes this value |

## Files in a data context

A `@DataContext` class can also read files. Give its constructor a parameter with
`@DataSource('<adapter>')` for a storage adapter. The parameter then receives a
`FileAdapterClient` with `get`, `put`, `list` and `delete`. The same path checks and
limits apply.

An operation with `onSourceFailure: 'partial'` continues when a storage adapter is
unavailable. Then `get` returns `null`, and `list` returns no items. The result of the
operation names the unavailable adapters.

## Test with a fake file context

`fakeFileContext` from `@zelkovajs/core/testing` makes an in-memory file context. Put
it in `contexts` of `createTestingModule`. The key gives the context its name. The
fake applies the path checks, the permissions and the effects, as a real file context
does.

The fake also has three methods for the test: `read`, `write` and `list`. They read
and write the in-memory files directly, with no permission check. This test reads
back a file that a tool wrote:

<<< ../../../packages/core/test/testing/files.test.ts#fake-file-context

## Storage adapters

A storage adapter implements `FileAdapter`, and the class has the decorator
`@StorageAdapter`. Each storage adapter must pass `storageAdapterConformance` from
`@zelkovajs/core/testing/storage`. The suite runs against a local emulator or a fake
of the system, and never against the real system.

## The file system adapter

`FileSystemAdapter` from `@zelkovajs/core` keeps files in a directory of the local
file system. Use it for a NAS mount or for local development. It needs no credential.

| Config | What it does |
| --- | --- |
| `mount` | The absolute directory that holds the files. Each path maps to a file below it |

This application module puts the NAS in its adapters as `nas`:

<<< ../../../packages/core/test/data/fs-storage.test.ts#fs-adapter

The adapter obeys these rules:

- It resolves the symbolic links of each path. If the path then leaves the mount, the
  call fails with `invalid_input`.
- `put` writes a temporary file in the same folder, and then renames it. So a reader
  gets the old file or the new file, never a part of one.
- If the mount is missing, is not a directory or is not readable, each call fails
  with `source_unavailable`. The instance still starts.
- The file system keeps no content type. So `contentType` is always `null`.
- The names that start with `.zelkova-tmp-` belong to the temporary files. A `list`
  does not show them, and a call with such a name fails with `invalid_input`.
- A `list` shows a symbolic link to a file in the mount. It does not enter a
  symbolic link to a folder.

## Related pages

- [Secrets and connections](./secrets-and-connections.md) explains the adapters of
  an application and their stored secrets.
- [Testing](../guides/testing.md) explains the testing module.
