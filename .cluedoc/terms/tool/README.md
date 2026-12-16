---
title: Tool
sources:
  - packages/core/src/tools/
---

# Tool

| | Read tool | Action tool |
| --- | --- | --- |
| Effect | read | action |
| Operations that it can call | read operations only | read and write operations |
| A call by a model | runs at once | waits for an approval, except a tool in the `autoApprove` list |
| `repeatSafe: false` | not allowed | allowed: the step does not retry |

## Abstract

A tool is a named, checked call that a workflow or a model makes to reach organization data.

## Introduction

A workflow must not send arbitrary queries to a database. So it calls a tool by name, and the tool calls operations of a data context. The tool registry checks the input, the permissions and the output of each call.

## Related Work

- [Term index](../README.md) — the list of each term.
- [Operation](../operation/README.md) — a related term.
- [Data context](../data-context/README.md) — a related term.
- [Step](../step/README.md) — a related term.

The feature papers that use the term:

- [Zelkova](../../README.md)
- [Access management](../../features/access-management/README.md)
- [Application and command line](../../features/application/README.md)
- [Chat session manager](../../features/chat-session-manager/README.md)
- [Console](../../features/console/README.md)
- [Core contracts](../../features/core-contracts/README.md)
- [LLM provider](../../features/llm-provider/README.md)
- [Anthropic model adapter](../../features/llm-provider/anthropic-model-adapter/README.md)
- [Model adapter conformance](../../features/llm-provider/model-adapter-conformance/README.md)
- [OpenAI-compatible model adapter](../../features/llm-provider/openai-model-adapter/README.md)
- [Testing module](../../features/testing-module/README.md)
- [Tools and data contexts](../../features/tools-and-data-contexts/README.md)
- [Web server](../../features/web-server/README.md)
- [Workflow runs](../../features/workflow-runs/README.md)

## Description

### Two forms of a tool

- A tool on one operation exposes that operation. Its effect follows the operation: a read operation gives a read tool, and a write operation gives an action tool.
- A class tool has its own code, and it calls operations of the data contexts that it injects. It declares its effect.

### Rules

- A workflow calls a tool only inside a step.
- If a read tool reaches a write operation, the call fails before the operation.
- Each call writes one tool call entry, also for a refused call.

## Conclusion

A tool is the only name that a workflow or a model uses to reach data. Its effect decides if a person must approve it.
