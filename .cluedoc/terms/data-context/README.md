---
title: Data context
sources:
  - packages/core/src/data/
---

# Data context

```mermaid
flowchart TB
    tool["Tool"] -->|"calls"| op["Operation of the data context"]
    op -->|"through a data client"| adapter["Declared adapters"]
    ctx["Data context"] -.->|"holds"| op
    ctx -.->|"declares"| adapter
    ctx -.->|"kind of"| file["File context: routes to storage adapters"]
```

## Abstract

A data context is a class that turns adapters into named domain operations, such as "the customer of an email address".

## Introduction

A workflow must not hold a connection credential. A data context gives it domain operations instead. After the name of a data context, the papers write only "context", for example "the `crm` context".

## Related Work

- [Term index](../README.md) — the list of each term.
- [File context](file-context/README.md) — a child entry.
- [Operation](../operation/README.md) — a related term.
- [Adapter](../adapter/README.md) — a related term.
- [Tool](../tool/README.md) — a related term.

The feature papers that use the term:

- [Zelkova](../../README.md)
- [Access management](../../features/access-management/README.md)
- [Application and command line](../../features/application/README.md)
- [Browser connections](../../features/browser-connections/README.md)
- [Browser adapter](../../features/browser-connections/browser-adapter/README.md)
- [Console](../../features/console/README.md)
- [LLM provider](../../features/llm-provider/README.md)
- [Testing module](../../features/testing-module/README.md)
- [Tools and data contexts](../../features/tools-and-data-contexts/README.md)
- [HTTP API adapter](../../features/tools-and-data-contexts/http-api-adapter/README.md)
- [PostgreSQL adapter](../../features/tools-and-data-contexts/postgresql-adapter/README.md)

## Description

### Properties

- A data context declares the adapters that its operations use. An operation gets only those adapters.
- A **restricted** data context approves a list of models. After a run calls an operation of it, the run can use only those models.
- The testing module replaces a data context with a fake context.

### Terms that are easy to confuse

- A **browser context** is one isolated browser session on the browser worker. A browser connection limits how many of them live at once.
- The **context window** of a model is the size of its input.
- The **tool context** is the run, the starter and the signal that a class tool receives.

## Conclusion

A data context is the domain layer between the tools and the adapters.
