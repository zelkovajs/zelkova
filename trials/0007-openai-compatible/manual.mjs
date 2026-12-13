// Trial 0007: the manual run of issue #478 against one real runtime. A person runs it
// once for OpenAI and once for each self-hosted runtime. README.md states the steps.
//
// Environment:
//   TRIAL_ADAPTER        prototype (the default): the prototype chat.mjs of the trial
//                        package: the package @zelkovajs/model-openai, built in packages/model-openai
//   TRIAL_RUNTIME        openai, ollama, vllm or other. It names the runtime in the output.
//   TRIAL_BASE_URL       for example https://api.openai.com/v1 or http://localhost:11434/v1
//   TRIAL_MODEL          the model ID of the runtime
//   TRIAL_API_KEY        optional. Without it, the script sends no Authorization header.
//   TRIAL_CONTEXT_WORDS  optional. The number of words of the too-long request (part m9).
//                        Without it, the script skips part m9.
//
// The script prints one PASS, FAIL or INFO line for each part, and a RESULT line. It
// never prints the key. Each line names the mode in brackets after the runtime, for
// example `PASS ollama [package]`. A line of a raw request has `raw` in the brackets,
// for example `INFO ollama [package raw]`. The script builds a raw request itself and
// sends it with `fetch`, so the mode does not change it.
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { complete, headersOf, isStrictSchema, openModel, send, toBody, urlOf } from './chat.mjs';

const adapterMode = process.env.TRIAL_ADAPTER || 'prototype';
const runtime = process.env.TRIAL_RUNTIME ?? 'other';
function stop(message) {
  console.error(`${runtime} [${adapterMode}] ${message}`);
  process.exit(2);
}
if (adapterMode !== 'prototype' && adapterMode !== 'package') stop(`TRIAL_ADAPTER "${adapterMode}" is not known. Use prototype or package.`);
const packageMode = adapterMode === 'package';

const baseUrl = process.env.TRIAL_BASE_URL;
const model = process.env.TRIAL_MODEL;
const credential = process.env.TRIAL_API_KEY ?? null;
if (baseUrl === undefined || model === undefined) stop('Set TRIAL_BASE_URL and TRIAL_MODEL. README.md states the values.');

let failures = 0;
/** Prints one line. `via` is 'raw' for a raw request, else the line comes from the adapter of the mode. */
function line(word, name, detail, via) {
  console.log(`${word} ${runtime} [${adapterMode}${via === 'raw' ? ' raw' : ''}] ${name}${detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`);
}
function check(name, ok, detail, via) {
  if (!ok) failures += 1;
  line(ok ? 'PASS' : 'FAIL', name, detail, via);
}
function info(name, detail, via) {
  line('INFO', name, detail === undefined ? null : detail, via);
}
function errorOf(error) {
  return { code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 300), details: error?.details ?? null };
}
/** Runs one part. An error that the part does not expect is a FAIL line, and the next part runs. */
async function part(name, run, via) {
  try {
    await run();
  } catch (error) {
    check(name, false, errorOf(error), via);
  }
}
/** Sends a raw body to Chat Completions, and returns the raw reply. */
async function raw(body) {
  const response = await send(urlOf(baseUrl, '/chat/completions'), {
    method: 'POST', headers: headersOf(credential), body: JSON.stringify(body), signal: AbortSignal.timeout(300_000),
  });
  return response.json();
}
const signal = () => AbortSignal.timeout(300_000);
const idempotencyKey = () => `trial-0007-${Date.now()}`;

// The project that installs the package. The script resolves the package from it, as the
// core does it from the project root. The example depends on the package in the workspace.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PROJECT = join(ROOT, 'examples', 'monthly-sales-report');
const PACKAGE = '@zelkovajs/model-openai';
let lib = null;
if (packageMode) {
  let file;
  try {
    file = createRequire(join(PROJECT, 'package.json')).resolve(PACKAGE);
  } catch {
    stop(`${relative(ROOT, PROJECT)} cannot resolve ${PACKAGE}. In the repository root, run "pnpm install", then "pnpm --filter '${PACKAGE}...' build".`);
  }
  lib = await import(pathToFileURL(file).href);
  const real = realpathSync(file); // <package>/dist/index.js
  const { version } = JSON.parse(readFileSync(join(dirname(real), '..', 'package.json'), 'utf8'));
  info('the adapter package', { file: relative(ROOT, real), version });
}
// In package mode, the adapter makes each call of `call`. The adapter uses its own default
// token field: max_completion_tokens for the OpenAI API, max_tokens for each other baseUrl.
const adapter = packageMode ? new lib.OpenAIModel({ model, baseUrl }) : null;
const call = packageMode
  ? (request) => adapter.complete(request, { signal: signal(), idempotencyKey: idempotencyKey() })
  : (request) => complete({ baseUrl, model, credential, request, signal: signal(), idempotencyKey: idempotencyKey() });
