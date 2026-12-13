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
| `restricted` | Optional. `{ models: [...] }` limits the models of a run after it calls the context. [Restricted contexts](./restricted-contexts.md) states the rules |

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
of the system, and never against the real system. [Write an adapter](../guides/write-an-adapter.md)
states how to write a storage adapter of your own.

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

## The Google Drive adapter

`GoogleDriveAdapter` from `@zelkovajs/adapter-gdrive` keeps files in Google Drive. It
uses one of two locations:

- a shared drive. The adapter signs in as a Google Cloud service account.
- the My Drive of a person. The adapter signs in as that person, with OAuth.

Only Google Workspace has shared drives. If your organization uses Google Workspace,
use a shared drive. The drive then belongs to the organization, not to a person. If
you have a personal Google account, use My Drive.

Install the package first:

```sh
npm install @zelkovajs/adapter-gdrive @zelkovajs/adapter-kit
```

| Config | What it does |
| --- | --- |
| `sharedDrive` | The name or the ID of the shared drive. The account must be a member of it |
| `myDrive` | Set `true` to keep the files in My Drive. Set exactly one of `sharedDrive` and `myDrive` |
| `rootFolder` | Optional. The folder that holds the files, for example `zelkova/reports`. The path starts at the top of the shared drive or at the root of My Drive. The default is that top |
| `credentials` | The name of the stored secret `connection.<credentials>`. The secret holds the JSON key of a service account, or the `authorized_user` JSON of a person |

The secret has one of two kinds of JSON. The adapter reads the `type` of the JSON.

