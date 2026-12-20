---
title: Wait
sources:
  - packages/core/src/runtime/waits.ts
  - packages/core/src/runtime/relogins.ts
---

# Wait

| Kind | Opened by | Who may answer | Ended by |
| --- | --- | --- | --- |
| Wait for input | the workflow code | the answer rule of the wait | an answer or the timeout |
| Approval | the tool loop, for an action tool | the approval rule, always a person | an answer or the timeout |
| Re-login wait | a failed session check of a browser adapter | the owner of the browser connection | a new session or the timeout |

## Abstract

A wait is a point where a run stops and asks a question until it gets an answer or the timeout passes.

## Introduction

A run can need a person: an approval, a choice or a login. The run then has the status "waiting", and it keeps its place in its queue. The answer wakes the run, and the run continues with the permissions of its starter.

## Related Work

- [Term index](../README.md) — the list of each term.
- [Run](../run/README.md) — a related term.
- [Permission](../permission/README.md) — a related term.
- [Browser connection](../browser-connection/README.md) — a related term.

The feature papers that use the term:

- [Zelkova](../../README.md)
- [Access management](../../features/access-management/README.md)
- [Browser connections](../../features/browser-connections/README.md)
- [Chat session manager](../../features/chat-session-manager/README.md)
- [Console](../../features/console/README.md)
- [LLM provider](../../features/llm-provider/README.md)
- [Testing module](../../features/testing-module/README.md)
- [Tools and data contexts](../../features/tools-and-data-contexts/README.md)
- [Web server](../../features/web-server/README.md)
- [MCP server](../../features/web-server/mcp-server/README.md)
- [Workflow runs](../../features/workflow-runs/README.md)

## Description

### The answer rule

| Rule | Who may answer |
| --- | --- |
| the starter | the starter of the run, while the account is active |
| a permission | each caller that holds the permission |
| a permission that excludes the starter | each caller with the permission, except the starter |
| an account | that account, while it is active |

A rule can also require a person. Then a client grant, a service credential or a schedule cannot answer. So a model cannot approve its own call of an action tool.

### Timeout

A wait times out after 7 days by default. With a default answer, the run continues. Without one, the run fails with "timeout".

## Conclusion

A wait stops a run until the right caller answers, and the run then continues where it stopped.
