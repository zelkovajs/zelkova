---
title: Caller
sources:
  - packages/core/src/contracts/
---

# Caller

```mermaid
classDiagram
    class Caller {
        account ID
        account kind: person or service
        via: session, grant, adapter, service credentials or schedule
        grant scope, optional
    }
    Caller --> Account
```

## Abstract

The caller is the account that sent a request, together with the way that the request arrived.

## Introduction

Each entry point turns an outside call into one internal request, and the request holds the caller. Access management reads the caller for each permission check. The core contracts define the caller.

## Related Work

- [Term index](../README.md) — the list of each term.
- [Account](../account/README.md) — a related term.
- [Permission](../permission/README.md) — a related term.

The feature papers that use the term:

- [Zelkova](../../README.md)
- [Access management](../../features/access-management/README.md)
- [Chat session manager](../../features/chat-session-manager/README.md)
- [Console](../../features/console/README.md)
- [Core contracts](../../features/core-contracts/README.md)
- [Identity](../../features/identity/README.md)
- [LLM provider](../../features/llm-provider/README.md)
- [Testing module](../../features/testing-module/README.md)
- [Tools and data contexts](../../features/tools-and-data-contexts/README.md)
- [HTTP API adapter](../../features/tools-and-data-contexts/http-api-adapter/README.md)
- [Web server](../../features/web-server/README.md)
- [MCP server](../../features/web-server/mcp-server/README.md)
- [Workflow runs](../../features/workflow-runs/README.md)

## Description

### What the "via" field changes

| Via | Administrative permissions | Narrowed by a grant scope |
| --- | --- | --- |
| session | yes | no |
| grant (an MCP client) | no | yes |
| adapter (a chat service adapter) | no | no |
| service credentials | no | no |
| schedule | no | no |

### Caller, account and starter

- The **account** is the identity. One account can be the caller of many requests, each through a different "via".
- The **caller** is the account in one request.
- The **starter** is the caller of the request that started a run. The run continues with the permissions of its starter, also after a different caller answers a wait.

## Conclusion

A caller is an account plus the path of the request, and the path changes the permissions.
