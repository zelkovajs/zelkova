# 0003. The MCP Tasks extension and the MCP OAuth server of Better Auth

- Issue: #330
- Date: 2026-12-03
- Status: partly decided. Checks 3, 7 and 8 wait for the manual run with Claude.

## Question

Milestone 3 depends on two libraries. Do they do what the specification expects, with the MCP
clients that people use?

1. The Tasks module of the MCP TypeScript SDK v2, for runs as MCP tasks.
2. The MCP plugin of Better Auth, for the OAuth 2.1 server of the MCP authorization
   profile, with Client ID Metadata Documents (CIMD).

WHITEPAPER.md, sections "Runs over MCP" and "Tech stack", and the specification, sections
"Identity" and "Entry points", state the expected behaviour.

## Result

| Check | Result |
| --- | --- |
| 1. The package of the OAuth server | **Found.** `@better-auth/mcp` 1.7.29, on `@better-auth/oauth-provider` 1.7.29, with `@better-auth/cimd` 1.7.29 and `jwt()` of `better-auth` 1.7.29. |
| 2. CIMD, no dynamic client registration | **Pass.** |
| 3. Claude connects, the person signs in and consents, and Claude gets a token for `<url>/mcp` | **Pass** with Claude Code 2.1.334. |
| 4. A token for `<url>/v1` fails on `/mcp` | **Pass.** |
| 5. MCP SDK v2 serves 2026-07-28 statelessly, one request in each `POST /mcp` | **Pass.** |
| 6. The SDK Tasks module serves tasks | **Fails: the SDK has no Tasks module for a server.** The fallback, Zelkova's own handlers, passes. |
| 7. The capabilities that Claude sends with `tools/call` | **Pass.** Claude Code sends `io.modelcontextprotocol/tasks` and the protocol 2026-07-28 in each request. |
| 8. Claude shows `input_required` with a link and polls `tasks/get` | **Pass, with a finding.** The client of Claude Code shows the link and the form to the person, and polls until the task completes. The model does not see them. |
| 9. A token for an automated test | **Pass,** with a different mechanism: a client ID on a `.test` host and an in-process fetch transport. A client ID on `http://localhost` fails. |

## Versions

| Part | Version | Licence |
| --- | --- | --- |
| `better-auth` | 1.7.29 | MIT |
| `@better-auth/mcp` | 1.7.29 | MIT |
| `@better-auth/oauth-provider` | 1.7.29 | MIT |
| `@better-auth/cimd` | 1.7.29 | MIT |
| `@modelcontextprotocol/server` | 2.4.0 | Apache-2.0 |
| `@modelcontextprotocol/client` | 2.4.0 (scripted client only) | Apache-2.0 |
| `@modelcontextprotocol/ext-tasks` | 0.2.3 (scripted client only) | Apache-2.0 |
| `zod` | 4.6.7 | MIT |
| Node.js | v24.22.2 | MIT |
| Claude Code | 2.1.334 | — |

The trial installs 40 packages. All are under MIT (33), Apache-2.0 (5) or ISC (2).

`packages/core` holds `better-auth` 1.7.28. #331 raises it to the version of the
three plugin packages, because each of them has a peer range of `^1.7.29`.

## The trial

The trial is in `trials/0003-mcp-oauth/`. It has its own `package.json` and its own
lockfile, outside the pnpm workspace.

- `server.mjs` is the trial server. It holds one account, Better Auth with `jwt()`,
  `mcp()` and `cimd()`, a sign-in page, a consent page, a console page for one run
  and the MCP endpoint. Better Auth keeps its data in memory, with the memory
  adapter. The server listens on `127.0.0.1`, and `PUBLIC_URL` sets the issuer, the
  resource and the metadata URLs. It logs each request without secrets.
- `client.mjs` plays the role of Claude. It starts `server.mjs` in test mode. It
  then does the discovery, the CIMD client, PKCE S256, the sign-in, the consent and
  the token requests with resource indicators. Last, it calls the MCP endpoint with
  raw JSON-RPC and with the official SDK client and `@modelcontextprotocol/ext-tasks`.
- `MANUAL.md` states the manual run with Claude Code for checks 3, 7 and 8.

The MCP server has four tools. Each one stands for a run of a different kind:

| Tool | Run |
| --- | --- |
| `quick_report` | Ends in 1 second. The result comes back with no task. |
| `slow_report` | Ends in 20 seconds. The call returns a task. |
| `invoice_reminder` | Waits for an approval that only a person gives, in the console. |
| `ask_month` | Asks the caller for a month with a form. |

