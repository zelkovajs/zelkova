# 0007. OpenAI-compatible APIs for a model adapter

- Issue: #478. The manual run with the package: #547.
- Date: 2026-12-07. The manual run: 2026-12-08. The manual run with the package:
  2026-12-09.
- Status: decided. The manual run against OpenAI, Ollama and vLLM passed. The manual
  run with the package `@zelkovajs/model-openai` passed the tool call and the
  structured output on each runtime.

## Question

The specification, section "Shipped adapters", names `@zelkovajs/model-openai` as an
"OpenAI-compatible" model adapter. How can one adapter serve the OpenAI API and the
self-hosted runtimes that copy it? #488 builds the adapter, and #479 changes the specification
from this record.

1. Chat Completions or Responses. Which one the self-hosted runtimes support.
2. Tool calls, and structured output with `response_format: json_schema`. What a
   runtime without that support does.
3. How the adapter knows `capabilities.tools`, `structuredOutput` and `contextTokens`
   for a self-hosted model.
4. Usage fields, with cached tokens. Error codes, `429` and the retry headers. The
   error for a context that is too long.
5. Reasoning content, and whether it goes into `vendor` parts.
6. Whether `credentials` is optional for a self-hosted runtime. `baseUrl`.
7. The client: the `openai` SDK or `fetch`. The licence and the install size.

## Result

| Item | Result |
| --- | --- |
| 1. The API | **Chat Completions.** OpenAI, Ollama and vLLM all serve `POST /v1/chat/completions`. Ollama serves only a stateless form of Responses. |
| 2. Tools and structured output | **Both, where the runtime and the model support them.** A runtime without the support refuses the request with `400`. The adapter maps that to `invalid_input`. OpenAI, Ollama and vLLM each gave JSON that fits the schema. |
| 3. Capabilities | **Settings in the model configuration:** `tools`, `structuredOutput` and `contextTokens`. `open` reads `max_model_len` from the model list of vLLM. `tokenField` stays, because Ollama ignores `max_completion_tokens`. |
| 4. Usage and errors | **`prompt_tokens` minus `cached_tokens` is `inputTokens`.** OpenAI, Ollama and vLLM each gave `cached_tokens`. `429` with `insufficient_quota` is not a rate limit. Ollama cuts a long prompt and gives no error. |
| 5. Reasoning | **A `vendor` part with the vendor `openai`,** from the field `reasoning` or `reasoning_content`. The adapter sends it back in the same field. OpenAI gives no reasoning text in Chat Completions. Ollama and vLLM accept the field `reasoning` back. |
| 6. Credentials and `baseUrl` | **`credentials` is optional.** `baseUrl` defaults to `https://api.openai.com/v1`. Without `baseUrl`, a missing key fails `open`. Ollama, and vLLM without `--api-key`, accept each key. |
| 7. The client | **`fetch`, not the `openai` SDK.** The package then has no run-time dependency other than `@zelkovajs/adapter-kit`. |

The automated checks pass. They check the prototype mapping against the reply shapes
that each runtime documents. The manual run against the real runtimes passed each part.
The part "The manual run" below states its answers and its limits. The part "The manual
run with the package" states the second run, which used the package in place of
`chat.mjs`.

## Versions

| Part | Version | Licence |
| --- | --- | --- |
| `openai` (npm) | 7.71.0 (installed, item 7) | Apache-2.0 |
| Node.js | v24.23.0 | MIT |
| OpenAI API | The model `gpt-5-mini` on 2026-12-08. The API gives no version. | Not applicable |
| Ollama | 0.40.21 (`/api/version`), Docker image `ollama/ollama`, model `qwen3:1.7b` | MIT |
| vLLM | 0.35.0 (`/version`), Docker image `vllm/vllm-openai:latest`, model `Qwen/Qwen3-1.7B` | Apache-2.0 |

The trial installs one package, `openai`. It has no dependency. Its optional peer
dependencies are `ws`, `zod`, `undici` and four packages for cloud sign-in. The
package has 24,768,721 bytes unpacked.

Ollama and vLLM ran on one NVIDIA RTX 2060 GPU with 6 GB of memory. Ollama also ran
once on the CPU. For `gpt-5-mini`, `GET /models` of OpenAI gave the `shutdown_date`
2026-12-11. A later run against OpenAI needs a different model.

## The trial

The trial is in `trials/0007-openai-compatible/`. It has its own `package.json` and its
own lockfile, outside the pnpm workspace.

- `chat.mjs` is a prototype of the mapping for #488. It uses `fetch`.
- `checks.mjs` runs `chat.mjs` and the `openai` SDK against a local fake server. It
  needs no network and no secret.
- `manual.mjs` runs the mapping against one real runtime. A person runs it once for
  each runtime.
- `README.md` states the steps of the manual run.

## Evidence

`node checks.mjs` gave 56 `PASS` lines, 2 `INFO` lines and `RESULT: all checks
passed`. These are the lines, without the detail at the end of each line:

