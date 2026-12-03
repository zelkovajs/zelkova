# Read an HTTP API

`HttpApiAdapter` from `@zelkovajs/adapter-http` connects a data context to a REST
API. It sends only the requests that its `operations` list. So a workflow or a model
cannot send a request of its own. Install the package first:

```sh
npm install @zelkovajs/adapter-http
```

## The configuration

| Config | What it does |
| --- | --- |
| `baseUrl` | The fixed base URL of the API, for example `https://api.example.com/v1`. Each operation path goes below it |
| `credentials` | Optional. The name of the stored secret `connection.<credentials>`. Without it, the adapter sends no credential |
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
states how. The secret holds one of two forms:

- A token. The adapter sends it as `Authorization: Bearer <token>`.
- JSON `{ "header": "X-Api-Key", "value": "<key>" }`. The adapter sends the value in
  that header.

`open` sends no request. If the API rejects the credential, the first call fails.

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
| `404` | `not_found` |
| `408`, or no reply before `timeout` | `timeout` |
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