## Evidence

`pnpm run trial` gave 38 `PASS` lines and `RESULT: all checks passed`. These are the
lines for each check, shortened:

```text
[client] PASS a request with no token gets 401 with resource_metadata "Bearer resource_metadata=\"http://localhost:8798/.well-known/oauth-protected-resource/mcp\""
[client] PASS the server metadata allows CIMD and public clients {"asUrl":"http://localhost:8798/.well-known/oauth-authorization-server/auth"}
[client] PASS the server metadata has no registration_endpoint null
[client] PASS PKCE S256 only ["S256"]
[client] PASS authorize goes to /sign-in, and sign-in with oauth_query goes on to /consent
[client] PASS consent returns a code, the state and iss to the loopback redirect "http://localhost:43117/callback"
[client] PASS the server fetched the CIMD document
[client] PASS the consent hook saved the ticked permissions as the grant scope "{...\"event\":\"grant.saved\",...\"scope\":[\"workflow:monthly-report:start\"]}"
[client] PASS the token endpoint gives a JWT for the resource /mcp {"status":200,"aud":"http://localhost:8798/mcp","scope":"zelkova offline_access","exp":3600,"refresh":true}
[client] PASS a wrong code_verifier fails "invalid_grant"
[client] PASS the token endpoint gives a JWT for the resource /v1 {"status":200,"aud":"http://localhost:8798/v1"}
[client] PASS check 4: the /v1 token fails on /mcp 401
[client] PASS the refresh token rotates {"status":200}
[client] PASS an unregistered redirect URI goes to the error page, not to the client "http://localhost:8798/auth/error?error=invalid_redirect&error_description=invalid+redirect+uri"
[client] PASS check 9: a client ID on http://localhost fails "http://localhost:8798/auth/error?error=invalid_client&error_description=client+not+found"
[client] PASS check 5: tools/list on 2026-07-28 {"status":200,"resultType":"complete"}
[client] PASS check 5: a 2025 initialize gets an error that names the supported version {"status":400,"error":{"code":-32022,"message":"Unsupported protocol version: 2025-11-25","data":{"supported":["2026-07-28"],"requested":"2025-11-25"}}}
[client] PASS check 5: a JSON-RPC batch fails {"status":400,...}
[client] PASS check 5: GET /mcp answers 405 405
[client] PASS server/discover advertises the Tasks extension {"capabilities":{"tools":{},"extensions":{"io.modelcontextprotocol/tasks":{}}},"versions":["2026-07-28"]}
[client] PASS check 6: a quick run returns its result with no task {"resultType":"complete"}
[client] PASS a client with no Tasks extension gets -32021 {"code":-32021,"message":"Missing required client capability",...}
[client] PASS check 6: a slow run returns a task {"result":{"content":[],"resultType":"task","taskId":"run_...","status":"working",...,"ttlMs":3600000,"pollIntervalMs":2000,...}}
[client] PASS check 6: tasks/get gives the result of the task {"resultType":"complete","status":"completed"}
[client] PASS check 6: tasks/get shows input_required with a form {"month":{"method":"elicitation/create","params":{"mode":"form",...}}}
[client] PASS check 6: tasks/update is acknowledged {"result":{"resultType":"complete",...}}
[client] PASS check 6: the answer reaches the run {"resultType":"complete","content":[{"type":"text","text":"Report for 2026-11."}],"isError":false}
[client] PASS the humanOnly wait shows a console link and no form {"approval":{"method":"elicitation/create","params":{"mode":"url",...,"url":"http://localhost:8798/console/runs/run_..."}}}
[client] PASS tasks/update on a humanOnly wait fails {"code":-32602,"message":"Only a person can give this approval, in the console."}
[client] PASS after the console approval the task completes {...}
[client] PASS check 6: tasks/cancel is acknowledged {...}
[client] PASS check 6: the task becomes cancelled "cancelled"
[client] PASS tasks/get on an unknown task gives -32602 {"code":-32602,"message":"Task not found"}
[client] PASS interop: the SDK client connects on 2026-07-28 {"era":"modern",...}
[client] PASS interop: ext-tasks reads a direct result {...}
[client] PASS interop: ext-tasks follows a task to its result {...}
[client] INFO client endpoints {"createClient":201,"publicClient":200,...}
[client] INFO no resource parameter {"status":200,"jwt":false,"aud":null,"mcpStatus":401}
```

