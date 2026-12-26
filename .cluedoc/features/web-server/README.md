---
title: Web server
sources:
  - packages/core/src/server/
  - packages/core/src/mcp/  # the MCP server; its own paper is mcp-server/
  - examples/api-client/  # a program that calls workflows through /v1 with the session cookie
---

# Web server

```mermaid
flowchart TB
    client["Browser, console or web app"]
    subgraph server["Web server"]
        hooks["Each request: request ID, security headers, access log"]
        api["/v1: the HTTP API"]
        auth["/auth and /.well-known: sign-in, OAuth"]
        health["/healthz and /readyz"]
        mcp["/mcp: the MCP server"]
        console["Console files"]
    end
    identity["Identity"]
    access["Access management"]
    runtime["Router and run service"]
    store["System store"]
    logger["Logger"]

    client --> hooks
    hooks --> api
    hooks --> auth
    hooks --> health
    hooks --> mcp
    mcp -->|"bearer token for mcp"| identity
    mcp --> runtime
    hooks --> console
    auth --> identity
    api -->|"caller of the session"| identity
    api -->|"account administration"| identity
    api -->|"permission scope"| access
    api --> runtime
    api -->|"secrets"| store
    api -->|"log query"| logger
    health --> store
```

## Abstract

The web server is the HTTP entry point of Zelkova. It serves the HTTP API, the sign-in paths and the OAuth paths of identity, the health checks and the files of the console. It turns each API call into a call to the core, inside one [permission](../../terms/permission/README.md) scope.

## Introduction

A person or a web app reaches Zelkova over HTTP. The web server authenticates each API request, checks its input, and calls the part of the core that does the work. It gives each error one fixed body and the HTTP status of its error code.

The first milestone serves the [run](../../terms/run/README.md) endpoints, the [account](../../terms/account/README.md) endpoint, the secret endpoints, the log endpoint, the sign-in paths and the health checks. The second milestone adds the administration of accounts and [roles](../../terms/role/README.md), and the answer and cancel endpoints of a run. The third milestone adds the OAuth paths of identity: the paths under `/auth/oauth2`, the signing keys and the OAuth metadata under `/.well-known`. It also accepts an OAuth access token for the HTTP API on each `/v1` request, and it publishes the OpenAPI description of the API. The third milestone also adds the MCP server at `/mcp`. The chat endpoint, service accounts and the other administration views arrive in later milestones.

Each [workflow](../../terms/workflow/README.md) is also an endpoint of `/v1`, so a program on a server can use the [instance](../../terms/instance/README.md) as its API server. Such a program sends an OAuth access token for the resource `<publicUrl>/v1`. It can also sign in with the session cookie of an account, and then it sends the `Origin` header with each write. The example `examples/api-client` shows this client, and the site page "Workflows as APIs" explains it.

## Related Work

- [Zelkova](../../README.md) — the parent paper: the whole core.
- [Core contracts](../core-contracts/README.md) — defines the HTTP status of each error code and the internal request.
- [Identity](../identity/README.md) — serves the sign-in paths and the OAuth paths, finds the [caller](../../terms/caller/README.md) of each session cookie, and does each change of the account administration.
- [Access management](../access-management/README.md) — opens the permission scope, checks the permissions and explains them.
- [Workflow runs](../workflow-runs/README.md) — admits each start request, and gives each run view.
- [System store](../system-store/README.md) — keeps the secrets, and reports the health and the migrations for readiness.
- [Logger](../logger/README.md) — reads the log entries for `GET /v1/admin/logs` and `GET /v1/runs/{id}/logs`, and applies the read rules.
- [Chat session manager](../chat-session-manager/README.md) — answers each message of the chat endpoint.
- [Console](../console/README.md) — the web client whose files the server serves, and which calls the API.
- [MCP server](mcp-server/README.md) — the child paper: `/mcp`, its token check, `tools/list` and `tools/call`.

## Description

### The path of one API request

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Web server
    participant I as Identity
    participant A as Access management
    participant M as Module of the core
    C->>S: request to /v1
    S->>S: 1. make the request ID, start the timer
    S->>I: 2. find the caller of the bearer token, else of the session cookie
    S->>S: 3. check the origin of a cookie write
    S->>S: 4. parse the path, the query and the body
    S->>A: 5. open one permission scope
    A->>M: call the module
    M-->>S: result or error
    S-->>C: JSON, or the error body with its status
    S->>S: 6. write one access log line
