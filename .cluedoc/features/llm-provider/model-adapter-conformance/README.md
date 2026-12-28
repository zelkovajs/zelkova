---
title: Model adapter conformance
sources:
  - packages/core/src/testing/model.ts
  - packages/model-anthropic/test/
  - packages/model-openai/test/
---

# Model adapter conformance

```mermaid
flowchart LR
    pkg["Tests of an adapter package"]
    suite["Model conformance suite"]
    adapter["Model adapter"]
    fake["In-process fake of the vendor API"]

    pkg -->|"a factory and the fake"| suite
    suite -->|"tell the next reply"| fake
    suite -->|"open, complete, close"| adapter
    adapter -->|"HTTP on the local machine"| fake
    suite -->|"read the received requests"| fake
```

## Abstract

The model conformance suite is a set of tests that each [model adapter](../../../terms/adapter/model-adapter/README.md) must pass. An [adapter](../../../terms/adapter/README.md) package runs the suite in its own tests, against an in-process fake of its vendor API. No test calls the real vendor API.

## Introduction

Each model adapter must give the LLM provider the same behavior: the same response shape, the same token counts and the same error codes. A shared suite checks this behavior once for each adapter. Each vendor has a different API, so each adapter package supplies its own fake of that API.

The suite tells the fake what to reply in neutral terms, for example "rate limited with a wait of two seconds". The fake then replies in the format of its vendor.

## Related Work

- [LLM provider](../README.md) — the parent paper. The provider depends on the behavior that this suite checks.
- [Anthropic model adapter](../anthropic-model-adapter/README.md) — the first adapter that passes the suite.
- [OpenAI-compatible model adapter](../openai-model-adapter/README.md) — the second adapter that passes the suite.

## Description

### What the fake gives the suite

The fake has a key that it accepts. Each other key is a rejected key. The fake also has these parts:

- a queue of replies, one for each call to the vendor;
- a list of the requests that it received, in neutral terms, with the offered [tools](../../../terms/tool/README.md), the images, the tool calls and the tool results;
- a count of the requests that the client closed before a reply.

### What the suite checks

| Group | Check |
| --- | --- |
| Capabilities | After open, the adapter reports tool support, structured output support and a context size. |
| Plain completion | A text reply becomes one text part with the stop reason "end". The fake receives the system prompt, the messages and the output limit. |
| Output limit | A reply that stops at the output limit has the stop reason "max tokens". |
| Token counts | The input, output and cached input tokens of the vendor reach the response. |
| Structured output | The adapter sends the schema only if it supports structured output. |
| Images | An image with a URL and an image with data reach the fake before the text. The suite skips this check for an adapter without images. |
| Tool round trip | A tool call reply becomes tool call parts with the stop reason "tool calls". The response survives a save as JSON. The next request carries the tool calls and the tool results back to the fake. The suite skips this check for an adapter without tools. |
| Error map | Rate limit, overload, server error, rejected key and too long request each become their Zelkova error. |
| Aborted signal | An aborted signal stops the call before it starts. An abort during a call closes the request. |
| Bad credential | Open fails as "source unavailable" for a rejected key and for a missing key. |

The suite reads the wait of a rate limit with the same rule as the LLM provider. So the test shows that the provider waits the time that the vendor asks for.

## Conclusion

A new model adapter is ready when it passes this suite against a fake of its vendor. The fake can add vendor blocks to a tool call reply, for example a thinking block. The suite then sends them back, so the test also covers the vendor parts of that adapter.
