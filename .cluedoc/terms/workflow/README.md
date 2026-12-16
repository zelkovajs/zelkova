---
title: Workflow
sources:
  - packages/core/src/runtime/workflow.ts
  - packages/core/src/runtime/registry.ts
---

# Workflow

```mermaid
flowchart LR
    wf["Workflow: name, version, input schema, permissions"]
    run1["Run 1"]
    run2["Run 2"]
    wf -->|"each start makes"| run1
    wf -->|"each start makes"| run2
    run1 --> s1["Steps"]
    run1 --> w1["Waits"]
```

## Abstract

A workflow is a named class of the application that does one job as a sequence of steps.

## Introduction

A person, a client, a chat or a schedule starts a workflow by name. Each start makes a run. The workflow is the definition, and the run is one execution of it.

## Related Work

- [Term index](../README.md) — the list of each term.
- [Run](../run/README.md) — a related term.
- [Step](../step/README.md) — a related term.
- [Wait](../wait/README.md) — a related term.

The feature papers that use the term:

- [Zelkova](../../README.md)
- [Access management](../../features/access-management/README.md)
- [Slack adapter](../../features/adapter-kit/slack-adapter/README.md)
- [Application and command line](../../features/application/README.md)
- [Browser connections](../../features/browser-connections/README.md)
- [Chat session manager](../../features/chat-session-manager/README.md)
- [Console](../../features/console/README.md)
- [Core contracts](../../features/core-contracts/README.md)
- [LLM provider](../../features/llm-provider/README.md)
- [Logger](../../features/logger/README.md)
- [Scheduler](../../features/scheduler/README.md)
- [System store](../../features/system-store/README.md)
- [Testing module](../../features/testing-module/README.md)
- [Tools and data contexts](../../features/tools-and-data-contexts/README.md)
- [Google Drive adapter](../../features/tools-and-data-contexts/google-drive-adapter/README.md)
- [HTTP API adapter](../../features/tools-and-data-contexts/http-api-adapter/README.md)
- [PostgreSQL adapter](../../features/tools-and-data-contexts/postgresql-adapter/README.md)
- [Web server](../../features/web-server/README.md)
- [MCP server](../../features/web-server/mcp-server/README.md)
- [Workflow runs](../../features/workflow-runs/README.md)

## Description

### What a workflow declares

- a name, a description and a version;
- an input schema;
- the permissions to start it, and the answer permissions of its waits;
- optional limits, such as how many of its runs execute at once;
- the action tools that a model can call with no approval.

### Versions

A run always executes on the code of its own workflow version. A new version applies only to new runs.

### Terms that are easy to confuse

An **engine workflow** is the unit of the durable engine, DBOS, that executes one run. It is not a workflow of the application.

## Conclusion

A workflow is the code of a job, and each start of it is a new run.
