# Trial 0007: OpenAI-compatible APIs for a model adapter

This trial does the checks of issue #478. `docs/decisions/0007-openai-compatible.md`
holds the results.

- `chat.mjs` is a prototype of the mapping between `ModelRequest` and the Chat
  Completions API. It uses `fetch` and no SDK.
- `checks.mjs` does the automated checks. It runs `chat.mjs` and the `openai` SDK
  against a local fake server. It needs no network and no secret. Item 8 runs
  `manual.mjs` in both modes against a fake server.
- `manual.mjs` does the manual run against one real runtime. A person runs it once for
  OpenAI, once for Ollama and once for vLLM. It uses `chat.mjs` or the package
  `@zelkovajs/model-openai`. The section "The package mode" below states how.

The trial has its own `package.json` and its own lockfile, outside the pnpm workspace.
Run each command below in this directory, `trials/0007-openai-compatible`.

    pnpm install --ignore-workspace --frozen-lockfile

## The automated checks

    node checks.mjs

The script prints one `PASS`, `FAIL` or `INFO` line for each result. The last line is
`RESULT: all checks passed`, or the number of failed checks.

## The manual run

You need Node.js 24 or later and pnpm. Each run of `manual.mjs` sends about 15 short
requests. A run against OpenAI costs less than one US cent with a small model.

The script reads these environment variables:

| Variable | Value |
| --- | --- |
| `TRIAL_ADAPTER` | Optional. `prototype`, the default, or `package` |
| `TRIAL_RUNTIME` | `openai`, `ollama`, `vllm` or `other` |
| `TRIAL_BASE_URL` | The base URL of the API, with `/v1` |
| `TRIAL_MODEL` | The model ID of the runtime |
| `TRIAL_API_KEY` | Optional. Without it, the script sends no `Authorization` header. |
| `TRIAL_CONTEXT_WORDS` | Optional. The number of words of the too-long request of part `m9`. Without it, the script skips part `m9`. |

The script never prints the key. `.gitignore` keeps each `*.log` file out of git.

### The package mode

With `TRIAL_ADAPTER=package`, the script uses the package `@zelkovajs/model-openai`
in place of `chat.mjs`. The script resolves the package from
`examples/monthly-sales-report`, as the core resolves it from a project. That example
depends on the package in the pnpm workspace. Build the package first. Run these
commands in the repository root:

    pnpm install
    pnpm --filter '@zelkovajs/model-openai...' build

Then add `TRIAL_ADAPTER=package` to each command of `manual.mjs` below. Each line of the
output names the mode in brackets after the runtime, for example
`PASS ollama [package] m5: ...`. The first line names the file and the version of the
package.

Some parts send a raw request. The script builds that request itself, so the mode does
not change it. Each line of a raw request has `raw` in the brackets, for example
`INFO ollama [package raw] m3: ...`. The table at the end of this file states the parts
that send a raw request.

The adapter of the package chooses the token field from `baseUrl`. For the OpenAI API,
it sends `max_completion_tokens`. For each other `baseUrl`, it sends `max_tokens`. The
prototype always sends `max_completion_tokens`. The raw request of part `m7` uses the
token field of the package in both modes. Ollama ignores `max_completion_tokens`, so
without this rule a thinking model writes until the timeout of the script.

### 1. OpenAI

Use a key of a project with a small monthly limit. Copy the key into your shell only.
Do not put the key in a file of the repository.

    read -rs TRIAL_API_KEY && export TRIAL_API_KEY
    TRIAL_RUNTIME=openai TRIAL_BASE_URL=https://api.openai.com/v1 \
      TRIAL_MODEL=gpt-5-mini node manual.mjs 2>&1 | tee openai-run.log
    unset TRIAL_API_KEY

Use a different model ID if `gpt-5-mini` is not available to the project. On
2026-12-08, `GET /models` gave the `shutdown_date` 2026-12-11 for `gpt-5-mini`. Do not set
`TRIAL_CONTEXT_WORDS` for OpenAI. The too-long request sends more than one megabyte.

### 2. Ollama

Install Ollama from <https://ollama.com/download>, or run its Docker image. For an
NVIDIA GPU, add `--gpus all` after `docker run -d`:

    docker run -d --rm --name trial-0007-ollama -p 127.0.0.1:11434:11434 ollama/ollama
    docker exec trial-0007-ollama ollama pull qwen3:1.7b

Without Docker, run `ollama pull qwen3:1.7b`. The model is about 1.4 GB, and it has the
capabilities `tools` and `thinking`. Then run the script with no key:

    TRIAL_RUNTIME=ollama TRIAL_BASE_URL=http://localhost:11434/v1 \
      TRIAL_MODEL=qwen3:1.7b TRIAL_CONTEXT_WORDS=20000 node manual.mjs 2>&1 | tee ollama-run.log

Run part `m1` once more with a model ID without a tag. Ollama then uses the tag
`latest`. The first command copies the model to the name `trial0007:latest`:

    docker exec trial-0007-ollama ollama cp qwen3:1.7b trial0007
    TRIAL_RUNTIME=ollama TRIAL_BASE_URL=http://localhost:11434/v1 \
      TRIAL_MODEL=trial0007 node manual.mjs 2>&1 | grep ' m1: ' | tee ollama-tag-run.log