A separate run of `server.mjs` with a `PUBLIC_URL` on `https` checked the real CIMD
of Claude Code. `curl` sent an authorization request with the client ID
`https://claude.ai/oauth/claude-code-client-metadata` and the redirect URI
`http://localhost:5555/callback`. The server fetched the document through
`fetchClientMetadataResource`, made the client and answered `302` to `/sign-in`:

```text
{"event":"cimd.fetch","url":"https://claude.ai/oauth/claude-code-client-metadata"}
{"event":"cimd.client-created","clientId":"https://claude.ai/oauth/claude-code-client-metadata","name":"Claude Code","redirectUris":["http://localhost/callback","http://127.0.0.1/callback"]}
```

## Check 1: the package, the plugins, the tables and the endpoints

The MCP plugin of Better Auth is a separate package now: `@better-auth/mcp`. The
`better-auth` package exports no `./plugins/mcp`. `mcp()` is the OAuth provider of
`@better-auth/oauth-provider`, set for MCP: it binds each token to the resource and
serves the protected resource metadata. `cimd()` of `@better-auth/cimd` adds the
CIMD client discovery. Dynamic client registration is off unless an option turns it
on.

#331 installs these packages and plugins:

| Package | Plugin | Use |
| --- | --- | --- |
| `better-auth` 1.7.29 | `jwt({ disableSettingJwtHeader: true })` | Signs the access tokens. `disabledPaths: ['/token']` keeps the session JWT route off. |
| `@better-auth/mcp` 1.7.29 | `mcp({ loginPage, consentPage, resource, resources, scopes, clientRegistrationDefaultResources })` | The OAuth server. `requireMcpAuth` checks a token on `/mcp`. |
| `@better-auth/oauth-provider` 1.7.29 | none; `mcp()` builds on it | A peer dependency of `@better-auth/mcp` and `@better-auth/cimd`. |
| `@better-auth/cimd` 1.7.29 | `cimd({ fetchClientMetadataResource, metadataProfile: 'mcp-2026-07-28' })` | CIMD clients. `fetchClientMetadataResource` comes from `@better-auth/cimd/node`. |

The schema of these plugins has eight models. The specification maps each one to a table with
the prefix `auth_`:

| Model | Plugin | Holds |
| --- | --- | --- |
| `jwks` | `jwt()` | Signing keys |
| `oauthClient` | `mcp()` | Clients. A CIMD client has `clientDiscoveryId` and `metadata`. |
| `oauthResource` | `mcp()` | Protected resources, with a token policy for each one |
| `oauthClientResource` | `mcp()` | The resources that each client can get a token for |
| `oauthAccessToken` | `mcp()` | Opaque access tokens. A JWT access token makes no row. |
| `oauthRefreshToken` | `mcp()` | Refresh tokens, with rotation and the replay window |
| `oauthConsent` | `mcp()` | The consent for each person, client and reference |
| `oauthClientAssertion` | `mcp()` | Used `private_key_jwt` assertions, against replay |

`trials/0003-mcp-oauth` lists the fields of each model through `getAuthTables` of
`better-auth/db`. #331 generates the migration with the Better Auth CLI, or writes it
from that list.

With `basePath: '/auth'`, Better Auth serves these endpoints:

| Path | Use |
| --- | --- |
| `/auth/oauth2/authorize` | Authorization. It sends a person to `/sign-in` or `/consent` with a signed query. |
| `/auth/oauth2/consent` | The decision of the consent page |
| `/auth/oauth2/continue` | Account selection and the post-login page. Zelkova does not use them. |
| `/auth/oauth2/token` | Tokens: `authorization_code`, `refresh_token`, `client_credentials` |
| `/auth/oauth2/introspect`, `/auth/oauth2/revoke` | Introspection and revocation |
| `/auth/oauth2/public-client` | The public fields of a client, for the consent page |
| `/auth/jwks` | The public signing keys |
| `/.well-known/oauth-authorization-server/auth` | Authorization server metadata (RFC 8414, for the issuer `<url>/auth`) |
| `/.well-known/oauth-protected-resource/mcp` | Protected resource metadata (RFC 9728) |

The issuer is `<url>/auth`, because the issuer is the base URL and the base path of
Better Auth. The specification had `/oauth2/*` and `/jwks` at the root. This pull request
changes the specification to the paths above. The alternative is `basePath: '/'`. That
alternative also moves `/auth/sign-in/email` of milestone 1, so the trial did not
take it.