```text
PASS item 2: the request offers the tool as a function, with no $schema and no tool_choice
PASS item 1: the request goes to POST /v1/chat/completions with the system prompt first
PASS item 2: the reply gives one tool_call part with parsed input and the stop reason tool_calls
PASS item 2: the second turn sends the tool call back with JSON arguments, and the result as a tool message
PASS item 2: the second turn ends with text and the stop reason end
PASS item 2: a tool call with finish_reason stop still gives the stop reason tool_calls, and empty content gives no text part
PASS item 2: arguments that are not JSON stay a string, so the tool check refuses them with invalid_input
PASS item 2: the next turn sends such arguments back as the original text, not as a JSON string literal
PASS item 2: a schema that fits strict mode goes as response_format json_schema with strict true
PASS item 2: a schema with an optional field goes with strict false (OpenAI refuses it with strict true)
PASS item 2: a nested object without additionalProperties false makes the schema not strict
PASS item 3: with structuredOutput false the adapter sends no response_format
PASS item 2: a schema with no object at the root goes into the property value of an object (OpenAI needs an object)
PASS item 2: the adapter takes the value out of the reply of a wrapped schema
PASS item 2: the structured reply comes back as one text part
PASS item 3: the default token field is max_completion_tokens
PASS item 3: the option tokenField max_tokens sends max_tokens
PASS item 3: the adapter sends temperature only when the request has it
PASS item 4: cached_tokens are cachedInputTokens, and inputTokens excludes them (provider.ts costOf)
PASS item 4: prompt_tokens_details null (vLLM without --enable-prompt-tokens-details) gives cachedInputTokens 0
PASS item 4: a reply without usage gives zero tokens
PASS item 4: 401 is source_unavailable with credential_rejected
PASS item 4: 429 with retry-after-ms is rate_limited with retryAfter
PASS item 4: 429 with retry-after in seconds gives retryAfter in milliseconds
PASS item 4: 429 with insufficient_quota is source_unavailable with quota_exceeded, not rate_limited
PASS item 4: OpenAI 400 context_length_exceeded is invalid_input with context_too_long
PASS item 4: vLLM 400 "maximum context length" is invalid_input with context_too_long
PASS item 4: the older vLLM body { object: error, message } is read too
PASS item 4: Ollama { error: "... does not support tools" } is invalid_input
PASS item 4: vLLM 400 for tools without --enable-auto-tool-choice is invalid_input
PASS item 4: 404 for an unknown model is not_found
PASS item 4: 403 is source_unavailable with permission_refused
PASS item 4: 408 is timeout
PASS item 4: 413 is invalid_input with context_too_long
PASS item 4: 500 is source_unavailable
PASS item 4: 503 is source_unavailable
PASS item 4: a refused connection is source_unavailable with connection_failed
PASS item 4: a refusal of the model is non_retryable with model_refused
PASS item 4: finish_reason content_filter is non_retryable with content_filtered
PASS item 4: an aborted signal is cancelled
PASS item 5: the field reasoning becomes a vendor part of the vendor openai before the tool call
PASS item 5: the next turn sends the reasoning back in the field reasoning
PASS item 5: the field reasoning_content becomes a vendor part of the vendor openai before the tool call
PASS item 5: the next turn sends the reasoning back in the field reasoning_content
PASS item 5: a vendor part of a different vendor sends nothing
PASS item 6: with no credential the adapter sends no Authorization header
PASS item 6: the adapter sends the idempotency key as Idempotency-Key
PASS item 6: with a credential the adapter sends a bearer token, and a baseUrl with a final slash works
PASS item 3: open reads the model from GET /v1/models, and the vLLM entry has max_model_len
PASS item 6: open finds the Ollama entry llama3.1:latest for the model llama3.1
PASS item 6: open with an unknown model is source_unavailable with model_not_found
PASS item 6: open with a rejected key is source_unavailable with credential_rejected
PASS item 7: the SDK refuses to start with no apiKey, so a runtime without a key needs a dummy key
PASS item 7: the SDK sends Authorization: Bearer with the dummy key
PASS item 7: the SDK passes the non-standard field reasoning through untyped
INFO item 7: the headers that the SDK adds ["x-stainless-retry-count","x-stainless-lang","x-stainless-package-version","x-stainless-os","x-stainless-arch","x-stainless-runtime","x-stainless-runtime-version"]
PASS item 7: an SDK error has status, code and the headers, so either client can map the error table
INFO item 7: the openai package {"version":"7.71.0","license":"Apache-2.0","dependencies":0,"bytes":24768721}
RESULT: all checks passed
```

The fake server gives the shapes that the documentation and the issue trackers of the
runtimes show. So these checks prove the mapping, not the runtimes. The manual run
proves the runtimes.

## Item 1: Chat Completions or Responses

| Runtime | Chat Completions | Responses |
| --- | --- | --- |
| OpenAI | Yes | Yes. OpenAI recommends it for new work. |
| Ollama | Yes, `/v1/chat/completions` | Only the stateless form: no `previous_response_id` and no `conversation`. |
| vLLM | Yes, `/v1/chat/completions` | Yes, `/v1/responses` |

**Decision: the adapter uses Chat Completions.** Each of the three runtimes serves it.
Most other runtimes that copy the OpenAI API also copy Chat Completions first. The
tool loop of Zelkova sends the full conversation in each turn, so it needs no state on
the server. In part `m8` of the manual run, a stateless `POST /responses` completed on
each of the three runtimes.

The cost: in Chat Completions, OpenAI keeps the reasoning of a reasoning model hidden.
The next turn of the tool loop cannot send it back, so the model reasons again. A
later adapter can use Responses for OpenAI if that cost matters.

## Item 2: tool calls and structured output

**Tool calls.** The adapter sends each tool as `{ type: 'function', function: { name,
description, parameters } }`. It sends no `tool_choice`. Ollama does not support
`tool_choice`, and `auto` is the default when a request has tools. The assistant
message of the next turn holds `tool_calls` with the arguments as a JSON string. Each
tool result is one message with the role `tool` and its `tool_call_id`.

- Chat Completions has no error flag on a tool result. The tool loop already puts
  `{ "error": { "code", "message" } }` in the content, so the model sees the error.
- Some runtimes give `finish_reason: "stop"` with a tool call. So the adapter gives
  the stop reason `tool_calls` when the message holds a tool call.
- A model can give arguments that are not JSON. The adapter then keeps the string as
  `input`. The tool check refuses it with `invalid_input`, and the loop continues. The
  next turn sends the string back as the model wrote it.

**Structured output.** The adapter sends `response_format: { type: 'json_schema',
json_schema: { name: 'response', schema, strict } }`. OpenAI refuses `strict: true` for
a schema with an optional field or without `additionalProperties: false`. So
`isStrictSchema` in `chat.mjs` sets `strict` to true only for a schema that fits. With
`strict: false`, OpenAI does not guarantee the schema. The tool loop checks the reply
with zod in each case, and it asks once more on a failure.

OpenAI also needs an object at the root of the schema. A zod `output` such as
`z.array(...)` or `z.enum(...)` gives a different root. The adapter then puts the schema
into the property `value` of an object, and `unwrapText` takes the value out of the
reply. The tool loop then sees the JSON of the original schema.

**A runtime without the support.**

| Runtime | Tools | `json_schema` |
| --- | --- | --- |
| OpenAI | Each current model | Each current model |
| Ollama | Only a model with the capability `tools`. Other models fail with `400` and `<model> does not support tools`. | The documentation lists `response_format`, but not `json_schema`. Ollama 0.40.21 obeys it (part `m6`). |
| vLLM | Only with `--enable-auto-tool-choice` and a `--tool-call-parser` for the model. Without them, a request with tools fails with `400`. | On by default, with the backend `xgrammar` or `guidance`. A small model can need `disable_any_whitespace` (part `m6`). |

