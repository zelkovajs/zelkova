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

## Support

| Feature | Support |
| --- | --- |
| Text | Yes |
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