`@better-auth/oauth-provider` also serves client management endpoints, such as
`/auth/oauth2/create-client`, `/auth/oauth2/update-client` and
`/auth/oauth2/get-consents`. A signed-in person can create a client there: the trial
got `201` from `create-client`. #331 must disable each of these endpoints with
`disabledPaths`. The specification now states this rule.

## Check 2: CIMD with no dynamic client registration

The authorization server metadata holds `client_id_metadata_document_supported: true`
and `none` in `token_endpoint_auth_methods_supported`. It holds no
`registration_endpoint`. Claude documents these two values as its rule to choose CIMD.

At the first authorization request of a client, `cimd()` fetches the document. It
checks the profile `mcp-2026-07-28`, which requires `client_name` and
`redirect_uris`, and it makes an `oauthClient` row. The trial client is a copy of
the Claude Code document, served by the trial server itself. It registers
`http://localhost/callback`, and the request used port 43117. Better Auth accepted
the port, because a loopback redirect URI may use any port. An unregistered redirect
URI goes to the error page of the server and never to the client.

## Check 4: a token for one resource fails on the other

`mcp()` adds `resource` to the resources, and `resources: ['<url>/v1']` adds the API.
A CIMD client gets only the MCP resource by default. So the trial sets
`clientRegistrationDefaultResources` to both. The token for `<url>/v1` has that
audience, and `requireMcpAuth` refuses it on `/mcp` with `401`.

A token request with no `resource` parameter gets an opaque token, not a JWT. That
token also fails on `/mcp`. So a client that omits the parameter cannot call the MCP
server. The MCP profile requires the parameter, so this is correct.

## Check 5: the MCP SDK v2 serves 2026-07-28

`createMcpHandler` with `legacy: 'reject'` and `responseMode: 'json'` serves each
`POST /mcp` with a new `Server`, and keeps nothing between requests. The trial found
these rules of the 2026-07-28 transport:

- A request needs the headers `MCP-Protocol-Version`, `Mcp-Method` and, for
  `tools/call` and `tasks/*`, `Mcp-Name` (SEP-2243). Without `Mcp-Method`, the SDK
  answers `-32020`.
- The protocol version, the client info and the client capabilities go in
  `params._meta`, under the keys `io.modelcontextprotocol/protocolVersion`,
  `io.modelcontextprotocol/clientInfo` and `io.modelcontextprotocol/clientCapabilities`.
  The SDK removes these keys from the params. A handler reads them from
  `ctx.mcpReq.envelope`.
- A 2025 `initialize` gets HTTP 400 and `-32022`, with `data.supported` set to
  `["2026-07-28"]`. A JSON-RPC batch gets `-32600`. `GET /mcp` gets `405` from the
  trial server.

**A risk for Claude.** The SDK v2 `Client` speaks 2025-11-25 by default. It speaks
2026-07-28 only when `versionNegotiation` is `auto` or a pin. If Claude also speaks
2025-11-25, it cannot connect to a server that serves only 2026-07-28. The manual run
shows this. `MANUAL.md`, step 5, states what to do then.

## Check 6: the Tasks extension

**The SDK has no Tasks module for a server.** The 2026-07-28 core protocol has no
tasks: the official extension `io.modelcontextprotocol/tasks` defines them. SDK v2
marks its task types "2025-11-25 wire vocabulary with no SDK runtime".
`@modelcontextprotocol/ext-tasks` 0.2.3 is the package of the extension. It gives a
requester for a client, and a receiver for 2025-11-25 sampling and elicitation only.
It gives no server side for `tools/call`.

So milestone 3 takes the fallback of WHITEPAPER.md: Zelkova's own handlers for the
three methods. The trial shows that these handlers fit on SDK v2:

- `tools/call` is a handler of the low-level `Server`. It returns the result, or a
  `CreateTaskResult` with `resultType: 'task'` and the base fields of the task.
- `tasks/get`, `tasks/update` and `tasks/cancel` are custom methods, with
  `setRequestHandler(method, { params }, handler)` and a zod schema.
- `server/discover` advertises `capabilities.extensions['io.modelcontextprotocol/tasks']`.
- A call from a client without the extension gets `-32021` with
  `data.requiredCapabilities`, as the extension requires.

The official requester, `ext-tasks` with the SDK `Client`, read a direct result and
followed a task to its result. These points of the wire format came out of it:

- The `result` of a completed task needs `resultType: 'complete'`. Without it, the
  requester fails with `ProtocolDecodeError`.