| `type` | Use | How to get it |
| --- | --- | --- |
| `service_account` | A shared drive | [Make the service account](#make-the-service-account) |
| `authorized_user` | My Drive, or a shared drive | [Get the OAuth credential](#get-the-oauth-credential) |

A service account has no storage in My Drive. So with `myDrive`, the adapter refuses
a service account key.

This application module puts the shared drive "Reports" in its adapters as `drive`:

<<< ../../../packages/adapter-gdrive/test/adapter.test.ts#gdrive-adapter

This application module puts a folder in My Drive in its adapters as `drive`:

<<< ../../../packages/adapter-gdrive/test/adapter.test.ts#gdrive-my-drive

### Make the service account

Do these steps once for each shared drive.

1. In the Google Cloud console, select a project or create one.
2. Enable the Google Drive API for the project.
3. Open "IAM & Admin", then "Service accounts". Create a service account. Give it no
   project role.
4. Open the service account, then "Keys". Add a key of the type JSON. The browser
   downloads the key file.
5. In Google Drive, open the shared drive, then "Manage members".
6. Add the email address of the service account, `client_email` in the key file.
   Give it the role "Content manager".
7. Store the content of the key file as the secret of the connection, for example
   `connection.gdrive`. [Secrets and connections](./secrets-and-connections.md)
   states how.
8. Delete the key file from your computer.

If your organization forbids keys for service accounts, an administrator must allow
them for this project. The adapter cannot sign in without a key.

### Get the OAuth credential

Do these steps once for each person. First, make the OAuth client in the Google Cloud
console:

1. In the Google Cloud console, select a project or create one.
2. Enable the Google Drive API for the project.
3. Open "Google Auth Platform", then "Branding". Set the app name and the email
   addresses.
4. Open "Audience". Select the user type "External".
5. Open "Data Access". Add the scope `https://www.googleapis.com/auth/drive.file`.
6. Open "Clients". Create a client of the type "Desktop app".
7. Download the JSON file of the client, for example `client-secret.json`.
8. Open "Audience" again, and select "Publish app". The state changes to "In
   production".

If the app stays in the state "Testing", Google expires the refresh token after 7
days. The adapter then fails with `credential_rejected`. An app for personal use with
the scope `drive.file` needs no verification by Google. At the login, Google
shows a warning that it did not verify the app. Select "Advanced", and then go to the
app.

Then run the login command. If the browser runs on a different computer, read
[Log in on a remote computer](#log-in-on-a-remote-computer) below.


```sh
npx @zelkovajs/adapter-gdrive login --client client-secret.json > gdrive-secret.json
```

The command prints a URL. Open the URL in a browser, sign in, and allow the access.
The browser then returns to the command on `127.0.0.1`. The command writes the
`authorized_user` JSON to its standard output. The JSON holds the client ID, the
client secret and the refresh token.

1. Store the content of `gdrive-secret.json` as the secret of the connection, for
   example `connection.gdrive`. [Secrets and connections](./secrets-and-connections.md)
   states how.
2. Delete `gdrive-secret.json` and `client-secret.json` from your computer.

The login asks for the scope `drive.file`. With this scope, the adapter sees only
the files and the folders that it created. It does not see a file that a person made
in Drive. A `get` of such a file returns `null`, and a `list` does not show it. So
the adapter creates each folder of `rootFolder` itself. If a person made a folder
with the same name, the adapter does not see it, and makes its own folder.

If the person removes the access of the app in the Google account, Google rejects the
refresh token. Run the login command again, and store the new JSON.

#### Log in on a remote computer

The command waits for the browser on `127.0.0.1` of its own computer. If you connect
to the computer remotely, the browser runs on a different computer. Then the browser
cannot reach the command. Use one of these two ways.

- Add `--manual`. The command then starts no server on `127.0.0.1`.
- Forward the port of the command with an SSH tunnel. The command prints the port and
  the `ssh -L` command when it waits.

```sh
npx @zelkovajs/adapter-gdrive login --client client-secret.json --manual > gdrive-secret.json
```

With `--manual`, do these steps:

1. Open the URL that the command prints. Sign in, and allow the access.
2. Google sends the browser to `http://127.0.0.1:<port>`. No server listens there, so
   the browser shows an error page. This is correct.
3. Copy the full address from the address bar of the browser.
4. Paste the address into the command, and press Enter.

The command reads the code from the address, and writes the `authorized_user` JSON to
its standard output. The redirect address stays on `127.0.0.1`, because a client of
the type "Desktop app" allows only a loopback address. The command refuses an address
from a different login, an address with an error and an address with no code. Each
login has a new address, so paste the address of the current login. Then store the
JSON with the steps above.

### Rules of the adapter

- A path names folders and a file below `rootFolder`. `put` creates each folder that
  does not exist.
- Drive allows two files with one name in a folder. Then `get`, `put` and `delete`
  fail with `conflict`. The adapter does not choose one of the files. Rename or
  remove the extra file in Drive.
- A `put` on a path that has one file replaces the content of that file. It makes
  no second file.
- Google Docs, Sheets and Slides have no bytes of their own. `get` exports each one
  as PDF, and reports the content type `application/pdf`. A `list` shows each one
  with the size 0. `put` cannot write one, and fails with `invalid_input`.
- A `list` does not show other Google files, such as a form. A `get` of one fails
  with `invalid_input`.
- `delete` moves the file to the trash of the shared drive or of My Drive. Drive
  deletes it from the trash after 30 days.
- If Google rejects the credential, the call fails with `source_unavailable` and the
  reason `credential_rejected`. A revoked or expired refresh token is one such case.
  A throttle of Drive is `rate_limited`.
- If the storage of the account is full, the call fails with `source_unavailable` and
  the reason `storage_quota_exceeded`. Free some space in Drive, or get more storage.
- If two instances put one new path at the same moment, Drive can get two files.
  One instance does not make two files.

## Related pages

- [Secrets and connections](./secrets-and-connections.md) explains the adapters of
  an application and their stored secrets.
- [Write an adapter](../guides/write-an-adapter.md) states how to write a storage
  adapter of your own.
- [Testing](../guides/testing.md) explains the testing module.
