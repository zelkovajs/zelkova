# Read secrets from 1Password

The `1password` secret store reads each secret from a 1Password vault. It uses a
1Password service account. Zelkova only reads the vault. You write each value in
1Password itself. [Secrets and connections](../concepts/secrets-and-connections.md)
explains the secret store.

::: warning
The automated tests of the store use a fake 1Password client. A person ran the store
against a real vault one time, before its first release. Test it with a vault for
tests before you use it in production.
:::

## Install the package

The store is in the package `@zelkovajs/secrets-op`. Install it in the project:

```sh
npm install @zelkovajs/secrets-op @zelkovajs/adapter-kit
```

Without the package, the instance does not start:

```text
ZELKOVA_SECRET_STORE is "1password", but the project has no package @zelkovajs/secrets-op. Install it: pnpm add @zelkovajs/secrets-op
```

## Make a vault and a service account

1. In 1Password, create a vault for Zelkova, for example `Zelkova`.
2. Put each credential of the application in that vault.
3. Create a service account. Give it access to that vault only.
4. Give the service account the read permission only.
5. Save the token of the service account. 1Password shows the token once.

1Password cannot change the permissions of a service account later. A service account
cannot get access to a Personal, Private or Employee vault, or to the default Shared
vault.

Give each deployment its own service account. The terms of use of 1Password forbid a
credential in an open-source project.

## Set the environment

Set these variables on each instance:

| Variable | Value |
| --- | --- |
| `ZELKOVA_SECRET_STORE` | `1password` |
| `OP_SERVICE_ACCOUNT_TOKEN` | The token of the service account |

The store reads the token only from the environment. Let the secret manager of your
platform give it to the instance. Without the token, the instance does not start.

Behind a proxy, set `NODE_USE_ENV_PROXY=1` too. The 1Password SDK sends each request
with `fetch` of Node.js, and `fetch` ignores `HTTPS_PROXY` without that variable.

## Set the reference of a secret

A reference has the form `op://<vault>/<item>/[section/]<field>`. Each part is a name
or an ID:

| Reference | Reads |
| --- | --- |
| `op://Zelkova/crm-db/password` | The field `password` of the item `crm-db` |
| `op://Zelkova/slack/bot/token` | The field `token` in the section `bot` of the item `slack` |
| `op://<vault ID>/<item ID>/password` | The same field, by the IDs of the vault and the item |

Names match without case. A name can hold letters, digits, `-`, `_`, `.` and spaces.
For a name with a different character, use the ID. The store refuses a reference with a
query, such as `?attribute=otp`, because such a value changes at each read.

Set the reference with the API:

```http
PUT /v1/admin/secrets/connection.crm-db
Content-Type: application/json

{ "kind": "connection", "ref": "op://Zelkova/crm-db/password" }
```

If two items have the same name, the read fails with `conflict`. Use the ID of the item
then. A new name of an item in 1Password breaks a reference by name. A reference by ID
does not break.

## A change in 1Password

1Password does not tell Zelkova about a change. So each instance checks the vaults
every `store.secretCheckInterval`. The default is `15m`, and the minimum is `5m`. A
check reads the values again only after a change in a vault.

To use a new value at once, call `POST /v1/admin/secrets/reload`. Each instance then
reads each reference again.

## The rate limits

1Password counts each request of a service account. The smallest daily limit is 1,000
requests for the account, on the Families and Individual plans. All service accounts
of the account share it.

| When | Calls to 1Password |
| --- | --- |
| An instance starts | A sign-in, one list of the vaults and one read of all references |
| A check with no change | One list of the vaults |
| A check after a change, or a reload | One list of the vaults and one read of all references |
| A use of a secret, or the health check | None |

Each instance checks on its own. Three instances at `5m` make 864 checks each day. That
is near the limit of 1,000. If your plan has no higher limit, keep the default
interval.

::: warning A restart loop
An instance signs in to 1Password at each start. In two tests against a real vault, a
start made 9 and 11 HTTP requests. Assume 11 requests for each start.

An instance that fails at startup and restarts each 10 seconds uses 1,000 requests in
about 15 to 19 minutes. That is the hourly limit of each token on the Teams, Families
and Individual plans. On the Families and Individual plans, it is also the daily limit
of the account. On the Teams and Business plans, a loop that runs for some hours also
uses the daily limit of the account. Each deployment of the account then cannot read
1Password until the daily window resets.
:::

To prevent this loss of access, do these steps:

1. In the restart policy of your platform, set a delay between restarts or a maximum
   number of restarts.
2. After each deployment, make sure that the instance started. If it restarts again
   and again, stop it. Then find the cause in its log.
3. To see the use of each limit, run `op service-account ratelimit`.

## Errors

`GET /v1/admin/secrets` gives the code of the last read of each secret. A failed read
keeps the old value in use.

| Code | Cause | What to do |
| --- | --- | --- |
| `unauthenticated` | A wrong or revoked token | Give a valid token in `OP_SERVICE_ACCOUNT_TOKEN`, and restart the instance |
| `permission_denied` | The service account cannot read the vault | Give the service account the read permission on the vault |
| `not_found` | No vault, item, section or field matches the reference | Correct the reference |
| `conflict` | Two or more items or fields match a name | Use the ID in the reference |
| `rate_limited` | The service account hit a rate limit of 1Password | Wait. The hourly limit resets one hour after its first request |
| `source_unavailable`, `timeout` | 1Password did not answer, or it gave a server error (HTTP 5xx) | The store tries 3 times within 30 seconds. The next check reads again |

No message holds the token or a secret value.