- A `CreateTaskResult` must not hold `inputRequests`. With them, the SDK validates
  the result as a `CallToolResult` and answers `-32602`. `inputRequests` belong to
  `tasks/get` only.
- The SDK adds `content: []` to a `CreateTaskResult`. The extension does not define
  that field. The requester ignores it. If a client refuses it, Zelkova writes the
  `tools/call` response itself.

## Check 9: a token for an automated test

`cimd()` refuses a client ID on `http://localhost`, on `https://localhost` and on a
private address. `validateClientIdUrl` gives "client_id URL must use HTTPS" or "must
not target a private or reserved address". The authorization request then goes to
`/auth/error?error=invalid_client`. So a test cannot use a client ID on the test
server itself.

The fetch transport is a parameter of `cimd()`. In test mode, the trial server gives
it a transport that answers a client ID on a `.test` host from its own `/clients/`
route, in process. `https://cimd.test/...` passes `validateClientIdUrl`, and no
request leaves the computer. The scripted client then does the full flow and gets a
token. The proposal for tests is in the next section.

## Proposals for milestone 3

### The query values of `/consent`

The specification asked milestone 3 to fix the query values of `/consent`. Better Auth
sends the authorization request as a signed query. These are its values:

| Value | The page |
| --- | --- |
| `client_id` | Reads it. It is the URL of the metadata document. The page shows it. |
| `scope` | Reads it. Only `zelkova` and `offline_access` occur. |
| `resource` | Reads it. It can occur more than once. |
| `redirect_uri` | Reads it. The page can show its host. |
| `response_type`, `state`, `code_challenge`, `code_challenge_method` | Does not read them. |
| `exp`, `ba_iat`, `ba_param` (more than once), `sig` | Does not read them. They sign the query. |

The page gets the client name from `GET /auth/oauth2/public-client?client_id=<id>`.
It sends the whole query back as `oauth_query`, without the leading `?`, and must
not change it. A changed or expired query fails with `invalid_signature`. The query
expires after `codeExpiresIn`, 10 minutes by default. This pull request writes these
values into the specification.

### The ticked permissions and `client_grants.scope`

Zelkova's permissions are not OAuth scopes, so the `scope` field of
`/oauth2/consent` cannot carry them. The proposal:

1. The consent page sends `zelkova_permissions`, the list of ticked permissions, in
   the body of `POST /auth/oauth2/consent`, beside `accept` and `oauth_query`.
2. Identity adds a small Better Auth plugin with two hooks on `/oauth2/consent`.
3. The before hook checks that each value is a permission of the account. A missing
   or wrong list fails with `invalid_input`.
4. The after hook runs when the response holds a `url` with a `code`. It writes the
   grant: `scope` is null when every permission is ticked, else the ticked list.

The trial shows that Better Auth keeps the extra body field. The after hook read
`zelkova_permissions`, the session and the `client_id` of the signed query, and it
saved the scope. A token for a client with no active grant fails at
`identity.authenticate.bearer`. So if the grant write fails, the client gets a code
but no access. This pull request writes the rule into the specification.

### The return to `/oauth2/authorize` after `/sign-in`

The specification lets `return` hold only a console path, never a path under `/auth`.
The trial shows that the sign-in needs no `return` value:

1. `/auth/oauth2/authorize` sends a person with no session to `/sign-in`, with the
   same signed query that `/consent` gets.
2. The sign-in page sends that query as `oauth_query` in the body of
   `POST /auth/sign-in/email`.
3. The hook of `mcp()` checks the signature, signs the person in and goes on with
   the authorization. The response is `{ "redirect": true, "url" }`, and the `url`
   is `/consent` or the redirect URI of the client.
4. The page opens that `url`.

So the rule of the specification stays. This pull request adds the `oauth_query` path to
the `/sign-in` row of the specification. When a later milestone adds two-factor to the
sign-in, that step must carry `oauth_query` as well.

### The CIMD rule for tests and `zelkova dev`

- **Production and `zelkova dev`:** `cimd()` uses `fetchClientMetadataResource` of
  `@better-auth/cimd/node`. It accepts only a public HTTPS client ID, resolves the
  host once, pins the address and follows no redirect. Claude Code works with
  `zelkova dev` on `http://localhost`, because its metadata document is on
  `https://claude.ai`. The computer must reach that host.
