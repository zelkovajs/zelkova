---
title: Console
sources:
  - packages/core/console/src/
  - packages/core/test/console/
  - packages/core/src/console.ts  # the directory of the built-in console
  - packages/core/src/application.ts  # the choice of the console directory
  - examples/custom-console/  # the example of a custom console, and its browser test
---

# Console

```mermaid
flowchart TB
    person["Person in a browser"]
    subgraph console["Console: static files in the browser"]
        router["Page router"]
        pages["Pages: sign-in, invitation, enrollment, consent, link, Home, Inbox, Workflows, Runs, Run detail, Connections, My account, People, Roles, Schedules, Chat services, Adapters, Secrets, Data contexts, Models, Logs, Administrators"]
        cache["Query cache in memory"]
        client["API client"]
    end
    subgraph server["Web server"]
        v1["/v1 API"]
        auth["/auth sign-in and OAuth paths"]
        files["Console files"]
    end

    person --> router
    router --> pages
    pages --> cache
    cache --> client
    client -->|"session cookie"| v1
    client -->|"sign-in, invitation, consent, sign-out"| auth
    files -.->|"index.html and the bundle"| person
```

## Abstract

The console is the web client of Zelkova. A person signs in, starts a [workflow](../../terms/workflow/README.md) from a form, and follows the [run](../../terms/run/README.md) to its result. The console holds no data and makes no decisions. It calls only the public API and the sign-in paths.

## Introduction

The first milestone needs one person to start a workflow and read its result without a script. The console gives that path in a browser. It is a single-page app that the web server serves as static files.

The console can do nothing that a script with the same session cannot do. The API checks each [permission](../../terms/permission/README.md). The console only hides what the person cannot use.

This paper describes the pages of the first milestone and the consent page for an MCP client. It also describes the inbox, the answer form, the cancel action and the [steps](../../terms/step/README.md) of a run. Then it describes the link page, My account and the logs of a run. It also describes People, [Roles](../../terms/role/README.md), Schedules, Chat services, Adapters, Secrets, [Data contexts](../../terms/data-context/README.md), Models, Logs and Administrators. The other administration pages arrive in later milestones.

## Related Work

- [Zelkova](../../README.md) — the parent paper: the whole core.
- [Web server](../web-server/README.md) — serves the console files with the security headers, and serves the API that the console calls.
- [Identity](../identity/README.md) — serves the sign-in, invitation and sign-out paths, keeps the session, and owns the [account](../../terms/account/README.md) administration of the People page.
- [Workflow runs](../workflow-runs/README.md) — gives the workflows that a person may start, the run views and the long poll.
- [Scheduler](../scheduler/README.md) — owns the schedules and the firings of the Schedules page.
- [Logger](../logger/README.md) — gives the log entries of the Logs page and of the run page, and decides who sees their data.
- [Browser connections](../browser-connections/README.md) — owns the connections, the sessions and the session file keys of the Connections page, and the rule of each [re-login wait](../../terms/wait/README.md).

## Description

### Pages

