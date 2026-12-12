# Read an HTTP API

`HttpApiAdapter` from `@zelkovajs/adapter-http` connects a data context to a REST
API. It sends only the requests that its `operations` list. So a workflow or a model
cannot send a request of its own. Install the package first:

```sh
npm install @zelkovajs/adapter-http @zelkovajs/adapter-kit
```

## The configuration

| Config | What it does |
| --- | --- |
| `baseUrl` | The fixed base URL of the API, for example `https://api.example.com/v1`. Each operation path goes below it |
| `credentials` | Optional. The name of the stored secret `connection.<credentials>`. Without it, the adapter sends no credential |
| `oauth` | Optional. `{ tokenUrl }`: the fixed URL of the OAuth token endpoint. Use it for an API that accepts only a short-lived access token |
| `timeout` | Optional. The longest time of one request, for example `10s`. The default is `30s` |
| `operations` | The named requests. The next table states the fields of each one |

Each operation has these fields:

| Field | What it does |
| --- | --- |
| `method` | `GET`, `POST`, `PUT`, `PATCH` or `DELETE` |
| `path` | A path template below `baseUrl`, for example `/customers/:id`. A `:name` at the start of a segment sends the input field `name` |
| `input` | A `z.object` schema of the input |
| `query` | Optional. The input fields that go to the query |
| `body` | Optional. The input fields that go to the JSON body. A `GET` operation has no body |
| `fixedQuery` | Optional. Query fields with a fixed value. A caller cannot change them |
| `output` | Optional. A schema. The adapter checks the reply body against it |
| `effect` | `read` or `write` |

Each input field goes to exactly one place: the path, `query` or `body`. If a field
goes to no place or to two places, the adapter does not start. If a field of
`fixedQuery` has the name of an input field, the adapter does not start.

## Example: a read operation

This example reads the Vercel Web Analytics API. The workflow gives the time range.
The project and the team are in `fixedQuery`, so a caller cannot read a different
project:

<<< ../../../packages/adapter-http/test/adapter.test.ts#http-adapter

A call of `visitsCount` sends this request, with the token in the `Authorization`
header:

```
GET https://api.vercel.com/v1/query/web-analytics/visits/count?projectId=prj_example&teamId=team_example&from=2026-11-01&to=2026-12-01
```

The adapter returns the parsed JSON body of the reply. An empty body is `null`.

## The credential

Store the credential as the secret of the connection, for example
`connection.vercel`. [Secrets and connections](../concepts/secrets-and-connections.md)
states how. Without `oauth`, the secret holds one of two forms:

- A token. The adapter sends it as `Authorization: Bearer <token>`.
- JSON `{ "header": "X-Api-Key", "value": "<key>" }`. The adapter sends the value in
  that header.

With `oauth`, the secret holds a third form:

- JSON `{ "clientId": "...", "clientSecret": "...", "refreshToken": "..." }`. The
  adapter gets an access token from the refresh token, and sends it as
  `Authorization: Bearer <token>`. The next section states how.

`open` sends no request. If the API rejects the credential, the first call fails.

## An OAuth access token

Some APIs accept only a short-lived OAuth access token. The YouTube Analytics API is
one. For such an API, give `oauth` with the URL of the token endpoint:

<<< ../../../packages/adapter-http/test/oauth.test.ts#http-oauth

The token URL is in the code, not in the secret. So a person who can change the secret
cannot send the refresh token to a different host.

The adapter does these steps:

1. At the first call, it sends the refresh token to the token endpoint. It gets an
   access token.
2. It keeps the access token until shortly before the `expires_in` of the reply. Then
   it gets a new one. Calls at the same time share one request to the token endpoint.
3. If the API answers `401` to a kept token, the adapter gets a new token once. Then
   it sends the request once again.
4. If the token endpoint sends a new refresh token, the adapter uses it until the
   adapter closes. It does not change the stored secret.

If the token endpoint refuses the refresh token, the call fails with
`source_unavailable` and the reason `credential_rejected`. Run the login command
again, and store the new secret. An error holds no access token, no client secret and
no refresh token.

