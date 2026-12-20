---
title: Adapter
sources:
  - packages/adapter-kit/src/
  - packages/core/src/data/adapters.ts
---

# Adapter

| Kind | Reaches | Used by | Credential |
| --- | --- | --- | --- |
| Database adapter | a database, a REST API or a website, through listed [adapter operations](../adapter-operation/README.md) | a data context | the secret `connection.<name>` |
| Storage adapter | files under paths | a file context | the secret `connection.<name>` |
| Model adapter | one model API | the LLM provider | the key of the model |
| Chat service adapter | one chat platform | a separate service that calls Zelkova | an adapter credential of identity |
| Secret store | the values of the secrets | the system store | its own, from the environment |

## Abstract

An adapter is a class that connects Zelkova to one outside system, such as a database, a file store or a model API.

## Introduction

The core keeps each outside system behind an adapter. So a workflow never holds a credential, and an integration is a separate package with its own dependencies. The adapter kit holds the contract of each kind.

## Related Work

- [Term index](../README.md) — the list of each term.
- [Database adapter](database-adapter/README.md) — a child entry.
- [Storage adapter](storage-adapter/README.md) — a child entry.
- [Model adapter](model-adapter/README.md) — a child entry.
- [Chat service adapter](chat-service-adapter/README.md) — a child entry.
- [Secret store](secret-store/README.md) — a child entry.

The feature papers that use the term:

- [Zelkova](../../README.md)
- [Access management](../../features/access-management/README.md)
- [Adapter kit](../../features/adapter-kit/README.md)
- [Slack adapter](../../features/adapter-kit/slack-adapter/README.md)
- [Application and command line](../../features/application/README.md)
- [Browser worker](../../features/application/browser-worker/README.md)
- [Browser connections](../../features/browser-connections/README.md)
- [Browser adapter](../../features/browser-connections/browser-adapter/README.md)
- [Chat session manager](../../features/chat-session-manager/README.md)
- [Core contracts](../../features/core-contracts/README.md)
- [Identity](../../features/identity/README.md)
- [LLM provider](../../features/llm-provider/README.md)
- [Anthropic model adapter](../../features/llm-provider/anthropic-model-adapter/README.md)
- [Model adapter conformance](../../features/llm-provider/model-adapter-conformance/README.md)
- [OpenAI-compatible model adapter](../../features/llm-provider/openai-model-adapter/README.md)
- [1Password secret store](../../features/system-store/1password-secret-store/README.md)
- [System store](../../features/system-store/README.md)
- [Database secret store](../../features/system-store/database-secret-store/README.md)
- [Testing module](../../features/testing-module/README.md)
- [Tools and data contexts](../../features/tools-and-data-contexts/README.md)
- [File system adapter](../../features/tools-and-data-contexts/file-system-adapter/README.md)
- [Google Drive adapter](../../features/tools-and-data-contexts/google-drive-adapter/README.md)
- [HTTP API adapter](../../features/tools-and-data-contexts/http-api-adapter/README.md)
- [PostgreSQL adapter](../../features/tools-and-data-contexts/postgresql-adapter/README.md)
- [Workflow runs](../../features/workflow-runs/README.md)

## Description

### Properties

- An adapter opens with its credential and closes at shutdown. If the open fails, the adapter is unavailable, but the instance still starts.
- When a credential changes, access management opens a fresh adapter and closes the old one after its last lease.
- Each adapter package lists the adapter kit as a peer dependency, so the core and the adapter share one copy of the kit.

### Differences between the kinds

A chat service adapter is the one kind outside the process of the core: it calls Zelkova over HTTP. Each other kind runs inside an instance. A key provider has a contract in the adapter kit too, but the papers call it a key provider, not an adapter.

## Conclusion

Each outside system sits behind one adapter of one kind, and the kind decides which part of the core uses it.