const strictOf = packageMode ? lib.isStrictSchema : isStrictSchema;

info('versions', { node: process.version, baseUrl, model, key: credential === null ? 'none' : 'set' });

// m1: the model list, and what it says about the model.
// In package mode, `open` of the adapter reads the list. It gives the context size, not the entry.
await part('m1: GET /models lists the model', async () => {
  if (packageMode) {
    await adapter.open(credential);
    check('m1: GET /models lists the model', true, { capabilities: adapter.capabilities });
  } else {
    check('m1: GET /models lists the model', true, await openModel({ baseUrl, model, credential, signal: signal() }));
  }
});
if (runtime === 'ollama') {
  await part('m1: Ollama /api/show gives the context size and the capabilities', async () => {
    const origin = new URL(baseUrl).origin;
    const response = await send(`${origin}/api/show`, { method: 'POST', headers: headersOf(credential), body: JSON.stringify({ model }), signal: signal() });
    const show = await response.json();
    const contextKey = Object.keys(show.model_info ?? {}).find((key) => key.endsWith('.context_length'));
    const version = await (await send(`${origin}/api/version`, { method: 'GET', headers: headersOf(credential), signal: signal() })).json();
    info('m1: Ollama /api/show and /api/version', {
      version: version.version, capabilities: show.capabilities ?? null, contextLength: contextKey === undefined ? null : show.model_info[contextKey],
      numCtx: /num_ctx\s+(\d+)/.exec(show.parameters ?? '')?.[1] ?? null,
    }, 'raw');
  }, 'raw');
}
if (runtime === 'vllm') {
  await part('m1: vLLM /version', async () => {
    const version = await (await send(`${new URL(baseUrl).origin}/version`, { method: 'GET', headers: headersOf(credential), signal: signal() })).json();
    info('m1: vLLM /version', version, 'raw');
  }, 'raw');
}

// m2: a plain completion, and the raw shape of the reply.
await part('m2: a plain completion gives text', async () => {
  const body = toBody(model, { system: 'You answer in one short sentence.', messages: [{ role: 'user', content: [{ type: 'text', text: 'Say hello.' }] }], maxOutputTokens: 512 });
  const reply = await raw(body);
  const message = reply.choices?.[0]?.message ?? {};
  check('m2: a plain completion gives text', typeof message.content === 'string' && message.content.length > 0, { content: message.content?.slice(0, 80) }, 'raw');
  info('m2: the raw message keys, finish_reason and usage', { keys: Object.keys(message), finish: reply.choices?.[0]?.finish_reason, usage: reply.usage ?? null }, 'raw');
}, 'raw');

// m3: the token field. A limit of 5 tokens on a long answer must stop with `length`.
for (const tokenField of ['max_completion_tokens', 'max_tokens']) {
  await part(`m3: ${tokenField}`, async () => {
    const body = toBody(model, { system: '', messages: [{ role: 'user', content: [{ type: 'text', text: 'Count from 1 to 200, with one number on each line.' }] }], maxOutputTokens: 5 }, { tokenField });
    try {
      const reply = await raw(body);
      info(`m3: ${tokenField}=5`, { accepted: true, finish: reply.choices?.[0]?.finish_reason, completionTokens: reply.usage?.completion_tokens ?? null }, 'raw');
    } catch (error) {
      info(`m3: ${tokenField}=5`, { accepted: false, ...errorOf(error) }, 'raw');
    }
  }, 'raw');
}

// m4: the temperature. Some OpenAI reasoning models refuse a temperature that is not the default.
await part('m4: temperature', async () => {
  try {
    await call({ system: '', messages: [{ role: 'user', content: [{ type: 'text', text: 'Say hello.' }] }], maxOutputTokens: 256, temperature: 0 });
    info('m4: temperature 0', { accepted: true });
  } catch (error) {
    info('m4: temperature 0', { accepted: false, ...errorOf(error) });
  }
});