In part `m6`, OpenAI refused `strict: true` for a schema with an optional field. Ollama
and vLLM accepted it. So `isStrictSchema` stays. The manual run did not send a schema
with a keyword such as `minLength` or `default`.

The adapter maps each such `400` to `invalid_input`. The error does not tell the tool
loop to stop the use of tools, so the administrator must set `tools: false` for that
model (item 3). The LLM provider then refuses a request with tools before the call
(the specification, section "LLM provider", check 7).

## Item 3: capabilities of a self-hosted model

No runtime gives `tools` and `structuredOutput` through the OpenAI API. Ollama gives
them only through its own `/api/show`: `capabilities` and `<arch>.context_length`.
vLLM gives `max_model_len` in each entry of `GET /v1/models`. OpenAI gives no context
size.

**Decision: the configuration holds the capabilities.**

```ts
export interface OpenAIConfig extends ModelConfig {
  model: string;                     // the model ID of the runtime
  baseUrl?: string;                  // default https://api.openai.com/v1
  tools?: boolean;                   // default true
  structuredOutput?: boolean;        // default true
  contextTokens?: number;            // default: max_model_len of GET /models, else 128,000
  tokenField?: 'max_completion_tokens' | 'max_tokens'; // default: by baseUrl, see below
}
```

`open` calls `GET /models`. It fails with `source_unavailable` and `model_not_found`
if the list has no entry for `model` or for `<model>:latest`. Ollama lists each model
with its tag, and a call without a tag uses `:latest`. In part `m1`, `open` found the
entry `trial0007:latest` for the model `trial0007`. It reads `max_model_len` if the entry has it and
the configuration has no `contextTokens`. `open` does not call `/api/show`, because
that route is Ollama only.

**The token field.** OpenAI refuses `max_tokens` for its reasoning models, and asks for
`max_completion_tokens`. The Ollama documentation lists only `max_tokens`.
`tokenField` names the field that the adapter sends. Part `m3` of the manual run shows
which name each runtime obeys:

| Runtime | `max_completion_tokens: 5` | `max_tokens: 5` |
| --- | --- | --- |
| OpenAI `gpt-5-mini` | Obeys: 5 tokens, `finish_reason: "length"` | Refuses: `400`, `unsupported_parameter` |
| Ollama 0.40.21 | Accepts and ignores: 1383 tokens on the GPU, 1709 on the CPU, `finish_reason: "stop"` | Obeys: 5 tokens, `finish_reason: "length"` |
| vLLM 0.35.0 | Obeys: 5 tokens, `finish_reason: "length"` | Obeys: 5 tokens, `finish_reason: "length"` |

No one name works on all three runtimes. So `tokenField` stays. At first, the default
was `max_completion_tokens`, so an Ollama model had no output limit. PR #550 (#546)
changed the default. Without `tokenField`, the adapter chooses the field from
`baseUrl`:

- No `baseUrl`, or a `baseUrl` with the origin `https://api.openai.com`: the adapter
  sends `max_completion_tokens`.
- Each other `baseUrl`: the adapter sends `max_tokens`.

**The temperature.** Some OpenAI reasoning models refuse a `temperature` that is not
the default. The adapter sends `temperature` only when the request has it. Such a
refusal is `invalid_input`. In part `m4`, `gpt-5-mini` refused `temperature: 0` with
`400` and `unsupported_value`, and the adapter gave `invalid_input`. Ollama and vLLM
accepted it.

## Item 4: usage and errors

**Usage.** `usage.prompt_tokens` holds the cached tokens too.
`usage.prompt_tokens_details.cached_tokens` holds the cached part. The LLM provider
prices `inputTokens` at the input price and `cachedInputTokens` at the cached price
(`costOf` in `packages/core/src/llm/provider.ts`). So the adapter gives `inputTokens:
prompt_tokens - cached_tokens`.

| Runtime | `cached_tokens` |
| --- | --- |
| OpenAI | Yes, for a prompt of 1024 tokens or more. Part `m7`: 4736 of 4813 tokens in the second call. |
| Ollama | Yes, but not documented. Part `m7`: 2049 of 2050 tokens in the second call. Ollama cut the prompt to 2050 tokens. |
| vLLM | Only with `--enable-prompt-tokens-details`. Part `m7`: 6016 of 6028 tokens in the second call. |

A reply without usage gives zero tokens. The provider then counts no cost for that
turn.

**Errors.** OpenAI and vLLM give `{ error: { message, type, param, code } }`. Older vLLM
gives `{ object: 'error', message, type, code }`. Ollama can give `{ error: "text" }`.
`mapError` in `chat.mjs` reads all three.

| Reply | Error |
| --- | --- |
| `401` | `source_unavailable`, `credential_rejected` |
| `403` | `source_unavailable`, `permission_refused` |
| `429` with `code: 'insufficient_quota'` | `source_unavailable`, `quota_exceeded` |
| Each other `429` | `rate_limited`, with `retryAfter` from `retry-after-ms` or `retry-after` |
| `5xx` | `source_unavailable` |
| `400` or `422` with `code: 'context_length_exceeded'` or a context message, and `413` | `invalid_input`, `context_too_long` |
| `404` | `not_found` |
| `408` | `timeout` |
| Each other `400` or `422` | `invalid_input` |
| A refused connection | `source_unavailable`, `connection_failed` |
| A message with `refusal` | `non_retryable`, `model_refused` |
| `finish_reason: "content_filter"` | `non_retryable`, `content_filtered` |

OpenAI sends `429` with `insufficient_quota` when the account has no credit. A retry
does not help, so the adapter does not give `rate_limited`. OpenAI also sends the
`x-ratelimit-reset-requests` and `x-ratelimit-reset-tokens` headers, for example
`1.5s`. The adapter reads only `retry-after-ms` and `retry-after`, as the Anthropic
adapter does. The manual run cannot force a `429` at a low cost, so these rows rest on
the OpenAI documentation. In part `m10`, OpenAI gave `401` for a wrong key. The adapter
gave `source_unavailable` with `credential_rejected`.

