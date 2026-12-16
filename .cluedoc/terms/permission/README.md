---
title: Permission
sources:
  - packages/core/src/contracts/permissions.ts
  - packages/core/src/access/
---

# Permission

```
 crm:read
 └┬┘ └┬─┘
  │   └─ action
  └───── namespace

 zelkova:accounts     administrative namespace: only a system role grants it
 model:private        the permission of a model
 connections:portal   the permission of a browser connection
```

## Abstract

A permission is the right to do one action, written as a namespace and an action, for example `crm:read`.

## Introduction

A role grants a list of permissions. Access management computes the effective permissions of a caller and refuses a caller that lacks a permission. Each refusal gives the error code "permission denied" and an access denial entry.

## Related Work

- [Term index](../README.md) — the list of each term.
- [Role](../role/README.md) — a related term.
- [Caller](../caller/README.md) — a related term.

The feature papers that use the term:

- [Zelkova](../../README.md)
- [Access management](../../features/access-management/README.md)
- [Browser connections](../../features/browser-connections/README.md)
- [Browser adapter](../../features/browser-connections/browser-adapter/README.md)
- [Chat session manager](../../features/chat-session-manager/README.md)
- [Console](../../features/console/README.md)
- [Core contracts](../../features/core-contracts/README.md)
- [Identity](../../features/identity/README.md)
- [LLM provider](../../features/llm-provider/README.md)
- [Scheduler](../../features/scheduler/README.md)
- [Testing module](../../features/testing-module/README.md)
- [Tools and data contexts](../../features/tools-and-data-contexts/README.md)
- [Web server](../../features/web-server/README.md)
- [MCP server](../../features/web-server/mcp-server/README.md)
- [Workflow runs](../../features/workflow-runs/README.md)

## Description

### Who declares a permission

- A workflow declares the permissions to start it, and the answer permissions of its waits.
- A tool and an operation declare the permissions to call them.
- Each model has the permission `model:<name>`.
- Each browser connection has the permission `connections:<name>`.

At startup, access management refuses a role that grants an undeclared permission. This check finds typos.

### Effective permissions

The effective permissions are the grants of the system role and of the application roles of an active account. Without a session, the caller loses the administrative permissions. A grant scope keeps only the permissions in the scope. Access management caches the result for one request or one run execution.

## Conclusion

Each check in Zelkova asks one question: does the caller hold this permission now?