// m5: one tool call, and the turn after it.
const lookup = {
  name: 'lookup_customer',
  description: 'Finds a customer of the company by email address.',
  inputSchema: { type: 'object', properties: { email: { type: 'string' } }, required: ['email'], additionalProperties: false },
};
await part('m5: one tool call', async () => {
  const system = 'You answer questions about customers. Use the tools.';
  const ask = { role: 'user', content: [{ type: 'text', text: 'Find the customer ada@example.com, and tell me the name.' }] };
  const first = await call({ system, messages: [ask], tools: [lookup], maxOutputTokens: 2048 });
  const toolCall = first.content.find((p) => p.type === 'tool_call');
  check('m5: the model calls lookup_customer with the email', first.stopReason === 'tool_calls' && toolCall?.name === 'lookup_customer' && toolCall.input?.email === 'ada@example.com',
    { stopReason: first.stopReason, toolCall, usage: first.usage });
  const vendor = first.content.find((p) => p.type === 'vendor');
  info('m5: the reasoning of the first turn', vendor === undefined ? null : { field: vendor.data.field, characters: vendor.data.text.length });
  if (toolCall === undefined) return;
  const second = await call({
    system,
    tools: [lookup],
    maxOutputTokens: 2048,
    messages: [ask, { role: 'assistant', content: first.content }, { role: 'tool', content: [{ type: 'tool_result', callId: toolCall.id, content: '{"name":"Ada Lovelace","since":"2024-03-01"}', isError: false }] }],
  });
  const text = second.content.filter((p) => p.type === 'text').map((p) => p.text).join('');
  check('m5: the next turn reads the tool result, with the reasoning sent back', second.stopReason === 'end' && /Ada Lovelace/.test(text),
    { stopReason: second.stopReason, text: text.slice(0, 120), reasoningSentBack: vendor !== undefined });
});

// m6: structured output with a schema that fits strict mode, and one with an optional field.
const textOf = (response) => response.content.filter((p) => p.type === 'text').map((p) => p.text).join('');
const parsed = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};
const keysOf = (value) => (value === undefined || value === null ? [] : Object.keys(value).sort().join(','));
const askName = { role: 'user', content: [{ type: 'text', text: 'Give the name Ada.' }] };
/** Sends a raw request with the schema and `strict: true`, and prints if the runtime accepts it. */
async function strictProbe(label, schema) {
  try {
    await raw({ ...toBody(model, { system: '', messages: [askName], maxOutputTokens: 1024 }), response_format: { type: 'json_schema', json_schema: { name: 'response', schema, strict: true } } });
    info(`m6: ${label}, strict true`, { accepted: true }, 'raw');
  } catch (error) {
    info(`m6: ${label}, strict true`, { accepted: false, ...errorOf(error) }, 'raw');
  }
}
await part('m6: structured output', async () => {
  const schema = { type: 'object', properties: { name: { type: 'string' }, score: { type: 'integer' } }, required: ['name', 'score'], additionalProperties: false };
  const response = await call({
    system: 'You rate customers from 1 to 10.',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Rate the customer Ada Lovelace, who pays on time.' }] }],
    responseSchema: schema,
    maxOutputTokens: 2048,
  });
  const text = textOf(response);
  const value = parsed(text);
  check('m6: response_format json_schema gives JSON that fits the schema',
    typeof value?.name === 'string' && Number.isInteger(value?.score) && keysOf(value) === 'name,score', { text: text.slice(0, 200) });

  const optional = { type: 'object', properties: { name: { type: 'string' }, note: { type: 'string' } }, required: ['name'], additionalProperties: false };
  try {
    const loose = await call({ system: '', messages: [askName], responseSchema: optional, maxOutputTokens: 1024 });
    info('m6: a schema with an optional field, strict false', { accepted: true, text: textOf(loose).slice(0, 120) });
  } catch (error) {
    info('m6: a schema with an optional field, strict false', { accepted: false, ...errorOf(error) });
  }
  await strictProbe('a schema with an optional field', optional);
});