| Route | Page | Calls |
| --- | --- | --- |
| `/sign-in` | email and password, then a TOTP code or a backup code if the account has two-factor sign-in; or a passkey. With a signed OAuth query, it continues the authorization | `POST /auth/sign-in/email`, `POST /auth/two-factor/verify-totp`, `POST /auth/two-factor/verify-backup-code`, `GET /auth/passkey/generate-authenticate-options`, `POST /auth/passkey/verify-authentication` |
| `/consent` | approve an MCP client and choose its permissions | `GET /auth/oauth2/public-client`, `GET /v1/me`, `POST /auth/oauth2/consent` |
| `/invite/<token>` | accept an invitation, choose a password or register a passkey | `GET` and `POST /auth/invite/<token>`, `GET /auth/passkey/generate-register-options?context=invite:<token>`, `POST /auth/passkey/verify-registration` |
| `/enroll` | an owner or an administrator with no second factor adds a passkey or TOTP. The last request starts the session, and with a signed OAuth query it continues the authorization | `GET /auth/passkey/generate-register-options?context=enroll`, `POST /auth/passkey/verify-registration`, `POST /auth/enroll/totp`, `POST /auth/enroll/totp/verify` |
| `/` | the Apps page: the console, then each link of `console.links`. With no link, `/` redirects to `/home` | `GET /v1/me` |
| `/home` | Home: the count of the runs that wait for the person, the workflows and the recent runs | `GET /v1/runs?waiting=mine`, `GET /v1/workflows`, `GET /v1/runs` |
| `/inbox` | the runs that wait for an answer from the person, and the `expired` [browser connections](../../terms/browser-connection/README.md) that the person must log in to | `GET /v1/runs?waiting=mine`, `GET /v1/browser-connections`, `GET /v1/admin/accounts?status=suspended` |
| `/workflows` | each workflow with its description and version | `GET /v1/workflows` |
| `/workflows/<name>` | a form from the input schema, and the diagram of the workflow | `GET /v1/workflows`, `POST /v1/workflows/<name>/runs` |
| `/runs` | the runs of the person, page by page. For `zelkova:runs-all`, the field "Show" also gives "All runs" and each account, with the columns Account and Trigger (#708) | `GET /v1/runs`, `GET /v1/runs?all=true`, `GET /v1/runs?account=<id>`, `GET /v1/admin/accounts` |
| `/runs/<id>` | status, times, cancel reason, restricted models, the process with its sections, steps, result or error, the open wait with its answer form, the Cancel button, and the logs of the run | `GET /v1/runs/<id>?wait=30&status=<status>`, `GET /v1/runs/<id>/steps`, `GET /v1/runs/<id>/sections`, `POST /v1/runs/<id>/answer`, `POST /v1/runs/<id>/cancel`, `GET /v1/runs/<id>/logs` |
| `/connections` | Connections: the browser connections that the person owns, or each one for `zelkova:adapters` | `GET /v1/browser-connections` |
| `/connections/<name>` | one browser connection: the two ways to log in, Log in here and Log in on your computer, then Upload a session file and Log out, and for `zelkova:adapters` the owner and the check setting | `GET` and `PATCH /v1/browser-connections/<name>`, `DELETE .../session`, `POST .../session-file-keys`, `PUT .../session-file`, `GET /v1/admin/accounts?kind=person` |
| `/connections/<name>/login` | the login view: the screen of the site on the worker, with Cancel | the WebSocket `GET /v1/browser-connections/<name>/login-view` |
| `/link/<token>` | link a chat account: name the chat account, confirm, and show the six-digit code | `GET /v1/me/link-challenges/<token>`, `POST /v1/me/link-challenges/<token>/confirm` |
| `/account` | My account: the profile, the permissions by namespace, the passkeys, two-factor sign-in, the linked chat accounts with Remove and Connect, and the client grants with Revoke | `GET /v1/me`, `GET /v1/me/links`, `POST /v1/me/links`, `DELETE /v1/me/links/<id>`, `GET /v1/me/grants`, `DELETE /v1/me/grants/<id>` |
| `/account/link-callback` | the end of a link from My account: the sign-in of the chat service returns here | `POST /v1/me/links/callback` |
| `/admin/people` | the people and the service accounts, the invitation, the client credentials, role assignment, suspension, the chat accounts of a person and the list of the blocks of the link by email | `/v1/admin/accounts`, `/v1/admin/service-accounts`, `/v1/admin/accounts/<id>/credentials`, `/v1/admin/credentials/<id>`, `GET /v1/admin/roles`, `/v1/admin/accounts/<id>/links`, `/v1/admin/links/<id>`, `/v1/admin/link-blocks` |
| `/admin/roles` | Roles: each role of the roles file with its permissions and the accounts that hold it. Read only | `GET /v1/admin/roles` |
| `/admin/schedules/new` | the form that creates a schedule | `POST /v1/admin/schedules`, `GET /v1/admin/schedules`, `GET /v1/admin/schedules/workflows`, `GET /v1/admin/accounts` |
| `/admin/schedules` | the schedules with change, pause, resume, Fire now and delete, and the latest firings of one schedule | `/v1/admin/schedules`, `/v1/admin/schedules/<id>/fire`, `/v1/admin/schedules/<id>/firings`, `GET /v1/admin/schedules/workflows`, `GET /v1/workflows`, `GET /v1/admin/accounts` |
| `/admin/chat-services` | Chat services: the [chat service adapter](../../terms/adapter/chat-service-adapter/README.md) registrations with add, rotate and revoke | `/v1/admin/adapters` |
| `/admin/adapters` | Adapters: the data and storage connections, a link from each [browser adapter](../../terms/adapter/database-adapter/browser-adapter/README.md) to its connection, and a link to the Models page | `GET /v1/admin/connections`, `GET /v1/browser-connections` |
| `/admin/secrets` | Secrets: the [secret store](../../terms/adapter/secret-store/README.md) and the [master key](../../terms/master-key/README.md) provider, and each secret with its reference, users and last read. Set, change, delete and reload. Never a value | `/v1/admin/secrets`, `/v1/admin/system` |
| `/admin/contexts` | Data contexts: each context with its model restriction, adapters and [operations](../../terms/operation/README.md), and each [tool](../../terms/tool/README.md). Read only | `GET /v1/admin/contexts` |
| `/admin/models` | Models: each model with Allow or Disallow, the budgets with set and remove, and the usage of a month | `/v1/admin/models`, `/v1/admin/budgets`, `GET /v1/admin/usage` |
| `/admin/logs` | the log entries, newest first, with filters | `GET /v1/admin/logs` |
| `/admin/system` | System: the master key provider, the last migration, the run counts and each [instance](../../terms/instance/README.md) with its state and logger health. Read only | `GET /v1/admin/system` |
| `/owner/admins` | Administrators: each person with the system role and the second factor, and the change of the role after a confirmation | `GET /v1/admin/accounts?kind=person`, `PUT /v1/admin/accounts/<id>/system-role` |

Each page after sign-in first reads `GET /v1/me`. Each string on a page comes from one message catalog in English.

### The header and the sidebar

`pages/layout.tsx` is the frame of each page after sign-in. The header starts with the zelkova leaf mark and the name of the console. Both link to `/`. It also shows the display name and the email of the signed-in account, the link My account, and Sign out. The sidebar holds the navigation in two groups.

```
 [=] Zelkova                         Alice  My account  [Sign out]
+----------------+-----------------------------------------------+
| Apps           |   only when `console.links` has a link        |
| Home           |                                               |
| Inbox          |   the page                                    |
| Workflows      |                                               |
| [Runs]         |   [Runs]: the open page, aria-current="page"  |
| Connections    |   only for a person who sees a connection     |
| Administration |   [=]: shows only on a narrow screen          |
|   People       |                                               |
|   Roles        |                                               |
|   Schedules    |                                               |
|   Chat services|                                               |
|   Adapters     |                                               |
|   Data contexts|                                               |
|   Models       |                                               |
|   Logs         |                                               |
|   System       |                                               |
|   Administrators|                                              |
+----------------+-----------------------------------------------+
```

- `MAIN_PAGES` lists the main group: Home, Inbox, Workflows and Runs. Each person has them.
- `APPS_PAGE` opens `/` and comes first in the main group when `console.links` of `GET /v1/me` has a link. Without a link, `/` redirects to `/home`, so the item does not show. The router marks the item only on `/`. Its fuzzy match needs a second `/` after the first, and no console path starts with `//`.
- `CONNECTIONS_PAGE` joins the main group when `GET /v1/browser-connections` lists a connection. An owner of a browser connection can be a member, so the page is not in the admin group. The list holds the connections of the owner, or each connection for `zelkova:adapters`. An application with no browser module answers `404`, and the item does not show. The layout reads the list once and does not poll it.
- `ADMIN_PAGES` lists the admin group with the permission of each page. The group shows only the pages whose permission is in `GET /v1/me`. The permission `null` marks a page of any administrator: Data contexts and System show to each person with a `zelkova:` permission. Without one, the group does not show. A new admin page adds one entry to `ADMIN_PAGES` and no layout change.
- The sidebar is one `nav` with the name "Main". The admin group is a `role="group"` with the name "Administration".
- The router puts `aria-current="page"` and `data-status="active"` on the link of the open page. The sidebar marks that link with a background.
- Below the `md` width (48rem), the sidebar hides. Below the `sm` width (40rem), the email hides. The menu button "Open the menu" in the header opens the same navigation in the shared `Dialog`. Escape, the close button or a link closes it. When the window becomes wide, the menu closes, because a modal dialog makes the page inert.
- On a narrow screen, the name of the console gives its room first and truncates, so that the account area stays.
- The browser test "sidebar" checks the header of an owner at 1920 px and at 375 px: no overflow, no overlap, and each item shows. It also opens the menu with the keyboard.

### The Logs page

The sidebar shows Logs only when the permissions of `GET /v1/me` hold `zelkova:logs`. A member who opens `/admin/logs` gets a `403`, and the page names `zelkova:logs`. The page has a filter form: kind, account ID, run ID, workflow name, a start time and an end time. Each entry is one table row. If a fallback model answered a model call, the Name column also names that model. A "Show" button opens the request ID, the duration, the usage, `meta` and the data as text. The list refreshes every 15 seconds, and "Show more" reads the next page.

The run page shows the log entries of its run in the same table, without the Run column. It reads them from `GET /v1/runs/<id>/logs`, newest first, and "Show more" reads the next page. The starter and an administrator with `zelkova:runs-all` see them. Each other person gets a `404` from `GET /v1/runs/<id>/logs`. A person who may only answer the wait can open the run page, so the page uses that `404` as for the steps: it shows no Logs section and no error message, and it stops the refresh. Each other error still shows its message.

The console takes the log view, the log kinds and `zelkova:logs` from the core contracts. It keeps no copy of them.

### The People page

The sidebar shows People only when the permissions of `GET /v1/me` hold `zelkova:accounts`. People comes first in the admin group. A member who opens `/admin/people` gets a `403`, and the page names `zelkova:accounts`. The page reads `GET /v1/admin/roles` only after the accounts, so the member sees one message.

```
 People
 +-- Show: [People v]
 +-- Invite a person: Email  Name  System role  [Invite]
 +-- Accounts
     Name / email | Status | System role | Second factor | Application roles         | Chat accounts           | Actions
     Carol        | Invited| member      | None          | payroll [x]  retired (unknown) [x]                    |
                  |        |             |               | [Choose a role v] [Assign] | carol.slack [Remove]    | [...] New invitation, Suspend
 +-- Chat accounts blocked from the link by email
     Chat account          | Account of the removed link | Blocked by | Blocked at | Actions
     carol.slack           | Carol                       | Alice      | ...        | [Remove the block]
     provider slack, ...   | carol@example.com           | alice@...  |            |
```

- A filter "Show" chooses the person accounts or the service accounts. The list reads `GET /v1/admin/accounts?kind=<kind>`, page by page.
- The column "Second factor" (#580) shows `factors` of each person, with the same text and the same red badge as the Administrators page. Both pages use `FactorsCell`. The list of service accounts shows no such column.
- Each person row reads `GET /v1/admin/accounts/<id>/links`. "Remove" opens a confirmation that names the chat account and the person. The confirmation sends `DELETE /v1/admin/links/<id>`. Then the new block shows in the list of blocks.
- The list of blocks reads `GET /v1/admin/link-blocks`, page by page, the newest first. A block from before issue #510 shows "Not known" for the account of the link. "Remove the block" opens a confirmation that names the chat account. The confirmation sends `DELETE /v1/admin/link-blocks` with the provider, the tenant and the external ID of the row. The list shows only for person accounts.

```
 People
 +-- Show: [Service accounts v]
 +-- Create a service account: Service name  Name  [Create]
 |   Application roles: [ ] payroll  [x] reporter
 +-- Accounts
     Name / service name | Status | Application roles | Credentials                         | Actions
     Nightly CI          | Active | reporter [x]      | <client ID>                         | [Suspend]
     nightly-ci          |        |                   | Created ... Last used: never. [Revoke]
                         |        |                   | [Issue a credential]               |
```

- For a service account, the page offers no invitation, no system role and no second factor. Roles, suspension and reactivation work as for a person.
- Each service account row reads `GET /v1/admin/accounts/<id>/credentials`: the active credentials with the client ID, the creation time and the time of the last use. No item holds a secret.
- "Issue a credential" sends `POST /v1/admin/accounts/<id>/credentials`. A dialog shows the client ID and the secret once, each with a copy button, and a warning. A close resets the mutation, so the page keeps no secret. A third active credential gets `409 conflict`, and the page shows the message of the error: "Revoke one first."
- "Revoke" opens a confirmation that names the client ID and the service account. The confirmation sends `DELETE /v1/admin/credentials/<id>`.
- An invitation and a new invitation return a URL. A dialog shows the URL once, with a copy button and a warning. The page keeps the URL only in the state of the dialog. The mutation keeps no result in the query cache. When the dialog closes, the URL is not on the page.
- A new invitation is also the password reset of version 0.
- The role list comes from `GET /v1/admin/roles`. A role that the roles file no longer defines shows as unknown, from `unknownRoles`. Each role has a remove button.
- A suspension opens a confirmation dialog that names the account and asks for the reason. A suspended account has a Reactivate button.
- A failed action shows the message of the error above the page, for example the missing permission of a `403`.

The console imports the account and role types from the core contracts with `import type`. A type-only import adds no code to the bundle. The permission `zelkova:accounts` and the system roles also come from the core contracts.

### The Schedules page

The sidebar shows Schedules only when the permissions of `GET /v1/me` hold `zelkova:schedules`. Schedules comes after People and before Chat services. A member who opens `/admin/schedules` gets a `403`, and the page names `zelkova:schedules`. Each of the two pages reads its other lists only after the schedules, so the member sees one message.

The button "New schedule" opens `/admin/schedules/new`, which holds the create form. After a save or Cancel, the console opens the Schedules page. A save that ends after the person left the form does not change the page. The Schedules page shows the form only during a change of a schedule.

```
 Create a schedule                (/admin/schedules/new)
 +-- <the schedule form>

 Schedules                        [New schedule]
 +-- Change <name>                (only after Edit: the schedule form)
 |   Name  Workflow [datalist]  Timetable [Repeat (cron) | Once]
 |   Cron expression  Time zone   or   Time (browser zone)
 |   Run as [Service accounts | People]  Missed firings  If the previous run ...  [x] Enabled
 |   <input form from the schema, or Input (JSON)>   [Create] or [Save], [Cancel]
 |   <error next to the form, with [Reload the schedule] for a 409>
 +-- All schedules
 |   Name | Workflow | Timetable          | Runs as | Next due time        | Status  | Actions
 |   ...  | report   | 0 2 * * * in Asia/Seoul | Nightly | Dec 6, 2:00 AM (Asia/Seoul) | Enabled | [...] Edit, Pause, Fire now, Firings, Delete
 +-- Firings of <name>
     Due time | Outcome | Run    | Error code
```

- The workflow field is a text input with a list of the workflows that `GET /v1/admin/schedules/workflows` gives. That route lists each workflow, also a workflow that the administrator may not start. For a workflow in the list, the input is a form from its schema, as on the workflow page. For a name that no workflow has, the input is JSON text, and the server refuses the save.
- A workflow name in the list links to `/workflows/<name>` only if `GET /v1/workflows` lists that workflow for the person. The workflow page does not open for a different name, so that name is plain text. If the read fails, each name is plain text.
- The select of `runAs` reads each page of `GET /v1/admin/accounts`, the service accounts first, in two groups. If that read fails, a text input takes the account ID.
- The page puts the schedule fields outside the input form. The input form of react-jsonschema-form holds the submit button, because a form cannot hold a different form.
- A save of a change sends `PATCH` with only the changed fields. `changesOf` in `console/src/app/schedules.ts` finds them. A `PATCH` that names `workflow`, `input` or `runAs` fails while a firing has no run. A change of `when` computes the next due time again. The input compares without the order of the keys.
- A `permission_denied` of `runAs` shows next to the form. It names the account and the missing permissions, not the permissions of the administrator.
- A `409 conflict` with the reason `changed` or `firing_pending` shows the message and the button "Reload the schedule". The button reads `GET /v1/admin/schedules/<id>` and puts its values in the form. For a pause or a resume, the button reads the list again.
- Pause and Resume send `PATCH` with `enabled`. Delete opens a confirmation that names the schedule.
- "Fire now" sends `POST /v1/admin/schedules/<id>/fire`. The page shows the link of the run, or the error code of a failed firing. Then it opens the firings of the schedule.
- The next due time of a cron schedule shows in the time zone of the schedule, with the zone name. A one-off time shows in the time zone of the browser.
- A schedule that a suspension paused shows the text of `pausedReason` under its status.
- A schedule with `lost: ['input']` shows a note under its name, and the form shows the same note (#683). The form starts with an empty input, and each save of a change sends the input.

The console imports `Schedule`, `ScheduleInput`, `Firing` and the list types from `contracts/schedules.ts` with `import type`. `zelkova:schedules` moved to `contracts/values.ts`, and the scheduler exports it again.

### The Chat services page and the Adapters page

The sidebar shows Chat services and Adapters only when the permissions of `GET /v1/me` hold `zelkova:adapters`. They come after Schedules and before Logs. A member who opens `/admin/chat-services` or `/admin/adapters` gets a `403`, and the page names `zelkova:adapters`. Each page reads one list, so the member sees one message.

```
 Chat services (/admin/chat-services, pages/chat-services.tsx)
 +-- Add a chat service: Name  Provider  Tenant  [Add]
 |   [ ] Link by verified email automatically
 +-- Chat services
     Name       | Provider | Tenant  | Link by email | Status  | Last used | Actions
     slack-main | slack    | T-main  | Yes           | Active  | Never     | [...] Rotate, Revoke
 +-- Adapters in the instance process (only with an entry in chat.adapters)
     Chat service | Package                  | State                           | Last error
     slack-main   | @zelkovajs/adapter-slack | Running on a different instance | —

 Adapters (/admin/adapters, pages/adapters.tsx)
 +-- Data and storage connections
 |   Adapter | Kind     | Secret           | Status      | Last error
 |   crm-db  | postgres | connection.crm-db | Available  | None
 |   files   | gdrive   | connection.files | Unavailable | not_found 10:02
 +-- Models
     The Models page shows each model with its state. Open the Models page
```

- A registration and a rotation return a credential. A dialog shows the credential once, with a copy button and a warning. The page keeps the credential only in the state of the dialog. The mutation keeps no result in the query cache. When the dialog closes, the credential is not on the page.
- A revoke opens a confirmation dialog that names the registration and its provider. A revoked registration has no action.
- The connections of the Adapters page come from access management, through `GET /v1/admin/connections`. The section only shows the state. The Secrets page changes a connection credential.
- The Models section of the Adapters page shows no models table. With `zelkova:models` in `GET /v1/me`, it links to `/admin/models`. Without that permission, it names `zelkova:models` and shows no link. The route still returns `models`, and the page does not read them.
- A failed action on the Chat services page shows the message of the error above the page.
- The section **Adapters in the instance process** reads `inProcess` of the same list (#845). The instance that answers gives the state, so a different instance can show a different state. The [chat session manager](../chat-session-manager/README.md#adapters-in-the-instance-process) states each state.
- A failed refresh on either page keeps the last list and shows the error above it, as on the Models page. On the Chat services page, the form keeps its values.

The console imports the registration and connection types and `zelkova:adapters` from the core contracts.

### The Secrets page

The sidebar shows Secrets only when the permissions of `GET /v1/me` hold `zelkova:secrets`. It comes after Adapters. The form depends on the ID of the secret store in `store.id` of the list:

- With a store outside Zelkova, such as `fake`, `env` or `1password`, Zelkova keeps only the reference of each secret. The form has a Reference field, and the page never sends, receives or shows a value.
- With the `database` store, the form has a Value field of type password, and no Reference field. The page sends each value once, and never receives or shows a value. For a value such as a PEM key, the check box "The value has more than one line" gives a text area.

```
 Secrets (/admin/secrets, pages/secrets.tsx)
 +-- Secret store: ID fake   Status OK   Master key provider env   [Reload]
 +-- Set a secret: Name  Reference  [Save]
 +-- Secrets
     Name              | Reference                | Used by        | Last change    | Last read on this instance        | Actions
     connection.crm-db | vault/connection.crm-db  | adapter:crm-db | acc_... 10:01  | OK 10:01                          | [...] Change, Delete
     model.extra       | vault/model.extra        | Not used       | acc_... 10:02  | not_found 10:03 The old value ... | [...] Change, Delete
```

- "Save" sends `PUT /v1/admin/secrets/<name>` with `{ ref }`. "Change" puts the name and the reference of a row in the form.
- With the `database` store, "Save" sends `{ value }`. Only the password field holds the value. React state and the mutation variables hold no value. The page reads the field when it sends the request, and clears the field after each response. The text area of a value with more than one line follows the same rule. It has `spellcheck=false` and `autocomplete=off`, and its help text states that it shows the value while the administrator types it. The page sends each line break as the text area holds it. "Change" puts the name in the form, and moves the focus to the empty Value field. The delete text says that Zelkova deletes the value too.
- "Reload" sends `POST /v1/admin/secrets/reload`, and the page names each secret whose value changed on this instance.
- A failed read shows its code. The cell says "The old value stays in use" if `hasValue` is true, and "This instance has no value" if not.
- A delete opens a confirmation that names the secret. The store refuses a secret in use with `409 conflict`, and the page names each user from `details.usedBy`.
- The section Secret store also shows the master key provider. The page reads it once from `GET /v1/admin/system`, which gives only the ID of the provider, such as `env`. It never holds a key or a key reference.

The console imports `SecretList`, `SecretReload`, `SecretView` and `SystemInfo` from `contracts/views.ts`, and `zelkova:secrets` from `contracts/values.ts`. The server types its secret routes with the same types.

### The Models page

The sidebar shows Models only when the permissions of `GET /v1/me` hold `zelkova:models`. It comes after Adapters and before Logs. The page reads `GET /v1/admin/models` first. If that read fails, the page shows only its message. So a member sees one `403` message that names `zelkova:models`.

```
 Models (/admin/models, pages/models.tsx)
 +-- Models
 |   ! Runs cannot use some models: default, fast        (only when a model is not allowed)
 |   Model   | Kind      | Price per million tokens  | Adapter       | Allowed     | Actions
 |   default | anthropic | Input $3.00, output $15.00 | Connected     | Not allowed | [Allow]
 |   fast    | openai    | No price                  | Not connected | Not allowed | [Allow]
 +-- Budgets
 |   Scope                | Target       | Limit  | Changed by | Changed | Actions
 |   Account, each month  | * (default)  | $10.00 | acc_...    | 10:02   | [Remove]
 |   Set a budget: Scope [v]  Target [*]  Limit in USD [ ]  [Set the budget]
 +-- Usage
     Month (UTC) [2026-12]  Group by [Account v]
     Account | Cost  | Input tokens | Output tokens | Cached input tokens | Calls | Failed calls
```

- Allow and Disallow send `PUT /v1/admin/models/<name>` with `{ "allowed" }`. The page then reads the models again.
- A new instance allows no model. The section then shows a destructive alert at its top. The alert names each model that an administrator did not allow. It states that each run that uses one of them fails with `model_not_allowed`. The `Not allowed` badge also uses the destructive style. The adapter column says `Connected`, not `Available`, so that it does not read as "runs can use the model".
- The budget form sends `PUT /v1/admin/budgets/<scope>/<target>` with `{ "limitUsd" }`. The target `*` goes as it is. A `404` shows that no account or workflow has the target. Remove sends `DELETE` with no confirmation, because the form can set the budget again.
- The usage reads `GET /v1/admin/usage?groupBy=<group>&month=<month>`. The month starts at the current month in UTC. A row with the key `null` is chat, with no workflow.
- `formatUsd` in `format.ts` shows an amount with two to six decimals. The store keeps a cost with six decimals.
- The Models page is the only list of the models in the console. The Models section of the Adapters page only links to it.

`zelkova:models`, the budget scopes, the highest limit and the usage groups moved to `contracts/values.ts`, so the console imports them. The LLM provider exports them again.

### The Roles page and the Data contexts page

The sidebar shows Roles only when the permissions of `GET /v1/me` hold `zelkova:roles`. It comes after People. It shows Data contexts to each person with a `zelkova:` permission, after Adapters. Each page reads one route and only shows its answer. A failed refresh keeps the last answer and shows the error above it, as on the Models page.

```
 Roles (/admin/roles, pages/roles.tsx)
   Role                   | Permissions | Accounts
   reporter               | reports:run | Alice  alice@example.com
   (description, if any)  |             | Bob    bob@example.com  [Invited]

 Data contexts (/admin/contexts, pages/contexts.tsx)
 +-- Data contexts
 |   crm      Models: Restricted to [default]   Adapters: crm-db
 |     Operation       | Permissions | Effect | If a source fails
 |     customerByEmail | crm:read    | Read   | Fail
 +-- Tools
     Tool            | Description | Effect | Permissions | Safe to repeat
     lookup_customer | Find a ...  | Read   | crm:read    | Yes
```

- The Roles page uses the query key of the People page, `admin-roles`. So a role change on People also refreshes Roles. A member gets a `403` that names `zelkova:roles`. The route also needs `zelkova:accounts` for the holders of each role.
- `GET /v1/admin/contexts` returns `tools.describe()` as it is. `describe()` sorts the contexts and the tools by name. The route needs a session and at least one `zelkova:` permission. Else access management writes an `access.denied` entry and answers `permission_denied` with no `missing`. The page then shows "You do not have the permission for this action."
- The OpenAPI description lists the route only for an administrator: `RouteDoc.administrator`.
- `ToolsDescription` and `zelkova:roles` moved to the core contracts, so the console imports them. The tools module and identity export them again.

### The System page

The sidebar shows System to each person with a `zelkova:` permission, after Logs. The page reads `GET /v1/admin/system` every 15 seconds and only shows its answer.

```
 System (/admin/system, pages/system.tsx)
 +-- System store: Master key provider env   Last migration 202612..._x  (time)
 +-- Runs: [Queued] 2  [Running] 0  ...  Oldest queued run 12 s
 +-- Instances
     Instance | Host | Version | Started | Last heartbeat | State  | Runs | Logger
     i-1      | h-a  | 1.2.0   | ...     | ...            | [Live] | 2    | [Degraded] 3 buffered, 7 dropped in 5 min
```

- The route reads `store.info()` and `runs.stats()`. `runs.stats()` needs `zelkova:runs-all`. Without it, the route gives `stats: null` and writes no `access.denied` entry. The page then shows only the section System store and a note that names the permission.
- `runs.stats()` lives in `runtime/stats.ts`. It counts the runs by status and reads each row of `instances`. An instance with a `stopped_at` has the state `stopped`. An instance has the state `lost` when its `last_seen_at` is older than `runtime.instanceTimeout`. The check uses the time of the database, as the sweeper does.
- The `logger` column holds the logger `health()` of the last heartbeat. `LoggerHealth` moved to the core contracts, so the console imports it. The logger exports it again.
- The body never holds a key, a key reference or a [data key](../../terms/data-key/README.md).

### The Administrators page

The sidebar shows Administrators only when the permissions of `GET /v1/me` hold `zelkova:admins`. Only an owner holds it. The entry comes last in the admin group. The page changes the system role of a person after a confirmation.

```
 Administrators (/owner/admins, pages/admins.tsx)
   the rule of the last active owner; the end of the sessions after a promotion
   Name                  | Status | System role | Second factor | Change
   Vera vera@example.com | Active | member      | Passkey (1)   | [admin v] [Change]
   Wade wade@example.com | Active | admin       | [None: Must enroll at the next sign-in]
                                                                        |
                                                                        v
   Change the system role of Vera?  member -> admin, each session ends
   [Cancel] [Make Vera admin]  --> PUT /v1/admin/accounts/<id>/system-role
```

- The page reads the person accounts with the query key of the People page. So a change on one page also refreshes the other.
- The column "Second factor" (#542) shows `factors` of each item of `GET /v1/admin/accounts`: "Passkey (2)", "Authenticator app", both, or "None". With `factors.required` and no factor, a red badge states that the person must enroll at the next sign-in. The cell has `data-factors`: `present`, `none` or `missing`. The component `FactorsCell` of `components.tsx` draws the cell. The People page uses the same component (#580).
- If `GET /v1/me` lacks `zelkova:admins`, the page reads no account. It shows the message that names `zelkova:admins`. An administrator holds `zelkova:accounts`, so the list route alone does not stop that person.
- The confirmation names the person and the roles before and after. For `admin` or `owner`, it states that each session of the person ends. For `member`, it states that the sessions stay.
- After a change, the page refreshes the accounts and `GET /v1/me`, so a change of the own role also changes the sidebar.
- The last active owner gets `409 conflict`, and the page shows the message of the error above the list. A failed refresh keeps the last list and shows the error above it.
- `zelkova:admins` moved to the core contracts, so the console imports it. Identity exports it again.
- A console test promotes a member on this page, with `identity.requireMfaForAdmins` on. The owner first adds a passkey on `/enroll`.

### The name of the console

The header starts with the name of the console. The default name is `Zelkova`. The setting `console.title` changes it.

```mermaid
flowchart LR
    setting["console.title"] --> server["Web server writes it into the title of index.html"]
    server --> page["document.title at startup"]
    page --> uses["Page title, header, consent page, My account"]
```

- The console reads the name from the page title once, at startup. So the sign-in page shows the name before `GET /v1/me` answers.
- The consent page and My account put the name in their texts, because the texts name the application that a client gets access to.
- A message that tells what Zelkova did keeps the name `Zelkova`.
- The tests of the message catalog run in Node.js without a document. There the name is `Zelkova`.

### Links of the application on the Apps page

An application can serve its own pages beside the console. The configuration can add a link to each such page. With one or more links, `/` is the Apps page, and the sidebar shows the item Apps before Home. The header and the sidebar show no link of the application.

```
 /  Apps
    +----------------+  +----------------+  +--------------------+
    | km-console     |  | Services       |  | Handbook  [->]     |
    | -> /home       |  | -> /services/  |  | -> https://...     |
    +----------------+  +----------------+  +--------------------+
      the console         links of the application, in their order
```

- The first entry has the name of the console and opens Home at `/home`.
- An entry with an `https` URL has a mark and a hidden text for a different site.
- With no link, the route of `/` redirects to `/home` before the page shows. So Home has one address.
- The name of the console in the header links to `/`.

- The console reads the links from the answer of `GET /v1/me`, so it needs no request of its own.
- Each link of the application is a plain link, not a console route. So the browser loads its page in full.
- The label of a link comes from the configuration, not from the message catalog.
- The web server checked each link at startup. A link goes to a path on the origin of the console, or to an `https` URL.

### Sign-in and the return path

```mermaid
sequenceDiagram
    participant B as Browser
    participant C as Console
    participant S as Web server
    B->>C: open /runs
    C->>S: GET /v1/me
    S-->>C: 401
    C->>B: go to /sign-in?return=/runs
    B->>C: email and password
    C->>S: POST /auth/sign-in/email
    S-->>C: session cookie
    C->>C: check the return path
    C->>B: go to /runs
```

- A later `401` of `/v1` does the same, from any page.
- The console accepts a return path only if it is a path of a console page. A URL of a different host, a server path or a sign-in page gives `/`. A sign-in without a return path also opens `/`: the Apps page, or Home through the redirect.
- After sign-in, sign-out or an accepted invitation, the console clears its query cache.

### Passkeys and two-factor sign-in (milestone 5)

```mermaid
stateDiagram-v2
    [*] --> Password: open /sign-in
    Password --> Code: 200 with twoFactorRedirect
    Password --> Done: 200 with a session
    Code --> Done: verify-totp or verify-backup-code
    Code --> Password: Start again
    [*] --> Passkey: Use a passkey
    Passkey --> Done: verify-authentication
    Done --> [*]: oauth_query? open url : open return
```

- `pages/sign-in.tsx` sends each request of a path through one function. With a signed OAuth query, that function adds `oauth_query` to each request. So the last request of each path carries it, and the server answers `{ redirect, url }`.
- The page uses `startAuthentication` and `startRegistration` of `@simplewebauthn/browser`. The console bundles the package, so the CSP needs no change.
- A failed passkey ceremony, a wrong code and a wrong password each have their own message. A network error, a `429` or a `5xx` shows the general error message.
- The invitation page offers **Use a passkey**. It asks for options with `context=invite:<token>` and sends `createSession: true`, so the person gets a session at once.
- Issue #485: a password sign-in of an owner or an administrator with no factor gets `enrollment_required`. The sign-in page then opens `/enroll` with the same query. An accepted invitation with `{ enroll: true }` also opens `/enroll`. `pages/enroll.tsx` adds a passkey with `context=enroll` or TOTP with a QR code. An expired enrollment opens `/sign-in` again. A password sign-in of an account with only a passkey shows `passkey_required`.

### The consent page for an MCP client

```mermaid
sequenceDiagram
    participant M as MCP client
    participant B as Browser
    participant C as Console
    participant S as Web server
    M->>B: open /auth/oauth2/authorize
    B->>S: GET /auth/oauth2/authorize
    S-->>B: 302 to /sign-in?<signed query>
    B->>C: email and password
    C->>S: POST /auth/sign-in/email with oauth_query
    S-->>C: redirect true, url /consent?<signed query>
    C->>B: full page load of /consent
    C->>S: GET /auth/oauth2/public-client, GET /v1/me
    B->>C: untick, then Allow or Deny
    C->>S: POST /auth/oauth2/consent
    S-->>C: redirect true, url of the client with code or error
    C->>M: full page load of the redirect URI
```

- The router writes the query of the URL again at its start, and that form joins a repeated `resource` into one value. So `oauth.ts` keeps the query of the first page load. The page sends that exact string as `oauth_query`.
- The sign-in and the consent open each next URL with a full page load. So `/consent` always reads the query that the server sent.
- The checklist groups the permissions of `GET /v1/me` by namespace, each one ticked. It leaves out `zelkova:`, because a grant never carries it. Allow sends the ticked list as `zelkova_permissions`. Deny sends `accept: false`.
- The name and the URLs of the client are text from the client. React shows them as text. The page loads no logo and shows no link of the client.
- The console refuses a next URL with the scheme `javascript:`, `data:`, `vbscript:`, `blob:` or `file:`.
- A changed or expired query fails with `invalid_signature`, and the page tells the person to start the connection again. The API client reads the OAuth error body `{ error, error_description }` as the code and the message.
- The `return` rule of sign-in does not change. A `return` value under a server path, such as `/auth`, `/mcp` or `/.well-known`, gives Home.

### The My account page

```
 /account
   Profile            <-- GET /v1/me: account, system role, application roles
   Permissions        <-- GET /v1/me: access.permissions, grouped by namespace
   Passkeys           <-- GET /auth/passkey/list-user-passkeys
     Add a passkey --> generate-register-options --> startRegistration --> verify-registration
       403 fresh_session_required --> Sign in again --> sign-out --> /sign-in?return=/account
     Remove --> dialog --> POST /auth/passkey/delete-passkey
   Two-factor sign-in <-- GET /auth/get-session: user.twoFactorEnabled
     Turn on (password) --> /auth/two-factor/enable --> QR code (SVG), key, backup codes
       --> code --> /auth/two-factor/verify-totp
     Make new backup codes (password) --> /auth/two-factor/generate-backup-codes
     Turn off (password) --> /auth/two-factor/disable
   Chat accounts      <-- GET /v1/me/links
     Remove --> dialog --> DELETE /v1/me/links/<id> --> read the list again
     Connect Slack for chat --> POST /v1/me/links --> Slack sign-in
       --> /account/link-callback --> POST /v1/me/links/callback --> /account
   Connected clients  <-- GET /v1/me/grants, only the grants with revokedAt null
     Revoke --> dialog --> DELETE /v1/me/grants/<id> --> read the list again
```

- The link My account is in the header next to Sign out, not in the sidebar. Each person has the page.
- `permissionGroups` in `oauth.ts` groups the permissions by namespace. The consent checklist uses the same function, without `zelkova:`. My account shows each namespace, `zelkova:` too.
- The list shows the client name, the metadata URL, the scope (all, or the list), the creation time and the last use. The name and the URL are text from the client. React shows them as text. The page loads no logo and shows no link of the client.
- Revoke opens a dialog that names the client and its metadata URL. The dialog is the shared `Dialog`, not a browser `confirm()`. After a success or an error, the page reads the grants again.
- The API gives each person only their own grants. The grant routes need a session, so an OAuth client cannot read or revoke a grant.
- The list of chat accounts shows the display name, the platform user ID, the provider, how identity verified the link, and the time. The display name comes from the chat platform, and React shows it as text.
- Remove opens a dialog that names the chat account. For a link with `verifiedVia: 'email-policy'`, the dialog also states that Zelkova does not link the chat account by email again.
- The section Chat accounts shows one button for each chat service in `console.linkProviders` of `GET /v1/me`, such as "Connect Discord for chat". Without a chat service, the section shows no button.
- The callback page sends the state and the code one time. After a success, it opens `/account`, which shows the new link. A wrong, used or expired state shows a message and a link back to My account.
- `pages/account-security.tsx` holds the sections Passkeys and Two-factor sign-in. The QR code is an SVG element from the module matrix of `uqr`, because the CSP refuses a `data:` image. The page shows the backup codes one time, and keeps them only in the React state.
- The page has no password change. No milestone builds it yet.

### The link page

```
 chat: bot replies with <publicUrl>/link/<token>
   /link/<token>  -- no session --> /sign-in?return=/link/<token> --> back
     GET /v1/me/link-challenges/<token>   --> names the chat account
       404 --> "ask the bot for a new link", no confirm button
     confirm --> POST .../confirm         --> six-digit code
   chat: person sends the code to the bot
```

- The page is a child of the app route, so `requireSession` sends a person without a session to sign-in with the page as `return`. `safeReturnPath` keeps `/link/<token>`.
- Identity answers `404` for a token that is unknown, expired or used. The read and the confirm give the same `404`. The page then shows one message, and it shows no confirm button.
- The confirm mutation has `gcTime: 0`, and the code lives only in the state of the page. After the person leaves the page, the code is gone. A `pageshow` from the back-forward cache also removes the code. A later visit asks for the confirmation again.
- The page does not link the account itself. Identity creates the link when the bot passes the matching code from the same chat account.

### Start a run

The workflow page builds a form from the JSON Schema of the workflow input. The form checks the input in the browser, and the server checks it again. The start button stops at the first click, so a double click starts one run. The answer of the server gives the run ID, and the console opens the page of the run.

```mermaid
sequenceDiagram
    participant C as Console
    participant S as Web server
    C->>S: POST /v1/workflows/<name>/runs, Idempotency-Key k1
    S->>S: start the run
    S--xC: no answer arrives
    C->>S: the same request, Idempotency-Key k1
    S-->>C: 200 and the same run
    C->>C: open the page of the run
```

Each submission sends an `Idempotency-Key` of 32 random hexadecimal characters. If no answer arrives, the console sends the same request again, up to two times, with the same key. The server then gives the run that already holds the key, so one run starts. The console opens the run for a `202` and for a `200`. A submission of the same input after an error also uses the same key. Changed input, a different workflow, or a submission after a success gets a new key.

The usual validator of the form library compiles code at run time. The content security policy of the console refuses that code. So the console checks the input with a JSON Schema library that reads the schema without code generation.

### Follow a run

```mermaid
stateDiagram-v2
    [*] --> Poll: run unfinished
    Poll --> Poll: answer, status unfinished
    note right of Poll: wait=30 and the status that the page knows
    Poll --> Pause: quick answer without a change
    Pause --> Poll: after 2 seconds
    Poll --> Wait: request failed
    Wait --> Poll: after 5 seconds
    Poll --> [*]: run finished
    Poll --> SignIn: 401
```

The run page sends `GET /v1/runs/<id>?wait=30&status=<status>` again and again while the run is unfinished. `status` is the status that the page read last. The server answers when the status differs from it, or after 30 seconds. So each change shows within a moment, also the start of a queued run, without a reload. When the status changes, the page reads the steps and the logs of the run again. The lists refresh every 15 seconds while the tab is visible.

### The inbox and the answer form

A workflow can stop and wait for a person to answer a question. The rule of the wait names who may answer. The inbox lists each run with an open wait that the person may answer, from `GET /v1/runs?waiting=mine`. The list refreshes every 15 seconds while the tab is visible. Home shows the count of these runs, with a link to the inbox.

```
 Inbox
 Question                         | Workflow             | Created | Run
 Approve the sales report? ...    | monthly-sales-report | 10:02   | [Answer]
                                                                       |
 Run run_01...                                                          v
 Question:  # Sales of 2026-10 ... | table |       (Markdown, no raw HTML)
 Answer:    [x] approve   note [..........]   [Send the answer]   <- only if wait.mayAnswer
```

```mermaid
sequenceDiagram
    participant C as Console
    participant S as Web server
    C->>S: GET /v1/runs/<id>
    S-->>C: the run with wait: question, answerSchema, mayAnswer
    C->>S: POST /v1/runs/<id>/answer with waitId and value
    alt the wait is open
        S-->>C: 200 and the run
        C->>C: show "You answered the question"
    else a different answer closed it first
        S-->>C: 409
        C->>S: GET /v1/runs/<id> again
        C->>C: show "A different person answered this question first"
    end
```

- The run page builds the form from the JSON Schema of the wait. A boolean without a default starts as `false`, so an empty checkbox sends "no".
- The page shows the form only when `wait.mayAnswer` is true. The starter of a run can see the question, but the rule of an approval excludes the starter. So the starter sees a note and no form.
- An answerer who did not start the run sees the question and not the result.
- After the answer, such an answerer cannot see the run. The next read gets a `404`. The page then stops the long poll and keeps its notice, in place of "Not found or not yours".
- The run page and the inbox render the question as Markdown, with `renderQuestion` in `console/src/app/markdown.ts`. A model can write part of the question, so the render does not trust it.

```
 question text --> markdown-to-jsx compiler --> render rule --> React elements
                                                  |
                    raw HTML tag:   remove the tag, keep its text
                    script, style, iframe and other code elements: remove with content
                    HTML comment:   remove
                    image:          alt text only, no load
                    link URL:       keep http, https, mailto, relative; else no href
```

- A plain question looks as before. The container uses `white-space: pre-wrap`, so each single line break stays. The class `markdown` in `styles.css` gives back the styles of headings, lists and tables that Tailwind resets.
- The library `markdown-to-jsx` was already in the bundle through `@rjsf/core`, so the render adds less than 1 kB.

A re-login wait has `wait.relogin`. The run page then shows its question and a "Log in" link to `/connections/<name>/login`, and no form. The server refuses a form answer with `login_required`. A person who may not answer sees a note that names the connection.

The inbox also lists each `expired` browser connection that the person owns, with a "Log in" link. For `zelkova:adapters`, it adds each `expired` connection with no active owner: no owner, or an owner in `GET /v1/admin/accounts?status=suspended`. A re-login wait keeps the rule of its old owner, so the administrators find such a connection here.

The console takes the type of the wait from the core contracts with `import type`, so the bundle gets no code. The approval form of a tool call, with the tool and its input, arrives in milestone 3.

### The Connections page

`pages/connections.tsx` shows the browser connections of the [browser module](../browser-connections/README.md). Milestone 7 adds it.

```
 Connections (/connections)
 Name    | Adapter     | Allowed origins             | Owner | Status   | Last check | Check setting
 portal  | portal-site | https://portal.example.test | Dana  | Expired  | Never      | None

 portal (/connections/portal)
 [The session of portal expired at 10:02. A person must log in again.]
 Status, Adapter, Allowed origins, Login address, Owner, Last check, Check setting, Session
 Login:          [Log in here]  |  [Log in on your computer] [Upload a session file]
                 [Log out]
 Owner:          [select: No owner | Dana (dana@example.com)]  [Save the owner]       <- zelkova:adapters
 Check setting:  [0 7 * * *] [Asia/Seoul]  [Save the check setting] [Remove ...]      <- zelkova:adapters
```

- The API answers an empty list to a member who owns no connection. The page then names `zelkova:adapters`.
- The login section shows two ways side by side, each with its help text (#912). The console has no upload code dialog.
- "Log in on your computer" creates a one-time public key and a ticket (#887). A dialog shows the command from the reply, with the version of the instance and the ticket. The dialog stays open for the upload. It takes a dropped file or a chosen file, and shows the result of the session check in place. "Upload a session file" on the page takes a file in the same way. The page reads the file in memory and sends it with `PUT .../session-file`. The mutation has `gcTime: 0`. A file that is not JSON sends nothing.
- "Log out" opens a confirmation that names the connection, then sends `DELETE .../session`.
- Each admin form sends `PATCH` with one field. With `zelkova:accounts`, the owner field is a select of the active people. Without it, the field takes an account ID.
- The page shows "The check does not run" when a check setting has no owner or a suspended owner. It also shows it when `check.paused` is `true` (#607). Then a suspension of the owner paused the check record, and the reactivation did not turn it on. A save of the check setting turns it on again.
- "Log in here" opens the login view. After a saved session, the login view opens this page with `?login=done`, and the page says that the login is complete.
- `CopyField` moved from `pages/people.tsx` to `components.tsx`, so both pages share it.

### The login view

`pages/login-view.tsx` is the page `/connections/<name>/login` (#417). The [browser module](../browser-connections/README.md) runs the view on the worker.

```mermaid
sequenceDiagram
    participant P as Person
    participant V as Login view page
    participant S as Server
    P->>V: open the page
    V->>S: WebSocket with the viewport
    S-->>V: ready, then each frame as JPEG
    P->>V: click on the canvas, keys in the textarea
    V->>S: one JSON input event each
    S-->>V: saved
    V->>V: open /connections/<name>?login=done
```

- The page draws each frame on a canvas with `createImageBitmap`. A change of the canvas size clears it, so the page sets the size once, at `ready`.
- A hidden `textarea` takes the keys, because an input method composes text only in an editable element. During a composition, the page sends no key. At `compositionend`, it sends the text.
- A `paste` listener on the document sends the text of the clipboard. So Ctrl+V or Cmd+V works also when the URL bar has the focus. The **Paste** button reads the clipboard with `navigator.clipboard.readText()`. If the browser refuses, the page says to use the keys (#910).
- Ctrl+C or Cmd+C in the textarea and the **Copy** button send `copy`. The key check also reads `event.code`, so a different keyboard layout works.
- The copy starts `navigator.clipboard.write()` at once, with a `ClipboardItem` that waits for the text of the `copied` answer. Safari allows a write of the clipboard only during the click or the key of the person. So do not move the write to the arrival of the answer.
- The core answers the copies in order, so the page gives each answer to the oldest waiting copy. An empty text shows a message: the page gave no text.
- The page needs no change of the content security policy: it uses no `style` attribute and no `blob:` image. React sets the position of a scrollbar thumb through the CSSOM, and the policy allows that.
- Above the canvas, Back, Forward and a read-only URL bar follow the `page` message (#885). Back and Forward send `back` and `forward`. The page sends no URL.
- A scrollbar shows when the `scroll` message gives a page that is larger than the viewport. A drag of its thumb sends `scroll` with the new position.
- The viewport is the width of the page, at most 1280, with the shape 16:9.
- `busy` shows the name of the person who has the view open. A closed view shows its reason and a button that opens the view again.
- The cleanup of the effect closes the WebSocket, so a person who leaves the page closes the view.

### The diagram on the workflow page

- The page shows the `diagram` of `GET /v1/workflows` below the form. It needs no run.
- `diagram.tsx` draws the boxes and the arrows for both pages. `section-diagram.tsx` holds the boxes of each page.
- An arrow shows the condition of its path. A workflow with no section shows no diagram.

### The process on the run page

```
        Start
          |
 [ Load sales          Completed ]
          |
 [ Draft report  Completed, 2 times ] <--+
          | 2x                           |
 [ Review                 Waiting ] -----+
```

- The page draws the [sections](../../terms/section/README.md) of the run. Each section name gives one box, in the order of the first start.
- An arrow to the next box is straight. Each other arrow goes around the boxes at the right side. An arrow shows its count when the run took it more than one time.
- A box names the last 5 waits, and it counts the earlier ones. Approvals of one tool with one status count as one line.
- A person who may only answer the wait gets no waits from the server, so the boxes show only names and status.
- A run with no section shows no process.

### Steps and cancel on the run page

```
 Run run_01...
 Status: Running                  Cancel reason: (only for a cancelled run)
 Restricted to models: [private]  (only after a read of a restricted context)
 [Cancel run]                     <- only for the starter and an administrator
 Steps
 Step    | Status    | Attempts | Started | Finished | Result
 gather  | Completed | 3        | 10:02   | 10:03    | { "rows": 3 }   (text, never HTML)
 draft   | Failed    | 1        | 10:03   | 10:03    | non_retryable
```

- The page reads `GET /v1/runs/<id>/steps`. The server gives the steps only to the starter and to an administrator with `zelkova:runs-all` in a session. Each other [caller](../../terms/caller/README.md) gets a `404`.
- The page uses that `404` as its sign: a person who may only answer the wait sees no Steps section and no Cancel button. The cancel endpoint has the same rule, so the API still refuses the cancel of such a person.
- The steps refresh at once when the status of the run changes. While the run is unfinished, they also refresh at the list interval, because a retry does not change the status.
- A result shows as text or as formatted JSON. A failed or retrying step shows the error code of its last attempt.
- The cancel reason shows from the catalog for `user`, `admin`, `account-suspended`, `upgrade` and `keys-reset`. Each other reason shows as text.
- The field "Restricted to models" shows `restrictedModels` of the run when it is not `null`. An empty list shows "The run can use no model". The list holds model names only, so each person who can see the run sees it.
- If the view names `result` or `error.message` in `lost`, the page shows a text that nobody can read the value (#683).
- The page and the inbox show the same text for a lost question of an open wait, `lost: ['wait.question']`. The answer form stays (#710).
- The Steps section shows the same text for a step with `lost: ['result']` (#710).

```mermaid
sequenceDiagram
    participant P as Person
    participant C as Console
    participant S as Web server
    P->>C: click Cancel run
    C->>C: open the dialog that names the run
    P->>C: click Cancel run <id>
    C->>S: POST /v1/runs/<id>/cancel with {}
    alt session ended
        S-->>C: 401
        C->>P: go to /sign-in?return=/runs/<id>
        P->>C: sign in
        C->>P: the run page, with no dialog open
    else session valid
        S-->>C: 200 and the cancelled run
        C->>C: show Cancelled and the reason
    end
```

The dialog lives only in the React state of the run page. The move to sign-in removes the page, so the dialog closes and the console keeps no pending cancel. After the sign-in, the person must click twice again.

### Errors and safe text

| Answer | The console shows |
| --- | --- |
| `401` | the sign-in page, with the current page as the return path |
| `403` | the names of the missing permissions from `details.missing` |
| `404` | "Not found or not yours.", for each run |
| `409` on an answer | the run again, and a notice that a different person answered first |
| `429` | one retry after `Retry-After`, then a message |
| `5xx` | a message with the request ID |

The console shows a run result, a step result and an error message as text in a `<pre>` element. A string stays as it is. Each other value becomes formatted JSON. HTML, a script or a link in a value stays text. The question of a wait is the one exception: it renders as Markdown without raw HTML, as the inbox section states.

### Design system

```mermaid
flowchart LR
    pages["Pages"] --> shared["Shared parts: error alert, status badge, run table, value text"]
    pages --> form["Form theme"]
    shared --> ui["shadcn/ui components"]
    form --> ui
    ui --> css["One stylesheet from Tailwind CSS"]
```

The console uses shadcn/ui as its design system. The repository holds a copy of each shadcn/ui component, from the style "new-york" with the base color "neutral". Each page builds on these components: button, input, label, card, table, alert, badge, textarea, checkbox, native select and dialog. Tailwind CSS 4 makes one stylesheet from the classes in these files at build time.

The console also has its own row menu, `ui/row-actions.tsx`. A table row with two or more actions shows one menu button `[...]`, with the name "Actions for <name>". The button opens a Radix dropdown menu. The menu lists the safe actions first. A separator and the dangerous actions, such as Delete, Revoke and Suspend, follow them in the destructive style. A row with one action shows a button, and a row without an action shows nothing. The Schedules, People, Chat services and Secrets tables use the row menu.

- The menu is not modal. A modal Radix menu adds a `style` element to stop the page scroll, and the policy `default-src 'self'` refuses it.
- The selected action runs after the menu closes, with the focus on the menu button. So a dialog of the action gives the focus back to the menu button, and an action that moves the focus keeps it. Escape closes the menu and gives the focus back to the menu button.

The form of a workflow uses a theme of react-jsonschema-form. The theme renders each field, each error and each button with a shadcn/ui component. A choice from an `enum` uses a native `<select>` element, so the form opens no popover.

A list field is a fieldset with its title as the legend. Each item is a row with its field and its buttons: move up, move down and remove. An add button follows the last row. A list of `enum` values with `uniqueItems` is a multi-select. It shows a group of shadcn/ui checkboxes, and the label of the field names the group. Each checkbox has its own label, and the space key toggles it.

The theme follows the color scheme of the system. The status badge of a run has a variant for each status, and it keeps the `data-run-status` attribute for the tests.

The console uses the key color of the Zelkova brand, Canopy green. `styles.css` holds the tokens:

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `--primary` | `#1F6B4F` | `#6CC49B` | Main buttons, checked checkboxes, text selection |
| `--primary-foreground` | `#FFFFFF` (6.4:1) | `#0E1012` (9.1:1) | Text on the primary |
| `--primary-strong` | `#164F3A` | `#86D0AD` | Hover and pressed state of a main button |
| `--accent` | `#E7F2EC` | `#1C3A2E` | Selected sidebar item, hover of a quiet button |
| `--accent-foreground` | `#164F3A` (8.3:1) | `#E7F2EC` (10.8:1) | Text on the accent |

A status color does not use the key color. So the default badge variant uses the neutral foreground color. The brand files are in `docs/site/public/brand/`. The console build copies the mark on the primary into its assets. The header and the favicon use it.

The dialog uses the native `<dialog>` element in the style of shadcn/ui, not the Radix dialog. The Radix dialog adds a `<style>` element to stop the page scroll, and the content security policy refuses it. The browser keeps the focus in a modal `<dialog>`, and Escape closes it. React removes the `<dialog>` before the cleanup of its effect, so `close()` does not give the focus back. So the cleanup gives the focus back to the element that opened the dialog.

The built console loads its stylesheet and its script from its own origin. No component sets a `style` attribute in the HTML or adds a `<style>` element. So the content security policy of the web server needs no change.

### A custom console

An application can serve its own console in place of the built-in console. The setting of the console directory names a directory of the project. The directory must hold the start page, or the startup stops at the first step. A second setting turns the console off, and the API stays.

```mermaid
flowchart TB
    test{"Test option given?"} -->|yes| option["The directory of the option, or no console"]
    test -->|no| enabled{"Console enabled?"}
    enabled -->|no| none["No console"]
    enabled -->|yes| root{"Console directory set?"}
    root -->|yes| custom["The custom console, relative to the project root"]
    root -->|no| builtin["The built-in console"]
```

A test can give the directory as an option. The option wins over both settings. The startup then checks the start page in the directory of the option, not in the setting.

A custom console has the same duties as the built-in console:

- It puts no file and no page under a path that the server keeps: the API, the sign-in paths, the OAuth paths, the MCP path and the health checks.
- It serves the pages that identity sends a person to: sign-in, the invitation page, the consent page and the link page.
- It makes the same sign-in, invitation and sign-out calls, and it checks the return path in the same way.

A custom console can load assets from a CDN. The configuration then adds the sources to the content security policy. The [web server](../web-server/README.md) paper states the rule.

[Build a custom console](../../../docs/site/guides/custom-console.md) states the contract of each page: its values, its calls and the page that comes after a success. Before version 1.0, a minor version can change the API in a way that breaks a client. The release notes then name each such change.

The repository holds an example of a custom console. It has four pages and no framework: sign-in, the invitation page, a home page with a form for each workflow, and a run page. The run page waits on the long poll and shows the result as text. The setting of the console directory names its build output. The example imports the response types of the API from `@zelkovajs/core/contracts` with `import type`, so it keeps no copy, and its bundle takes no server code.

```
  example console             web server                 runtime
  ---------------             ----------                 -------
  sign-in page   --- /auth --->  identity
  home page      --- /v1  --->  workflows list, start --->  run
  run page       --- /v1  --->  long poll on the run  <---  status, result
```

The browser test of the example builds it, starts the example application in a [test instance](../testing-module/README.md#the-test-instance), and drives Chromium. The test uses only the public entry points of the package. The test accepts the invitation, signs in, starts a run and reads the result. It needs no database server and no model.

The Vite config of the example also sets a dev server. Its proxy sends `/v1` and `/auth` to the instance. The instance accepts a write from the dev server only if `server.allowedOrigins` holds its origin. A second browser test starts the dev server and runs the same steps through the proxy. The user guide "Build a custom console" in `docs/site/guides/` imports its code samples from the example.

### Types and values of the API

The console keeps no copy of an API type or an API value. `console/src/app/api.ts` exports each one again from the core contracts, and it keeps only the API client.

```
 console/src/app/api.ts
   import type  <-- contracts/views.ts, contracts/log.ts,
                    contracts/schedules.ts                 (no code in the bundle)
   import       <-- contracts/values.ts                    (constants only)
   not          <-- contracts/index.ts                     (ids.ts imports ulid)
```

- `import type` brings each response type: `RunView`, `RunPage`, `Me`, `LogPage` and the others.
- A value import names `contracts/values.ts` and not the contracts entry point. That module holds only constants, and it imports only types.
- The test `test/console/bundle.test.ts` builds the console in memory. It fails if the bundle holds a module of `src` other than `contracts/values.ts`. It also fails if the bundle holds `ulid` or a different package of the server.

### Build and tests

Vite builds the console into `dist/console` of the core package. The core exports `CONSOLE_ROOT`, the path of that directory, for the web server. The browser tests build the console, start an instance on the embedded PostgreSQL, and drive Chromium with Playwright. One test opens each page and fails on each violation of the content security policy. A different test fills a form with a list field and a multi-select, and checks the same policy. The People tests invite a person, assign and remove roles, suspend and reactivate an account, and check the same policy for the dialogs. The inbox tests open an approval wait on a run, answer it from the inbox, and check the `409` case. One test opens a question in Markdown with a script and a `javascript:` link, and checks the heading, the table and the safe link. The unit test `test/console/markdown.test.ts` checks the render rules without a browser. The run page tests show a step with three attempts, check that an answerer sees no steps and no Cancel button, and cancel a run after an expired session. The consent tests start at `/auth/oauth2/authorize` with an in-process transport for the client documents. They allow with one permission unticked, deny, and check that a hostile client name stays text. The My account tests get a token with `requestAccessToken` of the testing module, revoke the grant after the confirmation, and check that the token then gets `401`. They also check that Bob does not see a grant of Alice, and that a hostile client name stays text in the list and in the dialog. The unit test `test/console/oauth.test.ts` checks the signed query and the checklist without a browser.

A different run page test sets the restricted models of a run and opens the page. It checks a list with one model and an empty list.

The service account tests create a service account, see the secret once, and check that no later response holds it. They also get the `conflict` message for a third credential and revoke a credential after the confirmation.

The Schedules tests run a scheduler in the instance with a tick of one hour, so no tick fires during a test. They open the new page from the Schedules page. They create a schedule for `0 2 * * *` in `Asia/Seoul` as a service account, and check the next due time. They leave the new page with Cancel and with the Back button, and check that no schedule exists. They get `permission_denied` for an account without the permission of the workflow. They fire a schedule and follow the run link in the firings. They follow a workflow name to its page, and check that a workflow that the owner may not start has no link. They check the names again when `GET /v1/workflows` fails. They pause, resume and delete a schedule, and get the `firing_pending` conflict and the reload. They check the reason of a schedule that a suspension paused, and the message for a member on both pages. One test opens the row menu with the keyboard and checks the order of its items. It also checks that Escape and a closed dialog give the focus back to the menu button. The unit test `test/console/schedules.test.ts` checks the body of a save without a browser.

The instance of the browser tests runs the real LLM provider with two models. `default` opens, and `fast` fails to open. The Models test allows `default`, gets the `404` message for an unknown target, and sets a budget for Bob. It reads the usage of rows that it inserts into `model_calls`, by account and by model, and removes the budget. A second test checks the message for a member.

The instance of the browser tests binds `crm-db` to the secret `connection.crm-db` in the fake secret store. The Secrets tests change its reference on the page. Then an [adapter operation](../../terms/adapter-operation/README.md) of `crm-db` uses the new password, with no restart, and no response or page holds a value. They also reload after a change in the fake store and show a failed read. Then they refuse to delete a secret in use, and delete a secret after the confirmation. A member who opens `/admin/secrets` gets the `403` message that names `zelkova:secrets`. A route of the browser gives the store ID `env`, and the page still has a Reference field and no Value field.

A second instance of the browser tests uses the `database` secret store. Its Secrets test adds a secret and replaces the CRM password in the Value field. Then an adapter operation of `crm-db` uses the new password, with no restart. Each `PUT` body holds the value once. After each save, the field is empty, and no page and no response holds a value, also after a reload of the page. A second Secrets test saves a value with more than one line from the text area. The `PUT` body keeps each line break, and the text area is empty after the save. No page and no response holds a line of the value.

A different My account test removes a link by email after the confirmation. A People test removes a link of Bob as Alice, and then removes its block with the form. A link test opens a link URL without a session and signs in. It confirms, and passes the code to `links.confirmFromChannel`. It also checks that the code is gone after the person leaves. A different link test checks that an expired URL shows the message and sends no confirm call.

## Conclusion

The console is a thin client over the API. It signs a person in, starts a workflow from a form, and follows the run with a long poll. Go to the [web server](../web-server/README.md) for the API that it calls.
