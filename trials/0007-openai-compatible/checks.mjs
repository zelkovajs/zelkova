// Trial 0007: the automated checks of issue #478. They run the prototype `chat.mjs` and
// the `openai` SDK against a local fake server. The fake gives the reply shapes that the
// documentation of OpenAI, Ollama and vLLM states. `manual.mjs` checks the real runtimes.
// Item 8 runs `manual.mjs` in the prototype mode and in the package mode against a fake.
//
// Run: node checks.mjs
// The script prints one PASS, FAIL or INFO line for each result, and a RESULT line.
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import OpenAI from 'openai';
import { complete, isStrictSchema, openModel, TrialError, toBody, VENDOR } from './chat.mjs';

let failures = 0;
function check(name, ok, detail) {
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`);
}
function info(name, detail) {
  console.log(`INFO ${name} ${JSON.stringify(detail)}`);
}

// ---------------------------------------------------------------- the fake server

const queue = [];
const received = [];
const server = createServer((req, res) => {
  let text = '';
  req.on('data', (chunk) => { text += chunk; });
  req.on('end', () => {
    received.push({ method: req.method, url: req.url, headers: req.headers, body: text === '' ? undefined : JSON.parse(text) });
    const reply = queue.shift() ?? { status: 500, body: { error: { message: 'The fake has no reply.' } } };
    res.writeHead(reply.status, { 'content-type': 'application/json', ...(reply.headers ?? {}) });
    res.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body));
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;

function reply(status, body, headers) {
  queue.push({ status, body, headers });
}
function reset() {
  queue.length = 0;
  received.length = 0;
}
function chat(message, { finish = 'stop', usage = { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } } = {}) {
  return { id: 'chatcmpl-1', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: finish }], ...(usage === null ? {} : { usage }) };
}
async function failure(promise) {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return error;
  }
}

const lookup = {
  name: 'lookup_customer',
  description: 'Finds a customer by email.',
  inputSchema: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties: { email: { type: 'string' } }, required: ['email'], additionalProperties: false },
};
const base = { system: 'You help the sales team.', maxOutputTokens: 256 };
const ask = { role: 'user', content: [{ type: 'text', text: 'Who is ada@example.com?' }] };
const call = (options = {}) => ({ baseUrl, model: 'trial-model', credential: 'sk-trial', idempotencyKey: 'run_1:draft/turn-1', options, signal: AbortSignal.timeout(5000) });

// ---------------------------------------------------------------- item 1 and 2: one tool call, OpenAI shape

{
  reset();
  reply(200, chat({ content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup_customer', arguments: '{"email":"ada@example.com"}' } }] }, { finish: 'tool_calls' }));
  const first = await complete({ ...call(), request: { ...base, messages: [ask], tools: [lookup] } });
  const sent = received[0].body;
  check('item 2: the request offers the tool as a function, with no $schema and no tool_choice',
    sent.tools?.[0]?.type === 'function' && sent.tools[0].function.name === 'lookup_customer' && sent.tools[0].function.parameters.$schema === undefined && !('tool_choice' in sent),
    sent.tools);
  check('item 1: the request goes to POST /v1/chat/completions with the system prompt first',
    received[0].method === 'POST' && received[0].url === '/v1/chat/completions' && sent.messages[0].role === 'system',
    { url: received[0].url, roles: sent.messages.map((m) => m.role) });
  check('item 2: the reply gives one tool_call part with parsed input and the stop reason tool_calls',
    first.stopReason === 'tool_calls' && first.content.length === 1 && first.content[0].type === 'tool_call' && first.content[0].input.email === 'ada@example.com',
    first);

  reply(200, chat({ content: 'Ada Lovelace, a customer since 2024.' }));
  const second = await complete({
    ...call(),
    request: {
      ...base,
      tools: [lookup],
      messages: [ask, { role: 'assistant', content: first.content }, { role: 'tool', content: [{ type: 'tool_result', callId: 'call_1', content: '{"name":"Ada Lovelace"}', isError: false }] }],
    },
  });
  const loop = received[1].body.messages;
  check('item 2: the second turn sends the tool call back with JSON arguments, and the result as a tool message',
    loop[2].role === 'assistant' && loop[2].content === null && loop[2].tool_calls[0].function.arguments === '{"email":"ada@example.com"}' &&
      loop[3].role === 'tool' && loop[3].tool_call_id === 'call_1',
    loop.slice(2));
  check('item 2: the second turn ends with text and the stop reason end', second.stopReason === 'end' && second.content[0].text.startsWith('Ada'), second);
}

// Ollama gives `finish_reason: "stop"` with a tool call in some versions.
{
  reset();
  reply(200, chat({ content: '', tool_calls: [{ id: 'call_x', type: 'function', function: { name: 'lookup_customer', arguments: '{"email":"ada@example.com"}' } }] }));
  const response = await complete({ ...call(), request: { ...base, messages: [ask], tools: [lookup] } });
  check('item 2: a tool call with finish_reason stop still gives the stop reason tool_calls, and empty content gives no text part',
    response.stopReason === 'tool_calls' && response.content.length === 1, response);

  reply(200, chat({ content: null, tool_calls: [{ id: 'call_y', type: 'function', function: { name: 'lookup_customer', arguments: '{"email": ' } }] }, { finish: 'tool_calls' }));
  const broken = await complete({ ...call(), request: { ...base, messages: [ask], tools: [lookup] } });
  check('item 2: arguments that are not JSON stay a string, so the tool check refuses them with invalid_input', broken.content[0].input === '{"email": ', broken.content[0]);
  const back = toBody('m', { ...base, messages: [ask, { role: 'assistant', content: broken.content }] }).messages[2].tool_calls[0].function.arguments;
  check('item 2: the next turn sends such arguments back as the original text, not as a JSON string literal', back === '{"email": ', back);
}

// ---------------------------------------------------------------- item 2: structured output

{
  const strict = { $schema: 'x', type: 'object', properties: { name: { type: 'string' }, score: { type: 'number' } }, required: ['name', 'score'], additionalProperties: false };
  const optional = { type: 'object', properties: { name: { type: 'string' }, note: { type: 'string' } }, required: ['name'], additionalProperties: false };
  const request = { ...base, messages: [ask], responseSchema: strict };
  const body = toBody('m', request);
  check('item 2: a schema that fits strict mode goes as response_format json_schema with strict true',
    body.response_format?.type === 'json_schema' && body.response_format.json_schema.strict === true && body.response_format.json_schema.schema.$schema === undefined,
    body.response_format);
  check('item 2: a schema with an optional field goes with strict false (OpenAI refuses it with strict true)',
    toBody('m', { ...request, responseSchema: optional }).response_format.json_schema.strict === false && isStrictSchema(optional) === false);
  check('item 2: a nested object without additionalProperties false makes the schema not strict',
    isStrictSchema({ type: 'object', properties: { a: { type: 'object', properties: {} } }, required: ['a'], additionalProperties: false }) === false);
  check('item 3: with structuredOutput false the adapter sends no response_format', !('response_format' in toBody('m', request, { structuredOutput: false })));

  const list = { type: 'array', items: { type: 'string' } };
  const wrapped = toBody('m', { ...request, responseSchema: list }).response_format.json_schema;
  check('item 2: a schema with no object at the root goes into the property value of an object (OpenAI needs an object)',
    wrapped.schema.type === 'object' && wrapped.schema.properties.value.type === 'array' && wrapped.strict === true, wrapped);
  reset();
  reply(200, chat({ content: '{"value":["Ada","Grace"]}' }));
  const unwrapped = await complete({ ...call(), request: { ...request, responseSchema: list } });
  check('item 2: the adapter takes the value out of the reply of a wrapped schema', unwrapped.content[0].text === '["Ada","Grace"]', unwrapped.content);

  reset();
  reply(200, chat({ content: '{"name":"Ada","score":9}' }));
  const response = await complete({ ...call(), request });
  check('item 2: the structured reply comes back as one text part', JSON.parse(response.content[0].text).score === 9, response.content);
}

// ---------------------------------------------------------------- item 3: the token field and the temperature

{
  const request = { ...base, messages: [ask], temperature: 0.2 };
  check('item 3: the default token field is max_completion_tokens', toBody('m', request).max_completion_tokens === 256 && !('max_tokens' in toBody('m', request)));
  check('item 3: the option tokenField max_tokens sends max_tokens', toBody('m', request, { tokenField: 'max_tokens' }).max_tokens === 256);
  check('item 3: the adapter sends temperature only when the request has it', toBody('m', request).temperature === 0.2 && !('temperature' in toBody('m', { ...base, messages: [ask] })));
}

// ---------------------------------------------------------------- item 4: usage

{
  reset();
  reply(200, chat({ content: 'Hi' }, { usage: { prompt_tokens: 1200, completion_tokens: 40, total_tokens: 1240, prompt_tokens_details: { cached_tokens: 1024 } } }));
  const cached = await complete({ ...call(), request: { ...base, messages: [ask] } });
  check('item 4: cached_tokens are cachedInputTokens, and inputTokens excludes them (provider.ts costOf)',
    cached.usage.inputTokens === 176 && cached.usage.cachedInputTokens === 1024 && cached.usage.outputTokens === 40, cached.usage);

  reply(200, chat({ content: 'Hi' }, { usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15, prompt_tokens_details: null } }));
  const nullDetails = await complete({ ...call(), request: { ...base, messages: [ask] } });
  check('item 4: prompt_tokens_details null (vLLM without --enable-prompt-tokens-details) gives cachedInputTokens 0',
    nullDetails.usage.inputTokens === 12 && nullDetails.usage.cachedInputTokens === 0, nullDetails.usage);

  reply(200, chat({ content: 'Hi' }, { usage: null }));
  const none = await complete({ ...call(), request: { ...base, messages: [ask] } });
  check('item 4: a reply without usage gives zero tokens', none.usage.inputTokens === 0 && none.usage.outputTokens === 0, none.usage);
}

// ---------------------------------------------------------------- item 4: errors

async function errorOf(status, body, headers) {
  reset();
  reply(status, body, headers);
  return failure(complete({ ...call(), request: { ...base, messages: [ask] } }));
}
{
  const cases = [
    ['401 is source_unavailable with credential_rejected', [401, { error: { message: 'Incorrect API key provided.', type: 'invalid_request_error', code: 'invalid_api_key' } }], 'source_unavailable', 'credential_rejected'],
    ['429 with retry-after-ms is rate_limited with retryAfter', [429, { error: { message: 'Rate limit reached.', type: 'requests', code: 'rate_limit_exceeded' } }, { 'retry-after-ms': '1500', 'x-ratelimit-reset-requests': '1.5s' }], 'rate_limited', undefined, (e) => e.details.retryAfter === 1500],
    ['429 with retry-after in seconds gives retryAfter in milliseconds', [429, { error: { message: 'Slow down.' } }, { 'retry-after': '2' }], 'rate_limited', undefined, (e) => e.details.retryAfter === 2000],
    ['429 with insufficient_quota is source_unavailable with quota_exceeded, not rate_limited', [429, { error: { message: 'You exceeded your current quota.', type: 'insufficient_quota', code: 'insufficient_quota' } }], 'source_unavailable', 'quota_exceeded'],
    ['OpenAI 400 context_length_exceeded is invalid_input with context_too_long', [400, { error: { message: "This model's maximum context length is 128000 tokens. However, your messages resulted in 130000 tokens.", type: 'invalid_request_error', param: 'messages', code: 'context_length_exceeded' } }], 'invalid_input', 'context_too_long'],
    ['vLLM 400 "maximum context length" is invalid_input with context_too_long', [400, { error: { message: "This model's maximum context length is 4096 tokens. However, you requested 5000 tokens (4744 in the messages, 256 in the completion).", type: 'BadRequestError', param: null, code: 400 } }], 'invalid_input', 'context_too_long'],
    ['the older vLLM body { object: error, message } is read too', [400, { object: 'error', message: "This model's maximum context length is 4096 tokens.", type: 'BadRequestError', code: 400 }], 'invalid_input', 'context_too_long'],
    ['Ollama { error: "... does not support tools" } is invalid_input', [400, { error: 'registry.ollama.ai/library/gemma3:1b does not support tools' }], 'invalid_input', undefined, (e) => /does not support tools/.test(e.message)],
    ['vLLM 400 for tools without --enable-auto-tool-choice is invalid_input', [400, { error: { message: '"auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set', type: 'BadRequestError', code: 400 } }], 'invalid_input'],
    ['404 for an unknown model is not_found', [404, { error: { message: 'The model `nope` does not exist.', type: 'invalid_request_error', code: 'model_not_found' } }], 'not_found'],
    ['403 is source_unavailable with permission_refused', [403, { error: { message: 'The project has no access to the model.' } }], 'source_unavailable', 'permission_refused'],
    ['408 is timeout', [408, { error: { message: 'Request timeout.' } }], 'timeout'],
    ['413 is invalid_input with context_too_long', [413, 'Request Entity Too Large'], 'invalid_input', 'context_too_long'],
    ['500 is source_unavailable', [500, { error: { message: 'The server had an error.' } }], 'source_unavailable'],
    ['503 is source_unavailable', [503, 'Service Unavailable'], 'source_unavailable'],
  ];
  for (const [name, args, code, reason, extra] of cases) {
    const error = await errorOf(...args);
    check(`item 4: ${name}`, error instanceof TrialError && error.code === code && (reason === undefined || error.details?.reason === reason) && (extra === undefined || extra(error)),
      error instanceof TrialError ? { code: error.code, details: error.details } : String(error));
  }
  const refused = await failure(complete({ ...call(), baseUrl: 'http://127.0.0.1:9/v1', request: { ...base, messages: [ask] } }));
  check('item 4: a refused connection is source_unavailable with connection_failed', refused?.code === 'source_unavailable' && refused.details.reason === 'connection_failed', refused?.details);

  reset();
  reply(200, chat({ content: null, refusal: 'I cannot help with that.' }));
  const refusal = await failure(complete({ ...call(), request: { ...base, messages: [ask] } }));
  check('item 4: a refusal of the model is non_retryable with model_refused', refusal?.code === 'non_retryable' && refusal.details.reason === 'model_refused', refusal?.details);

  reply(200, chat({ content: '' }, { finish: 'content_filter' }));
  const filtered = await failure(complete({ ...call(), request: { ...base, messages: [ask] } }));
  check('item 4: finish_reason content_filter is non_retryable with content_filtered', filtered?.code === 'non_retryable' && filtered.details.reason === 'content_filtered', filtered?.details);

  const controller = new AbortController();
  controller.abort();
  const aborted = await failure(complete({ ...call(), signal: controller.signal, request: { ...base, messages: [ask] } }));
  check('item 4: an aborted signal is cancelled', aborted?.code === 'cancelled', aborted?.code);
}

// ---------------------------------------------------------------- item 5: reasoning in vendor parts

for (const field of ['reasoning', 'reasoning_content']) {
  reset();
  reply(200, chat({ content: null, [field]: 'The user wants a lookup.', tool_calls: [{ id: 'call_r', type: 'function', function: { name: 'lookup_customer', arguments: '{"email":"ada@example.com"}' } }] }, { finish: 'tool_calls' }));
  const first = await complete({ ...call(), request: { ...base, messages: [ask], tools: [lookup] } });
  check(`item 5: the field ${field} becomes a vendor part of the vendor ${VENDOR} before the tool call`,
    first.content[0].type === 'vendor' && first.content[0].vendor === VENDOR && first.content[0].data.field === field && first.content[1].type === 'tool_call',
    first.content[0]);
  reply(200, chat({ content: 'Done.' }));
  await complete({
    ...call(),
    request: { ...base, tools: [lookup], messages: [ask, { role: 'assistant', content: first.content }, { role: 'tool', content: [{ type: 'tool_result', callId: 'call_r', content: '{}', isError: false }] }] },
  });
  const back = received[1].body.messages[2];
  check(`item 5: the next turn sends the reasoning back in the field ${field}`, back[field] === 'The user wants a lookup.', back);
}
{
  const body = toBody('m', { ...base, messages: [ask, { role: 'assistant', content: [{ type: 'vendor', vendor: 'anthropic', data: { type: 'thinking' } }, { type: 'text', text: 'Hi' }] }] });
  check('item 5: a vendor part of a different vendor sends nothing', body.messages[2].content === 'Hi' && Object.keys(body.messages[2]).length === 2, body.messages[2]);
}

// ---------------------------------------------------------------- item 6: credentials, baseUrl and open

{
  reset();
  reply(200, chat({ content: 'Hi' }));
  await complete({ ...call(), credential: null, request: { ...base, messages: [ask] } });
  check('item 6: with no credential the adapter sends no Authorization header', !('authorization' in received[0].headers), Object.keys(received[0].headers));
  check('item 6: the adapter sends the idempotency key as Idempotency-Key', received[0].headers['idempotency-key'] === 'run_1:draft/turn-1');

  reply(200, chat({ content: 'Hi' }));
  await complete({ ...call(), baseUrl: `${baseUrl}/`, request: { ...base, messages: [ask] } });
  check('item 6: with a credential the adapter sends a bearer token, and a baseUrl with a final slash works',
    received[1].headers.authorization === 'Bearer sk-trial' && received[1].url === '/v1/chat/completions', received[1].url);

  reply(200, { object: 'list', data: [{ id: 'Qwen/Qwen3-8B', object: 'model', owned_by: 'vllm', max_model_len: 32768 }] });
  const entry = await openModel({ baseUrl, model: 'Qwen/Qwen3-8B', credential: null });
  check('item 3: open reads the model from GET /v1/models, and the vLLM entry has max_model_len', received[2].url === '/v1/models' && entry.max_model_len === 32768, entry);

  reply(200, { object: 'list', data: [{ id: 'llama3.1:latest', object: 'model', owned_by: 'library' }] });
  const tagless = await openModel({ baseUrl, model: 'llama3.1', credential: null });
  check('item 6: open finds the Ollama entry llama3.1:latest for the model llama3.1', tagless.id === 'llama3.1:latest', tagless);

  reply(200, { object: 'list', data: [{ id: 'gpt-5.5', object: 'model', owned_by: 'system' }] });
  const missing = await failure(openModel({ baseUrl, model: 'gpt-nope', credential: 'sk-trial' }));
  check('item 6: open with an unknown model is source_unavailable with model_not_found', missing?.code === 'source_unavailable' && missing.details.reason === 'model_not_found', missing?.details);

  reply(401, { error: { message: 'Incorrect API key provided.', code: 'invalid_api_key' } });
  const rejected = await failure(openModel({ baseUrl, model: 'gpt-5.5', credential: 'sk-wrong' }));
  check('item 6: open with a rejected key is source_unavailable with credential_rejected', rejected?.details?.reason === 'credential_rejected', rejected?.details);
}

// ---------------------------------------------------------------- item 7: the openai SDK

{
  const saved = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  let noKey;
  try {
    new OpenAI({ baseURL: baseUrl });
  } catch (error) {
    noKey = error.message.slice(0, 80);
  }
  if (saved !== undefined) process.env.OPENAI_API_KEY = saved;
  check('item 7: the SDK refuses to start with no apiKey, so a runtime without a key needs a dummy key', noKey !== undefined, noKey);

  reset();
  const sdk = new OpenAI({ baseURL: baseUrl, apiKey: 'unused', maxRetries: 0 });
  reply(200, chat({ content: null, reasoning: 'Look it up.', tool_calls: [{ id: 'call_s', type: 'function', function: { name: 'lookup_customer', arguments: '{"email":"ada@example.com"}' } }] }, { finish: 'tool_calls' }));
  const completion = await sdk.chat.completions.create({ model: 'm', messages: [{ role: 'user', content: 'Who is ada@example.com?' }], tools: [{ type: 'function', function: { name: 'lookup_customer', parameters: lookup.inputSchema } }] });
  check('item 7: the SDK sends Authorization: Bearer with the dummy key', received[0].headers.authorization === 'Bearer unused');
  check('item 7: the SDK passes the non-standard field reasoning through untyped', completion.choices[0].message.reasoning === 'Look it up.');
  info('item 7: the headers that the SDK adds', Object.keys(received[0].headers).filter((name) => name.startsWith('x-stainless')));

  reply(429, { error: { message: 'Rate limit reached.', code: 'rate_limit_exceeded' } }, { 'retry-after-ms': '800' });
  const error = await failure(sdk.chat.completions.create({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }));
  check('item 7: an SDK error has status, code and the headers, so either client can map the error table',
    error instanceof OpenAI.RateLimitError && error.status === 429 && error.code === 'rate_limit_exceeded' && error.headers.get('retry-after-ms') === '800',
    { status: error?.status, code: error?.code });

  const require = createRequire(import.meta.url);
  const root = join(dirname(require.resolve('openai')), '.');
  const size = (path) => statSync(path).isDirectory() ? readdirSync(path).reduce((sum, name) => sum + size(join(path, name)), 0) : statSync(path).size;
  const pkg = JSON.parse(await (await import('node:fs/promises')).readFile(join(root, 'package.json'), 'utf8'));
  info('item 7: the openai package', { version: pkg.version, license: pkg.license, dependencies: Object.keys(pkg.dependencies ?? {}).length, bytes: size(root) });
}

// ---------------------------------------------------------------- item 8: manual.mjs against a fake

{
  // This fake answers from the request, not from a queue: a tool call, the text after the
  // tool result, JSON for a response_format and plain text for each other request.
  const fake = createServer((req, res) => {
    let text = '';
    req.on('data', (chunk) => { text += chunk; });
    req.on('end', () => {
      const body = text === '' ? {} : JSON.parse(text);
      const answer = (value) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      if (req.url === '/v1/models') return answer({ object: 'list', data: [{ id: 'trial-model', object: 'model' }] });
      if (req.url === '/v1/responses') return answer({ status: 'completed', output: [{ type: 'message' }], usage: null });
      const answered = body.messages?.some((m) => m.role === 'tool');
      if (body.tools !== undefined && !answered) {
        return answer(chat({ content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup_customer', arguments: '{"email":"ada@example.com"}' } }] }, { finish: 'tool_calls' }));
      }
      const properties = body.response_format?.json_schema?.schema?.properties;
      const content = properties === undefined ? (answered ? 'The name is Ada Lovelace.' : 'Hello.')
        : JSON.stringify('score' in properties ? { name: 'Ada Lovelace', score: 9 } : { name: 'Ada' });
      return answer(chat({ content }));
    });
  });
  await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
  const env = { ...process.env, TRIAL_RUNTIME: 'other', TRIAL_BASE_URL: `http://127.0.0.1:${fake.address().port}/v1`, TRIAL_MODEL: 'trial-model' };
  delete env.TRIAL_API_KEY;
  delete env.TRIAL_CONTEXT_WORDS;
  const here = dirname(fileURLToPath(import.meta.url));
  const run = (mode) => new Promise((resolve) => {
    execFile(process.execPath, [join(here, 'manual.mjs')], { env: { ...env, TRIAL_ADAPTER: mode }, encoding: 'utf8' }, (error, stdout, stderr) => {
      resolve({ code: error === null ? 0 : error.code, out: stdout + stderr });
    });
  });

  let modes = ['prototype', 'package'];
  try {
    createRequire(join(here, '..', '..', 'examples', 'monthly-sales-report', 'package.json')).resolve('@zelkovajs/model-openai');
  } catch {
    modes = ['prototype'];
    info("item 8: the package mode did not run. In the repository root, run \"pnpm install\", then \"pnpm --filter '@zelkovajs/model-openai...' build\"", null);
  }
  for (const mode of modes) {
    const { code, out } = await run(mode);
    const lines = out.split('\n').filter((l) => l !== '');
    const has = (prefix) => lines.some((l) => l.startsWith(prefix));
    check(`item 8: manual.mjs in the ${mode} mode passes m5, m6 and the strict keywords against the fake; each line names the mode`,
      code === 0 && !has('FAIL') && lines.every((l) => l.includes(`[${mode}`))
        && has(`PASS other [${mode}] m5: the next turn`) && has(`PASS other [${mode}] m6: a schema with minLength and default`)
        && has(`INFO other [${mode} raw] m6: a schema with minLength, strict true`) && has(`INFO other [${mode} raw] m6: a schema with default, strict true`)
        && (mode === 'prototype' || out.includes('packages/model-openai/dist/index.js')),
      { code, other: lines.filter((l) => !/^(PASS|INFO|RESULT)/.test(l)) });
  }
  fake.close();
}

server.close();
console.log(failures === 0 ? 'RESULT: all checks passed' : `RESULT: ${failures} checks failed`);
process.exitCode = failures === 0 ? 0 : 1;