```

- The server makes each request ID. It does not trust an ID from a client.
- The server tries the `Authorization` header first. A bearer token goes to identity for the resource `api`, and the server does not read the cookie. A different scheme, or a [chat service adapter](../../terms/adapter/chat-service-adapter/README.md) credential, gets "unauthenticated" with the reason `unsupported_credential`.
- A bearer request needs no `Origin` check, because a browser does not send the header by itself.
- A grant caller gets 403 with the reason `session_required` on each administration route and on the grant routes.
- When identity extends the session, the server sends the new session cookie with the response. It sends the cookie also when a later step refuses the request.
- A cookie request that changes data must come from the public URL or an allowed origin. Otherwise the server refuses it.
- The login view WebSocket (`@fastify/websocket`) is a `GET`, but no CORS rule protects a WebSocket. So its route checks the `Origin` header itself, before the upgrade. A message is at most 64 KiB.
- The access log line holds the route pattern, the status and the duration. It never holds the raw path, a query value, a header value or the body.
- The line of an `/mcp` request also holds the MCP method, and the run ID of a `tasks/*` method. The [MCP server](mcp-server/README.md) paper states how it reads them.
- The same values without the IDs go to the request metric. The [application](../application/README.md) paper states the metrics.

### The API

| Method and path | Action |
| --- | --- |
| GET /v1/workflows | list the workflows that the caller may start |
| POST /v1/workflows/{name}/runs | start a run, answer 202 and the run view, or 200 and the existing run when the `Idempotency-Key` header matched one |
| GET /v1/runs | list the runs of the caller, one page at a time. With `waiting=mine`, list the runs with an open wait that the caller may answer |
| GET /v1/runs/{id} | read one run with its open wait and `mayAnswer`, with an optional wait of up to 30 seconds. Without `status`, the wait ends when the run starts to wait or finishes. With `status`, the wait ends when the status of the run differs from it |
| GET /v1/runs/{id}/logs | the logger's query for one run, newest first, with `cursor` and `limit` |
| GET /v1/runs/{id}/steps | the [steps](../../terms/step/README.md) of one run from the run service, as `{ items }`. Only the starter and an administrator in a session get them |
| GET /v1/runs/{id}/sections | the [sections](../../terms/section/README.md) of one run, as `{ items }`. A caller who may only answer the open wait gets no waits in them |
| POST /v1/runs/{id}/answer | the run service's `runs.answer`, with the body `{ waitId, value }`. It answers with the run view |
| POST /v1/runs/{id}/cancel | the run service's `runs.cancel`, with the body `{ reason? }`. It answers with the run view |
| GET /v1/me | the account with its name and email, how it arrived, its permissions with their sources, and the links of the application for the sidebar and the Apps page of the console |
| GET /v1/me/grants | identity's `grants.list` for the caller. It needs a session |
| DELETE /v1/me/grants/{id} | identity's `grants.revoke`. It needs a session, and it answers 204. A grant of a different account gives 404 |
| GET /v1/admin/secrets | list the secrets, without their values |
| PUT /v1/admin/secrets/{name} | put a secret |
| DELETE /v1/admin/secrets/{name} | delete a secret |
| GET /v1/admin/system | `{ masterKeyProvider, lastMigration, stats }` from the system store's `info()` and `runs.stats()`. The provider is an ID, such as `env`. The body never holds a key, a key reference or a [data key](../../terms/data-key/README.md). Any administrator, as for `GET /v1/admin/contexts`. `stats` is `null` without `zelkova:runs-all`, with no `access.denied` entry. The attempt of the `access.denied` entry is `admin:system` |
| GET /v1/admin/logs | the logger's query, newest first, with the filters `kind`, `account`, `run`, `workflow`, `since`, `until`, `cursor` and `limit` |
| GET /v1/admin/accounts | identity's `admin.listAccounts`, with the filters `status`, `kind`, `role`, `cursor` and `limit`. Each account also has `unknownRoles` |
| POST /v1/admin/accounts | identity's `admin.invite`. It answers 201 with the account and the invitation URL |
| POST /v1/admin/accounts/{id}/suspend | identity's `admin.suspend`, with the body `{ reason }`. It answers 204 |
| POST /v1/admin/accounts/{id}/reactivate | identity's `admin.reactivate`. It answers 204 |
| POST /v1/admin/accounts/{id}/invitation | identity's `admin.reissueInvite`. It answers with the new invitation URL |
| POST /v1/admin/service-accounts | identity's `admin.createServiceAccount`, with the body `{ serviceName, displayName, appRoles? }`. It answers 201 with the account |
| GET /v1/admin/accounts/{id}/credentials | identity's `admin.listServiceCredentials`. It answers with the active credentials of a service account: the ID, the client ID, the creation time and the time of the last use. No item holds a secret |
| POST /v1/admin/accounts/{id}/credentials | identity's `admin.issueServiceCredential`. It answers 201 with the credential ID, the client ID and the client secret. No later response holds the secret |
| DELETE /v1/admin/credentials/{id} | identity's `admin.revokeServiceCredential`. It answers 204 |
| PUT /v1/admin/accounts/{id}/roles/{role} | identity's `admin.assignRole`. It answers 204 |
| DELETE /v1/admin/accounts/{id}/roles/{role} | identity's `admin.removeRole`. It answers 204 |
| PUT /v1/admin/accounts/{id}/system-role | identity's `admin.setSystemRole`, with the body `{ role }`. It answers 204. The last active owner gives 409 |
| GET /v1/admin/accounts/{id}/links | identity's `links.list` for the account, after a check of `zelkova:accounts` |
| DELETE /v1/admin/links/{id} | identity's `links.remove`, after a check of `zelkova:accounts`. It answers 204, and identity stores a block of the automatic link |
| GET /v1/admin/link-blocks | identity's `links.listBlocks`, after a check of `zelkova:accounts`, with the query `cursor` and `limit`. It answers with a `LinkBlockPage`, the newest first |
| DELETE /v1/admin/link-blocks | identity's `links.unblock`, with the query `provider`, `tenant` and `externalId`. It answers 204, also for a chat account without a block |
| GET /v1/admin/roles | each role of the roles file in name order, with its description, its permissions and the accounts that hold it |
| GET /v1/admin/contexts | the tools module's `describe()` as it is: each context with its restriction, adapters and [operations](../../terms/operation/README.md), and each [tool](../../terms/tool/README.md), in name order. Any administrator: the route needs a session and at least one `zelkova:` permission. Else `access.requireAdministrator` writes an `access.denied` entry and answers `permission_denied`. Without a tools module, both lists are empty |
| GET /v1/admin/models | the LLM provider's `models`, in name order, after a check of `zelkova:models`. An application without models gives an empty list |
| PUT /v1/admin/models/{name} | the LLM provider's `admin.setAllowed`, with the body `{ allowed }`. It answers 204 |
| GET /v1/admin/budgets; GET, PUT, DELETE /v1/admin/budgets/{scope}/{target} | after a check of the session and `zelkova:models`: the LLM provider's `admin.budgets` and `admin.setBudget`. The server decodes the path, so `%2A` becomes the target `*`. PUT takes `{ limitUsd }`. PUT and DELETE answer 204. An application without models gives an empty list |
| GET /v1/admin/usage | after a check of the session and `zelkova:models`: the LLM provider's `admin.usage`. The default month is the current month, and the default group is `account` |
| GET /v1/admin/adapters | identity's `admin.listAdapters`: the chat service adapter registrations, the newest first, with the revoked ones |
| POST /v1/admin/adapters | identity's `admin.registerAdapter`, with the body `{ name, provider, tenant?, autoLinkByEmail? }`. It answers 201 with the registration and the credential |
| POST /v1/admin/adapters/{id}/rotate | identity's `admin.rotateAdapterCredential`. It answers with the new credential. The old credential stops at once |
| DELETE /v1/admin/adapters/{id} | identity's `admin.revokeAdapter`. It answers 204 |
| GET /v1/admin/connections | after a check of the session and `zelkova:adapters`: in `items`, access management's `connections()`, each data and [storage adapter](../../terms/adapter/storage-adapter/README.md) with its secret name, its status and its last error. In `models`, the LLM provider's `models()`, each model with its status and its last error. An application without models gives an empty `models` |
| GET /v1/admin/connections/{adapter} | after the same check: access management's `connectionDetails()`, one adapter with its source, its operations and its grants. An unknown name answers 404 |
| /v1/admin/schedules | the scheduler's `SchedulerAdmin`: `GET` and `POST` on the collection, `GET /workflows`, `GET`, `PATCH` and `DELETE` on `/{id}`, `POST /{id}/fire` and `GET /{id}/firings`. Each route needs a session |
| POST /v1/threads/{thread}/messages | the chat session manager's `handle` for a chat service adapter or a session caller, and `handleUnlinked` for a platform user without a link. The thread holds at most 256 characters |
| GET /v1/adapter/outbox | the chat session manager's `outbox`, with `?after=<cursor>&wait=<seconds>`. The wait is at most 30 seconds, and a shutdown ends it at once. Only a chat service adapter credential without the platform user header passes |
| POST /v1/adapter/outbox/ack | the chat session manager's `ack`, with the body `{ upTo }`. It answers 204. Only a chat service adapter credential without the platform user header passes |
| GET /v1/openapi.json | the OpenAPI 3.1 description of the routes and the workflows that the caller may use |

The server gives each route handler the response type of its route. The [core contracts](../core-contracts/README.md#the-response-types-of-the-api) export these types. So the typecheck fails if a route returns a different type, and a test checks that the list of types covers each route.

The outbox routes authenticate in their own way. The hook reads the registration with `adapterOnly`. A valid credential of a different kind gets 403 with `details.reason = 'adapter_required'`. A request without a valid credential gets 401. No caller of the OpenAPI description can use these routes, so `ApiResponses` and the description do not hold them.

The `Idempotency-Key` header holds 1 to 255 printable ASCII characters. Otherwise, the server refuses the start request with "invalid input". A key that a run holds with a different workflow or input gets 409 "conflict".

The log endpoint needs a session. The [logger](../logger/README.md) applies the other read rules: a filter with a run goes to its starter and to administrators, and each other filter needs `zelkova:logs`. `kind` takes one kind, kinds with commas between them, or a repeated parameter.

The log endpoint of a run needs no session. The logger gives the entries to the starter of the run, and to an administrator with `zelkova:runs-all` in a session. Each other caller gets 404 "not found", the same answer as for a run that does not exist.

The answer endpoint and the cancel endpoint need no session. The [run service](../workflow-runs/README.md) applies the rules. An answer to a [wait](../../terms/wait/README.md) that is not open gets 409 "conflict". A caller that the rule of the wait does not allow gets 403. A value that fails the answer schema gets 400 "invalid input". Only the starter and an administrator in a session may cancel. A caller who may answer the wait, but may not cancel, gets 403. Each other caller gets 404.

The secret endpoints need a session and the secrets permission. A change takes a name and a reference. The server refuses a body with any other field. With the `database` [secret store](../../terms/adapter/secret-store/README.md), a change takes the value in place of the reference. The server refuses a body with both or neither, and the store refuses the wrong one. The reload endpoint reads each reference again on each instance, and it answers the names whose value changed. The list also gives the status of the secret store adapter.

The account endpoints need a session. The server does not check the other permissions. Each admin method of [identity](../identity/README.md) checks them through access management, and writes its admin log entry in the transaction of the change.

```mermaid
flowchart LR
    req["/v1/admin/accounts..."] --> session{"Session?"}
    session -->|no| refuse["403, reason session_required"]
    session -->|yes| admin["identity.admin method"]
    admin -->|"checks zelkova:accounts, zelkova:roles, zelkova:admins"| access["Access management"]
    admin --> result["account, invitation URL, or 204"]
    result --> unknown["server adds unknownRoles from the roles file"]
```

- Only the response of an invitation holds the invitation URL. The list never holds it, and the access log never holds a body.
- A role that a deploy removed from the roles file stays on the account. The server compares each role of the account with the roles file, and lists each missing name in `unknownRoles`. An administrator can then remove it.
- The roles endpoint has no module method with a permission check. So the server checks `zelkova:roles` itself. It then reads the holders of each role through `admin.listAccounts`, which checks `zelkova:accounts`.

### The OpenAPI description

`GET /v1/openapi.json` gives each caller its own OpenAPI 3.1 document. The routes and the description use the same Zod schemas from `routes.ts`, so the document cannot drift from the code.

```mermaid
flowchart LR
    caller["Caller"] --> explain["access.explain: the permissions"]
    caller --> startable["router.startable: the workflows"]
    explain --> routes["routesFor: drop session-only routes without a session, routes for other kinds of caller, and routes without their zelkova: permission"]
    routes --> cache{"In the cache?"}
    startable --> cache
    cache -->|no| build["buildOpenApiDocument"]
    cache -->|yes| doc["The document"]
    build --> doc
```

- `ROUTE_DOCS` in `routes.ts` holds the summary, the schemas, the session flag, the kinds of caller and the permissions of each route. The kinds of caller are the `via` list. For example, the chat route takes only `session` and `adapter`, so an OAuth client and a service credential do not see it. The typecheck fails when a route of the API has no entry.
- Each workflow that the caller may start gets its own path `POST /v1/workflows/<name>/runs`. Its request body holds the input schema of the workflow, and its parameters hold the `Idempotency-Key` header. The document has no start path for any other workflow.
- A session-only route has the security scheme `session` alone and the extension `x-zelkova-session-only`. A caller without a session does not see it.
- The document names two security schemes: the session cookie, and the OAuth bearer token for the resource `api`.
- Each `4XX` and `5XX` response refers to the error body of the core contracts. The response bodies follow the types of the core contracts.
- The cache key is the list of routes and the name and version of each startable workflow. The cache holds at most 64 documents.

### Errors

Each error becomes one JSON body with a code, a message and details. The code gives the HTTP status. An internal error always gets a generic message, and the real message goes to the log with the request ID. If an error names a run, the body leaves out its message. A "rate limited" error also gets a retry-after header.

### Health and shutdown

```mermaid
stateDiagram-v2
    [*] --> Ready: store healthy, all migrations applied
    Ready --> NotReady: store unhealthy, or a migration not applied
    NotReady --> Ready
    Ready --> Shutdown: shutdown starts
    NotReady --> Shutdown: shutdown starts
    Shutdown --> [*]: requests complete, or the grace time ends
```

- The liveness check always answers "ok".
- The readiness check answers 503 while the store is unhealthy, while the database lacks a migration, or during a shutdown.
- At shutdown, each long poll ends at once with the current state of the run. The server waits up to 30 seconds by default, then closes each open connection.
- At shutdown, the server closes each connection that has sent no request at once. Node.js does not close such a connection, and a client can keep one after it aborts a long poll.

### The console files and the headers

The application gives the server a directory of console files, or no directory. The directory holds the built-in console, or a custom console that the configuration names. If the server gets a directory, it serves the files. An unknown path outside the API and the sign-in paths gets the console start page, because the console routes its pages in the browser. Each response carries the security headers: a strict content security policy, a fixed content type, and a same-origin referrer policy.

The built-in console gets its name from the configuration. The server writes the name, HTML-escaped, into the title element of the start page. It does this for `/`, `/index.html` and each unknown page path. A custom console keeps its own start page unchanged. Startup stops if the name is empty.

The server also checks the console links of the configuration when it starts. Each link needs a label. Its target must be a path on the origin of the console or an `https` URL. A path that starts with two slashes goes to a different host, so the server refuses it. The server also refuses a target with a space, a control character or a backslash. The links do not change the content security policy, because a link loads no script.

The content security policy has a fixed default. A custom console often loads fonts or images from a CDN. So the configuration can add sources to six directives: scripts, styles, images, fonts, media and connections. The server checks each source at startup. It accepts an `https` source with a host and a hash for scripts and styles. It also accepts `data:` for images, fonts and media, and a `wss` source for connections. It refuses each other value, such as `*` or `'unsafe-inline'`. No setting can change the default source, the frame ancestors or the base URI. So no other site can frame the console. The server then sends the same policy on each response.

```mermaid
flowchart LR
    setting["console.csp"] --> check{"Each source valid?"}
    check -->|no| stop["Startup stops at step 1"]
    check -->|yes| policy["'self' plus the sources, in a fixed order"]
    policy --> header["Content-Security-Policy of each response"]
    fixed["frame-ancestors 'none', base-uri 'none'"] --> header
```

## Conclusion

The web server is the one HTTP door into the core. It authenticates each call, opens one permission scope, and gives each error a fixed form. Go back to the [root paper](../../README.md) for the path of one request across all parts.
