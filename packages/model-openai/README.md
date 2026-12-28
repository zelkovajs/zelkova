# @zelkovajs/model-openai

The OpenAI-compatible model adapter of Zelkova, a framework for AI agent workflows.
The adapter connects the LLM provider of Zelkova to the Chat Completions API. One
adapter serves the OpenAI API and the self-hosted runtimes that copy it, such as
Ollama and vLLM. It calls the API with `fetch`, and it has no SDK.

> Zelkova is before version 1.0. The API can change in each minor version until 1.0.

## Install

    npm install @zelkovajs/model-openai @zelkovajs/adapter-kit

The package needs `@zelkovajs/adapter-kit` as a peer dependency. Install the version
of `@zelkovajs/core` in the project.

## Configuration

Register `OpenAIModel.configure(config)` in the `models` of the application module.
The configuration has these fields:

| Field | What it holds |
| --- | --- |
| `model` | The model ID of the runtime, for example `gpt-5.5` or `llama3.1` |
| `credentials` | Optional. The name of the stored secret, for example `openai` for `model.openai`. A runtime without a key needs none |
| `price` | Optional. The price in USD per million input, output and cached input tokens |
| `baseUrl` | Optional. The base URL with the `/v1` part. The default is `https://api.openai.com/v1` |
| `tools` | Optional. Whether the model supports tool calls. The default is `true` |
| `structuredOutput` | Optional. Whether the model supports `response_format: json_schema`. The default is `true` |
| `images` | Optional. Whether the model reads images. The default is `true` |
| `contextTokens` | Optional. The context size. The default is `max_model_len` of `GET /models`, else 128,000 |
| `tokenField` | Optional. `max_completion_tokens` or `max_tokens`. The default is `max_completion_tokens` for the OpenAI API and `max_tokens` for each other `baseUrl` |

Without `baseUrl`, the adapter calls OpenAI, and it needs a key. No runtime reports
its support of tools, images and structured output, so the configuration holds them.

## Ollama

Ollama gives no error for a request that is longer than the context of the model. It
cuts the prompt, and the model answers from a part of it. Set the context of the model
with `OLLAMA_CONTEXT_LENGTH` or with `PARAMETER num_ctx` in a Modelfile. Put the same
value in `contextTokens`.

## License

Apache-2.0
