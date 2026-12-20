---
title: Instance
sources:
  - packages/core/src/application.ts
  - packages/core/src/instance-id.ts
---

# Instance

```mermaid
flowchart TB
    i1["Instance A: instance ID, runs, adapters"]
    i2["Instance B: instance ID, runs, adapters"]
    db[("System store: one PostgreSQL database")]
    i1 --> db
    i2 --> db
    worker["Browser worker: a separate process"] -.-> i1
```

## Abstract

An instance is one running process of a Zelkova application, with its own instance ID, on the shared system store.

## Introduction

One deployment can run several instances on one database. Each instance serves requests and executes runs. An operator applies the migrations before the instances start.

## Related Work

- [Term index](../README.md) — the list of each term.
- [Run](../run/README.md) — a related term.

The feature papers that use the term:

- [Zelkova](../../README.md)
- [Access management](../../features/access-management/README.md)
- [Adapter kit](../../features/adapter-kit/README.md)
- [Application and command line](../../features/application/README.md)
- [Browser worker](../../features/application/browser-worker/README.md)
- [Browser connections](../../features/browser-connections/README.md)
- [Browser adapter](../../features/browser-connections/browser-adapter/README.md)
- [Chat session manager](../../features/chat-session-manager/README.md)
- [Console](../../features/console/README.md)
- [Identity](../../features/identity/README.md)
- [LLM provider](../../features/llm-provider/README.md)
- [Scheduler](../../features/scheduler/README.md)
- [1Password secret store](../../features/system-store/1password-secret-store/README.md)
- [System store](../../features/system-store/README.md)
- [Database secret store](../../features/system-store/database-secret-store/README.md)
- [Testing module](../../features/testing-module/README.md)
- [Tools and data contexts](../../features/tools-and-data-contexts/README.md)
- [File system adapter](../../features/tools-and-data-contexts/file-system-adapter/README.md)
- [Google Drive adapter](../../features/tools-and-data-contexts/google-drive-adapter/README.md)
- [HTTP API adapter](../../features/tools-and-data-contexts/http-api-adapter/README.md)
- [PostgreSQL adapter](../../features/tools-and-data-contexts/postgresql-adapter/README.md)
- [Web server](../../features/web-server/README.md)
- [Workflow runs](../../features/workflow-runs/README.md)

## Description

### Properties

- An instance takes a database lock on its instance ID. A second instance with the same ID stops.
- An instance runs 10 runs at once by default.
- A different instance recovers the runs of an instance that stopped.
- An instance refuses to start if the database lacks a migration of its code.

### Terms that are easy to confuse

- The **test instance** of the testing module starts an application behind a real web server in a test. It is an instance for a test only.
- An instance of a class is an object in the code, not an instance of the application.
- The **browser worker** is a separate process that runs the browsers. It is not an instance.

## Conclusion

An instance is one copy of the application, and all instances share one system store.