**A context that is too long.**

- OpenAI gives `400` with `code: 'context_length_exceeded'`.
- vLLM gives `400` with the message "This model's maximum context length is ...". In
  part `m9`, the adapter gave `invalid_input` with `context_too_long`.
- Ollama gives no error. Its documentation states that the OpenAI API cannot set
  `num_ctx`. Ollama cuts a longer prompt and writes only a line in its own log. Part
  `m9` confirms it. Ollama 0.40.21 used a context of 4096 tokens (`n_ctx_slot = 4096`).
  For a prompt of 77832 tokens, its log shows `msg="truncating input prompt"
  limit=2050 prompt=77832`. The reply had `prompt_tokens: 2050` and no error.

So for Ollama the adapter cannot give `context_too_long`, and the model can answer
from a cut prompt. The administrator sets the context of the Ollama model with
`OLLAMA_CONTEXT_LENGTH` or a Modelfile with `PARAMETER num_ctx`. The same value goes in
`contextTokens`.

## Item 5: reasoning content

| Runtime | Reasoning text in Chat Completions |
| --- | --- |
| OpenAI | None. The reasoning stays hidden. |
| Ollama | The field `reasoning` on the message, for a model with the capability `thinking` |
| vLLM | The field `reasoning`, with `--reasoning-parser`. Its old name is `reasoning_content`. |
| Other runtimes, for example llama.cpp and DeepSeek | Often `reasoning_content` |

**Decision: the adapter puts the reasoning into a `vendor` part.** The part has the
vendor `openai` and the data `{ field, text }`. `field` is the name that the reply used.
The adapter sends the text back on the assistant message, in the same field. A
`vendor` part of a different vendor gives nothing.

Some chat templates use the reasoning of an earlier turn in a tool loop, for example
those of gpt-oss and DeepSeek. Other templates drop it. So the adapter sends it, and
the template of the runtime decides. In part `m5`, Ollama and vLLM gave the field
`reasoning`. Each one accepted the field back in the next turn, and the next turn
passed. OpenAI gave no reasoning, so the adapter sent none.

## Item 6: credentials and `baseUrl`

- Ollama ignores the key. vLLM checks a key only with `--api-key`. Many other runtimes
  need no key. In part `m10`, Ollama and vLLM without `--api-key` accepted a wrong key.
- `credentials` is already optional in `ModelConfig`. The LLM provider calls
  `open(null)` for a model without `credentials` (`openCredentialSwap` in
  `packages/core/src/store/credential-swap.ts`).
- With a key, the adapter sends `Authorization: Bearer <key>`. Without a key, it sends
  no `Authorization` header.
- `baseUrl` holds the `/v1` part, as the OpenAI SDK does. The adapter adds
  `/chat/completions` and `/models`. A final slash has no effect.
- Without `baseUrl`, the adapter calls OpenAI. Then `open(null)` fails with
  `source_unavailable` and `credential_missing`, as the Anthropic adapter does.
- The adapter sends `ctx.idempotencyKey` as `Idempotency-Key`. OpenAI and the other
  runtimes ignore an unknown header.

## Item 7: the client

| | `openai` SDK 7.71.0 | `fetch` |
| --- | --- | --- |
| Licence | Apache-2.0 | Part of Node.js |
| Install size | 24,768,721 bytes, no dependency | None |
| A runtime without a key | The SDK refuses to start without `apiKey`. The adapter must pass a dummy key, and the SDK sends it. | No header |
| Reasoning fields | Not in the types. They pass through untyped. | Read directly |
| Error data | `status`, `code` and `headers` on `APIError` | `status`, the body and `headers` |
| Extra headers | Seven `x-stainless-*` headers | None |
| Code in the adapter | The mapping | The mapping and about 30 lines for the request and the errors |

**Decision: `fetch`.** The adapter uses one route for a call and one for `open`. The
SDK adds 25 MB and a dummy key, and its types do not cover the fields of the other
runtimes. `chat.mjs` is the mapping and the client together, in about 250 lines. The
Anthropic adapter uses its SDK, because the Anthropic API is one vendor.

## The adapter kit

#472 moved each adapter onto `@zelkovajs/adapter-kit`. #488 builds
`packages/model-openai` the same way as `packages/model-anthropic`:

- It imports `ModelAdapterKind`, `ZelkovaError` and the model types from
  `@zelkovajs/adapter-kit/contracts`.
- `@zelkovajs/adapter-kit` is a peer dependency. With `fetch`, the package has no other
  run-time dependency.
- `@zelkovajs/core` is a development dependency only. The test runs
  `modelAdapterConformance` from `packages/core/src/testing/model.ts`.
- The fake of the test is an in-process HTTP server, as in `checks.mjs`. The
  conformance reply `overloaded` becomes `503`, because Chat Completions has no `529`.

## Gaps in the specification

#479 makes these changes in the specification.

1. Section "Shipped adapters", part "Model adapters", does not name the API. It must
   name Chat Completions.
2. The configuration of the OpenAI-compatible adapter has only `model`,
   `credentials`, `price` and `baseUrl`. It needs `tools`, `structuredOutput`,
   `contextTokens` and possibly `tokenField` (item 3).
3. The specification does not state the default of `baseUrl`, or `credential_missing` without a key
   for OpenAI (item 6).
4. The specification states that `429` is `rate_limited`. `429` with `insufficient_quota` must be
   `source_unavailable` with `quota_exceeded` (item 4).
5. The specification states that a too-long request is `invalid_input` with `context_too_long`.
   Ollama cannot give that error. The specification must state the limit and the setup of
   `num_ctx` (item 4).
6. `ModelResponse.usage` does not state that `inputTokens` excludes
   `cachedInputTokens`. `costOf` depends on that rule (item 4).
7. The rule of the `vendor` part names only the vendor `anthropic`. It must state the
   vendor `openai` and the data `{ field, text }` (item 5).
8. Structured output does not state the `strict` rule, or the object around a schema
   with a different root (item 2).
9. A refusal of the model is `non_retryable` with `model_refused` in the Anthropic
   adapter. The error rules of "Model adapters" do not list it. They also do not list
   a reply that a content filter stopped: `non_retryable` with `content_filtered`.
