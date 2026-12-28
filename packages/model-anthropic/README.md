# @zelkovajs/model-anthropic

The Anthropic model adapter of Zelkova, a framework for AI agent workflows. The
adapter connects the LLM provider of Zelkova to the Anthropic Messages API. It uses
the official SDK `@anthropic-ai/sdk`.

> Zelkova is before version 1.0. The API can change in each minor version until 1.0.

## Install

    npm install @zelkovajs/model-anthropic @zelkovajs/adapter-kit

The package needs `@zelkovajs/adapter-kit` as a peer dependency. Install the version
of `@zelkovajs/core` in the project.

## Configuration

Register `AnthropicModel.configure(config)` in the `models` of the application
module. The configuration has these fields:

| Field | What it holds |
| --- | --- |
| `model` | The model ID of the vendor, for example `claude-sonnet-5-5` |
| `credentials` | The name of the stored secret, for example `anthropic` for `model.anthropic` |
| `price` | Optional. The price in USD per million input, output and cached input tokens |
| `baseUrl` | Optional. The base URL of the API, for a proxy or a test fake |
| `contextTokens` | Optional. The context size before `open` reads it from the vendor |
| `effort` | Optional. The effort of the model: `low`, `medium`, `high`, `xhigh` or `max`. The adapter sends it as `output_config.effort` |
| `fallbacks` | Optional. The fallback models for a refusal: `'default'`, or a list such as `[{ model: 'claude-opus-4-8' }]` |
| `fallbackPrices` | Optional. The price of each fallback model, by its model ID, for example `{ 'claude-opus-4-8': { inputPerMTok: 5, outputPerMTok: 25 } }` |

If you do not set `effort`, the request has no effort, and the model uses its default
effort. The default differs between models. For example, Claude Opus 5.5 uses
`medium`.

## Refusal fallback

The model can refuse a request with the stop reason `refusal`. Without `fallbacks`,
the call then fails with `non_retryable`, reason `model_refused`.

With `fallbacks`, the adapter sends the request with the beta header
`server-side-fallback-2026-07-01`. If the requested model refuses, the API sends the
same request to a fallback model in the same call. The adapter then returns the reply
of the fallback model. With `'default'`, the API chooses the fallback model from the
category of the refusal. If each model refuses, the call fails with `model_refused`.

The Anthropic API is the only provider of this beta. Do not set `fallbacks` for a proxy
that does not support it.

The reply of a fallback model holds a `fallback` block. The adapter keeps the block in
a `vendor` part, in its place, and sends it back in the tool loop. The API reads the
place of the block to check the thinking blocks of the turn.

## The cost of a fallback call

The API bills each attempt of a call at the price of the model that made it. So the
adapter reports each attempt from `usage.iterations` of the reply. It also reports the
model that answered as `servedBy`. A later turn that stays on the fallback model counts
too.

The LLM provider adds the tokens of all the attempts. It prices a refused attempt with
`price`, and a fallback attempt with the price of its model in `fallbackPrices`. If
`fallbackPrices` has no price for that model, the provider uses `price` and records the
cost as an estimate.

The usage record, the log entry and the metrics of the call name the fallback model.
The console shows it on the call in the Logs page. A call that the requested model
answered has no `servedBy`, and its cost does not change.

## Support

| Feature | Support |
| --- | --- |
| Text | Yes |
| Images | Yes, if the model supports them. `open` reads this from the Models API |
| Structured output | Yes, if the model supports it. `open` reads this from the Models API |
| Tools | Yes. The adapter sends the offered tools, returns each tool call and sends each tool result back |
| Extended thinking | The adapter keeps each thinking block in a `vendor` part, and sends it back in the tool loop |

The adapter does not turn off extended thinking for a call with tools. The API needs
each thinking block again in the next request of the tool loop, unchanged and in its
place. So the adapter puts each thinking block, and each redacted thinking block, in a
`vendor` part with the vendor `anthropic`. The LLM provider saves the part and sends it
back. It does not read the part.

## Open

The adapter opens at startup and after each change of its key. It reads the model from
the Models API, so a rejected key or an unknown model fails the open. The open ends
within 30 seconds. An API that gives no answer in that time fails the open with
`source_unavailable`, reason `timeout`. If the model has no other open adapter, the
model is then unavailable.

After an open fails, the LLM provider tries the open again. It waits 1 second before the
first retry, and it doubles the wait after each failed retry, up to 60 seconds. A change
of the key stops the old retries and opens the adapter with the new key.

## License

Apache-2.0
