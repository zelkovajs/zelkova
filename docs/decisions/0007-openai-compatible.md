# 0007. OpenAI-compatible APIs for a model adapter

- Issue: #478
- Date: 2026-12-07
- Status: proposed. The manual run against the three runtimes is still to do.

## Question

SPECS.md, section "Shipped adapters", names `@zelkovajs/model-openai` as an
"OpenAI-compatible" model adapter. How can one adapter serve the OpenAI API and the
self-hosted runtimes that copy it? #488 builds the adapter, and #479 changes SPECS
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
| 2. Tools and structured output | **Both, where the runtime and the model support them.** A runtime without the support refuses the request with `400`. The adapter maps that to `invalid_input`. Ollama possibly ignores `json_schema`: the manual run checks it. |
| 3. Capabilities | **Settings in the model configuration:** `tools`, `structuredOutput` and `contextTokens`. `open` reads `max_model_len` from the model list of vLLM. |
| 4. Usage and errors | **`prompt_tokens` minus `cached_tokens` is `inputTokens`.** Only OpenAI gives `cached_tokens` reliably. `429` with `insufficient_quota` is not a rate limit. Ollama cuts a long prompt and gives no error. |
| 5. Reasoning | **A `vendor` part with the vendor `openai`,** from the field `reasoning` or `reasoning_content`. The adapter sends it back in the same field. OpenAI gives no reasoning text in Chat Completions. |
| 6. Credentials and `baseUrl` | **`credentials` is optional.** `baseUrl` defaults to `https://api.openai.com/v1`. Without `baseUrl`, a missing key fails `open`. |
| 7. The client | **`fetch`, not the `openai` SDK.** The package then has no run-time dependency other than `@zelkovajs/adapter-kit`. |

The automated checks pass. They check the prototype mapping against the reply shapes
that each runtime documents. The manual run against the real runtimes is still to do.
So the record has no runtime version yet, and items 2, 4 and 5 hold open points. The
part "The manual run" below lists them.

## Versions

| Part | Version | Licence |
| --- | --- | --- |
| `openai` (npm) | 7.71.0 (installed, item 7) | Apache-2.0 |
| Node.js | v24.23.0 | MIT |
| OpenAI API | To fill in from the manual run | Not applicable |
| Ollama | To fill in from the manual run (`/api/version`) | MIT |
| vLLM | To fill in from the manual run (`/version`) | Apache-2.0 |

The trial installs one package, `openai`. It has no dependency. Its optional peer
dependencies are `ws`, `zod`, `undici` and four packages for cloud sign-in. The
package has 24,768,721 bytes unpacked.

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
the server. Part `m8` of the manual run records what `POST /responses` does on each
runtime.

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
| Ollama | Only a model with the capability `tools`. Other models fail with `400` and `<model> does not support tools`. | The documentation lists `response_format`, but not `json_schema`. The manual run checks it. |
| vLLM | Only with `--enable-auto-tool-choice` and a `--tool-call-parser` for the model. Without them, a request with tools fails with `400`. | On by default, with the backend `xgrammar` or `guidance` |