10. A `temperature` that a model refuses gives `invalid_input`. The specification lets each
    workflow give a temperature, and does not state this case (item 3).
11. WHITEPAPER.md, milestone 5, puts the restricted CRM context on a self-hosted
    model. The manual checklist must set the context of that model, and the
    `contextTokens` of its configuration (item 4).

**Gaps that the manual run shows.** The manual run confirms the error rules, the usage
rule and the reasoning rule of the specification. It shows these gaps:

12. Section "Shipped adapters", part "OpenAI-compatible", states that the manual run is
    still to do. The run is complete. This change corrects that sentence.
13. The same part states that #488 drops `tokenField` if each runtime obeys
    `max_completion_tokens`. Ollama does not obey it, so `tokenField` stays. This change
    corrects that sentence.
14. The specification does not state that Ollama ignores `max_completion_tokens`. With the default
    `tokenField`, an Ollama model has no output limit. PR #550 closed this gap (#546).
15. The specification does not state that a small model on vLLM can give only whitespace for
    `json_schema`. The vLLM server then needs `disable_any_whitespace` with a named
    backend. PR #556 closed this gap (#548).
16. The default `contextTokens` of 128,000 does not fit an Ollama model. Ollama 0.40.21
    used 4096 tokens for `qwen3:1.7b`. The specification already tells the administrator to set
    `num_ctx` and `contextTokens`. Without them, the default is 31 times the real
    context.

**A gap that the manual run with the package shows.**

17. The rule "Structured output" of the part "OpenAI-compatible" states that strict
    mode refuses `minLength` and `default`. OpenAI, Ollama and vLLM accepted each of
    these keywords with `strict: true`. #562 removed `minLength` and `default` from the
    keyword list of the adapter and corrected the specification.

## The manual run

`trials/0007-openai-compatible/README.md` states the steps. On 2026-12-08, the user ran
`manual.mjs` against OpenAI. On the same day, `manual.mjs` ran against Ollama and vLLM
on one computer with an NVIDIA RTX 2060 GPU. Parts `m5` and `m6` are the tool call and
the structured output of the issue. The run used the prototype `chat.mjs` of the trial,
not the package `@zelkovajs/model-openai`.

The answers:

- The version of each runtime (part `m1`): the part "Versions" above states them.
- One tool call and one structured output gave `PASS` on each runtime (parts `m5` and
  `m6`).
- Ollama obeys `json_schema` (part `m6`).
- `open` finds an Ollama model without its tag. For `trial0007`, it found
  `trial0007:latest` (part `m1`).
- OpenAI obeys only `max_completion_tokens`. Ollama obeys only `max_tokens`. vLLM obeys
  both (part `m3`).
- Each runtime gives `cached_tokens` (part `m7`).
- Ollama and vLLM accept the field `reasoning` in a request (part `m5`).
- Ollama cuts a too-long request and gives no error (part `m9`).

| Part | OpenAI `gpt-5-mini` | Ollama 0.40.21 | vLLM 0.35.0 |
| --- | --- | --- | --- |
| `m1` the model list | `PASS` | `PASS`, also without the tag | `PASS`, with `max_model_len` |
| `m2` a plain completion | `PASS`, no reasoning field | `PASS`, the field `reasoning` | `PASS`, the field `reasoning` |
| `m3` the token field | `max_completion_tokens` only | `max_tokens` only | Both |
| `m4` `temperature: 0` | Refused: `400`, `unsupported_value` | Accepted | Accepted |
| `m5` a tool call | `PASS`, no reasoning | `PASS`, the reasoning sent back | `PASS`, the reasoning sent back |
| `m6` `json_schema` | `PASS` | `PASS` | `PASS` with `disable_any_whitespace` |
| `m6` an optional field with `strict: true` | Refused: `400` | Accepted | Accepted |
| `m7` cached tokens of the second call | 4736 of 4813 | 2049 of 2050 | 6016 of 6028 |
| `m8` `POST /responses` | `completed` | `completed` | `completed` |
| `m9` a too-long request | Not run, as the README states | No error. Ollama cut the prompt to 2050 tokens. | `invalid_input`, `context_too_long` |
| `m10` a wrong key | `source_unavailable`, `credential_rejected` | Accepted | Accepted, without `--api-key` |

These are the `PASS`, `FAIL` and `RESULT` lines of the passed runs, without the detail
at the end of each line. The `PASS ollama m1` line after `RESULT ollama` comes from the
second Ollama run of part `m1`, with a model ID without a tag.

```text
PASS openai m1: GET /models lists the model
PASS openai m2: a plain completion gives text
PASS openai m5: the model calls lookup_customer with the email
PASS openai m5: the next turn reads the tool result, with the reasoning sent back
PASS openai m6: response_format json_schema gives JSON that fits the schema
RESULT openai: all parts passed
PASS ollama m1: GET /models lists the model
PASS ollama m2: a plain completion gives text
PASS ollama m5: the model calls lookup_customer with the email
PASS ollama m5: the next turn reads the tool result, with the reasoning sent back
PASS ollama m6: response_format json_schema gives JSON that fits the schema
RESULT ollama: all parts passed
PASS ollama m1: GET /models lists the model
PASS vllm m1: GET /models lists the model
PASS vllm m2: a plain completion gives text
PASS vllm m5: the model calls lookup_customer with the email
PASS vllm m5: the next turn reads the tool result, with the reasoning sent back
PASS vllm m6: response_format json_schema gives JSON that fits the schema
PASS vllm m9: a too-long request gives invalid_input with context_too_long
RESULT vllm: all parts passed
```

These lines hold the detail for the answers above:

```text
PASS openai m1: GET /models lists the model {"id":"gpt-5-mini","object":"model","created":1754425928,"owned_by":"system","shutdown_date":"2026-12-11"}
INFO openai m3: max_completion_tokens=5 {"accepted":true,"finish":"length","completionTokens":5}
INFO openai m3: max_tokens=5 {"accepted":false,"code":"invalid_input","message":"The runtime refused the request: Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.","details":{"status":400,"type":"invalid_request_error","code":"unsupported_parameter"}}
INFO openai m4: temperature 0 {"accepted":false,"code":"invalid_input","message":"The runtime refused the request: Unsupported value: 'temperature' does not support 0 with this model. Only the default (1) value is supported.","details":{"status":400,"type":"invalid_request_error","code":"unsupported_value"}}
INFO openai m6: a schema with an optional field, strict true {"accepted":false,"code":"invalid_input","message":"The runtime refused the request: Invalid schema for response_format 'response': In context=(), 'required' is required to be supplied and to be an array including every key in properties. Missing 'note'.","details":{"status":400,"type":"invalid_request_error","code":null}}
INFO openai m10: a wrong key {"accepted":false,"code":"source_unavailable","message":"The runtime rejected the API key.","details":{"status":401,"type":"invalid_request_error","code":"invalid_api_key","reason":"credential_rejected"}}
```

