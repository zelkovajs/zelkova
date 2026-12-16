---
title: Model adapter
sources:
  - packages/adapter-kit/src/model.ts
  - packages/model-anthropic/
  - packages/model-openai/
---

# Model adapter

```mermaid
flowchart LR
    wf["Workflow or chat"] --> llm["LLM provider"]
    llm --> an["Anthropic model adapter"]
    llm --> oa["OpenAI-compatible model adapter"]
    an --> api1["Anthropic API"]
    oa --> api2["OpenAI or a self-hosted runtime"]
```

## Abstract

A model adapter is an adapter that sends the turns of the LLM provider to one model API.

## Introduction

The LLM provider is the only path from a workflow to a model. It saves each turn and checks the permissions and the budgets. The model adapter only translates a turn to the API of one vendor and back.

## Related Work

- [Term index](../../README.md) — the list of each term.
- [Adapter](../README.md) — the parent entry.

The feature papers that use the term:

- [Adapter kit](../../../features/adapter-kit/README.md)
- [Application and command line](../../../features/application/README.md)
- [LLM provider](../../../features/llm-provider/README.md)
- [Anthropic model adapter](../../../features/llm-provider/anthropic-model-adapter/README.md)
- [Model adapter conformance](../../../features/llm-provider/model-adapter-conformance/README.md)
- [OpenAI-compatible model adapter](../../../features/llm-provider/openai-model-adapter/README.md)
- [System store](../../../features/system-store/README.md)
- [Testing module](../../../features/testing-module/README.md)
- [Workflow runs](../../../features/workflow-runs/README.md)

## Description

### Properties

- The application registers each model with a name and a model adapter.
- An administrator allows each model before a deployed instance uses it.
- The adapter opens with the key of the model from the secret store.
- Each model adapter must pass the model adapter conformance suite.
- Only the LLM provider calls a model adapter.

## Conclusion

A model adapter is the vendor side of the LLM provider.