// m6: the keywords that strict mode possibly refuses. Each raw probe sends one keyword with
// `strict: true`. Since #562, the adapter sends a schema with `minLength` or `default` with `strict: true`.
const nameWith = (keywords) => ({ type: 'object', properties: { name: { type: 'string', ...keywords } }, required: ['name'], additionalProperties: false });
await part('m6: strict keywords', async () => {
  await strictProbe('a schema with minLength', nameWith({ minLength: 1 }));
  await strictProbe('a schema with default', nameWith({ default: 'Ada' }));
}, 'raw');
await part('m6: a schema with minLength and default gives JSON that fits the schema', async () => {
  const schema = nameWith({ minLength: 1, default: 'Ada' });
  const text = textOf(await call({ system: '', messages: [askName], responseSchema: schema, maxOutputTokens: 1024 }));
  const value = parsed(text);
  check('m6: a schema with minLength and default gives JSON that fits the schema',
    typeof value?.name === 'string' && value.name.length > 0 && keysOf(value) === 'name', { strict: strictOf(schema), text: text.slice(0, 120) });
});

// m7: the cached tokens. The same long prompt goes twice. OpenAI caches a prompt of 1024 tokens or more.
await part('m7: cached tokens', async () => {
  const facts = Array.from({ length: 300 }, (_, i) => `Fact ${i + 1}: the customer number ${1000 + i} lives in city ${i % 17}.`).join('\n');
  // Part m7 sends the token field that the package chooses for baseUrl. Ollama ignores
  // max_completion_tokens, so a thinking model then writes until the timeout.
  const tokenField = new URL(baseUrl).origin === 'https://api.openai.com' ? 'max_completion_tokens' : 'max_tokens';
  const body = toBody(model, { system: facts, messages: [{ role: 'user', content: [{ type: 'text', text: 'Say OK.' }] }], maxOutputTokens: 256 }, { tokenField });
  const first = await raw(body);
  const second = await raw(body);
  info('m7: the usage of the first and the second call', { first: first.usage ?? null, second: second.usage ?? null }, 'raw');
}, 'raw');

// m8: the Responses API.
await part('m8: POST /responses', async () => {
  try {
    const response = await send(urlOf(baseUrl, '/responses'), {
      method: 'POST', headers: headersOf(credential), body: JSON.stringify({ model, input: 'Say hello.', max_output_tokens: 256 }), signal: signal(),
    });
    const body = await response.json();
    info('m8: POST /responses', { supported: true, status: body.status ?? null, outputTypes: (body.output ?? []).map((item) => item.type), usage: body.usage ?? null }, 'raw');
  } catch (error) {
    info('m8: POST /responses', { supported: false, ...errorOf(error) }, 'raw');
  }
}, 'raw');

// m9: a request that is longer than the context of the model. The first line holds a word that the model must repeat.
const words = Number(process.env.TRIAL_CONTEXT_WORDS ?? 0);
if (words > 0) {
  await part('m9: a too-long request', async () => {
    const filler = Array.from({ length: words }, (_, i) => `w${i % 1000}`).join(' ');
    const text = `The secret word is PELICAN.\n${filler}\nWhat is the secret word? Answer with the word only.`;
    try {
      const reply = await call({ system: '', messages: [{ role: 'user', content: [{ type: 'text', text }] }], maxOutputTokens: 256 });
      const answer = reply.content.filter((p) => p.type === 'text').map((p) => p.text).join('');
      info('m9: the too-long request', { error: null, promptTokens: reply.usage.inputTokens + reply.usage.cachedInputTokens, answer: answer.slice(0, 40), words });
    } catch (error) {
      check('m9: a too-long request gives invalid_input with context_too_long', error?.code === 'invalid_input' && error.details?.reason === 'context_too_long', errorOf(error));
    }
  });
}

// m10: a wrong key. A runtime that needs no key accepts it.
await part('m10: a wrong key', async () => {
  try {
    const wrong = 'sk-trial-0007-wrong';
    if (packageMode) await new lib.OpenAIModel({ model, baseUrl }).open(wrong);
    else await openModel({ baseUrl, model, credential: wrong, signal: signal() });
    info('m10: a wrong key', { accepted: true });
  } catch (error) {
    info('m10: a wrong key', { accepted: false, ...errorOf(error) });
  }
});

console.log(failures === 0 ? `RESULT ${runtime} [${adapterMode}]: all parts passed` : `RESULT ${runtime} [${adapterMode}]: ${failures} parts failed`);
process.exitCode = failures === 0 ? 0 : 1;