The adapter maps each such `400` to `invalid_input`. The error does not tell the tool
loop to stop the use of tools, so the administrator must set `tools: false` for that
model (item 3). The LLM provider then refuses a request with tools before the call
(SPECS.md, section "LLM provider", check 7).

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
  tokenField?: 'max_completion_tokens' | 'max_tokens'; // default max_completion_tokens
}
```

`open` calls `GET /models`. It fails with `source_unavailable` and `model_not_found`
if the list has no entry for `model` or for `<model>:latest`. Ollama lists each model
with its tag, and a call without a tag uses `:latest`. It reads `max_model_len` if the entry has it and
the configuration has no `contextTokens`. `open` does not call `/api/show`, because
that route is Ollama only.

**The token field.** OpenAI refuses `max_tokens` for its reasoning models, and asks for
`max_completion_tokens`. The Ollama documentation lists only `max_tokens`. So the
adapter sends `max_completion_tokens` by default, and `tokenField` changes the name.
Part `m3` of the manual run shows which name each runtime obeys. If all three obey
`max_completion_tokens`, #488 drops `tokenField`.

**The temperature.** Some OpenAI reasoning models refuse a `temperature` that is not
the default. The adapter sends `temperature` only when the request has it. Such a
refusal is `invalid_input`. Part `m4` of the manual run records it.

## Item 4: usage and errors

**Usage.** `usage.prompt_tokens` holds the cached tokens too.
`usage.prompt_tokens_details.cached_tokens` holds the cached part. The LLM provider
prices `inputTokens` at the input price and `cachedInputTokens` at the cached price
(`costOf` in `packages/core/src/llm/provider.ts`). So the adapter gives `inputTokens:
prompt_tokens - cached_tokens`.

| Runtime | `cached_tokens` |
| --- | --- |
| OpenAI | Yes, for a prompt of 1024 tokens or more |
| Ollama | Not documented. Part `m7` checks it. |
| vLLM | Only with `--enable-prompt-tokens-details`. Issue reports say that the V1 engine gives `null`. Part `m7` checks it. |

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
the OpenAI documentation.

**A context that is too long.**

- OpenAI gives `400` with `code: 'context_length_exceeded'`.
- vLLM gives `400` with the message "This model's maximum context length is ...".
- Ollama gives no error. Its documentation states that the OpenAI API cannot set
  `num_ctx`. Reports state that Ollama cuts a longer prompt and writes only a line in
  its own log. Part `m9` of the manual run checks it.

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
the template of the runtime decides. Part `m5` of the manual run checks that each
runtime accepts the field in a request.

## Item 6: credentials and `baseUrl`

- Ollama ignores the key. vLLM checks a key only with `--api-key`. Many other runtimes
  need no key.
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

## Gaps in SPECS

#479 makes these changes in SPECS.md.

1. Section "Shipped adapters", part "Model adapters", does not name the API. It must
   name Chat Completions.
2. The configuration of the OpenAI-compatible adapter has only `model`,
   `credentials`, `price` and `baseUrl`. It needs `tools`, `structuredOutput`,
   `contextTokens` and possibly `tokenField` (item 3).
3. SPECS does not state the default of `baseUrl`, or `credential_missing` without a key
   for OpenAI (item 6).
4. SPECS states that `429` is `rate_limited`. `429` with `insufficient_quota` must be
   `source_unavailable` with `quota_exceeded` (item 4).
5. SPECS states that a too-long request is `invalid_input` with `context_too_long`.
   Ollama cannot give that error. SPECS must state the limit and the setup of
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
10. A `temperature` that a model refuses gives `invalid_input`. SPECS lets each
    workflow give a temperature, and does not state this case (item 3).
11. WHITEPAPER.md, milestone 5, puts the restricted CRM context on a self-hosted
    model. The manual checklist must set the context of that model, and the
    `contextTokens` of its configuration (item 4).

## The manual run

`trials/0007-openai-compatible/README.md` states the steps. A person runs
`manual.mjs` once against OpenAI, once against Ollama and once against vLLM. Parts
`m5` and `m6` are the tool call and the structured output of the issue.

The manual run is still to do. Nobody ran it for this record. It must give these
answers, and the record then needs them:

- The version of each runtime (part `m1`).
- `PASS` for one tool call and one structured output on each runtime (parts `m5` and
  `m6`).
- Whether Ollama obeys `json_schema` (part `m6`).
- Whether `open` finds an Ollama model without its tag (part `m1`).
- Which token field each runtime obeys (part `m3`).
- Whether each runtime gives `cached_tokens` (part `m7`).
- Whether each runtime accepts the reasoning field in a request (part `m5`).
- What Ollama does with a too-long request (part `m9`).

## Consequences

- #488 builds `packages/model-openai` on the adapter kit, with `fetch` and Chat
  Completions. It copies the mapping of `chat.mjs` and its cases from `checks.mjs`.
- #479 makes the SPECS changes of the list above.
- The manual checklist of milestone 5 sets `num_ctx` for the self-hosted model.
