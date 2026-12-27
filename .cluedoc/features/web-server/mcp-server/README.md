---
title: MCP server
sources:
  - packages/core/src/mcp/
  - packages/core/src/server/server.ts  # mounts /mcp in its own scope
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
        tasks["tasks/get, tasks/update, tasks/cancel"]
    end
    identity["Identity: authenticate.bearer"]
    access["Access management: one permission scope"]
    router["Router: startable, submit"]
    runs["Run service: settle, get, answer, cancel"]
    console["Console: /runs/<id>"]

    client -->|"POST /mcp"| scope
    scope --> check
    check -->|"no valid token: 401 with resource_metadata"| client
    check --> identity
    check -->|"caller"| sdk
    sdk --> list
    sdk --> call
    sdk --> tasks
    list --> access
    list --> router
    call --> access
    call --> router
    call --> runs
    call -.->|"link in the status message"| console
    tasks --> access
    tasks --> runs
    tasks -.->|"URL elicitation of a wait that the client cannot answer"| console
```

## Abstract

The MCP server shows each [workflow](../../../terms/workflow/README.md) that a [caller](../../../terms/caller/README.md) may start as an MCP tool. A tool call starts a [run](../../../terms/run/README.md). A quick run returns its result in the call, and a longer run returns an MCP task. A client without the Tasks extension gets a message with the console link in place of the task. A client with the extension follows, answers and cancels the task with the three methods of the Tasks extension.

## Introduction

An MCP client, such as Claude Code, calls `POST <publicUrl>/mcp` with an OAuth access token. Identity checks the token for the resource `mcp`, and the client grant gives the caller. The server speaks only MCP 2026-07-28, which keeps no session. So each request carries its protocol version and its client capabilities, and any instance can serve it.

The MCP SDK v2 has no Tasks runtime for a server. So Zelkova builds the task results of the Tasks extension `io.modelcontextprotocol/tasks` itself, and registers its own handlers for `tasks/get`, `tasks/update` and `tasks/cancel`. This paper covers `tools/list`, `tools/call` and these three methods.

## Related Work

- [Web server](../README.md) — the parent paper. It mounts `/mcp` in its own scope, gives the request ID and writes the access log line.
- [Identity](../../identity/README.md) — checks the access token, the audience `<publicUrl>/mcp` and the client grant, and serves the OAuth metadata that the 401 names.
- [Access management](../../access-management/README.md) — opens the [permission](../../../terms/permission/README.md) scope of each call. The grant scope limits the permissions of a client.
- [Workflow runs](../../workflow-runs/README.md) — lists the startable workflows, admits each run, settles a quick run, and reads, answers and cancels the run of a task.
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
    W->>W: read the method and the task ID, for the access log
    W->>I: authenticate.bearer(token, 'mcp')
    alt no token, wrong resource, expired, revoked grant
        W-->>C: 401, WWW-Authenticate with resource_metadata
    end
    W->>S: Web Request, with the caller in authInfo
    S->>S: check the version, the headers and the envelope
    S->>Z: tools/list, tools/call or tasks/*
    Z->>R: startable, submit, settle, get, answer, cancel
    Z-->>S: result, or a task
    S-->>W: JSON response
    W-->>C: the same status, headers and body
```

- The scope gives the raw body to the SDK, as the identity scope does. The SDK parses and checks the JSON-RPC request.
- Before the token check, `mcpCallOf` reads `method` and `params.taskId` from the raw body. The access log line then holds `mcpMethod`, and `runId` for a `tasks/*` method. A body that is not JSON, a batch or an unusual method gives no field. The line never holds the tool arguments or the `tasks/update` responses.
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
    start["tools/call"] --> submit["router.submit, trigger mcp"]
    submit -->|"error before the run"| toolerr["tool error with the error body"]
    submit --> settle["runs.settle up to mcp.quickRunWait"]
    settle --> status{"Run status"}
    status -->|succeeded| result["result as JSON text, and structuredContent for an object"]
    status -->|failed| failed["tool error: code, message, runId, details.step"]
    status -->|"queued, running, waiting, cancelled"| caps{"Client declares the Tasks extension?"}
    caps -->|yes| task["CreateTaskResult, resultType task"]
    caps -->|no| message["text message with the console link"]
