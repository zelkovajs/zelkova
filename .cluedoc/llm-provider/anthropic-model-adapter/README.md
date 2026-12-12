---
title: Anthropic model adapter
sources:
  - packages/model-anthropic/
  - SPECS.md  # section "Shipped adapters", part "Model adapters"
---

# Anthropic model adapter

```mermaid
flowchart LR
    provider["LLM provider"]
    subgraph adapter["Anthropic model adapter"]
        open["Open: read the model"]
        call["One call"]
        map["Error map"]
    end
    sdk["Official vendor SDK"]
    models["Models API"]
    messages["Messages API"]

    provider -->|"open with the key"| open
    provider -->|"one turn, with a signal"| call
    open --> sdk --> models
    call --> sdk --> messages
    sdk -->|"vendor error"| map -->|"Zelkova error"| provider
```

## Abstract

The Anthropic model adapter connects the LLM provider to the Anthropic Messages API. It changes a model request of Zelkova into a vendor request, and the vendor reply into a model response. The request can offer tools, and the reply can hold tool calls. It also changes each vendor error into a Zelkova error code.

## Introduction

The LLM provider does not know the format of a vendor. It sends one model request for each turn, and it expects one model response or one Zelkova error. Each vendor needs an adapter for this change. This adapter is for Anthropic. The adapter uses the official vendor SDK, so it does not build HTTP requests itself.

The configuration has the model ID of the vendor, the name of the stored key, and the price per million tokens. A test or a proxy can also set the base URL of the API.

## Related Work

- [LLM provider](../README.md) — the parent paper. The provider opens the adapter, sends each turn and retries in place.
- [Model adapter conformance](../model-adapter-conformance/README.md) — the tests that each model adapter must pass. This adapter passes them.
- [Core contracts](../../core-contracts/README.md) — the error codes and their retry rules.
- [OpenAI-compatible model adapter](../openai-model-adapter/README.md) — the other shipped model adapter. It builds HTTP requests itself.

## Description

### Open

The provider opens the adapter with the stored key. The adapter then asks the Models API for the model. This request has two purposes:

- A rejected key or an unknown model fails at open, not at the first turn. The model then becomes unavailable.
- The reply gives the context size of the model and tells if the model supports structured output.

Before open, the adapter reports a context size of 200,000 tokens and no structured output. It always reports tool support. If the key is missing, open fails as "source unavailable".

The open ends within 30 seconds. After that time, it fails as "source unavailable" with the reason `timeout`. The request of each turn keeps the SDK timeout of 10 minutes, because the provider sets its own call timeout.

### One call

```mermaid
sequenceDiagram
    participant P as LLM provider
    participant A as Anthropic adapter
    participant V as Messages API
    P->>A: complete(request, signal, idempotency key)
    A->>V: system prompt, messages, tools, output limit, schema
    alt the signal aborts
        A--xV: close the request
        A-->>P: the reason of the signal
    else a reply
        V-->>A: thinking, text, tool use, stop reason, usage
        A-->>P: vendor, text and tool call parts, stop reason, token counts
    end
```

The adapter sends the system prompt, the messages, the tools and the output limit. If the model supports structured output and the request has a schema, the adapter also sends the schema. It sends the idempotency key of the turn as a header.

The adapter does not send the temperature. The SDK uses API version 2026-10-21, and that version refuses the temperature for each model. The SDK does not retry, because the provider retries in place with its own rules.

The token counts follow these rules:

- The input tokens are the tokens that the cache did not read. A cache write counts as input.
- The cached input tokens are the tokens that the cache read.
- The output tokens are the output tokens of the vendor.

If the model refuses the request, the call fails as "non retryable" with the reason "model refused".

### Tools and thinking blocks

| Zelkova part | Vendor block | Direction |
| --- | --- | --- |
| text | text | both |
| tool call | tool use, in an assistant message | both |
| tool result, in a tool message | tool result, in a user message | to the vendor |
| vendor part with the vendor "anthropic" | thinking or redacted thinking, with its signature | both |

A model with extended thinking thinks before it calls a tool. The API needs those thinking blocks again in the next request, unchanged and in their place. So the adapter puts each thinking block into a vendor part. The LLM provider saves the part with the turn and sends it back, but does not read it. The adapter does not turn off extended thinking for a call with tools.

The API alternates the user role and the assistant role. A tool message becomes a user message, so the adapter joins it with a user message after it. The adapter ignores a vendor part of a different vendor. A part in the wrong role, for example a tool call in a user message, fails as "invalid input".

### Error map

| Vendor result | Zelkova error | Reason |
| --- | --- | --- |
| Status 429 | rate limited, with the wait that the vendor asks for | — |
| Status 529, overload, or a status of 500 and more | source unavailable | — |
| Status 401, a rejected key | source unavailable | credential rejected |
| Status 408 | source unavailable | request timeout |
| A prompt that is too long, or status 413 | invalid input | context too long |
| A different status 400 or 422 | invalid input | — |
| No connection | source unavailable | connection failed |
| The signal aborts | the reason of the signal, or cancelled | — |

The vendor gives no stable code for a prompt that is too long. So the adapter reads the text of the error for this one case.

## Conclusion

The adapter keeps all vendor details out of the LLM provider. The provider sees only model requests, model responses and Zelkova errors. Read the paper on model adapter conformance to see how the tests check this adapter.
