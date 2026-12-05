# Run workflows from CI

A service account is an account for a program, such as a CI job or a scheduled task.
It has no password and no session. It gets an access token with OAuth client
credentials, and it calls the HTTP API with that token.

::: warning
Service accounts are new. They can change in a minor version before 1.0.
:::

## Create a service account

An administrator creates the service account and its credentials on the People page
of the console, or through the API. [The console](../concepts/console.md#service-accounts)
states the page. Each request needs a session and the permission `zelkova:accounts`. The system roles
`admin` and `owner` hold it. A caller with an OAuth token gets `403` with
`details.reason = 'session_required'`.

| Request | What it does |
| --- | --- |
| `POST /v1/admin/service-accounts` | Creates a service account. The body holds `serviceName`, `displayName`, and optionally `appRoles`. The answer is `201` with the account. |
| `GET /v1/admin/accounts/<id>/credentials` | Lists the active credentials of the service account: `id`, `clientId`, `createdAt` and `lastUsedAt`. No item holds a secret. |
| `POST /v1/admin/accounts/<id>/credentials` | Issues a client credential to the service account. The answer is `201` with `id`, `clientId` and `clientSecret`. |
| `DELETE /v1/admin/credentials/<id>` | Revokes the credential. The answer is `204`. |

The `serviceName` is unique, for example `nightly-reports`. It uses lowercase
letters, digits, `-` and `_`. A service account always has the system role `member`.
Give it the application roles that its workflows need, and no more. The roles in
`appRoles` also need the permission `zelkova:roles`.

Only the answer of the issue holds `clientSecret`. Zelkova stores only a hash of it,
so copy it at once into the secret store of the CI system. If you lose the secret,
issue a new credential and revoke the old one.

## Replace a credential

A service account holds up to two active credentials. A third issue fails with `409`
and the code `conflict`. So you can replace a credential without a gap:

1. Issue a second credential.
2. Put the new client ID and secret into the CI system.
3. Revoke the old credential.

A revoke applies at once. The next request with a token of the old credential gets
`401`, and the old client gets no new token. Each change writes an `admin` log entry.
The retention job deletes a revoked credential one year after the revoke.

## Get an access token

The CI job sends its client ID and its secret to the token endpoint of Zelkova. Set
`resource` to the address of the HTTP API, `<publicUrl>/v1`:

```sh
curl -s -u "$ZELKOVA_CLIENT_ID:$ZELKOVA_CLIENT_SECRET" \
  -d grant_type=client_credentials \
  -d resource=https://zelkova.example.com/v1 \
  https://zelkova.example.com/auth/oauth2/token
```

The answer holds `access_token`, a JWT that stays valid for 1 hour. It has no refresh
token. When the token expires, request a new one.

## Start a run

Send the token as `Authorization: Bearer <token>`. This request starts the workflow
`monthly-sales-report`:

```sh
curl -s -X POST \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"input":{"month":"2026-11"}}' \
  https://zelkova.example.com/v1/workflows/monthly-sales-report/runs
```

The run records the service account as its starter, with
`via.kind = 'service-credentials'`. The account gets the permissions of its
application roles, as a person does.

## Rules

- A token for `<publicUrl>/v1` works only on the HTTP API. On `/mcp` it gets `401`.
- The token does not work on a `/v1/admin` route. Such a route needs a session, so
  the token gets `403` with `details.reason = 'session_required'`.
- If an administrator suspends the service account, each request gets `403` with
  `details.reason = 'suspended'`. After a reactivation, the same token works again.

## Related pages

- [Identity and roles](../concepts/identity-and-roles.md) states the accounts, the
  roles and the OAuth server.
- [Workflows as APIs](../concepts/workflows-as-apis.md) states the HTTP API of the
  workflows.