### Get the refresh token

The command `zelkova-http login` gets the first refresh token. First, make an OAuth
client at the provider. Write its client ID and its client secret in a JSON file:

```json
{ "clientId": "<client ID>", "clientSecret": "<client secret>" }
```

The command also reads the client secret file of a Google client of the type "Desktop
app". Then run the command. This example asks Google for the YouTube Analytics scope:

```sh
npx @zelkovajs/adapter-http login --client client.json \
  --authorize-url 'https://accounts.google.com/o/oauth2/v2/auth?access_type=offline&prompt=consent' \
  --token-url https://oauth2.googleapis.com/token \
  --scope https://www.googleapis.com/auth/yt-analytics.readonly > http-secret.json
```

| Option | What it does |
| --- | --- |
| `--client` | The JSON file of the OAuth client |
| `--authorize-url` | The URL of the consent page. The command keeps its query, and adds the fields of the flow |
| `--token-url` | The URL of the token endpoint. Use the same URL as `oauth.tokenUrl` |
| `--scope` | Optional. One scope. Give the option once for each scope |
| `--port` | Optional. The port of the redirect address `http://127.0.0.1:<port>`. Give it if the provider accepts only a registered redirect address |
| `--manual` | Optional. Read the redirect address from the standard input. The next section states how |

Google sends a refresh token only with `access_type=offline` in the authorize URL. A
different provider can need a different field. Read the documentation of the provider.

The command prints a URL. Open the URL in a browser, sign in, and allow the access.
The browser then returns to the command on `127.0.0.1`. The command writes the secret
JSON to its standard output.

1. Store the content of `http-secret.json` as the secret of the connection, for
   example `connection.youtube`.
2. Delete `http-secret.json` and `client.json` from your computer.

### Log in on a remote computer

The command waits for the browser on `127.0.0.1` of its own computer. If you connect
to the computer remotely, the browser cannot reach the command. Then use one of these
two ways:

- Add `--manual`. The command then starts no server on `127.0.0.1`.
- Forward the port of the command with an SSH tunnel. The command prints the port and
  the `ssh -L` command when it waits.

With `--manual`, do these steps:

1. Open the URL that the command prints. Sign in, and allow the access.
2. The provider sends the browser to `http://127.0.0.1:<port>`. No server listens
   there, so the browser shows an error page. This is correct.
3. Copy the full address from the address bar of the browser.
4. Paste the address into the command, and press Enter.

The command reads the code from the address, and writes the secret JSON to its
standard output. It refuses an address from a different login, an address with an
error and an address with no code.

## Rules of the adapter

- The base URL is fixed. The adapter URL-encodes each path value, so a value cannot
  add a segment, a query or a host.
- A path value that is empty, `.` or `..` fails with `invalid_input`.
- The adapter does not follow a redirect. A `3xx` status fails with `internal`.
- A `write` operation sends the idempotency key of the call in the
  `Idempotency-Key` header. Then the API can drop a repeated request.
- An abort of the run stops the request.
- An error holds the operation name and the status. It holds no URL, no query value,
  no header and no body. So no token goes to a log.

## The errors

| Reply | Error |
| --- | --- |
| `400` or `422` | `invalid_input` |
| `401` or `403` | `source_unavailable`, with the reason `credential_rejected` |
| The token endpoint refuses the refresh token or the client | `source_unavailable`, with the reason `credential_rejected` |
| `404` | `not_found` |
| `408` | `source_unavailable`, with the reason `request_timeout`. The step tries again |
| No reply before `timeout` | `timeout`. The step does not try again |
| `409` | `conflict` |
| `429` | `rate_limited`. If the API sends `Retry-After`, the runtime waits that time before a retry |
| `5xx`, or a network error | `source_unavailable` |
| A body that is not JSON, or that fails `output` | `internal` |
| Each other status | `internal` |

## Related pages

- [Secrets and connections](../concepts/secrets-and-connections.md) states how to
  store the credential.
- [Write an adapter](./write-an-adapter.md) states how to write an adapter for a
  different system.
