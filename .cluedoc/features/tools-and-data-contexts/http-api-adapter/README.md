---
title: HTTP API adapter
sources:
  - packages/adapter-http/src/
  - packages/adapter-http/src/oauth.ts  # the access token from a refresh token, and its cache
  - packages/adapter-http/src/login.ts  # the login command that gives the first refresh token
  - packages/adapter-http/test/  # the conformance run, and the in-process fakes of a REST API and of an OAuth provider
  - packages/core/src/testing/database.ts  # the database conformance suite
  - SPECS.md  # section "Shipped adapters", part "HTTP API"
---

# HTTP API adapter

```mermaid
flowchart TB
    client["Data adapter client: adapter operation name and input"]
    subgraph adapter["HTTP API adapter"]
        listed{"A listed adapter operation?"}
        check{"Input passes the schema?"}
        url["Make the URL: fixed base URL, encoded path values, query fields, fixed query fields"]
        token["Access token: from the cache, or from the token endpoint"]
        send["Send the request: credential header, idempotency key for a write"]
        reply{"Status 2xx?"}
        parse["Parse the JSON body, check the output schema"]
        map["Error map"]
    end
    api[("REST API")]

    client --> listed
    listed -->|"no: internal"| client
    listed -->|"yes"| check
    check -->|"no: invalid input"| client
    check -->|"yes"| url --> token --> send --> api --> reply
    token -.->|"with OAuth only"| idp[("Token endpoint")]
    reply -->|"yes"| parse --> client
    reply -->|"no"| map --> client
```

## Abstract

The HTTP API adapter is a [database adapter](../../../terms/adapter/database-adapter/README.md) that sends named, reviewed requests to one REST API. A [data context](../../../terms/data-context/README.md) reads the API as it reads a database through the PostgreSQL adapter. The [adapter](../../../terms/adapter/README.md) is a separate package.

## Introduction

Many systems of an organization have a REST API and no database that Zelkova can read. Before this adapter, each application wrote its own HTTP adapter. The first user reads web analytics data for a dashboard.

A [workflow](../../../terms/workflow/README.md) must not send a request of its own, and it must not reach a different host. So the adapter lists each request at startup, and it keeps each URL below one fixed base URL.

## Related Work

- [Tools and data contexts](../README.md) — the parent paper: the data contexts and the data adapter clients that call this adapter.
- [PostgreSQL adapter](../postgresql-adapter/README.md) — the sibling paper: the other database adapter, and the database conformance suite.
- [Google Drive adapter](../google-drive-adapter/README.md) — the sibling paper: a separate adapter package that also maps HTTP replies to contract errors, and the model of the login command.
- [Access management](../../access-management/README.md) — opens the adapter with its stored credential, and holds the instance.
- [Testing module](../../testing-module/README.md) — the database conformance suite that the adapter passes.
- [Core contracts](../../core-contracts/README.md) — the error codes that the adapter returns.

## Description

### The configuration

The configuration has five values:

- the fixed base URL;
- an optional name of the stored secret that holds the credential;
- optional OAuth settings with the fixed URL of the token endpoint;
- an optional timeout of one request, with the default 30 seconds;
- the [adapter operations](../../../terms/adapter-operation/README.md).

Each adapter operation has a method, a path template, an input schema, an optional output schema and an effect. It also lists the input fields that go to the query and the input fields that go to the JSON body. A field name at the start of a path segment sends that field in the path.

### The startup checks

The constructor checks each adapter operation and reports every problem as invalid input. The [instance](../../../terms/instance/README.md) then does not start.

| Check | Problem |
| --- | --- |
| The base URL | Not http or https, or it holds a query, a fragment or a user |
| The path template | It does not start with a slash, or it holds an empty, "." or ".." segment, a query or a fragment |
| The input schema | It is not an object schema |
| The places of the fields | A field goes to no place, or to two places, or the schema does not have it |
| The fixed query fields | A fixed query field has the name of an input field |
| The method | A GET request has a body |

### Fixed query values

An adapter operation can give fixed query fields, such as a project ID and a team ID. The adapter adds them to the query of each request. A [caller](../../../terms/caller/README.md) cannot change them, because an input field with the same name is a startup error.

### The URL

The adapter makes each URL from the fixed base URL and the path template. It URL-encodes each path value, so a value cannot add a segment, a query or a host.

```
 base URL      https://api.example.com/v1
 path          /customers/:id
 input         id = "a/b?x"
               │
               ▼
 URL           https://api.example.com/v1/customers/a%2Fb%3Fx
```

