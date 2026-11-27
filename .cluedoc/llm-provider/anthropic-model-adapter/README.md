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

The Anthropic model adapter connects the LLM provider to the Anthropic Messages API. It changes a model request of Zelkova into a vendor request, and the vendor reply into a model response. It also changes each vendor error into a Zelkova error code.

## Introduction

The LLM provider does not know the format of a vendor. It sends one model request for each turn, and it expects one model response or one Zelkova error. Each vendor needs an adapter for this change. Milestone 1 ships one adapter, for Anthropic. The adapter uses the official vendor SDK, so it does not build HTTP requests itself.

The configuration has the model ID of the vendor, the name of the stored key, and the price per million tokens. A test or a proxy can also set the base URL of the API.

## Related Work

- [LLM provider](../README.md) — the parent paper. The provider opens the adapter, sends each turn and retries in place.
- [Model adapter conformance](../model-adapter-conformance/README.md) — the tests that each model adapter must pass. This adapter passes them.
- [Core contracts](../../core-contracts/README.md) — the error codes and their retry rules.

## Description

### Open

The provider opens the adapter with the stored key. The adapter then asks the Models API for the model. This request has two purposes:

- A rejected key or an unknown model fails at open, not at the first turn. The model then becomes unavailable.
- The reply gives the context size of the model and tells if the model supports structured output.

Before open, the adapter reports a context size of 200,000 tokens and no structured output. If the key is missing, open fails as "source unavailable".

### One call

```mermaid
sequenceDiagram
    participant P as LLM provider
    participant A as Anthropic adapter
    participant V as Messages API
    P->>A: complete(request, signal, idempotency key)
    A->>A: refuse tools and tool results
    A->>V: system prompt, messages, output limit, schema
    alt the signal aborts
        A--xV: close the request
        A-->>P: the reason of the signal
    else a reply
        V-->>A: text, stop reason, usage
        A-->>P: text parts, stop reason, token counts
    end
```

The adapter sends the system prompt, the messages and the output limit. If the model supports structured output and the request has a schema, the adapter also sends the schema. It sends the idempotency key of the turn as a header.

The adapter does not send the temperature. The SDK uses API version 2026-10-21, and that version refuses the temperature for each model. The SDK does not retry, because the provider retries in place with its own rules.

The adapter keeps only the text blocks of the reply. A "thinking" block is not part of the reply text. The token counts follow these rules:

- The input tokens are the tokens that the cache did not read. A cache write counts as input.
- The cached input tokens are the tokens that the cache read.
- The output tokens are the output tokens of the vendor.

If the model refuses the request, the call fails as "non retryable" with the reason "model refused".

### Error map

| Vendor result | Zelkova error | Reason |
| --- | --- | --- |
| Status 429 | rate limited, with the wait that the vendor asks for | — |
| Status 529, overload, or a status of 500 and more | source unavailable | — |
| Status 401, a rejected key | source unavailable | credential rejected |
| A prompt that is too long, or status 413 | invalid input | context too long |
| A different status 400 or 422 | invalid input | — |
| No connection | source unavailable | connection failed |
| The signal aborts | the reason of the signal, or cancelled | — |

The vendor gives no stable code for a prompt that is too long. So the adapter reads the text of the error for this one case.

## Conclusion

The adapter keeps all vendor details out of the LLM provider. The provider sees only model requests, model responses and Zelkova errors. Tool calls arrive in milestone 3. Read the paper on model adapter conformance to see how the tests check this adapter.
