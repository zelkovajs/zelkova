# Use an Anthropic model

`AnthropicModel` from `@zelkovajs/model-anthropic` connects the LLM provider to the
Anthropic Messages API. The adapter uses the official SDK `@anthropic-ai/sdk`. Install
the package first:

```sh
npm install @zelkovajs/model-anthropic @zelkovajs/adapter-kit
```

## The configuration

Register each model in the `models` of the application module. This example sets each
optional field that the next table names:

<<< ../../../packages/model-anthropic/test/anthropic.test.ts#anthropic-models

| Config | What it does |
| --- | --- |
| `model` | The model ID of the vendor, for example `claude-sonnet-5-5` |
| `credentials` | The name of the stored secret `model.<credentials>`. The adapter does not open without a key |
| `price` | Optional. The price in USD per million input, output and cached input tokens. [Model budgets](../concepts/model-budgets.md) use it |
| `effort` | Optional. The effort of the model: `low`, `medium`, `high`, `xhigh` or `max`. The next part states it |
| `fallbacks` | Optional. The fallback models for a refusal: `'default'`, or a list such as `[{ model: 'claude-opus-4-8' }]`. The refusal part states it |
| `fallbackPrices` | Optional. The price of each fallback model, by its model ID. The cost part states it |
| `baseUrl` | Optional. The base URL of the API, for a proxy or a test fake. The default is the URL of the SDK, `https://api.anthropic.com` |
| `contextTokens` | Optional. The context size in tokens before the open reads it from the vendor. The default is 200,000 |

## The effort

The adapter sends `effort` as `output_config.effort` in each request. Without `effort`,
the request has no effort, and the model uses its default effort. The default differs
between models.

The adapter does not send `temperature`. The SDK sends the API version `2026-10-21`,
and that version refuses `temperature`.

## The key

Store the API key as the secret of the model, for example `model.anthropic`.
[Secrets and connections](../concepts/secrets-and-connections.md) states how.

Without a key, the open fails with `source_unavailable`, reason `credential_missing`.
The model is then unavailable.

## The open

The adapter opens at startup and after each change of its key. The open reads the
model from the Models API. So a rejected key or an unknown model fails the open, not
the first call. The open also reads two values from the vendor:

- the context size of the model, which replaces `contextTokens`;
- the support of structured output.

| Failure of the open | Error |
| --- | --- |
| No key | `source_unavailable`, reason `credential_missing` |
| A rejected key | `source_unavailable`, reason `credential_rejected` |
| An unknown model | `source_unavailable`, reason `model_not_found` |
| No answer in 30 seconds | `source_unavailable`, reason `timeout` |

The instance waits at most 5 seconds for the open at startup. Then it starts without
the model, and it prints a warning line. The model is unavailable until the open ends.

After an open fails, the LLM provider tries the open again. It waits 1 second before
the first retry, and it doubles the wait after each failed retry, up to 60 seconds. A
change of the key stops the old retries and opens the adapter with the new key.

## Tools, structured output and thinking

| Feature | Support |
| --- | --- |
| Text | Yes |
| [Images](./model-images.md) | Yes, if the Models API reports the support for the model |
| Tools | Yes. The adapter sends the offered tools, returns each tool call and sends each tool result back |
| Structured output | Yes, if the Models API reports the support for the model. Else the adapter does not send the schema |
| Extended thinking | The adapter keeps each thinking block, and sends it back in the tool loop |

Without the support of structured output, the LLM provider still checks the reply
against the schema. It asks the model once more after a failure.

The API needs each thinking block again in the next request of the tool loop. The
block must not change, and it must stay in its place. So the adapter puts each
thinking block, and each redacted thinking block, in a `vendor` part with the vendor
`anthropic`. The LLM provider saves the part and sends it back. It does not read the
part.

## A refusal and the fallback models

The model can refuse a request with the stop reason `refusal`. Without `fallbacks`,
the call then fails with `non_retryable`, reason `model_refused`. If the API sends the
category of the refusal, the error holds it.

With `fallbacks`, the adapter sends the request with the beta header
`server-side-fallback-2026-07-01`. If the requested model refuses, the API sends the
same request to a fallback model in the same call. The adapter then returns the reply
of the fallback model.

- With `'default'`, the API chooses the fallback model from the category of the
  refusal.
- With a list, the API uses the models in the order of the list.
- If each model refuses, the call fails with `non_retryable`, reason `model_refused`.

Only the Anthropic API supports this beta. Do not set `fallbacks` for a proxy that does
not support it.

The reply of a fallback model holds a `fallback` block. The adapter keeps the block in
a `vendor` part, in its place, and sends it back in the tool loop. The adapter drops
each thinking block and each tool call of the model that refused.

## The cost of a fallback call

The API bills each attempt of a call at the price of the model that made it. So the
adapter reports the tokens of each attempt. It also reports the model that answered.
A later turn that stays on the fallback model counts as a fallback call too.

The LLM provider adds the tokens of all the attempts. It gives each attempt a price:

- a refused attempt of the requested model: `price`;
- an attempt of a fallback model: the price of that model in `fallbackPrices`.

If `fallbackPrices` has no price for a fallback model, the provider uses `price`. It
then records the cost as an estimate. A model without `price` costs 0, also with
`fallbackPrices`. [Model budgets](../concepts/model-budgets.md) states how a budget
uses the cost.

The usage record, the log entry and the metrics of the call name the fallback model.
The console shows it on the call in the Logs page. A call that the requested model
answered has no fallback model, and its cost does not change.

## Errors

| Reply of the API | Error |
| --- | --- |
| `401`, or an `authentication_error` | `source_unavailable`, reason `credential_rejected` |
| `403` | `source_unavailable`, reason `permission_refused` |
| `408` | `source_unavailable`, reason `request_timeout` |
| `429` | `rate_limited`, with the wait from `retry-after-ms` or `retry-after` |
| `529`, `5xx`, an `overloaded_error` or an `api_error` | `source_unavailable` |
| No connection | `source_unavailable`, reason `connection_failed` |
| No answer before the timeout of the SDK | `timeout` |
| `413`, or a `400` for a request that is too long | `invalid_input`, reason `context_too_long` |
| A different `400` or `422` | `invalid_input` |
| `404` in a call | `not_found` |
| A refusal of the model, and of each fallback model | `non_retryable`, reason `model_refused` |
| Each other status | `internal` |

The LLM provider retries `rate_limited` and `source_unavailable` in place. The adapter
itself does not retry, and it turns off the retries of the SDK.

Each call sends the idempotency key of the call in the `Idempotency-Key` header. An
abort of the run stops the call with `cancelled`.

## Related pages

- [Model budgets and usage](../concepts/model-budgets.md) states the prices, the
  budgets and the usage report.
- [Offer tools to a model](./model-tools.md) states the tool loop.
- [Use an OpenAI-compatible model](./openai-compatible.md) states the adapter for
  OpenAI and for a self-hosted model.