```

The extension forbids a task for a client that does not declare it. So `unfinishedResultOf` gives that client a normal tool result with a text. The text names the run, its state, the question of a wait and the console link. It tells the model not to call the tool again, because each call starts a new run. The run continues. A cancelled run gives a tool error with its status message.

The task has the base fields of the Tasks extension. The task ID is the run ID. `ttlMs` is `null`, because the task lives as long as its run, and `pollIntervalMs` is 2000.

| Run status | Task status |
| --- | --- |
| queued, running | working |
| waiting | input_required |
| succeeded | completed |
| failed | failed |
| cancelled | cancelled |

The manual run of decision 0003 found that the model of Claude Code does not see the forms and the links of the client. So the status message stands alone. It names the run, the workflow and the state, the question of a [wait](../../../terms/wait/README.md), and the console link `<publicUrl>/runs/<id>`.

A shutdown ends the wait of a quick run at once, and the call then returns the task or the message.

### The task methods

Each method runs in one permission scope. Each method calls the run service with the caller of the token. So the visibility rules of the run service apply. A run that the caller may not see gives the same JSON-RPC error `-32602` with `not_found` as a run that does not exist.

| Method | Run service | Result |
| --- | --- | --- |
| `tasks/get` | `runs.get` | the detailed task of the run |
| `tasks/update` | `runs.get`, then `runs.answer` for the open wait | an empty acknowledgement |
| `tasks/cancel` | `runs.cancel` | an empty acknowledgement; the client sees `cancelled` with `tasks/get` |

The detailed task adds one field to the base fields for three states:

| Task status | Field |
| --- | --- |
| input_required | `inputRequests`, under the key of the wait ID |
| completed | `result`: a `CallToolResult` with `resultType: "complete"`. Its first text states the run and its outcome, and the second text holds the result as JSON |
| failed | `error`: the JSON-RPC code `-32000` (`RUN_FAILED_CODE`), a message that names the run, the [step](../../../terms/step/README.md) and the error, and the error body in `data` |

```mermaid
flowchart TB
    wait["open wait of the run"] --> may{"wait.mayAnswer for this caller?"}
    may -->|yes| form["elicitation, mode form: the question and the answer schema"]
    may -->|"no, such as a humanOnly approval"| url["elicitation, mode url: the console link"]
    form --> upd1["tasks/update, accept"] --> answer["runs.answer"]
    form --> upd2["tasks/update, decline or cancel"] --> stay["no change: the run still waits"]
    url --> ack["tasks/update with no values: the client saw the link"] --> stay
    url --> forged["tasks/update with values"] --> denied["-32602, permission_denied"]
```

An elicitation form describes a JSON object. So an answer schema of `type: "object"` is the form as it is. Each other answer schema moves into one property, `answer`.

The manual run of decision 0003 found that Claude Code answers a URL elicitation with `tasks/update`. That response only states that the person saw the link. So it never reaches `runs.answer`, and the task stays `input_required` until the person answers in the console. A response for a wait that is not open changes nothing, so a late response after the answer is safe.

### Settings

| Setting | Default | Use |
| --- | --- | --- |
| `mcp.quickRunWait` | `10s` | how long a call waits for its run; `0s` does not wait, so the call returns a task or a message |
| `mcp.toolsListTtl` | `60s` | the `ttlMs` of `tools/list` |

## Conclusion

The MCP server is a thin map from MCP to the router and the run service. The SDK does the protocol checks, and Zelkova owns the task results and the task methods. Go back to the [web server](../README.md) for the other entry points.