An empty path value, or a value that a URL reads as "." or "..", is invalid input. The adapter then sends no request. A second check refuses a URL outside the base URL. The adapter does not follow a redirect.

### The credential

The open step reads the credential and sends no request. Without OAuth settings, the credential is a bearer token, or a JSON object with a header name and a value. With OAuth settings, the credential is a JSON object with a client ID, a client secret and a refresh token. An empty credential, or a form that does not match the configuration, fails the open step as source unavailable. Without a secret name, the adapter sends no credential.

### The OAuth access token

Some APIs accept only a short-lived access token. For such an API, the adapter gets the access token from the refresh token of the secret. The URL of the token endpoint is in the configuration, not in the secret. So a person who can change the secret cannot send the refresh token to a different host.

```mermaid
sequenceDiagram
    participant C1 as Call 1
    participant C2 as Call 2
    participant T as Token cache
    participant E as Token endpoint
    participant A as REST API
    C1->>T: ask for a token
    C2->>T: ask for a token
    T->>E: one refresh for both calls
    E-->>T: access token and its life
    T-->>C1: token
    T-->>C2: token
    C1->>A: request with the token
    A-->>C1: 401 for a kept token
    C1->>T: remove the token, ask again
    T->>E: refresh
    C1->>A: the same request, once again
```

The token cache follows these rules:

- It keeps a token until one minute before its expiry. For a token with a short life, it keeps the token for half of its life.
- Calls at the same time share one request to the token endpoint. An abort of one call stops only the wait of that call.
- The cache does not keep a failed refresh. The next call tries again.
- If the token endpoint sends a new refresh token, the cache uses it until the adapter closes. The stored secret does not change.
- If the API rejects a kept token with 401, the adapter gets a new token once, and sends the request once again. It does not repeat the request for a new token.

| Reply of the token endpoint | Contract error |
| --- | --- |
| 400, 401 or 403 | source unavailable, with the reason "credential rejected" |
| 429 | rate limited, with the retry delay when the endpoint sends one |
| 5xx, or a network error | source unavailable |
| No reply before the timeout | timeout |
| A redirect, or a reply with no valid bearer token | internal |

An error quotes only the status and a standard OAuth error code. It holds no access token, no client secret and no refresh token.

### The login command

The login command of the package gives the first refresh token. It takes the URL of the consent page, the URL of the token endpoint and the scopes. It starts a server on the loopback address, and the browser of the person returns there with a code. The command then exchanges the code for a refresh token, and prints the secret.

The flow uses PKCE and a random state. A manual mode starts no server, and the person pastes the redirect address instead. This mode helps when the browser runs on a different computer. The command follows the login command of the Google Drive adapter.

### The request

A write adapter operation sends the idempotency key of the call in a header, so the API can drop a repeated request. An abort of the signal or the timeout stops the request and the read of the reply. The adapter returns the parsed JSON body, or no value for an empty body.

### The error map

| Reply | Contract error |
| --- | --- |
| 400 or 422 | invalid input |
| 401 or 403 | source unavailable, with the reason "credential rejected" |
| The token endpoint refuses the refresh token | source unavailable, with the reason "credential rejected" |
| 404 | not found |
| 408 | source unavailable, with the reason "request timeout". The [step](../../../terms/step/README.md) retries it |
| The timeout | timeout. The step does not retry it |
| 409 | conflict |
| 429 | rate limited, with the retry delay when the API sends one |
| 5xx, or a network error | source unavailable |
| A redirect, a body that is not JSON, or a body that fails the output schema | internal |
| The abort signal aborts | cancelled |

An error holds the adapter operation name and the status only. It holds no URL, no query value, no header and no body. So no token goes to a log.

### Tests

The tests use an in-process fake of a REST API and an in-process fake of an OAuth provider on the local host. So no test calls a real API or a real provider. The adapter passes the database conformance suite against the fake API. Its own tests cover each row of the error map, the path encoding, the fixed base URL, the idempotency key and errors that hold no token. The OAuth tests cover the refresh, the cache, the shared refresh, the refusal, the retry after a 401 and the login command with its manual mode.

## Conclusion

The HTTP API adapter turns a REST API into a list of named, reviewed requests below one fixed base URL. With OAuth settings, it also gets and keeps a short-lived access token. Read [Tools and data contexts](../README.md) next for the checks that run before a call reaches the adapter.