One word of part `m9` is about four tokens, so 20,000 words are about 78,000 tokens. Part
`m1` prints the context size of the model from `/api/show`. The default context of
Ollama depends on the version and on the memory of the GPU. If the log of Ollama shows
a context of more than 78,000 tokens, run part `m9` again with more words.

On the CPU, parts `m7` and `m9` can take longer than the timeout of the script, 5
minutes. Then they fail with `cancelled`. Use a GPU for these parts.

### 3. vLLM

vLLM needs a GPU with CUDA. Start the server with the tool parser and the reasoning
parser of the model:

    docker run -d --rm --name trial-0007-vllm --gpus all -p 127.0.0.1:8000:8000 \
      vllm/vllm-openai:latest --model Qwen/Qwen3-1.7B --max-model-len 8192 \
      --enable-auto-tool-choice --tool-call-parser hermes --reasoning-parser qwen3 \
      --enable-prompt-tokens-details --enable-prefix-caching

This command fits a GPU with bf16 and enough memory for a context of 8192 tokens.

Note: the manual run of 2026-12-08 used an NVIDIA RTX 2060 with 6 GB of memory. That
GPU is a Turing GPU, and it has no bf16. vLLM started only with these changes:

- `--dtype half`, because the GPU has no bf16;
- `--enforce-eager` and `--max-num-seqs 4`, so that the KV cache gets more memory;
- `--max-model-len 6144`, because the KV cache of 8192 tokens did not fit.

Part `m7` needs a context of about 6100 tokens. With `--max-model-len 4096`, vLLM
refuses its prompt with `context_too_long`.

Note: with `Qwen3-1.7B`, structured output wrote only whitespace after `{ "name"`,
until the token limit. Then part `m6` fails. To prevent it, add this flag:

    --structured-outputs-config '{"backend": "xgrammar", "disable_any_whitespace": true}'

vLLM refuses `disable_any_whitespace` without a named backend.

Wait until `curl http://localhost:8000/v1/models` lists the model. Then run the script
with no key:

    TRIAL_RUNTIME=vllm TRIAL_BASE_URL=http://localhost:8000/v1 \
      TRIAL_MODEL=Qwen/Qwen3-1.7B TRIAL_CONTEXT_WORDS=8000 node manual.mjs 2>&1 | tee vllm-run.log

To see the error of a server without a tool parser, start a second server without
`--enable-auto-tool-choice` and `--tool-call-parser`. Then run the script again. Part
`m5` then fails, and its line holds the error of vLLM.

### 4. Report the result

Copy the `PASS`, `FAIL`, `INFO` and `RESULT` lines of each log into issue #478. For a
run in the package mode, use issue #547. The lines hold no key. Then stop each container with `docker stop trial-0007-ollama` and
`docker stop trial-0007-vllm`.

The script checks these parts:

| Part | Check | Request |
| --- | --- | --- |
| `m1` | `GET /models` lists the model. For Ollama and vLLM, it also prints the version, and for Ollama the context size and the capabilities. | adapter; raw for the version and `/api/show` |
| `m2` | A plain completion gives text. It prints the raw keys of the message and the usage. | raw |
| `m3` | Which of `max_completion_tokens` and `max_tokens` the runtime accepts, and if it stops at 5 tokens. | raw |
| `m4` | If the model accepts `temperature: 0`. | adapter |
| `m5` | One tool call, and the turn after it. The reasoning of the first turn goes back in the second turn. | adapter |
| `m6` | Structured output with `response_format: json_schema`. Also a schema with an optional field, with `strict: false` and with `strict: true`. | adapter; raw for each `strict: true` probe |
| `m6` | The strict keywords: a schema with `minLength` and a schema with `default`, each with `strict: true`. Then one schema with both keywords through the adapter. | raw for each probe; adapter for the last check |
| `m7` | The usage of the same long prompt, twice. It shows `cached_tokens`. | raw, with the token field of the package |
| `m8` | If `POST /responses` works. | raw |
| `m9` | A request that is longer than the context: an error or a cut prompt. | adapter |
| `m10` | If the runtime refuses a wrong key. | adapter |

The adapter is `chat.mjs` in the prototype mode, and the package in the package mode.
The package and the prototype send a schema with `minLength` or `default` with
`strict: true`. The run of 2026-12-09 used package 0.8.0, and that version sent
`strict: false`. #562 removed the two keywords from `isStrictSchema`. A raw probe always
sends `strict: true`.

Parts `m5` and `m6` are the tool call and the structured output of the issue. Parts
`m1`, `m2`, `m5` and `m6` give `PASS` or `FAIL` lines. Each strict-keyword probe gives an
`INFO` line with `accepted` true or false. Part `m9` gives a `PASS` or `FAIL`
line for an error, and an `INFO` line for a reply. The other parts give `INFO` lines
for the decision record.
