---
title: Run
sources:
  - packages/core/src/runtime/
---

# Run

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> running
    queued --> failed
    queued --> cancelled
    running --> waiting
    waiting --> running
    waiting --> failed
    waiting --> cancelled
    running --> succeeded
    running --> failed
    running --> cancelled
    succeeded --> [*]
    failed --> [*]
    cancelled --> [*]
```

## Abstract

A run is one execution of a workflow, with its own ID, input, status and result.

## Introduction

An agent run can take minutes and many steps. So the router returns the run ID at once, and the caller reads the run later. Each run has one record in the system store, and a durable engine executes it.

## Related Work

- [Term index](../README.md) — the list of each term.
- [Workflow](../workflow/README.md) — a related term.
- [Step](../step/README.md) — a related term.
- [Wait](../wait/README.md) — a related term.

The feature papers that use the term:

- [Zelkova](../../README.md)
- [Access management](../../features/access-management/README.md)
- [Application and command line](../../features/application/README.md)
- [Browser connections](../../features/browser-connections/README.md)
- [Browser adapter](../../features/browser-connections/browser-adapter/README.md)
- [Chat session manager](../../features/chat-session-manager/README.md)
- [Console](../../features/console/README.md)
- [Core contracts](../../features/core-contracts/README.md)
- [Identity](../../features/identity/README.md)
- [LLM provider](../../features/llm-provider/README.md)
- [Logger](../../features/logger/README.md)
- [Scheduler](../../features/scheduler/README.md)
- [System store](../../features/system-store/README.md)
- [Testing module](../../features/testing-module/README.md)
- [Tools and data contexts](../../features/tools-and-data-contexts/README.md)
- [PostgreSQL adapter](../../features/tools-and-data-contexts/postgresql-adapter/README.md)
- [Web server](../../features/web-server/README.md)
- [MCP server](../../features/web-server/mcp-server/README.md)
- [Workflow runs](../../features/workflow-runs/README.md)

## Description

### Properties

- **Status.** A run has one of six statuses: queued, running, waiting, succeeded, failed and cancelled. A finished run never changes again.
- **Starter.** The account that started the run. The run acts with the permissions of its starter.
- **Durability.** After a restart, the engine executes the run again from the start. Each finished step returns its saved result.
- **Timeout.** A run has 1 hour of active time by default. The time of a wait does not count.
- **Restricted models.** After the run reads a restricted data context, it can use only the models of that context.

### Run and workflow

A workflow is the definition. A run is one execution of one version of it. One workflow has many runs.

## Conclusion

A run is the durable record of one execution, and each caller reads its status and result by its ID.
