# Identity and roles

Identity knows who calls the instance. Access management decides what that caller
may do. Each run, each tool call and each model call has a caller.

## Accounts

An account is a person or a service. Each account has a status and one system role.
It can also hold application roles.

| Field | Values |
| --- | --- |
| kind | `person`, `service` |
| status | `invited`, `active`, `suspended` |
| system role | `owner`, `admin`, `member` |
| application roles | the names from the roles file |

A person signs in to the console with an email and a password, or with a passkey. A
person can also turn on two-factor sign-in. A sign-in with the password then also
asks for a code from an authenticator app (TOTP), or for a backup code. A session
lasts 7 days by default. After 10 failed sign-ins in 15 minutes, identity refuses each
sign-in for that email for 15 minutes. A wrong password on **My account**, for example
to turn on two-factor sign-in, counts as a failed sign-in.

Each person adds passkeys and turns on two-factor sign-in on **My account**.
[The console](./console.md#passkeys) states the steps. A person adds a passkey only
with a session younger than 10 minutes, so an old session that someone stole cannot
add one. The admin log records each added or removed passkey and TOTP, and each new
set of backup codes. No entry holds a secret or a code.

### A second factor for administrators

An owner or an administrator needs a passkey or TOTP. A password alone gives such a
person no session. The setting `identity.requireMfaForAdmins` turns this rule on, and
its default is `true`. [Configuration](../reference/configuration.md#identity) lists
the setting.

- If the person has no passkey and no TOTP, a sign-in with the password gets `403`
  with the code `enrollment_required`. The console then opens `/enroll`. There, the
  person adds a passkey or an authenticator app, and the sign-in ends.
- If the person has a passkey and no TOTP, a sign-in with the password gets `403`
  with the code `passkey_required`. The person signs in with the passkey.
- An invited owner or administrator who chooses a password also goes to `/enroll`.
- A change of the system role to `admin` or `owner` ends each session of the person.
  So the next sign-in asks for a factor.
- When an instance starts with the rule on, it ends each session of an owner or an
  administrator with no factor. Such a session started before the rule applied, for
  example before an upgrade. The person signs in again and goes to `/enroll`. The
  admin log records an `account.end-sessions` entry for each person.
- On **My account**, an owner or an administrator cannot remove the last passkey or
  turn off the last TOTP. The answer is `409 conflict`. Add a different factor first.

`/enroll` works for 10 minutes after the sign-in. After that time, sign in again. Only
a person with no factor can use `/enroll`, so a password alone cannot add a factor to
an account that has one.

### Recover a lost factor

A person who lost each passkey and the authenticator app gets a new invitation. An
owner selects **New invitation** in the row menu of the person on the People page. The acceptance of the invitation
deletes each passkey and the TOTP of the account. The person then chooses a password,
and an owner or an administrator adds a factor at `/enroll`. Until the acceptance, the
old factors stay in force. The `invitation.accept` entry of the admin log records the
reset.

A new invitation resets each account in the same way, a member too. A member then
gets a session with the password only.

If the only owner lost each factor, no owner can issue the invitation. Run this
command with access to the database:

```sh
zelkova accounts reset-factors --email <email>
```

The command prints a new invitation URL for the active account. The URL stays valid
for 24 hours. The command writes the `account.reset-factors` entry to the admin log.
[The zelkova command](../reference/cli.md) lists its options and its exit codes.

## Permissions

A permission is a string in the form `<namespace>:<action>`, for example `crm:read`.
A workflow, a tool, an operation of a data context and a model each declare the
permissions that they need. Each model has the permission `model:<name>`, for example
`model:default`.

Two namespaces have a special use:

- `model:` holds the permissions of the models.
- `zelkova:` holds the administrative permissions. Only a system role grants them.

## Models

A model call passes two checks before each model turn:

1. An administrator allowed the model. If not, the call fails with
   `model_not_allowed` and `details.reason = 'not_allowed'`.
2. The caller of the run holds `model:<name>`. If not, the call fails with
   `permission_denied`, and `details.missing` names the permission.

The checks run before each turn, not once for each call. So a change applies to the
next turn of each run that runs at that time.

Each model has an allowed setting in the database. At startup, the instance gives a
new model the setting "not allowed". So a deployed instance does not use a new model
until an administrator allows it. `zelkova dev` and the testing module allow each new
model automatically.

An administrator allows a model through the API. Each request needs a session. A
caller with an OAuth token gets `403` with `details.reason = 'session_required'`.

| Request | What it does | Permission |
| --- | --- | --- |
| `GET /v1/admin/models` | Lists each registered model with `allowed`, `available`, the last error code and time, its capabilities and its price | `zelkova:models` |
| `PUT /v1/admin/models/<name>` | Allows or disallows the model. The body is `{"allowed": true}` or `{"allowed": false}`. The answer is `204`. | `zelkova:models` |

Each change writes an `admin` log entry. [Allow the models](../guides/deploy.md#allow-the-models)
in the deploy guide shows the request. The same permission `zelkova:models` sets the
budgets and reads the usage. [Model budgets and usage](./model-budgets.md) explains them.

## System roles

| System role | Grants |
| --- | --- |
| `member` | no administrative permission |
| `admin` | the administrative permissions for accounts, roles, schedules, adapters, models, secrets, all runs and logs |
| `owner` | the permissions of `admin`, and the permission to manage the administrators |

An administrative permission applies only to a person who signed in with a session.

An owner changes the system role of an account with
`PUT /v1/admin/accounts/<id>/system-role`. [Administer accounts](#administer-accounts) lists the request.
These rules apply to the change:

- Only an owner can change a system role. An administrator gets `403` with
  `details.missing = ['zelkova:admins']`.
- The instance always keeps one active owner. A change of the last active owner
  gets `409 conflict`. Make a different owner first.
- An owner can change their own role when a second active owner exists.
- A change to `admin` or `owner` ends each session of the account. The person must
  sign in again. A change to `member` ends no session, and the new role applies at
  the next request.
- A service account always has the system role `member`. A different role gets
  `400 invalid_input`.
- An invited or a suspended account can get a new system role too.
- Each change writes an `admin` log entry with the action `account.set-system-role`
  and the role before and after. A role equal to the current role writes no entry.

## Application roles

The roles file of the application defines the application roles. Each role grants a
list of permissions. This roles file comes from the example project:

<<< ../../../examples/monthly-sales-report/src/roles.ts

At startup, access management checks the roles file. Each granted permission must
have a declaration in a workflow, a tool, an operation or a model. At least one role
must grant each declared permission. If a check fails, the instance does not start.
A workflow declares a permission in `permissions` or in `answerPermissions`. The
second list holds each permission that only a wait of the workflow uses.
For a model permission without a role, access management gives only a warning.

`zelkova accounts create-owner --role <name>` gives the first owner its application
roles. [The first run](../getting-started/first-run.md) shows the command. After that,
an administrator assigns the roles through the API or the console. The next sections state the
requests.

## Administer accounts

An administrator manages the accounts through the API. Each request needs a session.
A caller with an OAuth token gets `403` with `details.reason = 'session_required'`.

| Request | What it does | Permission |
| --- | --- | --- |
| `GET /v1/admin/accounts` | Lists the accounts, one page at a time. The query takes `status`, `kind`, `role`, `cursor` and `limit`. | `zelkova:accounts` |
| `POST /v1/admin/accounts` | Invites a person. The body holds `email`, `displayName`, and optionally `systemRole` and `appRoles`. The answer is `201` with the account and `inviteUrl`. | `zelkova:accounts` |
| `POST /v1/admin/accounts/<id>/suspend` | Suspends an account and ends its sessions. The body holds `reason`. | `zelkova:accounts` |
| `POST /v1/admin/accounts/<id>/reactivate` | Makes a suspended account active again, or invited if the person never accepted the invitation | `zelkova:accounts` |
| `POST /v1/admin/accounts/<id>/invitation` | Ends the open invitations and issues a new one. The answer holds `inviteUrl`. | `zelkova:accounts` |
| `PUT /v1/admin/accounts/<id>/roles/<role>` | Gives the account an application role from the roles file | `zelkova:roles` |
| `DELETE /v1/admin/accounts/<id>/roles/<role>` | Removes an application role from the account | `zelkova:roles` |
| `PUT /v1/admin/accounts/<id>/system-role` | Gives the account a system role. The body is `{"role": "admin"}`, with `owner`, `admin` or `member`. The answer is `204`. | `zelkova:admins` |
| `GET /v1/admin/roles` | Lists each role of the roles file with its permissions and the accounts that hold it | `zelkova:roles` and `zelkova:accounts` |
| `GET /v1/admin/accounts/<id>/links` | Lists the chat accounts that are linked to the account, the newest first | `zelkova:accounts` |
| `DELETE /v1/admin/links/<id>` | Removes the link of a chat account, and answers `204`. The removal also blocks the automatic link by email of that chat account. | `zelkova:accounts` |
| `GET /v1/admin/link-blocks` | Lists the blocks of the automatic link by email, the newest first, one page at a time. The query takes `cursor` and `limit`. Each item holds the chat account, its `displayName`, the `account` of the removed link, `blockedBy` and `createdAt`. | `zelkova:accounts` |
| `DELETE /v1/admin/link-blocks` | Removes the block of the automatic link by email, and answers `204`. The query takes `provider`, `tenant` and `externalId`. A chat account without a block does not change. | `zelkova:accounts` |

A change to an account with the system role `admin` or `owner` also needs the
permission `zelkova:admins`. An invitation with the system role `admin` or `owner`
needs it too. Only an owner holds it.

Only the response of an invitation holds the invitation URL. No later response holds
it, so give the URL to the person at once. If the URL is lost, issue a new invitation.

An invitation URL stays valid for 7 days. The setting `identity.invitationTtl` changes
this time. [Configuration](../reference/configuration.md#identity) lists the setting.
The invitation of the first owner stays valid for 24 hours.

A deploy can remove a role from the roles file. An account then keeps the role, but
access management ignores it. `GET /v1/admin/accounts` lists such a role in
`unknownRoles`. Remove it with the `DELETE` request.

A program, such as a CI job, uses a service account. [Run workflows from CI](../guides/service-accounts.md)
states how to create one and how to use its credentials.

## Invite a person in the console

The People page of the console at `/admin/people` sends the requests above for you.
You need the permission `zelkova:accounts`. To assign a role, you also need
`zelkova:roles`. An owner and an administrator hold both.

To invite a person, do these steps:

1. Open **People** in the sidebar of the console.
2. Under **Invite a person**, type the email and the name of the person.
3. Select the system role. Keep `member` for a person who only runs workflows.
4. Click **Invite**.
5. In the dialog, click **Copy**, and give the URL to the person.
6. Click **Close**.

The dialog shows the invitation URL only once. After you close the dialog, you cannot
see the URL again. The person opens the URL, chooses a password and signs in.

If the person loses the URL, open the row menu of the person. Then select **New invitation**.
The old URL then stops. A person who forgets the password gets a new invitation in the same way. The
acceptance of the new invitation also deletes the passkeys and the TOTP of the person.
[Recover a lost factor](#recover-a-lost-factor) states the rule.

To assign an application role, do these steps:

1. Find the row of the person in the list.
2. In the column **Application roles**, select a role from the roles file.
3. Click **Assign**.

The role applies from the next request of the person. To remove a role, click **×**
next to its name. A role that the roles file no longer defines shows as `unknown`.
Access management ignores such a role. Remove it with **×**.

To suspend an account, open its row menu. Then select **Suspend**. The console asks you to confirm,
and it names the account. Type the reason, and click the button that names the person.
The person cannot sign in, and Zelkova cancels the unfinished runs of the person. To undo the
suspension, click **Reactivate**.

## OAuth for MCP clients

Identity is the OAuth 2.1 authorization server of the instance. An MCP client, such as
Claude Code, uses it to get a token for a person. The issuer is `<publicUrl>/auth`.

| Path | What it does |
| --- | --- |
| `/.well-known/oauth-authorization-server/auth` | The authorization server metadata (RFC 8414) |
| `/.well-known/oauth-protected-resource/mcp` | The metadata of the MCP resource `<publicUrl>/mcp` (RFC 9728) |
| `/auth/oauth2/authorize` | Starts the authorization. It sends the person to `/sign-in` or to `/consent`. |
| `/auth/oauth2/token` | Gives the access token and the refresh token |
| `/auth/oauth2/revoke` | Revokes a token |
| `/auth/jwks` | The public keys that sign the access tokens |

A client identifies itself with a Client ID Metadata Document. Its client ID is the
HTTPS URL of that document. Identity reads the document at the first authorization
request of the client. Identity refuses a client ID on `http://localhost` or on a
private address. Identity has no dynamic client registration and no endpoint that
creates a client.

The client uses the authorization code flow with PKCE, with the method `S256` only.
The only scopes are `zelkova` and `offline_access`. Zelkova's permissions are never
OAuth scopes. The client names the resource that it wants in the `resource` parameter:
`<publicUrl>/mcp` or `<publicUrl>/v1`. The access token is a JWT for that resource only.

An access token stays valid for 1 hour. A refresh token stays valid for 30 days, and
it works once. Each use gives a new refresh token. The settings
`identity.oauth.accessTokenTtl` and `identity.oauth.refreshTokenTtl` change these
times. [Configuration](../reference/configuration.md#identity) lists the settings.

### Consent and client grants

At the consent page, the person sees the name of the client and a list of their own
permissions. Each box is ticked. The list holds no `zelkova:` permission, because a
client never gets one. The person can clear a box, and then allow or deny the client.

If the person allows the client, identity records a client grant. The grant holds the
permissions that the client can use for the person:

- If the person keeps each box ticked, the grant follows the roles of the person. A
  new role later gives the client the new permissions too.
- If the person clears a box, the grant holds only the ticked permissions. A new
  role later does not add a permission to the grant.

Each account has one active grant for each client. A second consent for the same
client replaces the permissions of the active grant.

A person reads and revokes their own grants through the HTTP API. These routes need a
session. A caller with an OAuth token gets `403` with
`details.reason = 'session_required'`.

| Route | What it does |
| --- | --- |
| `GET /v1/me/grants` | Lists the grants of the caller, the newest first. The list also holds the revoked grants. |
| `DELETE /v1/me/grants/<id>` | Revokes the grant, and answers `204`. A grant of a different person gives `404`. |

A revoke deletes the refresh tokens of the client for the person, so the client
cannot get a new access token. At the next authorization, the person sees the
consent page again. Identity writes an `admin` log entry for each revoke. The
retention job deletes a revoked grant one year after the revoke.

### Access tokens on each request

An entry point checks an access token on each request. The token must have a valid
signature from `/auth/jwks`, and it must not be expired. Identity allows 60 seconds of
clock leeway. The audience of the token must be the resource of the entry point:
`<publicUrl>/v1` for the HTTP API, and `<publicUrl>/mcp` for MCP.

Identity then reads the active client grant of the person for the client. So a revoke
applies at once, also to an access token that has not expired. A suspended account
gets `403` with `details.reason = 'suspended'`. After a reactivation, the same token
works again. A valid request sets the last use time of the grant, at most once a
minute.

## Chat service adapters

A chat service adapter, such as a Slack bot, lets a person use Zelkova from a chat platform.
An administrator registers each adapter, and identity gives it a credential. The
adapter then acts for each platform user that has a link to an account.

An administrator manages the registrations through the API. Each request needs a
session and the permission `zelkova:adapters`. The system roles `admin` and `owner`
hold it.

| Request | What it does |
| --- | --- |
| `GET /v1/admin/adapters` | Lists the registrations, the newest first. The list also holds the revoked registrations. |
| `POST /v1/admin/adapters` | Registers an adapter. The body holds `name`, `provider`, and optionally `tenant` and `autoLinkByEmail`. The answer is `201` with the registration and `credential`. |
| `POST /v1/admin/adapters/<id>/rotate` | Gives the adapter a new credential. The old credential stops at once. |
| `DELETE /v1/admin/adapters/<id>` | Revokes the registration. The next request of the adapter fails. The answer is `204`. |

The `name` is unique, also among the revoked registrations. The `provider` names the
platform, for example `slack`. The `tenant` names the workspace of the platform, for
example the Slack team ID. Keep it empty when the user IDs of the platform are global.

Only the response of the registration or of the rotation holds the credential.
Identity stores only a hash of it, so give the credential to the adapter at once. The
credential starts with `zka_`. Each change writes an `admin` log entry, and the
retention job deletes a revoked registration one year after the revoke.

The adapter sends the credential as `Authorization: Bearer <credential>`. It names the
platform user in the `Zelkova-Platform-User` header. Identity then checks these
conditions on each request:

1. The registration of the credential is active. If not, the answer is `401`.
2. The platform user has a link to an account on the provider and the tenant of the
   registration. If not, the answer is `401` with `details.reason = 'not_linked'`.
3. The account is active. A suspended account gets `403` with
   `details.reason = 'suspended'`.

A request of an adapter gets the permissions of the linked account, but no `zelkova:`
permission. So an adapter on a `/v1/admin/` route gets `403` with
`details.reason = 'session_required'`, also for an owner. A run that an adapter starts
records `via.kind = 'adapter'` and the linked account.

### Link a chat account

A link connects one platform user, such as a Slack user, to one Zelkova account.
Identity creates a link only when the person proves that they hold both accounts.

A person links a chat account from the chat in these steps:

1. Send a message to the bot. The bot replies with a link URL `<publicUrl>/link/<token>`.
2. Open the URL, and sign in to Zelkova.
3. Make sure that the page names your chat account. Then confirm.
4. Send the six-digit code from the page to the bot, from the same chat account.

The URL stays valid for 15 minutes. The setting `identity.linkChallengeTtl` changes
this time. A new URL for the same platform user stops the old URL. An expired or used
URL gives `404`.

A code from a different platform user does not link. After five wrong codes, the URL
stops, and the person must ask the bot for a new URL. Identity stores only a hash of
the token and of the code.

A person can also link a chat account from the console. The section **Chat accounts**
of the Connections page shows a button for each chat service of the setting
`identity.linkProviders`, such as **Connect Slack for chat**. Without the setting, the
section shows no button.

1. Select the button. The console opens the sign-in page of the chat service.
2. Sign in to the chat service.
3. The chat service returns to `<publicUrl>/account/link-callback`. The console then
   opens the Connections page, which shows the new link.

This link has `verifiedVia: 'oauth'`. The sign-in stays valid for 10 minutes, and the
console can use it only one time. Only the same Zelkova account can end it.
[Connect Slack](../guides/slack.md#connect-slack-from-the-console) states the setup.

#### Chat services for the link from the console

Each entry of `identity.linkProviders` has the keys `provider`, `issuer`, `clientId`
and `clientSecret`. `clientSecret` names a stored secret, such as
`identity.link.discord`. Never put the client secret itself in the configuration. In
each service, add the redirect URL `<publicUrl>/account/link-callback`.

| `provider` | Sign-in | `issuer` | The link that the sign-in gives |
| --- | --- | --- | --- |
| `slack` | Sign in with Slack, scopes `openid profile` | Optional. The default is `https://slack.com` | The Slack user ID, and the team ID as tenant |
| `discord` | Discord OAuth2, scope `identify` | Optional. The default is `https://discord.com` | The Discord user ID, and no tenant |
| `oidc` | A generic OpenID Connect provider, scopes `openid profile` | Required. The issuer URL of the provider | The `sub` claim, and the `iss` claim, the issuer URL, as tenant |

Each provider occurs one time in the list. An adapter registration matches a link
only with the same provider and tenant. So register a Discord adapter with the
provider `discord` and no tenant. Register the adapter of a chat service with a
generic OpenID Connect sign-in with the provider `oidc` and the `iss` value as tenant.
The `sub` claim is unique only inside one issuer, so the link keeps the issuer.

For an `oidc` entry, set the client authentication method of the provider to
`client_secret_basic`. Zelkova sends the client ID and the client secret in an HTTP
Basic header.

A registration with `autoLinkByEmail` links a platform user without these steps. The
adapter sends the email that the platform verified in the `Zelkova-Verified-Email`
header. If one active person account has that email, identity links the platform user
on that request. Otherwise the answer is `401` with `details.reason = 'not_linked'`.

A platform user has a link to one account only. If it has a link to a different
account, the new link gives `409` with the code `conflict`. The error does not name
the other account.

A person reads and removes their own links through the HTTP API:

| Route | What it does |
| --- | --- |
| `GET /v1/me/links` | Lists the links of the caller, the newest first |
| `POST /v1/me/links` | Starts a link from the console. The body is `{ "provider": "slack" }`. The answer holds the `url` of the sign-in page. It needs a session. |
| `POST /v1/me/links/callback` | Ends the link with the `state` and the `code` of the sign-in, and returns the link. A wrong, used or expired `state` gives `404`. It needs a session. |
| `DELETE /v1/me/links/<id>` | Removes the link, and answers `204`. A link of a different person gives `404`. |
| `GET /v1/me/link-challenges/<token>` | Reads the chat account of a link URL. It needs a session. |
| `POST /v1/me/link-challenges/<token>/confirm` | Confirms the link, and returns the six-digit code. It needs a session. |

After a removal, the next request of the adapter for that platform user gives `401`
with `details.reason = 'not_linked'`. The removal also blocks the automatic link by
email for that chat account. So on a registration with `autoLinkByEmail`, a request
with a verified email that matches does not make a new link. The chat account gets
the reply for a chat account without a link.

The link with the six-digit code and the link from the console still work, because the
person starts them. Each one removes the block. An administrator can also remove the block, with
`DELETE /v1/admin/link-blocks` or on the People page of the console. The People page
lists each block with `GET /v1/admin/link-blocks`. Application code
can call `app.modules().identity.links.unblock`. Identity writes an `admin` log entry
for each link, for each removal and for each removal of a block.

## Effective permissions

The effective permissions of a caller are the grants of its system role and of each
of its application roles. For a caller with an OAuth token, access management keeps
only the permissions of the client grant, and no `zelkova:` permission. A suspended
account has no permissions. The suspension also
cancels each unfinished run of the account.

If a caller lacks a permission, access management refuses the action with the error
code `permission_denied`. The error lists the missing permissions. Access management
also writes a log entry for each denial.

Access management computes the permissions again for each request and for each
execution of a run. So a role change applies from the next request.

## Related pages

- [Workflows and runs](./workflows-and-runs.md) explains the permissions of a
  workflow.
- [Secrets and connections](./secrets-and-connections.md) explains the permission
  for secrets.
