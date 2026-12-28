---
title: OpenAI-compatible model adapter
sources:
  - packages/model-openai/
  - docs/decisions/0007-openai-compatible.md  # the trial that chose the API and the client
  - trials/0007-openai-compatible/  # the prototype of the mapping, and the manual run
---

# OpenAI-compatible model adapter

```mermaid
flowchart LR
    provider["LLM provider"]
    subgraph adapter["OpenAI-compatible model adapter"]
        open["Open: find the model"]
        call["One call"]
        map["Error map"]
    end
    subgraph runtime["One runtime: OpenAI, Ollama or vLLM"]
        models["Model list"]
        chat["Chat Completions"]
    end

    provider -->|"open, with a key or with none"| open
    provider -->|"one turn, with a signal"| call
    open -->|"HTTP"| models
    call -->|"HTTP"| chat
    chat -->|"error reply"| map -->|"Zelkova error"| provider
```

## Abstract

The OpenAI-compatible [model adapter](../../../terms/adapter/model-adapter/README.md) connects the LLM provider to the Chat Completions API. One [adapter](../../../terms/adapter/README.md) serves the OpenAI API and the self-hosted runtimes that copy it, such as Ollama and vLLM. A self-hosted model keeps restricted data on the computers of the organization.

## Introduction

Many runtimes copy the API of OpenAI, but each runtime supports a different part of it. The trial of decision record 0007 compared OpenAI, Ollama and vLLM. All three serve Chat Completions, so the adapter uses that API and not the Responses API.

The adapter sends HTTP requests itself, with the fetch function of the platform. It uses no vendor SDK. Thus the package has no run-time dependency other than the adapter kit.

No runtime reports through this API which features a model supports. So the configuration of each model holds four capabilities: [tool](../../../terms/tool/README.md) support, structured output, images and the context size. A message without an image goes as a plain string, because some runtimes accept only a string. The configuration can also hold a base URL and the name of the field for the output limit.

## Related Work

- [LLM provider](../README.md) — the parent paper. The provider opens the adapter, sends each turn and retries in place.
- [Anthropic model adapter](../anthropic-model-adapter/README.md) — the other shipped model adapter. It uses the SDK of its vendor.
- [Model adapter conformance](../model-adapter-conformance/README.md) — the tests that each model adapter must pass. This adapter passes them.
- [Adapter kit](../../adapter-kit/README.md) — the contracts that the adapter imports, without the core.
- [Core contracts](../../core-contracts/README.md) — the error codes and their retry rules.

## Description

### Open

```mermaid
flowchart TD
    start["Open"] --> key{"A key, or a base URL?"}
    key -->|"neither"| missing["source unavailable: credential missing"]
    key -->|"yes"| list["Ask the runtime for its model list"]
    list --> found{"The model, or the model with the tag latest?"}
    found -->|"no"| unknown["source unavailable: model not found"]
    found -->|"yes"| size["Read the context size of vLLM, if the configuration has none"]
```

OpenAI needs a key, but Ollama and many other runtimes need none. So the key is optional when the configuration gives a base URL. Without a key, the adapter sends no authorization header. Ollama lists each model with its tag, so the adapter also accepts the model name with the tag "latest".

Each failure at open becomes "source unavailable", and the model is then unavailable.

The open ends within 30 seconds. After that time, it fails as "source unavailable" with the reason `timeout`. Without this limit, a host that sends nothing held the open for 300 seconds. The [LLM provider](../README.md) waits at most 5 seconds for the open at startup, and it tries a failed open again.

### One call

The adapter changes a model request into one request body. The system prompt becomes the first message. The adapter sends the temperature only when the request has it. It sends the idempotency key of the turn as a header.

The runtimes read the output limit from different fields. OpenAI refuses the older field for a reasoning model, and Ollama ignores the newer field. So without a field name in the configuration, the adapter chooses the field from the base URL. It sends the newer field to the OpenAI API and the older field to each other base URL. A field name in the configuration wins.

| Zelkova part | Chat Completions field | Direction |
| --- | --- | --- |
| text | the text content of a message | both |
| tool call, in an assistant message | a function call, with the arguments as a JSON string | both |
| tool result, in a tool message | one message with the role "tool" for each result | to the runtime |
| vendor part with the vendor "openai" | the reasoning field of the assistant message | both |

A runtime gives reasoning text in one of two fields. The adapter keeps the name of the field in the vendor part, and sends the text back in the same field. A model can give tool arguments that are not JSON. Then the adapter keeps the text, and the tool check of the provider refuses it.

### Structured output

```
  response schema ──► root is an object? ──no──► wrap it in an object, in the property "value"
                              │ yes                              │
                              ▼                                  ▼
             strict only if each object is closed      reply: take the value out again
             and requires each of its properties,
             and no keyword is one that strict mode refuses
```

OpenAI needs an object at the root of the schema. The adapter wraps each other schema, and unwraps the reply. Thus the provider sees the JSON of the original schema. With structured output off in the configuration, the adapter sends no schema.

A small model on vLLM can write only whitespace for a schema, until the output limit. For such a model, the administrator starts the vLLM server with the setting `disable_any_whitespace` and a named backend, `xgrammar` or `guidance`. The adapter sends no setting for this.

### Usage

The prompt count of the runtime includes the cached tokens. So the input tokens are the prompt count minus the cached tokens. Then the provider prices each part at its own price. A reply without usage gives zero tokens.

### Error map

| Runtime result | Zelkova error | Reason |
| --- | --- | --- |
| Status 401 | source unavailable | credential rejected |
| Status 403 | source unavailable | permission refused |
| Status 429, the account has no credit | source unavailable | quota exceeded |
| A different status 429 | rate limited, with the wait that the runtime asks for | — |
| Status 500 and more | source unavailable | — |
| A request that is too long, or status 413 | invalid input | context too long |
| Status 404 | not found | — |
| Status 408 | source unavailable | request timeout |
| A different status 400 or 422 | invalid input | — |
| No connection | source unavailable | connection failed |
| A refusal of the model | non retryable | model refused |
| A reply that a content filter stopped | non retryable | content filtered |
| The signal aborts | the reason of the signal, or cancelled | — |

The adapter reads three forms of error body, because OpenAI, vLLM and Ollama use different forms. The adapter does not retry. Ollama gives no error for a request that is too long: it cuts the prompt. So the administrator sets the context of an Ollama model, and puts the same value in the configuration.

## Conclusion

The adapter lets one configuration shape serve a hosted model and a self-hosted model. The automated tests use an HTTP fake of the API.

On 2026-12-08, a manual run against OpenAI, Ollama and vLLM passed. Decision record 0007 states its results. The run used the prototype of the trial, not the package. It showed that Ollama obeys only the older field for the output limit, and OpenAI obeys only the newer field. It also showed the vLLM whitespace problem with a small model.

On 2026-12-09, a second manual run used the package. The tool call and the structured output passed on each runtime. Each runtime accepted `minLength` and `default` in strict mode. So #562 removed `minLength` and `default` from the list of keywords that the adapter keeps out of strict mode. The other keywords stay, because no run tested them.
