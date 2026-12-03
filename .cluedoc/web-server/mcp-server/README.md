---
title: MCP server
sources:
  - packages/core/src/mcp/
  - packages/core/src/server/server.ts  # mounts /mcp in its own scope
  - SPECS.md  # section "Entry points", part "The MCP server"
  - docs/decisions/0003-mcp-tasks-and-oauth.md  # the SDK, the Tasks extension and the manual run with Claude Code
  - trials/0003-mcp-oauth/  # the reference server of the trial
---

# MCP server

```mermaid
flowchart TB
    client["MCP client, such as Claude Code"]
    subgraph web["Web server"]
        scope["/mcp scope: raw body"]
        check["Bearer check for the resource mcp"]
        sdk["MCP SDK v2: createMcpHandler, protocol 2026-07-28 only"]
        list["tools/list"]
        call["tools/call"]
        seam["tasks/get, tasks/update, tasks/cancel (#343)"]
    end
    identity["Identity: authenticate.bearer"]
    access["Access management: one permission scope"]
    router["Router: startable, submit"]
    runs["Run service: settle"]
    console["Console: /runs/<id>"]

    client -->|"POST /mcp"| scope
    scope --> check
    check -->|"no valid token: 401 with resource_metadata"| client
    check --> identity
    check -->|"caller"| sdk
    sdk --> list
    sdk --> call
    sdk -.-> seam
    list --> access
    list --> router
    call --> access
    call --> router
    call --> runs
    call -.->|"link in the status message"| console
```

## Abstract

The MCP server shows each workflow that a caller may start as an MCP tool. A tool call starts a run. A quick run returns its result in the call, and a longer run returns an MCP task.

## Introduction

An MCP client, such as Claude Code, calls `POST <publicUrl>/mcp` with an OAuth access token. Identity checks the token for the resource `mcp`, and the client grant gives the caller. The server speaks only MCP 2026-07-28, which keeps no session. So each request carries its protocol version and its client capabilities, and any instance can serve it.

The MCP SDK v2 has no Tasks runtime for a server. So Zelkova builds the task results of the Tasks extension `io.modelcontextprotocol/tasks` itself. This paper covers `tools/list` and `tools/call`. The task methods arrive with #343, and the module leaves one place for them.

## Related Work

- [Web server](../README.md) — the parent paper. It mounts `/mcp` in its own scope, gives the request ID and writes the access log line.
- [Identity](../../identity/README.md) — checks the access token, the audience `<publicUrl>/mcp` and the client grant, and serves the OAuth metadata that the 401 names.
- [Access management](../../access-management/README.md) — opens the permission scope of each call. The grant scope limits the permissions of a client.
- [Workflow runs](../../workflow-runs/README.md) — lists the startable workflows, admits each run, and settles a quick run.
- [Console](../../console/README.md) — the run page that the status message of a task links to.

## Description

### The path of one request

```mermaid
sequenceDiagram
    participant C as MCP client
    participant W as Web server (/mcp scope)
    participant I as Identity
    participant S as MCP SDK
    participant Z as Zelkova handler
    participant R as Router and runs
    C->>W: POST /mcp, Bearer token, JSON-RPC
    W->>I: authenticate.bearer(token, 'mcp')
    alt no token, wrong resource, expired, revoked grant
        W-->>C: 401, WWW-Authenticate with resource_metadata
    end
    W->>S: Web Request, with the caller in authInfo
    S->>S: check the version, the headers and the envelope
    S->>Z: tools/list or tools/call
    Z->>R: startable, submit, settle
    Z-->>S: result, or a task
    S-->>W: JSON response
    W-->>C: the same status, headers and body
```

- The scope gives the raw body to the SDK, as the identity scope does. The SDK parses and checks the JSON-RPC request.
- The SDK makes one new server instance for each request. The instance gets the caller and the request ID through `authInfo.extra`.
- A request with a 2025 protocol version gets HTTP 400 and the JSON-RPC error `-32022`. The error names 2026-07-28.
- Each method other than `POST`, such as `GET`, gets 405 after the token check.

### tools/list

The server lists one tool for each workflow of `router.startable`. A tool takes a JSON object. So the schema of an object input stays as it is, and each other input moves into one property, `input`.

| Workflow input schema | Tool input schema | Run input |
| --- | --- | --- |
| `type: "object"` | the same schema | the arguments |
| anything else, such as a number | `{ type: "object", properties: { input }, required: ["input"] }` | `arguments.input` |

The list follows the permissions of the caller. So the result has `cacheScope: "private"`, and `ttlMs` comes from `mcp.toolsListTtl`.

### tools/call

```mermaid
flowchart TB
    start["tools/call"] --> caps{"Client declares the Tasks extension?"}
    caps -->|no| e32021["JSON-RPC -32021, data.error.code unsupported_client, no run"]
    caps -->|yes| submit["router.submit, trigger mcp"]
    submit -->|"error before the run"| toolerr["tool error with the error body"]
    submit --> settle["runs.settle up to mcp.quickRunWait"]
    settle --> status{"Run status"}
    status -->|succeeded| result["result as JSON text, and structuredContent for an object"]
    status -->|failed| failed["tool error: code, message, runId, details.step"]
    status -->|"queued, running, waiting, cancelled"| task["CreateTaskResult, resultType task"]
```

The task has the base fields of the Tasks extension. The task ID is the run ID. `ttlMs` is `null`, because the task lives as long as its run, and `pollIntervalMs` is 2000.

| Run status | Task status |
| --- | --- |
| queued, running | working |
| waiting | input_required |
| succeeded | completed |
| failed | failed |
| cancelled | cancelled |

The manual run of decision 0003 found that the model of Claude Code does not see the forms and the links that the client shows to the person. So the status message stands alone. It names the run, the workflow and the state, the question of a wait, and the console link `<publicUrl>/runs/<id>`.

A shutdown ends the wait of a quick run at once, and the call then returns the task.

### Settings

| Setting | Default | Use |
| --- | --- | --- |
| `mcp.quickRunWait` | `10s` | how long a call waits for its run; `0s` always returns a task |
| `mcp.toolsListTtl` | `60s` | the `ttlMs` of `tools/list` |

## Conclusion

The MCP server is a thin map from MCP to the router and the run service. The SDK does the protocol checks, and Zelkova owns the task results. Go back to the [web server](../README.md) for the other entry points.
