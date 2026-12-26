# The console

The console is the web client of an instance. A person signs in to the console,
starts workflows and follows the runs. The web server of the instance serves the
console at the address in `server.publicUrl`, for example `http://localhost:8080`.

## Pages

| Page | Path | What it shows |
| --- | --- | --- |
| Sign in | `/sign-in` | The form for the email and the password, the code of two-factor sign-in, and the passkey button. The section [Sign in](#sign-in) states the page |
| Accept an invitation | `/invite/<token>` | The form for the password of a new account, and the passkey button |
| Add a factor | `/enroll` | The passkey button and the form for an authenticator app, for an owner or an administrator with no factor. The section [Sign in](#sign-in) states the page |
| Connect a client | `/consent` | The client that asks for access, and the permissions that it gets. The next section states the page |
| Link a chat account | `/link/<token>` | The chat account that asks for a link, and the six-digit code for the bot. The section [Link a chat account](#link-a-chat-account) states the page |
| Apps | `/` | The console and the links of the application. The section [Links of the application](#links-of-the-application) states the page |
| Home | `/home` | The count of the runs that wait for your answer, the workflows and the recent runs |
| Inbox | `/inbox` | The runs that wait for your answer, and the browser connections that you must log in to again |
| Workflows | `/workflows` | Each workflow with its description and its version |
| A workflow | `/workflows/<name>` | A form from the input schema of the workflow, and the diagram of the workflow |
| Runs | `/runs` | The runs of the person, page by page. With the permission `zelkova:runs-all`, the field **Show** also gives **All runs** and each account. Those lists show the account and the trigger of each run, for example `schedule` |
| Connections | `/connections`, `/connections/<name>` | What the application connects to, and what is connected as you. Each person sees the page, with only the sections that their permissions allow. The section [Connections](#connections) states the page |
| Login view | `/connections/<name>/login` | The screen of the site of a browser connection, for a login in the console. The section [Log in in the console](#log-in-in-the-console) states the page |
| A run | `/runs/<id>` | The status, the times, the cancel reason, the restricted models, the process, the steps, the result or the error, the open question with its answer form, and the logs of the run. The starter and an administrator can cancel the run |
| My account | `/account` | Your profile, your permissions, your passkeys and two-factor sign-in, and a link to **Connected as you** on the Connections page. The section [My account](#my-account) states the page |
| People | `/admin/people` | The people and the service accounts of the instance. An administrator invites a person, creates a service account, issues and revokes its credentials, assigns roles and suspends an account. An administrator also removes the link of a chat account and a block of the link by email. Only for the permission `zelkova:accounts` |
| Roles | `/admin/roles` | Each role of the roles file with its permissions and the accounts that hold it. The page only shows the roles. Only for the permission `zelkova:roles` |
| Schedules | `/admin/schedules`, `/admin/schedules/new` | The schedules of the instance and their latest firings. An administrator creates, changes, pauses, resumes, fires and deletes a schedule. Only for the permission `zelkova:schedules` |
| Secrets | `/admin/secrets` | The secret store and the master key provider, and each secret with its reference, its users and its last read. An administrator sets, changes and deletes the reference of a secret, and reloads the secrets. The page never shows a value. Only for the permission `zelkova:secrets`. The section [Secrets](#secrets) states the page |
| Data contexts | `/admin/contexts` | Each data context with its operations and its model restriction, and each tool. The page only shows them. For each administrator |
| Models | `/admin/models` | The models with their allowed setting, the model budgets and the model usage of a month. An administrator allows a model and sets and removes a budget. Only for the permission `zelkova:models` |
| Logs | `/admin/logs` | The log entries of the instance, newest first. Only for the permission `zelkova:logs` |
| System | `/admin/system` | The master key provider, the last migration, the run counts and each instance with its state and the health of its logger. The page only shows them. For each administrator. The section [System](#system) states the page |
| Administrators | `/owner/admins` | Each person with their system role and their second factor. An owner changes the system role of a person. Only for the permission `zelkova:admins`. The section [Administrators](#administrators) states the page |

The header starts with the name of the console. The name links to `/`. The header
also shows your display name and your email, the link **My account** and **Sign out**.

The sidebar at the left of each page holds the navigation. It marks the page that is
open. It has these groups:

| Group | Pages |
| --- | --- |
| Start | Home, Inbox and each link of `console.links` |
| Automation | Workflows, Runs and Schedules |
| Connections | Connections. This page has no group title |
| Access | People, Roles and Administrators |
| System | Secrets, Models, Data contexts, Logs and System |

The sidebar shows only the pages that you can open, and it hides a group with no page.
Each person sees Home, Inbox, Workflows, Runs and Connections. These pages need a permission:

| Page | Permission |
| --- | --- |
| Schedules | `zelkova:schedules` |
| People | `zelkova:accounts` |
| Roles | `zelkova:roles` |
| Administrators | `zelkova:admins`. Only an owner has it |
| Secrets | `zelkova:secrets` |
| Models | `zelkova:models` |
| Logs | `zelkova:logs` |
| Data contexts, System | Any `zelkova:` permission |

On a narrow screen, the sidebar hides, and the email hides. Click the menu button at
the left of the header to open the sidebar. A click on a link, the close button or the
Escape key closes it.

The Workflows page shows only the workflows that the person may start. The console
cannot change the roles file. The application code holds it.

### The row menu

A table row with two or more actions shows one menu button, the row menu. Its name
names the row, for example **Actions for nightly-report**. Click the row menu, and
then select the action. The Enter key or the Space key also opens the menu. The arrow
keys move between the actions, and the Escape key closes the menu. A dangerous action,
such as **Delete**, is the last item. A row with one action shows that action as a
button.

## Sign in

The page `/sign-in` offers two ways to sign in:

- Type your email and your password, and click **Sign in**. If your account has
  two-factor sign-in, the page then asks for the code from your authenticator app.
  Click **Use a backup code** to type a backup code in its place.
- Click **Use a passkey**. Your browser then asks for the passkey. A passkey sign-in
  needs no email, no password and no code.

An invitation page offers the same two ways. Choose a password, or click **Use a
passkey**. A passkey can be the only credential of your account. The section
[My account](#my-account) states how to add a passkey or two-factor sign-in later.

An owner or an administrator needs a passkey or an authenticator app. If you have
neither, the sign-in with a password opens `/enroll`. An invitation with a password
opens it too. On `/enroll`, do one of these steps:

- Click **Add a passkey**. Your browser then asks you to create the passkey.
- Type your password, and click **Use an authenticator app**. Scan the QR code, keep
  the backup codes, and type the code from the app. Then click **Confirm**.

The sign-in then ends. `/enroll` works for 10 minutes. After that time, the page opens
`/sign-in` again. [Identity and roles](./identity-and-roles.md#a-second-factor-for-administrators)
states the rule.

## Connect an MCP client

An MCP client, such as Claude Code, can run your workflows for you. The client gets a
token through the OAuth server of the instance.
[Identity and roles](./identity-and-roles.md#oauth-for-mcp-clients) states the server.

1. Give the client the address `<publicUrl>/mcp`. For Claude Code, run
   `claude mcp add --transport http zelkova <publicUrl>/mcp`. The client sends your
   browser to `/auth/oauth2/authorize`, and the instance opens the sign-in page of the
   console. [Connect an MCP client](../guides/mcp-client.md) states the MCP server.
2. Look at the address bar. Make sure that the page is on the address of your instance.
3. Sign in with your email and your password.
4. The console opens the page **Connect a client**.
5. Read the name and the metadata URL of the client. Clear the box of each permission
   that the client must not get.
6. Click **Allow**. The browser goes back to the client, and the client gets its token.

If you already have a session, the client opens the page **Connect a client** at once.
To refuse the client, click **Deny**. The client then gets the OAuth error
`access_denied`, and identity records no grant.

The page shows these values:

| Value | What it is |
| --- | --- |
| Client | The name from the metadata document of the client |
| Metadata URL | The client ID: the HTTPS address of the metadata document |
| Access to | The resources that the client asks for: `<publicUrl>/mcp`, `<publicUrl>/v1` or both |
| Returns to | The host of the address that the browser opens after your decision |
| Permissions | Your permissions, grouped by namespace. Each box is ticked |

The list holds no `zelkova:` permission, because a client never gets one. If you keep
each box ticked, the grant follows your roles. If you clear a box, the grant holds only
the ticked permissions. [Consent and client grants](./identity-and-roles.md#consent-and-client-grants)
states the rule.

The name and the addresses come from the client, so the page shows them as text. The
page loads no logo of the client and shows no link of the client. Compare the metadata
URL with the client that you added. If you do not know the client, click **Deny**.

The connection request expires after 10 minutes. If it expires, the page tells you to
start the connection in the client again.

## Link a chat account

A chat bot, such as a Slack bot, acts as you only after you link your chat account.
[Identity and roles](./identity-and-roles.md) states the link rules.

1. Send a message to the bot. The bot replies with a link URL `<publicUrl>/link/<token>`.
2. Open the URL. If you have no session, sign in. The console then opens the link page again.
3. Make sure that the page names your chat account.
4. Click **This account is mine. Link it**. The page shows a six-digit code.
5. Send the code to the bot from the same chat account.

If the chat account is not yours, do not click the button. Close the page. The link
URL stays valid for 15 minutes. If the URL expired or you used it, the page tells you
to ask the bot for a new link.

The page shows the code only while you stay on it. If you leave the page and come
back, click the button again. Zelkova then makes a new code.

The page reads `GET /v1/me/link-challenges/<token>`, and it sends
`POST /v1/me/link-challenges/<token>/confirm`.

## My account

The page **My account** shows your account and your sign-in methods. Each person sees the page. Click **My account** in the header to open it.

The page has five sections:

| Section | What it shows |
| --- | --- |
| Profile | Your name, your email, your system role and your application roles |
| Permissions | Your permissions, grouped by namespace |
| Passkeys | Each passkey of your account. The section [Passkeys](#passkeys) states it |
| Two-factor sign-in | The state of two-factor sign-in. The section [Two-factor sign-in](#two-factor-sign-in) states it |
| Connected as you | A link to the [clients](#connected-clients) and the [chat accounts](#chat-accounts) on the Connections page |

The page reads `GET /v1/me`. The page has no password change yet.

### Passkeys

A passkey signs you in with no password. Your device or your password manager keeps
it. A passkey works only at the address in `server.publicUrl`. On `zelkova dev`,
open the console at `http://localhost:8080`, not at `http://127.0.0.1:8080`. The
browser refuses a passkey for `localhost` on `127.0.0.1`.

To add a passkey, click **Add a passkey** in the section **Passkeys**. Your browser
then asks you to create the passkey. If your session started more than 10 minutes
ago, the page asks you to sign in again first. Click **Sign in again**. After the
sign-in, the console opens **My account** again, and you can add the passkey.

To remove a passkey, click **Remove** in its row. Then click **Remove the passkey** in
the dialog.

A passkey belongs to the host name of `server.publicUrl`. If an operator changes that
host name, each passkey stops working. Then sign in with your password, or ask an
administrator for a new invitation.

### Two-factor sign-in

With two-factor sign-in on, a sign-in with your password also asks for a code. An
authenticator app, for example Google Authenticator or 1Password, makes the code. A
sign-in with a passkey asks for no code.

To turn on two-factor sign-in, follow these steps:

1. In the section **Two-factor sign-in**, type your password. Click **Turn on**.
2. Scan the QR code with your authenticator app. You can also type the key into the app.
3. Keep the 10 backup codes in a safe place. The page shows them only one time.
4. Type the code from the app, and click **Confirm**.

Each backup code signs you in one time when you do not have your authenticator app.
To get 10 new backup codes, type your password and click **Make new backup codes**.
The old backup codes then stop working. To turn off two-factor sign-in, type your
password and click **Turn off**.

The section needs your password. An account that has only a passkey has no password,
so it cannot turn on two-factor sign-in.

## The name of the console

The built-in console shows the name `Zelkova` by default. To show a different name,
set `console.title` in `zelkova.config.ts`. The variable `ZELKOVA__CONSOLE__TITLE` also
sets it.

The console shows the name in the page title of each page and in the header. The
**Connect a client** page and the Connections page also use the name. They name the
application that a client gets access to. A message that tells what Zelkova did keeps
the name `Zelkova`, for example "Zelkova cancelled the run".

The web server writes the name into the page title of `index.html`. So the sign-in page
also shows the name. The setting does not change a custom console.
[Configuration](../reference/configuration.md#console) lists the setting.

## Links of the application

An application can serve its own pages beside the console. To add a link to such a
page, put the link in the list `console.links` in `zelkova.config.ts`.

Each link holds a `label` and an `href`. The `href` is a path on the origin of the
console, such as `/services/`, or an `https` URL. Startup refuses each other value.
The browser loads the page of a link in full, so the page need not be a console page.

The sidebar shows each link in the group **Start**, after Home and Inbox, in its order in
the list. A link with an `https` URL has a mark that shows a different site.

With one or more links, `/` is the page **Apps**. The name of the console in the header
opens it. The first entry of the page has the name of the console and opens Home at
`/home`. Each link follows in its order in the list.

With no link, the console has no Apps page. `/`
opens Home at `/home`. A sign-in
with a `return` path opens that path. A sign-in without one opens `/`.

The variable `ZELKOVA__CONSOLE__LINKS` sets the links as a JSON array.
[Configuration](../reference/configuration.md#console) lists the setting.

## A custom console

An application can serve its own console in place of the built-in console. Put the
files of the console in a directory of the project, and name the directory in the
setting `console.root`. A relative path starts at the project root. `zelkova start`
and `zelkova dev` read the setting from `zelkova.config.ts`, or from the variable
`ZELKOVA__CONSOLE__ROOT`.

The directory must hold `index.html`. If the file is missing, the startup stops at
step 1. The web server serves each file of the directory at its path. For each other
page path, it sends `index.html`, so the console can route its pages in the browser.

The server keeps these paths for itself: `/v1`, `/auth`, `/oauth2`, `/jwks`,
`/.well-known`, `/mcp`, `/healthz` and `/readyz`. Put no file and no page under them.
Identity serves the OAuth metadata under `/.well-known`.

A custom console must serve the pages that identity sends a person to: `/sign-in`,
`/invite/<token>`, `/consent` and `/link/<token>`.
[Build a custom console](../guides/custom-console.md) states the values and the
calls of the first three pages. [Link a chat account](#link-a-chat-account) states the
last page. To serve no console, set `console.enabled` to `false`. The API
stays.

The `/v1` API can change in a minor version before 1.0. The release notes name each
such change. From 1.0, no breaking change comes inside one major version.

### Assets from a different origin

The web server sends a Content-Security-Policy with each response. By default, the
console can load scripts, styles, images, fonts and media only from its own origin. If a
custom console loads assets from a CDN, add the sources to the setting `console.csp`
in `zelkova.config.ts`.

The setting has six lists: `scriptSrc`, `styleSrc`, `imgSrc`, `fontSrc`, `mediaSrc`
and `connectSrc`. Each list accepts an `https` source with a host, such as
`https://cdn.example.com` or `https://*.example.com`. `scriptSrc` and `styleSrc` also
accept a hash, such as `'sha256-<base64>'`. `imgSrc`, `fontSrc` and
`mediaSrc` also accept `data:`, and `connectSrc` also accepts a `wss` source.
`mediaSrc` adds sources for `<audio>` and `<video>`.

Startup refuses each other value, for example `*`, `'unsafe-inline'` and
`'unsafe-eval'`. The setting can only add sources. The policy always keeps
`frame-ancestors 'none'` and `base-uri 'none'`, so no other site can frame the console.
[Configuration](../reference/configuration.md#console) lists each variable.

## People

The People page lists the people of the instance with their status, their system role,
their second factor and their application roles. An owner and an administrator have the permission
`zelkova:accounts`, so they see the page. If a person without the permission opens
`/admin/people`, the page names the missing permission.
[Identity and roles](./identity-and-roles.md#invite-a-person-in-the-console) states how
to invite a person and assign a role.

The **Second factor** column shows the same text as the column on the Administrators
page. The section [Administrators](#administrators) states each text. The list of
service accounts shows no such column.

### Chat accounts

The column **Chat accounts** shows each chat account that has a link to the person. A
chat account shows its display name, its provider, its tenant and its external ID. A
provider without tenants shows the tenant `(none)`.

To remove the link of a chat account:

1. Click **Remove** under the chat account. A dialog names the chat account and the
   person.
2. Click **Remove the link**.

To close the dialog and change nothing, click **Cancel**. After the removal, the chat
account cannot act as the person. The removal also blocks the link by email of that
chat account.

### Blocks of the link by email

The section **Chat accounts blocked from the link by email** lists each block, the
newest first. Each row shows the chat account, the account of the removed link, the
account that removed the link and the time of the removal. A block from an earlier
version of Zelkova shows no name of the chat account. It shows "Not known" for the
account of the removed link.

To let Zelkova link a chat account by email again, remove its block:

1. Click **Remove the block** in the row of the chat account. A dialog names the chat
   account.
2. Click **Remove the block** in the dialog.

The page reads `GET /v1/admin/accounts/<id>/links` and `GET /v1/admin/link-blocks`.
It sends `DELETE /v1/admin/links/<id>` and `DELETE /v1/admin/link-blocks`.

### Service accounts

A service account is an account for a program, such as a CI job.
[Run workflows from CI](../guides/service-accounts.md) states how a program uses it.
To see the service accounts, choose **Service accounts** in the filter **Show**. The
page then offers no invitation and no system role, because a service account always
has the system role `member`.

To create a service account:

1. Type the service name, for example `nightly-reports`. Use lowercase letters,
   digits, `-` and `_`.
2. Type the display name.
3. Tick the application roles that its workflows need.
4. Click **Create**.

The column **Credentials** shows each active credential of the account. A credential
shows its client ID, its creation time and the time of its last use.

To issue a credential:

1. Click **Issue a credential** in the row of the service account. A dialog shows the
   client ID and the client secret.
2. Click **Copy** beside **Client secret**. Put the secret in the secret store of the
   program.
3. Click **Copy** beside **Client ID**. Put the client ID in the same store.
4. Click **Close**.

The console shows the secret only once. After you close the dialog, no page and no
response of the API holds it. A service account holds up to two active credentials.
If you issue a third one, the page shows an error that tells you to revoke one first.

To revoke a credential:

1. Click **Revoke** under the credential. A dialog names the client ID and the service
   account.
2. Click **Revoke the credential**.

To close the dialog and change nothing, click **Cancel**. After the revoke, the next
request with a token of the credential fails. You cannot undo a revoke. Roles,
**Suspend** and **Reactivate** work for a service account as for a person.

The page reads `GET /v1/admin/accounts` and `GET /v1/admin/accounts/<id>/credentials`.
It sends `POST /v1/admin/service-accounts`, `POST /v1/admin/accounts/<id>/credentials`
and `DELETE /v1/admin/credentials/<id>`.

## Roles

The Roles page shows each role of the roles file, in name order. A row holds the role
name, its description, its permissions and the accounts that hold the role. The page
marks an account that is not active, and shows **Service account** for an account
without an email. An owner and an administrator have the permission `zelkova:roles`,
so they see the page. If a person without the permission opens `/admin/roles`, the page
names the missing permission.

The page only shows the roles. The roles file of the application defines them, so a
change to a role needs a new deploy. To assign a role to an account, use the People
page. [Identity and roles](identity-and-roles.md) states the roles file.

The page reads `GET /v1/admin/roles`. That route needs a session, `zelkova:roles` and
`zelkova:accounts`.

## Schedules

The Schedules page shows each schedule of the instance. A schedule starts a workflow
at set times as an account. [Schedules](../guides/schedules.md) states the rules. An
owner and an administrator have the permission `zelkova:schedules`, so they see the
page. If a person without the permission opens `/admin/schedules`, the page names the
missing permission.

A row of **All schedules** shows these values:

| Value | What it is |
| --- | --- |
| Name | The unique name of the schedule |
| Workflow | The workflow that the schedule starts. The name links to the workflow page if you may start the workflow |
| Timetable | The cron expression and its time zone, or the time of a one-off schedule |
| Runs as | The account in `runAs` |
| Next due time | The next due time in the time zone of the schedule, or **None** |
| Status | **Enabled** or **Paused**. A schedule that a suspension paused also shows the reason |

### Create a schedule

1. Click **New schedule** on the Schedules page. The page `/admin/schedules/new` opens.
2. Type the name, for example `nightly-sales-kr`.
3. Type or choose the workflow. The page then shows a form from the input schema of the
   workflow.
4. Choose **Repeat (cron)**, and type the cron expression and the time zone. For one
   firing, choose **Once**, and choose the time.
5. Choose the account in **Run as**. The list shows the service accounts first.
6. Choose the policy for missed firings and the policy for a previous run that has not ended.
7. Fill in the input form, and click **Create**. The Schedules page then opens and shows
   the new schedule.

To leave the page without a new schedule, click **Cancel**.

The list of workflows holds each workflow, also a workflow that you may not start. The
schedule does not need your permissions. The time of **Once** is in the time zone of
your browser.

The server checks each value when you save. If the account in **Run as** may not start
the workflow, the page names the account and the missing permissions next to the form.
The form keeps your values.

### Change, pause and delete a schedule

Each action is in the [row menu](#the-row-menu) of the schedule.

- To change a schedule, select **Edit** in its row menu. The form opens above the list.
  Change the values, and click **Save**. The page sends only the changed values.
- To stop the firings for a time, select **Pause**. Select **Resume** to start them again.
- To delete a schedule, select **Delete**. A dialog names the schedule. Click **Delete**
  with the name of the schedule in the dialog. The runs that the schedule started stay.

If a different change came first, or a firing has no run yet, the save fails with a
message. Click **Reload the schedule**. The form then shows the current values. Make
the change again, and click **Save**.

After [`zelkova keys reset`](../guides/backup-and-restore.md#a-lost-master-key), nobody
can read the input of an old schedule. The row of such a schedule states this. Select **Edit** in its row menu. Enter the input again, and click **Save**. A change
without a new input fails, and so does **Pause**.

A suspension of the account pauses each schedule that runs as that account. The row
then shows the reason. A reactivation of the account does not resume the schedule.
Reactivate the account or choose a different one. Then select **Resume** in the row menu.

The browser module keeps the schedule of the session check of each browser
connection. Its row states this, and it has only the **Firings** button. Change the
check setting or the owner of the connection instead. After the reactivation of a
suspended owner, save the check setting of the connection again.

### Fire now and the firings

Select **Fire now** in the row menu of a schedule. The schedule starts one run at once,
and the page shows the link of the run. The next due time does not change.

Select **Firings** in the row menu to see the latest firings of a schedule, newest first. A row holds
the due time, the outcome, the link of the run and the error code. The outcome has one
of four values: **Started**, **Skipped: missed**, **Skipped: overlap** or **Failed**.

The page reads `GET /v1/admin/schedules`, `GET /v1/admin/schedules/<id>/firings`,
`GET /v1/admin/schedules/workflows`, `GET /v1/workflows` and
`GET /v1/admin/accounts`. It sends `POST`, `PATCH` and `DELETE` to
`/v1/admin/schedules`, and `POST /v1/admin/schedules/<id>/fire`.

## Secrets

The Secrets page shows the secrets of the instance. An owner and an administrator have
the permission `zelkova:secrets`, so they see the page. If a person without the
permission opens `/admin/secrets`, the page names the missing permission.

The form of the page depends on the secret store:

- With the `database` store, the form has a **Value** field. It is a password field.
  The page sends the value one time, and then clears the field. The page never
  receives or shows a value. For a value with more than one line, such as a PEM key,
  select **The value has more than one line**. A text area then replaces the
  password field.
- With each other store, such as `env` or `1password`, Zelkova keeps only the
  reference of each secret, for example `op://Zelkova/crm-db/password`. The secret
  store holds each value. The form has a **Reference** field. The page never sends,
  receives or shows a value.

The section **Secret store** shows the ID of the secret store and its status: **OK**,
**Unavailable** or **Unknown**. After a failed call, it also shows the error code and
the time. [Secrets and connections](./secrets-and-connections.md) states the secret
store.

The section also shows the master key provider, for example `env` or `gcp-kms`. The
page shows only the ID of the provider. It never shows a key or a key reference.
[The master key](../guides/master-key.md) states each provider.

The table **Secrets** shows each secret with these columns:

| Column | What it shows |
| --- | --- |
| Name | The name of the secret, for example `connection.crm-db` |
| Reference | The reference in the secret store. A reference is not a secret. With the `database` store, the reference is the name of the secret |
| Used by | The parts that use the secret, for example `adapter:crm-db` |
| Last change | The ID of the account that changed the secret last, and the time |
| Last read on this instance | **OK** after a good read. After a failed read, the error code, such as `not_found`. The cell also says if the old value stays in use |

### Set or change a secret

With the `database` store, do these steps:

1. In the section **Set a secret**, type the name of the secret.
2. Type the value in the **Value** field. If the value has more than one line, first
   select **The value has more than one line**.
3. Click **Save**.

The text area shows the value while you type it, so make sure that nobody else can
see your screen. The page sends each line break of the text area as it is. After the
response, the page clears the text area, as it does for the password field.

To replace the value of a secret, select **Change** in its [row menu](#the-row-menu). The form then holds the
name. Type the new value, and click **Save**. After the response, the page
clears the **Value** field. If the save fails, type the value again.

With each other store, do these steps:

1. Put the value in the secret store.
2. In the section **Set a secret**, type the name of the secret.
3. Type the reference of the value in the secret store.
4. Click **Save**.

To change the reference of a secret, select **Change** in its row menu. The form then holds
the name and the reference. Type the new reference, and click **Save**.

With each store, each instance reads the new value or the new reference at once. A
part that uses the secret then opens with the new value, with no restart.

### Reload the secrets

After a change of a value in the secret store, click **Reload**. Each instance then
reads each reference again. The page names each secret whose value changed on this
instance. Without a reload, each instance finds the change at its next check.

### Delete a secret

Select **Delete** in the row menu of the secret. A dialog names the secret. Click the button
that names the secret again to delete it. With the `database` store, Zelkova deletes
the value too. With each other store, the value stays in the secret store. If a part
uses the secret, Zelkova refuses the delete, and the page names each part that uses
it.

The page reads `GET /v1/admin/secrets`. The list refreshes every 15 seconds. The page
reads the master key provider once from `GET /v1/admin/system`. Each administrator can
read that route: a person with at least one `zelkova:` permission.

## Data contexts

The Data contexts page shows each data context and each tool of the application, in
name order. The page only shows them. The application code defines them, so a change
needs a new deploy. Each administrator sees the page: a person with at least one
`zelkova:` permission. If a different person opens `/admin/contexts`, the page shows
that the person does not have the permission.

The section **Data contexts** shows each context with its models and its adapters.
**Not restricted** means that each allowed model can read the results of the context.
For a restricted context, the page names the models that can read its results.
[Restricted contexts](restricted-contexts.md) states the rule. A table then shows
each operation of the context. A row holds the operation name, its permissions, its
effect and the result when a source fails: **Fail** or **Partial result**.

The section **Tools** shows each tool. A row holds the tool name, its description, its
effect, its permissions and whether the tool is safe to repeat.

The page reads `GET /v1/admin/contexts`. That route needs a session and a `zelkova:`
permission. The answer is the same for each administrator. The route records each
refusal as an `access.denied` log entry with the name `admin:contexts`.

## Models

The Models page shows the models, the model budgets and the model usage. An owner and
an administrator have the permission `zelkova:models`, so they see the page. If a
person without the permission opens `/admin/models`, the page names the missing
permission.

### Allow a model

The section **Models** shows each registered model with its kind, its price, its
adapter and its allowed setting. A run can use a model only when both of these states
are correct:

| Column | State | Meaning |
| --- | --- | --- |
| Adapter | **Connected** | The adapter of the model opened. This state does not allow the model |
| Adapter | **Not connected** | The secret store has no key for the model, or its adapter did not open |
| Allowed | **Allowed** | An administrator allowed the model |
| Allowed | **Not allowed** | Each call of the model fails with `model_not_allowed` |

A new model shows **Not allowed**, with a red badge. If an administrator did not allow
one or more models, a notice at the top of the section names them. Click **Allow** in the row of
the model to allow it. Click **Disallow** to stop it. The change applies to the next
model call of each run.

The adapter column also shows the error code of the last failed key read or adapter
open of the model, with its time. A failed key change keeps the current adapter, so a
**Connected** model can also show an error code. To change a model key, send
`PUT /v1/admin/secrets/<name>` through the API.

### Set a budget

The section **Budgets** lists each budget with its scope, its target and its limit in
USD. To set a budget, choose the scope and give the target and the limit. Then click
**Set the budget**. A new limit for the same scope and target replaces the old limit.

| Scope | Target | The limit applies to |
| --- | --- | --- |
| Account, each month | an account ID, or `*` | the model calls of the account in a calendar month |
| Workflow, each month | a workflow name, or `*` | the model calls of the runs of the workflow in a calendar month |
| Each run of a workflow | a workflow name, or `*` | the model calls of one run |

The target `*` is the default for each account or workflow without its own budget.
Click **Remove** in the row of a budget to remove it.
[Model budgets](./model-budgets.md) states how Zelkova uses the budgets.

### Read the usage

The section **Usage** shows the model usage of one calendar month in UTC. The highest
cost comes first. Choose the month and the group: account, workflow or model. Each row
holds the cost, the tokens, the calls and the failed calls. A chat call has no
workflow, so the group of workflows shows it as **Chat, no workflow**.

The page reads `GET /v1/admin/models`, `GET /v1/admin/budgets` and
`GET /v1/admin/usage`. It sends `PUT /v1/admin/models/<name>`, and `PUT` and `DELETE`
to `/v1/admin/budgets/<scope>/<target>`.

## Logs

The Logs page shows the log entries of the instance, newest first. An owner and an
administrator have the permission `zelkova:logs`, so they see the page. If a person
without the permission opens `/admin/logs`, the page names the missing permission.

The page has these filters. Click **Apply** to use them, and **Clear** to remove them.

| Filter | Shows |
| --- | --- |
| Kind | the entries of one kind, for example `admin` or `access.denied` |
| Account ID | the entries of one account, for example `acc_01JD…` |
| Run ID | the entries of one run |
| Workflow | the entries of the runs of one workflow, for example `monthly-sales-report` |
| From | the entries at this time or later |
| Before | the entries before this time |

Click **Show** on an entry to see its details. The details hold `meta`, and the data of
the entry when you may see it. If a fallback model answered a model call, the Name
column names that model. Then `meta` holds `servedBy`, and `costEstimated: true` if
the model had no price. The data of a run goes only to the person who started
the run and to an administrator with `zelkova:runs-all`.

The page reads `GET /v1/admin/logs`. A script with the same session can send the same
request with the query values `kind`, `account`, `run`, `workflow`, `since`, `until`,
`cursor` and `limit`. `kind` takes one or more kinds, with commas between them.

The Workflow filter finds only the entries that hold the name of a workflow. Zelkova
writes that name into the entries of each run. An entry from a version of Zelkova
without the Workflow filter has no name, so the filter does not find it.

### The logs of a run

The page of a run shows the log entries of that run, newest first. The person who
started the run sees them. An administrator with `zelkova:runs-all` sees them too.
A person who can only answer the question of the run does not see the logs.

The page reads `GET /v1/runs/<id>/logs`. The request takes the query values `cursor`
and `limit`. The answer has the same form as the answer of `GET /v1/admin/logs`.

## System

The System page shows the state of the Zelkova installation. Each administrator sees
the page: a person with at least one `zelkova:` permission. The page only shows data.
It refreshes every 15 seconds.

The section **System store** shows two values:

- the master key provider, for example `env` or `gcp-kms`;
- the ID and the time of the last migration that Zelkova applied.

The page shows only the ID of the provider. It never shows a key, a key reference or a
data key. [The master key](../guides/master-key.md) states each provider.

The section **Runs** shows the count of the runs in each status. It also shows the age
of the oldest queued run. A large age tells you that the instances do not start the
queued runs fast enough.

The section **Instances** shows each instance in the database. Zelkova deletes an
instance one day after another instance recovered its runs. Each row
has these columns:

| Column | What it shows |
| --- | --- |
| Instance | the instance ID |
| Host | the host name of the process |
| Version | the version of the application |
| Started | the start time of the instance |
| Last heartbeat | the time of the last heartbeat |
| State | **Live**, **Lost** or **Stopped** |
| Runs | the runs that the instance executed at its last heartbeat |
| Logger | the health of the logger: **OK** or **Degraded**, the buffered entries, the entries that it dropped in the last 5 minutes, and the last failed write |

An instance has the state **Lost** when its last heartbeat is older than
`runtime.instanceTimeout`. Another instance then recovers its runs. An instance has the
state **Stopped** after a clean shutdown. [Deploy an instance](../guides/deploy.md#recovery-of-the-runs-of-an-instance)
states the heartbeat and the recovery.

The sections **Runs** and **Instances** need the permission `zelkova:runs-all`. Each
owner and each administrator has it. A person with a custom set of `zelkova:`
permissions without `zelkova:runs-all` sees only the section **System store**.

The page reads `GET /v1/admin/system`.

## Administrators

The Administrators page lists each person of the instance with their status, their
system role and their second factor. Only an owner has the permission
`zelkova:admins`, so only an owner sees the page. An administrator who is not an owner
does not see it. If such a person opens `/owner/admins`, the page names the missing
permission.

To change the system role of a person, follow these steps:

1. Choose the new role in the row of the person.
2. Click **Change**.
3. Read the confirmation. It names the person and the roles before and after.
4. Click the button with the name and the new role, for example **Make Vera admin**.

The page states these rules:

- The instance keeps at least one active owner. The page shows an error for a change
  of the last active owner. Make a different person an owner first.
- A change to `admin` or `owner` ends each session of the person. The person signs in
  again. When `identity.requireMfaForAdmins` is on, that sign-in needs a passkey or a
  TOTP code. A person with no factor adds one on `/enroll`.
- A change to `member` ends no session. The new permissions apply at the next request.

The **Second factor** column shows the factors of each person:

- **Passkey (2)**: the person has two passkeys.
- **Authenticator app**: the person has a verified TOTP.
- Both names, when the person has both factors.
- **None**: the person has no factor.

When `identity.requireMfaForAdmins` is on, the column marks an owner or an administrator
with no factor: **None: Must enroll at the next sign-in**. That person gets no session
until they add a factor on `/enroll`. The column shows only counts and flags. It never
shows a passkey ID or TOTP data.

The page reads `GET /v1/admin/accounts?kind=person` and sends
`PUT /v1/admin/accounts/<id>/system-role`.
[System roles](identity-and-roles.md#system-roles) states each rule of the change.

## Start a run

The page of a workflow builds a form from the JSON Schema of the workflow input. The
form checks the input in the browser, and the server checks it again. The start
button stops after the first click, so a double click starts one run.

Each submission sends an idempotency key. If no answer arrives, the console sends the
same request again with the same key. The server then returns the run that holds the
key, so only one run starts.

## Follow a run

While a run is unfinished, the page of the run asks the server for changes. The server
answers when the status changes, or after 30 seconds. So the page shows each change
of the status without a reload. The page also reads the sections, the steps and the logs of the
run again when the status changes. The lists refresh every 15 seconds while the
browser tab is visible.

## The diagram of a workflow

If the code of the workflow has [sections](./workflows-and-runs.md#sections), the page of
the workflow shows its diagram below the form. The diagram has one box for each section
and one arrow for each path. An arrow shows the condition of its path as the code states
it. Move the pointer to a long condition to read more of it.

The diagram comes from the code, so it is the same for each person and it needs no run.
The page reads `GET /v1/workflows`.

## The process of a run

The page of a run shows the sections that the run started, under **Process**.
Each section name gives one box, in the order of the first start. A box shows the status
of the section. If a section ran more than one time, the box shows the count, and an
arrow goes back to it.

The person who started the run and an administrator with `zelkova:runs-all` also see the
waits of each section. For the approval of a tool call, the box shows the tool. A person
who can only answer the question of the run sees only the names and the status.

The process shows only the path that the run took. A run with no section shows no
process. The page reads the sections again when the status of the run changes. Before the
end of the run, it also reads them every 15 seconds. The page reads
`GET /v1/runs/<id>/sections`.

## The steps of a run

The page of a run shows each step of the run. A row holds the step name, its status,
its number of attempts and its times. A step has one of three statuses: `completed`,
`retrying` or `failed`. A completed step shows its saved result. A failed or retrying
step shows the error code of its last attempt.

The page shows a result as text or as formatted JSON. Only the person who started the
run and an administrator with `zelkova:runs-all` see the steps. A person who can only
answer the question of the run does not see them.

The page reads the steps again when the status of the run changes. While the run is
unfinished, it also reads them every 15 seconds, because a retry does not change the
status. The page reads `GET /v1/runs/<id>/steps`.

## The restricted models of a run

A run that reads a restricted data context can then use only the models that the
context approves. The page of such a run shows these models in the field **Restricted
to models**. The field comes from `restrictedModels` of `GET /v1/runs/<id>`. Each
person who can see the run sees the field.

If the contexts that the run read approve no common model, the field states **The run
can use no model**. A run that read no restricted context does not show the field.
[Restricted contexts](restricted-contexts.md) states the rule.

## A lost value of a run

After [`zelkova keys reset`](../guides/backup-and-restore.md#a-lost-master-key), nobody
can read the result or the error message of an old run. The page of the run then
states this in place of the value. The list of the runs still shows the run.

The same applies to the result of a step and to the question of an open wait. The
page of the run and the Inbox page state the loss in place of the value. You can still
answer a wait with a lost question.

## Cancel a run

The person who started a run can cancel it while it is unfinished. An administrator
with `zelkova:runs-all` can cancel it too. A person who can only answer the question
of the run does not see the **Cancel run** button.

1. Click **Cancel run**. A dialog names the run and its workflow.
2. Click **Cancel run** with the run ID in the dialog. The run stops.

To close the dialog and change nothing, click **Keep the run**. If your session ended,
the console opens the sign-in page. After the sign-in, the page of the run opens
again, and the run continues. The console does not send the cancel again. Click
**Cancel run** again to cancel the run.

The page of a cancelled run shows the cancel reason:

| Reason | The page shows |
| --- | --- |
| `user` | The starter cancelled the run. |
| `admin` | An administrator cancelled the run. |
| `account-suspended` | An administrator suspended the account of the starter. |
| `upgrade` | A new version of the application does not have this workflow version. |
| `keys-reset` | Nobody can read the input of the run after the loss of its master key. `zelkova keys reset` cancelled the run. |

A reason of a different value shows as text. The page sends
`POST /v1/runs/<id>/cancel` with the body `{}`.

## Connections

The Connections page shows each connection of the application and of your account. Each
person sees the page in the sidebar. The page has two parts:

| Part | Sections | Who sees it |
| --- | --- | --- |
| **Zelkova connects to**, with the [name of the console](#the-name-of-the-console) | Website logins, Data sources, Chat services | A person with `zelkova:adapters`. The owner of a browser connection sees only the section Website logins |
| **Connected as you** | Connected clients, Chat accounts | Each person |

### Website logins

The section **Website logins** shows the browser connections of the application.
[Browser connections](./secrets-and-connections.md#browser-connections) explains them.
The owner of a connection sees it. A person with `zelkova:adapters` sees each
connection.

A row holds the name, the adapter, the allowed origins, the owner and the status. It
also holds the last check and the check setting. The status is **Needs login**,
**Active** or **Expired**. Click the name of a connection to open its page. The page of
an expired connection also shows the time of the expiry.

The page of a connection shows two ways to log in: **Log in here** and **Log in on
your computer**. The owner and a person with `zelkova:adapters` can use both.

### Log in on your computer

1. On the page of the connection, click **Log in on your computer**. Then click
   **Copy the command**.
2. Paste the command into a terminal on your computer, and press Enter. Chrome opens.
   Log in to the site, then press Enter in the terminal.
3. Drop the file that the command printed into the dialog. The dialog shows the result
   of the session check.

The command is `npx -y @zelkovajs/adapter-browser@<version> login --ticket zks1_…`,
with the version of the instance. The command encrypts the file to a one-time key of
the instance. The file works for one upload to this connection in the next 30 minutes.
After the upload or the expiry, the instance deletes the key, so a leftover file is
useless.

The console reads the file only in memory. The dialog and **Upload a session file** on
the page take a dropped file or a chosen file. The command sends no request to the
instance, so it also works behind an identity proxy.

### Log in in the console

The login view shows the screen of the site in the console. The site runs in a browser
on the browser worker, so you do not need a browser on your computer. The owner and a
person with `zelkova:adapters` can open it:

1. Open the page of the connection.
2. Click **Log in here**. The **Log in** link of the Inbox and of a run page
   opens the same view.
3. Click the screen, then log in to the site. Type the user name, the password and the
   one-time code, as on the site itself.

Each click and each key goes to the site. Text from an input method, for
example Korean, goes to the site when you complete each word. The view checks the
login after each new page, and at most once every 5 seconds. When the check passes,
Zelkova saves the session. Each run that waits for the login then continues. The
console then opens the page of the connection, and the page says that the login is
complete.

The view starts with the stored session only for the person of the last login. That
person can, for example, skip a device check of the site. Each other person starts
with an empty browser, and never sees the account of a different person.

The view shows the size of the screen, at most 1280 × 720. The site can open only the
allowed origins of the connection. A link to a different origin shows an error page.

Above the screen, the view has a **Back** button, a **Forward** button and a URL bar.
The URL bar shows the URL of the page on the screen, so you can check the site before
you type a password. You cannot edit the URL bar. **Back** and **Forward** move the page
in its own history. The view turns off each button when the page has no history in that
direction. **Back** and **Forward** also open only the allowed origins.

To paste text, for example from a password manager, click the field on the screen.
Then press Ctrl+V or Cmd+V, or click **Paste**. The paste goes to the focused field of
the site, also after a click on the URL bar or on a button of the view. If the browser
does not let the console read the clipboard, **Paste** shows a message. Then use Ctrl+V or
Cmd+V.

To copy text from the site, select the text on the screen. Then press Ctrl+C or Cmd+C,
or click **Copy**. The view copies the selected text of the page, or the selected part
of a focused field. A password field gives no text, as in a normal browser. The view
then says that the page gave no text. Zelkova writes no copied or pasted text to a log.

When the page is longer or wider than the screen, the view shows a scrollbar. The
scrollbar shows the position of the screen on the page. Drag the scrollbar, or use the
mouse wheel on the screen, to scroll the page.

Some sites open the login form in a popup window. The view then shows the popup and its
URL. When the popup closes, the view shows the page of the site again. A popup can also
open only the allowed origins.

One person at a time can have the view of a connection open. A second person sees the
name of the first person. If you open the view again in a new tab, the new view
replaces the old one.

The view closes, and Zelkova saves nothing, in these cases:

- You click **Cancel**.
- You leave the page or close the tab.
- The time `browser.loginViewTimeout` passes. The default is 10 minutes.
- You can no longer use the view. Zelkova checks this every 5 seconds. The check fails
  when your session ends, or when an administrator suspends your account. It also
  fails when you are no longer the owner and do not hold `zelkova:adapters`.

The view works only with a Chromium browser on the worker. The page opens the WebSocket
`GET /v1/browser-connections/<name>/login-view`. The route accepts only a request from
the origin of the console, with a session.

### Log out

Click **Log out** to delete the session of a connection. The console asks for a
confirmation that names the connection. The status then becomes **Needs login**.

### The owner and the check setting

A person with `zelkova:adapters` also sees the forms **Owner** and **Check setting**
on the page of a connection. The owner must be an active person. The check setting is
a cron expression and a time zone, for example `0 7 * * *` in `Asia/Seoul`. A
connection without an owner cannot get a check setting. If an administrator removes
or suspends the owner, the check setting stays. The page then shows that the check
does not run.

The session is the login of its owner. So a save of a different owner, or of no owner,
deletes the session. The status becomes **Needs login**, and the new owner logs in. A
save of the same owner keeps the session.

The page reads `GET /v1/browser-connections` and `GET /v1/browser-connections/<name>`.
It sends `PATCH /v1/browser-connections/<name>`,
`POST /v1/browser-connections/<name>/session-file-keys`,
`PUT /v1/browser-connections/<name>/session-file` and
`DELETE /v1/browser-connections/<name>/session`. The login view opens
`GET /v1/browser-connections/<name>/login-view`.

### Data sources

The section **Data sources** shows each data and storage adapter of the application. An
owner and an administrator have the permission `zelkova:adapters`, so they see the
section. The old address `/admin/adapters` opens this section. Click the name of an
adapter to open [its page](#the-page-of-a-data-source).

A row holds the adapter name, its kind and the name of its connection
secret. It also holds the status, **Available** or **Unavailable**, and the last error
code with its time. This section only shows the state. To change a connection
credential, change it in the secret store. Then click **Reload** on the
[Secrets](#secrets) page, or set a new reference there. A browser adapter has a link to
the page of its browser connection.

The section reads `GET /v1/admin/connections`. That route needs a session and
`zelkova:adapters`. The list refreshes every 15 seconds. If a refresh fails, the section
keeps the last list and shows the error above it.

### The page of a data source

The page `/data-sources/<name>` shows one adapter. It has three parts:

| Part | What it shows |
| --- | --- |
| **Source** | The system that the adapter reaches. For PostgreSQL, it is the host, the port, the database, the user and TLS. The part also shows the secret name, the status and the last error |
| **What Zelkova can run** | Each operation of the adapter, its effect, and its SQL statement or its request. The heading holds the title of your console. A storage adapter has no operations: workflows and tools can list, read, write and delete its files |
| **What the account can access** | The rights that the source itself gives to the account of the adapter |

The last two parts are different limits. A workflow or a tool can run only the listed
operations. The rights of the account can be wider than the operations. If they are,
reduce them in the source.

Only the PostgreSQL adapter reads the rights of its account. It lists each table and
view on which the user has a right. The list shows a right on some columns only, and it
marks a table with row-level security. It leaves out the system schemas and the functions.
For each other kind of adapter, look at the account in the source.

The page also opens for an unavailable adapter. It then shows the source and the
operations, but not the rights. The page shows no password, and it leaves out each
`fixedQuery` value of an HTTP operation. It shows each SQL statement as the code holds
it, so do not write a secret into a statement.

The page reads `GET /v1/admin/connections/<name>`. That route needs a session and
`zelkova:adapters`. Each load of the page reads the rights from the source, for at most
5 seconds. The page does not refresh itself.

### Chat services

The section **Chat services** shows the chat service adapters of the instance, such as a
Slack bot. An owner and an administrator have the permission `zelkova:adapters`, so they
see the section. The old address `/admin/chat-services` opens this section.

A row shows these values:

| Value | What it is |
| --- | --- |
| Name | The name of the registration |
| Provider | The chat platform, for example `slack` |
| Tenant | The workspace on the platform, or a dash for no tenant |
| Link by email | **Yes** if the adapter can link a platform user by a verified email |
| Status | **Active** or **Revoked** |
| Last used | The last time that the adapter called the instance, or **Never** |

#### Add a chat service

1. In the form **Add a chat service**, type the name and the provider. If the platform has a tenant, type it too.
2. To link a platform user by a verified email, tick the box **Link by verified email
   automatically**.
3. Click **Add**. A dialog shows the credential of the adapter.
4. Click **Copy**, and put the credential in the configuration of the adapter.
5. Click **Close**.

The console shows the credential only once. After you close the dialog, no page and no
response of the API holds it. If you lose the credential, rotate it.

#### Rotate a credential

Select **Rotate** in the [row menu](#the-row-menu) of the adapter. The dialog shows the new credential once, in
the same way. The old credential fails at the next request of the adapter. So give the
new credential to the adapter at once.

#### Revoke a chat service adapter

1. Select **Revoke** in the row menu of the adapter. A dialog names the adapter and
   its provider.
2. Click **Revoke** with the name of the adapter in the dialog.

To close the dialog and change nothing, click **Cancel**. After the revoke, the next
request of the adapter fails. You cannot undo a revoke.

#### Adapters in the instance process

If the setting `chat.adapters` has an entry, the section **Adapters in the instance
process** shows the state of each entry:

| State | What it means |
| --- | --- |
| Running on this instance | This instance runs the adapter. The text gives the ID of the instance |
| Running on a different instance | A different instance holds the lock of the adapter and runs it |
| Off | The first try did not end yet, or the adapter stopped and waits for the next try |
| Failed | The last try or run failed on this instance. The instance tries again 60 seconds later |
| Token refused | The chat service refused a token. The adapter starts again after a change of its secrets |

The column **Last error** shows the error of a failed adapter or a refused token. The
instance removes each token from the error before the page gets it.

The instance that answers the request gives the state. Each instance keeps the state of
its own tries. A failed instance releases the lock, so the next instance tries and gets
its own error. A different instance can show a different state for up to 60 seconds.

The list refreshes every 15 seconds. If a refresh fails, the section keeps the last list
and the values that you typed in the form. It shows the error above them.

The section reads `GET /v1/admin/adapters`. It sends `POST /v1/admin/adapters`,
`POST /v1/admin/adapters/<id>/rotate` and `DELETE /v1/admin/adapters/<id>`.
[Identity and roles](./identity-and-roles.md#chat-service-adapters) states the adapter
routes.

### Connected clients

The section **Connected clients** shows each MCP client that has an active grant for your
account.

A row shows these values:

| Value | What it is |
| --- | --- |
| Client | The name of the client, and its metadata URL |
| Permissions | **All your permissions**, or the list that you ticked on the page **Connect a client** |
| Connected | The time of your consent |
| Last used | The last time that the client called the instance, or **Never** |

The list shows only your own grants. It does not show a revoked grant. The name and
the metadata URL come from the client, so the page shows them as text. The page
loads no logo of the client and shows no link of the client.

#### Revoke the access of a client

If you do not use a client, revoke its access.

1. Click **Revoke** in the row of the client. A dialog names the client and its
   metadata URL.
2. Click **Revoke the access**.

To close the dialog and change nothing, click **Keep the access**. After the revoke,
the next call of the client gets `401`, also with an access token that has not
expired. To connect the client again, start the connection in the client.

The section reads `GET /v1/me/grants`, and it sends `DELETE /v1/me/grants/<id>`.
[Consent and client grants](./identity-and-roles.md#consent-and-client-grants) states
the routes.

### Chat accounts

The section **Chat accounts** shows each chat account that has a link to your account.

A row shows these values:

| Value | What it is |
| --- | --- |
| Chat account | The display name from the chat platform, and the user ID on the platform |
| Provider | The chat platform, for example `slack` |
| Verified by | **Code from the chat**, **Verified email** or **Sign-in with the provider** |
| Linked | The time of the link |

#### Remove the link of a chat account

If a chat account is not yours, or you do not use it, remove its link.

1. Click **Remove** in the row of the chat account. A dialog names the chat account.
2. Click **Remove the link**.

To close the dialog and change nothing, click **Keep the link**. After the removal,
the next message of that chat account does not act as you.

A link with **Verified email** comes from an adapter registration that links by
email. After the removal, Zelkova does not link that chat account by email again. The
dialog states this. To link the chat account again, send a message to the bot from
it. Then follow the link URL in the reply, and send the code to the bot.

The section reads `GET /v1/me/links`, and it sends `DELETE /v1/me/links/<id>`.
[Identity and roles](./identity-and-roles.md#link-a-chat-account) states how to add a link.

## Answer a question

A workflow can stop and ask a person a question, for example an approval. The rule of
the question names who can answer it. The Inbox page lists each run with a question
that you can answer. The list refreshes every 15 seconds while the browser tab is
visible. Home shows the count of these runs.

Click **Answer** on a run to open the page of the run. The page shows the question and
a form from the answer schema of the question. Fill in the form, and click **Send the
answer**. The run then continues.

- The page shows the form only to a person who can answer the question. The starter of
  a run sees the question, but the rule of an approval usually excludes the starter.
- A person who answers a question, and who did not start the run, sees the question.
  That person does not see the result of the run. After the answer, that person cannot
  open the run again.
- If a different person answered first, the server refuses the second answer. The page
  then reads the run again and tells you.

A re-login wait asks a person to log in to a browser connection again. The page of the
run shows its question and a **Log in** link to the login view, and no form. If you
are not the owner and do not have `zelkova:adapters`, the page names the connection and
shows no link. Only a new session ends the wait. The Inbox also lists each expired connection that you own,
with a **Log in** link. A person with `zelkova:adapters` also sees each expired
connection with no active owner.

The page reads `GET /v1/runs?waiting=mine` and sends `POST /v1/runs/<id>/answer`.
[Workflows and runs](./workflows-and-runs.md#answer-a-wait) states the request.

## Safe text

The console shows a run result, a step result and an error message as text. It does not render HTML
from the API. A run result can hold text from a model or from the data of an
organization, so the console treats it as text.

### A question in Markdown

The console always renders the question of a wait as Markdown. The run page and the
Inbox page both render it. A question can hold headings, bold text, lists, links and
tables. A plain question looks the same as plain text, and each line break stays.

A model can write a part of the question, so the console does not trust the text:

- The console removes each raw HTML tag. The text inside the tag stays. A `script`,
  `style` or `iframe` element goes with its content.
- A link keeps its address only for `http`, `https`, `mailto` and a relative address.
  A link with a different scheme, for example `javascript:`, shows only its text.
- An image shows only its alt text. The console loads no image from a question.

A different client, for example a chat adapter, can show the question as plain text.
So write a question that a person can also read without the Markdown render.

## The console and the API

The console reaches the instance only through the `/v1` API and the `/auth` paths of
sign-in. It uses the same session cookie as each other web client. So the console can
do nothing that a script with the same session cannot do. The API checks each
permission, and the console makes no decision about access.

## Related pages

- [Workflows and runs](./workflows-and-runs.md) explains the statuses on the page of
  a run.
- [The first run](../getting-started/first-run.md) starts a run from the console.
- [Build a custom console](../guides/custom-console.md) shows how to build and deploy
  a console of your own.
