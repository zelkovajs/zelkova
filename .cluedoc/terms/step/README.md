---
title: Step
sources:
  - packages/core/src/runtime/steps.ts
  - packages/core/src/runtime/execution.ts
---

# Step

```mermaid
flowchart LR
    code["Workflow code"] -->|"step with a name"| attempt["Attempt"]
    attempt -->|"success"| save["Save the encrypted result"]
    attempt -->|"error"| rule{"Retry rule of the error code"}
    rule -->|"retry"| attempt
    rule -->|"no retry"| fail["The run fails"]
    replay["Replay after a restart"] -->|"finished step"| saved["Saved result, no new attempt"]
```

## Abstract

A step is a named, durable part of a run, and the engine saves its result.

## Introduction

A run must continue after a restart, and a finished step must not run again. So the workflow code puts each side effect in a step. A tool call and a model call happen only inside a step.

## Related Work

- [Term index](../README.md) — the list of each term.
- [Run](../run/README.md) — a related term.
- [Workflow](../workflow/README.md) — a related term.
- [Section](../section/README.md) — a related term.

The feature papers that use the term:

- [Zelkova](../../README.md)
- [Browser connections](../../features/browser-connections/README.md)
- [Browser adapter](../../features/browser-connections/browser-adapter/README.md)
- [Console](../../features/console/README.md)
- [Core contracts](../../features/core-contracts/README.md)
- [LLM provider](../../features/llm-provider/README.md)
- [Logger](../../features/logger/README.md)
- [System store](../../features/system-store/README.md)
- [Testing module](../../features/testing-module/README.md)
- [Tools and data contexts](../../features/tools-and-data-contexts/README.md)
- [HTTP API adapter](../../features/tools-and-data-contexts/http-api-adapter/README.md)
- [PostgreSQL adapter](../../features/tools-and-data-contexts/postgresql-adapter/README.md)
- [Web server](../../features/web-server/README.md)
- [MCP server](../../features/web-server/mcp-server/README.md)
- [Workflow runs](../../features/workflow-runs/README.md)

## Description

### Properties

- **Name.** Each step name is unique in its run.
- **Retries.** A step retries an error only if the retry rule of the error code allows it. The default is 3 attempts.
- **Timeout.** A step has a timeout of 5 minutes by default.
- **Result.** The engine saves the result as ciphertext. The default limit is 4 MiB.
- **Sub-step.** A part of a step that saves its own result, such as one tool call of a model.

### Terms that are easy to confuse

A [section](../section/README.md) gives a name to a part of a workflow for the diagram. It can hold several steps, and it saves no result.

A **startup step** is one numbered step of the startup of an instance. It is not a step of a run.

## Conclusion

A step runs once, and a replay gives back its saved result.