```text
INFO ollama m1: Ollama /api/show and /api/version {"version":"0.40.21","capabilities":["completion","tools","thinking"],"contextLength":40960,"numCtx":null}
INFO ollama m3: max_completion_tokens=5 {"accepted":true,"finish":"stop","completionTokens":1383}
INFO ollama m3: max_tokens=5 {"accepted":true,"finish":"length","completionTokens":5}
PASS ollama m6: response_format json_schema gives JSON that fits the schema {"text":"{ \"name\": \"Ada Lovelace\", \"score\": 9 }"}
INFO ollama m7: the usage of the first and the second call {"first":{"prompt_tokens":2050,"prompt_tokens_details":{"cached_tokens":1},"completion_tokens":274,"total_tokens":2324},"second":{"prompt_tokens":2050,"prompt_tokens_details":{"cached_tokens":2049},"completion_tokens":2300,"total_tokens":4350}}
INFO ollama m9: the too-long request {"error":null,"promptTokens":2050,"answer":"To determine whether the numbers from **","words":20000}
PASS ollama m1: GET /models lists the model {"id":"trial0007:latest","object":"model","created":1796733837,"owned_by":"library"}
```

```text
INFO vllm m1: vLLM /version {"version":"0.35.0"}
INFO vllm m3: max_completion_tokens=5 {"accepted":true,"finish":"length","completionTokens":5}
INFO vllm m3: max_tokens=5 {"accepted":true,"finish":"length","completionTokens":5}
PASS vllm m6: response_format json_schema gives JSON that fits the schema {"text":"{\"name\":\": Ada Lovelace\",\"score\":9}"}
INFO vllm m7: the usage of the first and the second call {"first":{"prompt_tokens":6028,"total_tokens":6144,"completion_tokens":116,"prompt_tokens_details":{"cached_tokens":0,"created_cache_tokens":6016,"multimodal_tokens":null},"completion_tokens_details":{"reasoning_tokens":115}},"second":{"prompt_tokens":6028,"total_tokens":6144,"completion_tokens":116,"prompt_tokens_details":{"cached_tokens":6016,"created_cache_tokens":0,"multimodal_tokens":null},"completion_tokens_details":{"reasoning_tokens":115}}}
PASS vllm m9: a too-long request gives invalid_input with context_too_long {"code":"invalid_input","message":"The request is longer than the context of the model.","details":{"status":400,"type":"BadRequestError","code":400,"reason":"context_too_long"}}
INFO vllm m10: a wrong key {"accepted":true}
```

The log of the Ollama server for part `m9` held these values: `n_ctx_slot = 4096`, and
`msg="truncating input prompt" limit=2050 prompt=77832`. In part `m6` of vLLM, the
JSON fits the schema. But the value of `name` starts with the extra text `: `. The
schema check of the tool loop cannot find such an error.

**vLLM on a small GPU.** The RTX 2060 has 6 GB of memory and no bf16. vLLM started
only with `--dtype half`, `--enforce-eager`, `--max-num-seqs 4` and `--max-model-len
6144`. With `--max-model-len 8192`, the KV cache needed 0.88 GiB, and only 0.71 GiB was
free. With 4096, `--gpu-memory-utilization 0.92` and CUDA graphs, no memory remained
for cache blocks. This command started the server of the passed run:

```sh
docker run -d --name trial-0007-vllm --gpus all -p 127.0.0.1:8000:8000 -v trial-0007-hf:/root/.cache/huggingface \
  vllm/vllm-openai:latest --model Qwen/Qwen3-1.7B --max-model-len 6144 --dtype half \
  --enforce-eager --max-num-seqs 4 --structured-outputs-config '{"backend": "xgrammar", "disable_any_whitespace": true}' \
  --enable-auto-tool-choice --tool-call-parser hermes --reasoning-parser qwen3 \
  --enable-prompt-tokens-details --enable-prefix-caching
```

**vLLM and whitespace.** Without `disable_any_whitespace`, `Qwen3-1.7B` wrote only
whitespace after `{ "name"`, until the token limit. vLLM refuses
`disable_any_whitespace` without a named backend. So the setting names `xgrammar`.

**The runs that failed.** Two runs before the passed runs gave `FAIL` lines:

- Ollama on the CPU: parts `m7` and `m9` took longer than the timeout of 300,000 ms of
  the script. The other parts passed, as on the GPU.
- vLLM with `--max-model-len 4096` and no whitespace setting: part `m6` gave only
  whitespace. The prompt of part `m7` was longer than the context of 4096 tokens, so
  vLLM refused it with `context_too_long`. That error is correct for a small context.

```text
FAIL ollama m7: cached tokens {"code":"cancelled","message":"The model call stopped because its signal aborted.","details":null}
FAIL ollama m9: a too-long request gives invalid_input with context_too_long {"code":"cancelled","message":"The model call stopped because its signal aborted.","details":null}
RESULT ollama: 2 parts failed
FAIL vllm m6: response_format json_schema gives JSON that fits the schema {"text":"{ \n\n\"name\"  \n  \n\n\n\n\n\n\n\n\n\n\n\n\n\n\n  \n\n\n\n\n\n\n\n\n\n\n\n\n\n\n  \n\n\n\n\n\n\n\n\n\n\n\n\n\n\n  \n\n\n\n\n\n\n\n\n\n\n\n\n\n\n  \n\n\n\n\n\n\n\n\n\n\n\n\n\n\n  \n\n\n\n\n\n\n\n\n\n\n\n\n\n\n  \n\n\n\n\n\n\n\n\n\n\n\n\n\n\n  \n\n\n\n\n\n\n\n\n\n\n\n\n\n\n  \n\n\n\n\n\n\n\n\n\n\n\n\n\n\n  \n\n\n\n\n\n\n\n\n\n\n\n\n\n\n  \n\n\n\n\n\n\n\n\n\n\n\n\n\n\n"}
FAIL vllm m7: cached tokens {"code":"invalid_input","message":"The request is longer than the context of the model.","details":{"status":400,"type":"BadRequestError","code":400,"reason":"context_too_long"}}
RESULT vllm: 2 parts failed
```

