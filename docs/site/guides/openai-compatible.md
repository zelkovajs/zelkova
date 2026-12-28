# Use an OpenAI-compatible model

`OpenAIModel` from `@zelkovajs/model-openai` connects the LLM provider to the Chat
Completions API. One adapter serves the OpenAI API and the self-hosted runtimes that
copy it, such as Ollama and vLLM. A self-hosted model keeps the data of a
[restricted context](../concepts/restricted-contexts.md) on your own computers.
Install the package first:

```sh
npm install @zelkovajs/model-openai @zelkovajs/adapter-kit
```

## The configuration

Register each model in the `models` of the application module. This example has one
OpenAI model and one Ollama model:

<<< ../../../packages/model-openai/test/openai.test.ts#openai-models

| Config | What it does |
| --- | --- |
| `model` | The model ID of the runtime, for example `gpt-5.5` or `llama3.1` |
| `credentials` | Optional. The name of the stored secret `model.<credentials>`. Without it, the adapter sends no key |
| `price` | Optional. The price in USD per million input, output and cached input tokens. [Model budgets](../concepts/model-budgets.md) use it |
| `baseUrl` | Optional. The base URL with the `/v1` part, for example `http://localhost:11434/v1`. The default is `https://api.openai.com/v1` |
| `tools` | Optional. Set it to `false` for a model without tool calls. The default is `true` |
| `structuredOutput` | Optional. Set it to `false` for a model without `response_format: json_schema`. The default is `true` |
| `images` | Optional. Set it to `false` for a model that does not read [images](./model-images.md). The default is `true` |
| `contextTokens` | Optional. The context size in tokens. The default is `max_model_len` from vLLM, else 128,000 |
| `tokenField` | Optional. The name of the output limit: `max_completion_tokens` or `max_tokens`. The default depends on `baseUrl`. The next part states it |

## The output limit

Each runtime reads the output limit from a different field. The adapter sends the limit
in one field only. Without `tokenField`, the adapter chooses the field from `baseUrl`:

- Without `baseUrl`, or with a `baseUrl` on `https://api.openai.com`, it sends
  `max_completion_tokens`.
- With each other `baseUrl`, it sends `max_tokens`.

A check by hand on 2026-12-08 sent each field with a limit of 5 tokens:

| Runtime | `max_completion_tokens` | `max_tokens` |
| --- | --- | --- |
| OpenAI, `gpt-5-mini` | Obeys | Refuses the request |
| Ollama 0.40.21 | Ignores the limit | Obeys |
| vLLM 0.35.0 | Obeys | Obeys |

A different runtime possibly needs `max_completion_tokens`. If it refuses `max_tokens`,
the call fails with `invalid_input`, and the message names the field. Then set
`tokenField: 'max_completion_tokens'` for that model. A `tokenField` in the
configuration always wins.

## The key

OpenAI needs an API key. Store it as the secret of the model, for example
`model.openai`. [Secrets and connections](../concepts/secrets-and-connections.md)
states how. Without `baseUrl` and without a key, the model is unavailable, and the
instance prints the reason `credential_missing`.

Ollama ignores a key. vLLM needs a key only with `--api-key`. For such a runtime, leave
out `credentials`. The adapter then sends no `Authorization` header.

## Tools, images and structured output

The OpenAI API does not report the support of a model. So the configuration holds it.
If a runtime or a model does not support a feature, the call fails with
`invalid_input`. Then set `tools: false`, `images: false` or `structuredOutput: false`
for that model. The LLM provider then refuses a request with tools or images before
the call.

- Ollama supports tools only for a model with the capability `tools`.
- Ollama reads an image only as base64 data, not from a URL.
- vLLM supports tools only with `--enable-auto-tool-choice` and a `--tool-call-parser`.

A small model on vLLM can write only whitespace for structured output, until the
output limit. vLLM 0.35.0 with `Qwen/Qwen3-1.7B` did this. The schema check then fails.
For such a model, start the vLLM server with
`--structured-outputs-config '{"backend": "xgrammar", "disable_any_whitespace": true}'`.
vLLM refuses `disable_any_whitespace` without a named backend. Use `xgrammar` or
`guidance`.

With `structuredOutput: false`, the adapter does not send the schema. The LLM provider
still checks the reply against the schema, and asks the model once more after a
failure.

## The context of an Ollama model

Ollama gives no error for a request that is longer than the context of the model. It
cuts the prompt, and the model answers from a part of it. So set the context of the
model in Ollama:

- with the environment variable `OLLAMA_CONTEXT_LENGTH` of the Ollama server, or
- with `PARAMETER num_ctx` in a Modelfile.

Put the same value in `contextTokens`. The LLM provider then knows the real context
size.

## Errors

| Reply of the runtime | Error |
| --- | --- |
| `401` | `source_unavailable`, reason `credential_rejected` |
| `403` | `source_unavailable`, reason `permission_refused` |
| `429` because the account has no credit | `source_unavailable`, reason `quota_exceeded` |
| A different `429` | `rate_limited`, with the wait that the runtime asks for |
| `5xx`, or no connection | `source_unavailable` |
| `408` | `source_unavailable`, reason `request_timeout` |
| A request that is too long | `invalid_input`, reason `context_too_long` |
| A different `400` or `422` | `invalid_input` |
| A refusal of the model | `non_retryable`, reason `model_refused` |
| A reply that a content filter stopped | `non_retryable`, reason `content_filtered` |

The LLM provider retries `rate_limited` and `source_unavailable` in place. The adapter
itself does not retry.

The open of the adapter ends within 30 seconds. A runtime that gives no answer in that
time fails the open with `source_unavailable`, reason `timeout`. The instance waits at
most 5 seconds for the open at startup. Then it starts without the model, and it prints
a warning line. The model is unavailable until the open ends.

After an open fails, the LLM provider tries the open again. It waits 1 second before the
first retry, and it doubles the wait after each failed retry, up to 60 seconds. So a
runtime that comes back gets its model back with no restart. A change of the key stops
the old retries and opens the adapter with the new key. Each failed retry prints its
line.

## Reasoning

Some runtimes return the reasoning of the model in the field `reasoning` or
`reasoning_content`. The adapter keeps that text with the turn, and sends it back in
the next turn of the tool loop. OpenAI does not return the reasoning in Chat
Completions.

## Status

The automated tests use a fake of the API. The checks by hand of the full report workflow
used Ollama. A check by hand on 2026-12-08 sent one tool call and one structured output
to OpenAI, Ollama 0.40.21 and vLLM 0.35.0. Each runtime passed.
