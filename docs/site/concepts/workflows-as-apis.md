# Workflows as APIs

Each workflow of an application is also an endpoint of the HTTP API. A program can
start a run, follow it and read its result. So one Zelkova instance can be the API
server for many workflows at the same time.

This page explains the concept, and it shows a client program in TypeScript. The code
samples come from the example
[`examples/api-client`](https://github.com/zelkovajs/zelkova/tree/staging/examples/api-client).
A test runs that client against a real instance, so each sample works with this
version.

::: warning
The `/v1` API can change in a minor version before 1.0. The release notes name each
such change. Read them before you update Zelkova.
:::

## One workflow, one endpoint

A workflow has a name and a zod schema for its input. These two values define an
endpoint: `POST /v1/workflows/<name>/runs` with a body that matches the schema. The
workflow needs no route, no controller and no handler.

This workflow asks an approver to approve an expense:

<<< ../../../examples/api-client/src/workflows/expense-approval.workflow.ts#workflow

The caller must hold `expenses:submit` to start a run. The wait names the permission
`expenses:approve`, so only an approver can answer it. The workflow declares that
permission in `answerPermissions`. A role can grant only a declared permission.

The application module lists its workflows. The instance serves each one through the
same API. Each workflow gets these features without more code:

- Authentication and access checks. The caller must hold each permission in
  `permissions`.
- Input validation. The instance checks the input with the zod schema before it
  writes the run.
- Idempotency. A retry with the same `Idempotency-Key` starts no second run.
- Durable execution. Each step saves its result, and a failed step tries again. A run
  continues after a restart of the instance.
- Logs and run history. The instance keeps each run with its status, its steps and
  its logs.
- Runs that wait for a person. A workflow can stop at a question, and a different
  person can answer it.

[Workflows and runs](./workflows-and-runs.md) explains the steps, the retries and the
statuses of a run.

## Compare it with a usual API server

In a usual API server, you write each endpoint yourself. Zelkova does a part of that
work for each workflow.

| Task | A usual API server | Zelkova |
| --- | --- | --- |
| A route for each operation | You write a route and a handler | The workflow name is the route |
| Input validation | You validate the body in each handler | The zod schema of the workflow |
| Authentication | You add a middleware | The instance authenticates each `/v1` request |
| Access checks | You check the roles in each handler | The `permissions` of the workflow, and the roles of the account |
| Retries of a request | You store and compare a request key | The `Idempotency-Key` header |
| Long work | You add a job queue and a status endpoint | Each run is a job with a status |
| A failure in the middle | You write the recovery | Each finished step keeps its result, and the run continues |
| An approval by a person | You store the state and add endpoints | `ctx.waitForInput` and `POST /v1/runs/<id>/answer` |
| An audit record | You write logs yourself | The log holds each request, change of status, step and wait |

Zelkova is not the best choice for each endpoint. Each start writes a run to the
database, and the result comes in a second request. So a usual API server is better
for these cases:

- a fast, synchronous read, for example a search box that answers in milliseconds;
- a high rate of small requests, because Zelkova limits the run starts of each
  account;
- a stream of data, for example a file download or server-sent events;
- a public endpoint without an account.

Use a workflow for a job that takes time, needs an access check, can fail in the
middle or needs a decision from a person.

## Start a run

To start a run, send `POST /v1/workflows/<name>/runs` with the body `{ "input" }`.
Send an `Idempotency-Key` header with a new value for each operation. The key holds 1
to 255 printable ASCII characters.

<<< ../../../examples/api-client/src/client.ts#start-run

The server answers `202` with the run for a new run. The `Location` header holds the
path of the run: `/v1/runs/<id>`. If a run with the same key exists, the server
answers `200` and returns that run. So the client can send the request again after a
lost response.

The server checks the request before it writes the run. An input that does not match
the schema gets `400` with the code `invalid_input`. A caller without a permission
gets `403` with the code `permission_denied`.

## Follow a run

The first response holds the run with the status `queued`. To read the run, send
`GET /v1/runs/<id>`. Add `?wait=<seconds>` to wait on the server for a change. The
longest wait is 30 seconds, and a larger value counts as 30.

Also add `status=<status>` with the status that the client knows. The server then
answers when the status changes, or after the wait time. The client sends the next
request after each answer:

<<< ../../../examples/api-client/src/client.ts#follow-run

The loop stops when the run finishes or waits for an answer. A finished run has the
status `succeeded`, `failed` or `cancelled`, and it does not change again. Only the
starter of the run and an administrator in a session read its `result`.

## Runs that need a person

A run can stop at a wait. Then its status is `waiting`, and the field `wait` of the
run holds the question:

| Field | What it holds |
| --- | --- |
| `wait.id` | The ID of the wait. The answer must name it |
| `wait.question` | The text that the person reads |
| `wait.answerSchema` | The JSON Schema of the answer |
| `wait.timeoutAt` | The time limit of the wait, or `null` |
| `wait.mayAnswer` | `true` if the caller may answer this wait |

A person who may answer finds the run with `GET /v1/runs?waiting=mine`. To answer,
send `POST /v1/runs/<id>/answer` with the body `{ "waitId", "value" }`:

<<< ../../../examples/api-client/src/client.ts#answer

The server checks the value against the answer schema. A value that does not match
gets `invalid_input`. A person who may not answer gets `permission_denied`. If the
wait closed before the answer, the server answers `409` with the code `conflict`.

This test shows the full flow. Ada starts a run, and the run waits. Bob is an
approver, so he answers the wait. Then Ada reads the result:

<<< ../../../examples/api-client/test/client.test.ts#flow

A person can also answer the wait in the console. The console reads the same
`waiting=mine` list. [Answer a wait](./workflows-and-runs.md#answer-a-wait) states
each rule of an answer.

## Callers

Each `/v1` request needs a credential. This version accepts an OAuth access token
for the resource `<publicUrl>/v1`, and the session cookie of a person.

| Caller | How it authenticates | Available |
| --- | --- | --- |
| A person in a browser or a console | The session cookie from `POST /auth/sign-in/email` | Now |
| A program with an OAuth grant | `Authorization: Bearer <token>`, with a token for `<publicUrl>/v1` | Now |
| A program that acts for a person | The session cookie of that person | Now |
| An MCP client, such as an AI assistant | An OAuth token for the resource `mcp` | Milestone 3 |
| A chat service adapter, such as a Slack bot | `Authorization: Bearer zka_...` and the `Zelkova-Platform-User` header | Now |
| A service account | `Authorization: Bearer <credential>` | Milestone 4 |

The server tries the `Authorization` header first. If the request has the header, the
server does not read the cookie. A header that is not a bearer token gets `401` with
`details.reason` `unsupported_credential`. A chat service adapter credential (`zka_...`) without
the `Zelkova-Platform-User` header gets `401` with `details.reason`
`platform_user_required`. [Chat service adapters](./identity-and-roles.md#chat-service-adapters) states
the checks.

### A program with an OAuth token

A program gets an access token from the OAuth server of the instance. The person signs
in and allows the program on the consent page. In the token request, the program
sends `resource=<publicUrl>/v1`. [OAuth for MCP clients](./identity-and-roles.md#oauth-for-mcp-clients)
states the flow.

The program sends the token in the header `Authorization: Bearer <token>`. A bearer
request needs no `Origin` header. The server checks these items on each request:

- the signature of the token, and its expiry, with 60 seconds of clock leeway;
- the resource of the token: a token for `<publicUrl>/mcp` gets `401`;
- the client grant of the person for the program: a revoked grant gets `401` at once;
- the account: a suspended account gets `403` with `details.reason` `suspended`.

The program acts with the permissions of its grant. Routes that need a session refuse
the token with `403` and `details.reason` `session_required`. A run that the program
starts records the grant ID and the client name in its caller.

### A program with a session

A program signs in with the email and the password of an account. The response sets
the session cookie. The program keeps the cookie and sends it with each request:

<<< ../../../examples/api-client/src/client.ts#sign-in

For each request other than `GET` and `HEAD`, the server checks the `Origin` header
of a cookie request. The header must hold the origin of `server.publicUrl`, or an
origin in `server.allowedOrigins`. Otherwise the server refuses the request with
`403` and `details.reason` `origin`. A browser sets this header itself. A program
must set it:

<<< ../../../examples/api-client/src/client.ts#request

A session stays valid for `identity.session.lifetime` after it starts or extends.
When a request extends the session, the response sets a new cookie. The client above
keeps the last cookie. After a `401`, the program must sign in again.

::: warning
The program acts as the person, with each permission of that person. Give the program
its own account with only the roles that it needs. Keep the password in a secret
store, not in the code. Service accounts in milestone 4 replace this method.
:::

## The same workflow, many entry points

Each entry point starts a workflow through the same router. The router checks the
permissions and the input, and it writes the run. So a workflow has the same rules
for each caller. The field `trigger` of a run names the entry point.

| Entry point | `trigger` | Available |
| --- | --- | --- |
| The HTTP API, also from the console | `api` | Now |
| MCP, at `POST /mcp` | `mcp` | Milestone 3 |
| [Scheduled runs](../guides/schedules.md) | `schedule` | Now |
| Chat channels, such as Slack | `chat` | Milestone 4 |

The built-in console is also a client of the HTTP API. It can do nothing that a
program with the same session cannot do. [The console](./console.md#the-console-and-the-api)
explains this rule.

## Typed clients

The package `@zelkovajs/core/contracts` exports the body type of each `/v1` route.
For example, `RunView` is the body of `GET /v1/runs/<id>`, and `RunPage` is the body
of `GET /v1/runs`. Import the types with `import type`, so the client takes no
server code:

<<< ../../../examples/api-client/src/client.ts#types

The `ErrorCode` type lists each code of an error body. The table of codes is in
[Build a custom console](../guides/custom-console.md#errors). That guide also lists
the type of each route.

The input type of a workflow comes from its zod schema. If the client and the
application share code, import the schema type, for example `ExpenseInput`. Otherwise,
`GET /v1/workflows` returns the input schema of each workflow that the caller may
start, as a JSON Schema. The [OpenAPI description](#the-openapi-description) holds
the same schemas.

## The OpenAPI description

`GET /v1/openapi.json` returns an OpenAPI 3.1 description of the API. A tool can make
a client, a form or a test from it. The request needs a credential, as each other
`/v1` request does.

The server writes a different document for each caller. The document lists only the
routes and the workflows that the caller may use:

- Each workflow that the caller may start gets its own path:
  `POST /v1/workflows/<name>/runs`. The `input` field of the request body holds the
  JSON Schema of the workflow input. This schema is the same as the `inputSchema` of
  `GET /v1/workflows`.
- The document lists no workflow that the caller may not start.
- A route that needs a session has the extension `x-zelkova-session-only: true`. A
  caller without a session, such as a program with an OAuth token, does not see these
  routes.
- An administration route also needs its `zelkova:` permission. For example, a member
  without `zelkova:accounts` does not see `/v1/admin/accounts`.
- The chat route `POST /v1/threads/{thread}/messages` takes only a session caller
  and a chat service adapter. A program with an OAuth token or a service credential does not
  see it.

The document states the parts that each route shares:

| Part | Where the document states it |
| --- | --- |
| The session cookie | The security scheme `session`, with the name of the cookie |
| The OAuth access token for the resource `<publicUrl>/v1` | The security scheme `bearer` |
| The `Idempotency-Key` header | A header parameter of each start path |
| The error body | `components/responses/Error`, for each `4XX` and `5XX` status |
| The response bodies | `components/schemas`, with the names of the types of `@zelkovajs/core/contracts` |

The server keeps each document in a cache. Two callers that may start the same
workflows and use the same routes get the same document. A new deploy with a changed
workflow gives a new document.

## Related pages

- [Workflows and runs](./workflows-and-runs.md) explains the steps, the waits and the
  statuses of a run.
- [Identity and roles](./identity-and-roles.md) explains the accounts and the
  permissions of a caller.
- [Build a custom console](../guides/custom-console.md) shows a browser client of the
  same API, and lists the type of each route.
- [Testing](../guides/testing.md) explains `startTestInstance`, which the test of the
  example uses.