**Not checked.** The manual run did not check these points:

- A `429` and the retry headers. The rows of item 4 rest on the OpenAI documentation.
- A schema with a keyword that strict mode possibly refuses, such as `minLength` or `default`.
  Part `m6` sends only a schema with an optional field.
- A vLLM server without a tool parser, and a vLLM server with `--api-key`.
- The package `@zelkovajs/model-openai`. The run used `chat.mjs`.

#547 ran the package against the three runtimes, and checked two keywords of strict
mode. The next part states the result.

## The manual run with the package

`trials/0007-openai-compatible/README.md`, section "The package mode", states the
steps. On 2026-12-09, `manual.mjs` ran with `TRIAL_ADAPTER=package` against the three
runtimes. The user ran it against OpenAI `gpt-5-mini`. On the same computer as the
first run, it ran against Ollama 0.40.21 with `qwen3:1.7b` on the GPU. It also ran
against vLLM 0.35.0 with `Qwen/Qwen3-1.7B`. The vLLM server had the flags of the first
run: `--max-model-len 6144` and `xgrammar` with `disable_any_whitespace`.

In this mode, the package `@zelkovajs/model-openai` 0.8.0 does parts `m1`, `m4`, `m5`,
`m6`, `m9` and `m10`. The script resolves the package from
`examples/monthly-sales-report`, so the run used the built `packages/model-openai/dist`.
Parts `m2`, `m3`, `m7` and `m8` and each probe with `strict: true` send a raw request.
Each output line names the mode, and a line of a raw request has `raw` in the brackets.

The answers:

- One tool call and one structured output gave `PASS` through the package on each
  runtime (parts `m5` and `m6`). This run meets Done-when item 2 of #488.
- OpenAI, Ollama and vLLM accepted a schema with `minLength` and `strict: true`. They
  also accepted a schema with `default` and `strict: true`.
- The package sent a schema with `minLength` and `default` with `strict: false`. Each
  runtime gave JSON that fits the schema.
- So `NOT_STRICT_KEYWORDS` in `packages/model-openai/src/openai.ts` is more cautious
  than each tested runtime needs. This change does not change the adapter. Gap 17
  states the follow-up, #562.
- OpenAI still refused an optional field with `strict: true`, as in the first run.
- The package chose `max_completion_tokens` for OpenAI and `max_tokens` for Ollama
  and vLLM. Each call of the package to Ollama then had an output limit.
- Through the package, vLLM gave `invalid_input` with `context_too_long` for a
  too-long request. Ollama cut the prompt to 2050 tokens and gave no error, as in the
  first run.
- The run did not show whether OpenAI obeys `minLength` in strict mode, or only
  accepts it. The run did not send the other keywords of `NOT_STRICT_KEYWORDS`.

| Part | OpenAI `gpt-5-mini` | Ollama 0.40.21 | vLLM 0.35.0 |
| --- | --- | --- | --- |
| `m1` the model list (package) | `PASS`, `contextTokens` 128,000 | `PASS`, `contextTokens` 128,000 | `PASS`, `contextTokens` 6144 from `max_model_len` |
| `m2` a plain completion (raw) | `PASS` | `PASS` | `PASS` |
| `m3` the token field (raw) | `max_completion_tokens` only | `max_tokens` only | Both |
| `m4` `temperature: 0` (package) | Refused: `400`, `unsupported_value` | Accepted | Accepted |
| `m5` a tool call (package) | `PASS`, no reasoning | `PASS`, the reasoning sent back | `PASS`, the reasoning sent back |
| `m6` `json_schema` (package) | `PASS` | `PASS` | `PASS` |
| `m6` an optional field with `strict: true` (raw) | Refused: `400` | Accepted | Accepted |
| `m6` `minLength` with `strict: true` (raw) | Accepted | Accepted | Accepted |
| `m6` `default` with `strict: true` (raw) | Accepted | Accepted | Accepted |
| `m6` `minLength` and `default` (package, `strict: false`) | `PASS` | `PASS` | `PASS` |
| `m7` cached tokens of the second call (raw) | 4736 of 4813 | `FAIL`: `cancelled` after 300,000 ms | 6016 of 6028 |
| `m8` `POST /responses` (raw) | `completed` | `completed` | `completed` |
| `m9` a too-long request (package) | Not run, as the README states | No error. Ollama cut the prompt to 2050 tokens. | `PASS`: `invalid_input`, `context_too_long` |
| `m10` a wrong key (package) | `source_unavailable`, `credential_rejected` | Accepted | Accepted, without `--api-key` |

**The `FAIL` of Ollama part `m7`.** Part `m7` is a raw part, and it is not a
Done-when item of #547. In this run, its body came from `toBody` of `chat.mjs`, with
`max_completion_tokens: 256`. Ollama ignores that field. In part `m3` of the same log,
`max_completion_tokens=5` gave 2332 tokens. So the thinking model wrote with no limit,
and the call stopped at the timeout of the script. The package sends `max_tokens` to
Ollama since #546, so the package does not have this fault. This change makes the raw
request of part `m7` use the token field of the package. In part `m3`, `max_tokens=5`
stopped Ollama at 5 tokens, so part `m7` will probably stop at 256 tokens. No run
checked this change. Part `m7` of the first run gave `cached_tokens` for Ollama.

These are the `PASS`, `FAIL` and `RESULT` lines of the three runs, without the detail
at the end of each line:

