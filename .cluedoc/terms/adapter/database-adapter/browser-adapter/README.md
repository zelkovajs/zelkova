---
title: Browser adapter
sources:
  - packages/adapter-browser/
---

# Browser adapter

```mermaid
flowchart LR
    op["Operation"] --> ba["Browser adapter"]
    ba -->|"lease a browser context"| conn["Browser connection: session"]
    ba -->|"script"| worker["Browser worker"]
    worker --> site["Website with no API"]
```

## Abstract

A browser adapter is a database adapter that runs scripts in a browser on a website with no API. It uses the session of a browser connection.

## Introduction

Some websites have no API, only a login page. A browser adapter reaches such a site as a person does. A data context calls it as it calls each other database adapter.

## Related Work

- [Term index](../../../README.md) — the list of each term.
- [Database adapter](../README.md) — the parent entry.
- [Browser connection](../../../browser-connection/README.md) — a related term.

The feature papers that use the term:

- [Zelkova](../../../../README.md)
- [Browser worker](../../../../features/application/browser-worker/README.md)
- [Browser connections](../../../../features/browser-connections/README.md)
- [Browser adapter](../../../../features/browser-connections/browser-adapter/README.md)
- [Console](../../../../features/console/README.md)
- [Testing module](../../../../features/testing-module/README.md)
- [Tools and data contexts](../../../../features/tools-and-data-contexts/README.md)
- [Workflow runs](../../../../features/workflow-runs/README.md)

## Description

### Properties

- Each call runs in a new browser context on the browser worker.
- Before a call, the adapter checks the session. If the site refused the session, the run opens a re-login wait.
- After a call, the adapter writes back the refreshed session of the browser connection.

### Browser adapter and browser connection

The browser adapter is code: the scripts and the session check. The browser connection is the record of one login: its owner, its status and its encrypted session.

## Conclusion

A browser adapter is the code that uses a browser connection.