- **Tests:** `startTestInstance` gives `cimd()` an in-process transport. The
  transport answers a client ID under `.test` (RFC 6761), for example
  `https://clients.zelkova.test/<name>.json`, from documents that the test registers.
  It refuses each other host. The test then does the flow of `client.mjs`.
- **Never:** a client ID on `http://localhost`. `cimd()` refuses it in each mode.

This pull request writes the rule into the specification, section "Testing module".

### Fallbacks

| Part | Fallback |
| --- | --- |
| The Tasks module of the SDK | Taken: Zelkova's own handlers for `tasks/get`, `tasks/update` and `tasks/cancel`, on SDK v2. WHITEPAPER.md and the specification now state this. |
| `content: []` on a `CreateTaskResult` | If a client refuses it, Zelkova writes the `tools/call` response of a task itself. |
| An issuer with the path `/auth` | If Claude cannot use it, set `basePath: '/'` and move the sign-in endpoints of milestone 1. |
| Claude speaks only MCP 2025-11-25 | A user decision. `legacy: 'stateless'` serves 2025 clients, but with no tasks. |
| Claude does not send the Tasks extension | A user decision before #342. Zelkova then refuses each workflow call from Claude with `-32021`. |
| The URL elicitation for a `humanOnly` wait | If Claude does not show it, the `statusMessage` with the link stays the only place for the link. |

## Checks 3, 7 and 8: the manual run

The user ran `trials/0003-mcp-oauth/MANUAL.md` on 2026-12-03 with Claude Code 2.1.334, on a computer in the tailnet. The trial server ran at `https://<host>.ts.net:8443` through `tailscale serve`. The claude.ai website, Claude Desktop and the mobile apps connect from the Anthropic cloud, so they cannot reach a tailnet URL. The run did not check them.

| Check | Result |
| --- | --- |
| 3 | **Pass.** The first `POST /mcp` got `401`, and Claude Code read the two metadata documents. The server fetched the client ID `https://claude.ai/oauth/claude-code-client-metadata` and made the client. The sign-in, the consent and the token request passed. The `aud` of the token is `<url>/mcp`. |
| 7 | **Pass.** Each request uses the protocol 2026-07-28 in the header and in `_meta`. The capabilities of `server/discover`, `tools/list` and `tools/call` hold `extensions: { "io.modelcontextprotocol/tasks": {} }`, and `elicitation` with `form` and `url`. |
| 8 | **Pass, with a finding.** The rows below state each tool. |

| Tool | What happened |
| --- | --- |
| `quick_report` | The result came in the reply of `tools/call`, with no task. |
| `slow_report` | `tools/call` returned a task after 10 seconds. Claude Code sent `tasks/get` each 2 seconds, and showed the result after `completed`. |
| `invoice_reminder` | The task went to `input_required` with a URL elicitation. The client of Claude Code tried to open the link in a browser. On a remote computer it printed the link: "Couldn't open your browser. Open <link> yourself." The person approved in the trial console, and the task completed. Then the client sent `tasks/update` with the key `approval`, the answer of the URL elicitation. |
| `ask_month` | The task went to `input_required` with a form. The client of Claude Code showed the form to the person, and sent the answer with `tasks/update` (key `month`). The task completed with "Report for November.". |

The scope of the grant held all three permissions, because the person did not clear a box on the consent page. `client.mjs` covers a cleared box.

### Findings for the build

- **The client, not the model, handles `inputRequests`.** The model of Claude Code did not see the link or the form. So it told the person that it "never got a notice" of the wait, and that it did not know where the month came from. The status message and the result of a task must make sense to a model that did not see the wait. For example, the result of an approved run can state who approved the action in the console. #342 and #343 decide the text.
- **Claude Code answers a URL elicitation with `tasks/update`.** The answer only states that the person opened the link. It is never an approval. On a wait with `humanOnly`, the server must refuse it or ignore it, and the task must stay `input_required` until the person decides in the console. #343 builds this rule.
- **The browser can fail to open on a remote computer.** Claude Code then prints the link, and the person opens it.

## Run the trial again

Node.js 24 or later and pnpm are necessary.

    cd trials/0003-mcp-oauth
    pnpm install --ignore-workspace --frozen-lockfile
    pnpm run trial          # all checks, protocol 2026-07-28 only
    pnpm run trial:legacy   # the same checks, with TRIAL_LEGACY=stateless

To see the server log after the checks, set `TRIAL_SHOW_SERVER_LOG=true`. To see each
request of the `ext-tasks` requester, set `TRIAL_DEBUG_INTEROP=true`.