```text
PASS openai [package] m1: GET /models lists the model
PASS openai [package raw] m2: a plain completion gives text
PASS openai [package] m5: the model calls lookup_customer with the email
PASS openai [package] m5: the next turn reads the tool result, with the reasoning sent back
PASS openai [package] m6: response_format json_schema gives JSON that fits the schema
PASS openai [package] m6: a schema with minLength and default gives JSON that fits the schema
RESULT openai [package]: all parts passed
PASS ollama [package] m1: GET /models lists the model
PASS ollama [package raw] m2: a plain completion gives text
PASS ollama [package] m5: the model calls lookup_customer with the email
PASS ollama [package] m5: the next turn reads the tool result, with the reasoning sent back
PASS ollama [package] m6: response_format json_schema gives JSON that fits the schema
PASS ollama [package] m6: a schema with minLength and default gives JSON that fits the schema
FAIL ollama [package raw] m7: cached tokens
RESULT ollama [package]: 1 parts failed
PASS vllm [package] m1: GET /models lists the model
PASS vllm [package raw] m2: a plain completion gives text
PASS vllm [package] m5: the model calls lookup_customer with the email
PASS vllm [package] m5: the next turn reads the tool result, with the reasoning sent back
PASS vllm [package] m6: response_format json_schema gives JSON that fits the schema
PASS vllm [package] m6: a schema with minLength and default gives JSON that fits the schema
PASS vllm [package] m9: a too-long request gives invalid_input with context_too_long
RESULT vllm [package]: all parts passed
```

These lines hold the detail for the answers above:

```text
INFO openai [package] the adapter package {"file":"packages/model-openai/dist/index.js","version":"0.8.0"}
PASS openai [package] m5: the model calls lookup_customer with the email {"stopReason":"tool_calls","toolCall":{"type":"tool_call","id":"call_Jk6WuPEcTEWffBenIVEZh5Ey","name":"lookup_customer","input":{"email":"ada@example.com"}},"usage":{"inputTokens":154,"outputTokens":217,"cachedInputTokens":0}}
PASS openai [package] m6: response_format json_schema gives JSON that fits the schema {"text":"{\"name\":\"Ada Lovelace\",\"score\":10}"}
INFO openai [package raw] m6: a schema with an optional field, strict true {"accepted":false,"code":"invalid_input","message":"The runtime refused the request: Invalid schema for response_format 'response': In context=(), 'required' is required to be supplied and to be an array including every key in properties. Missing 'note'.","details":{"status":400,"type":"invalid_request_error","code":null}}
INFO openai [package raw] m6: a schema with minLength, strict true {"accepted":true}
INFO openai [package raw] m6: a schema with default, strict true {"accepted":true}
PASS openai [package] m6: a schema with minLength and default gives JSON that fits the schema {"strict":false,"text":"{\"name\":\"Ada\"}"}
INFO openai [package] m10: a wrong key {"accepted":false,"code":"source_unavailable","message":"The runtime rejected the API key.","details":{"status":401,"type":"invalid_request_error","code":"invalid_api_key","reason":"credential_rejected"}}
```

```text
INFO ollama [package raw] m1: Ollama /api/show and /api/version {"version":"0.40.21","capabilities":["completion","tools","thinking"],"contextLength":40960,"numCtx":null}
INFO ollama [package raw] m3: max_completion_tokens=5 {"accepted":true,"finish":"stop","completionTokens":2332}
INFO ollama [package raw] m3: max_tokens=5 {"accepted":true,"finish":"length","completionTokens":5}
PASS ollama [package] m5: the next turn reads the tool result, with the reasoning sent back {"stopReason":"end","text":"The customer with the email address ada@example.com is named **Ada Lovelace**.","reasoningSentBack":true}
INFO ollama [package raw] m6: a schema with minLength, strict true {"accepted":true}
INFO ollama [package raw] m6: a schema with default, strict true {"accepted":true}
PASS ollama [package] m6: a schema with minLength and default gives JSON that fits the schema {"strict":false,"text":"{ \"name\": \"Ada\" }"}
FAIL ollama [package raw] m7: cached tokens {"code":"cancelled","message":"The model call stopped because its signal aborted.","details":null}
INFO ollama [package] m9: the too-long request {"error":null,"promptTokens":2050,"answer":"","words":20000}
```

```text
PASS vllm [package] m1: GET /models lists the model {"capabilities":{"tools":true,"structuredOutput":true,"contextTokens":6144}}
INFO vllm [package raw] m1: vLLM /version {"version":"0.35.0"}
PASS vllm [package] m5: the next turn reads the tool result, with the reasoning sent back {"stopReason":"end","text":"\n\nThe customer with the email address ada@example.com is named **Ada Lovelace**, who joined the company on March 1, 2024","reasoningSentBack":true}
PASS vllm [package] m6: response_format json_schema gives JSON that fits the schema {"text":"{\"name\":\": Ada Lovelace\",\"score\":9}"}
INFO vllm [package raw] m6: a schema with minLength, strict true {"accepted":true}
INFO vllm [package raw] m6: a schema with default, strict true {"accepted":true}
PASS vllm [package] m6: a schema with minLength and default gives JSON that fits the schema {"strict":false,"text":"{\"name\":\"Ada\"}"}
PASS vllm [package] m9: a too-long request gives invalid_input with context_too_long {"code":"invalid_input","message":"The request is longer than the context of the model.","details":{"status":400,"type":"BadRequestError","code":400,"reason":"context_too_long"}}
```

In part `m6` of vLLM, the value of `name` again starts with the extra text `: `, as in
the first run.

## Consequences

- #488 builds `packages/model-openai` on the adapter kit, with `fetch` and Chat
  Completions. It copies the mapping of `chat.mjs` and its cases from `checks.mjs`.
- #479 makes the specification changes of the list above.
- The manual checklist of milestone 5 sets `num_ctx` for the self-hosted model.
- `tokenField` stays. PR #550 (#546) decided the output limit of an Ollama model.
  Without `tokenField`, the adapter chooses the field from `baseUrl`, so an Ollama
  model gets `max_tokens`. Item 3 states the rule.
- #547 ran the manual run with the package, and checked two keywords of strict mode.
  The tool call and the structured output passed through the package on each runtime.
- #562 removed `minLength` and `default` from `NOT_STRICT_KEYWORDS`, and corrected
  the specification (gap 17). The adapter now sends a schema with these keywords with
  `strict: true`. If a runtime accepts `minLength` but does not obey it, the schema
  check of the tool loop still refuses a bad reply. The other keywords of the list
  stay, because no run tested them.
- #548 states the vLLM whitespace setting in the specification and in the guide.
