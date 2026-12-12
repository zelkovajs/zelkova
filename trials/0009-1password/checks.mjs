// Trial 0009: the automated checks of issue #497. They need no network, no account and
// no token.
//
// 1. The client: @1password/sdk with a service account.
// 2. The reference form op://<vault>/<item>/[section/]<field>.
// 3. Read only: the adapter calls no write method.
// 4. The calls of an instance at startup and after that.
// 5. How Zelkova sees a change in 1Password: a check of the revision, and a reload.
// 6. Errors: a wrong token, a missing item, a rate limit, a network failure.
// 7. A fake secret store for the automated tests of the core.
// 8. manual.mjs against the fake, with the sketch and with the built package.
//
// Run: node checks.mjs
// The script prints one PASS, FAIL or INFO line for each result, and a RESULT line.
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { Secrets, createClient as sdkCreateClient } from '@1password/sdk';

import { FAKE_TOKEN, createFakeOnePassword, sdkError } from './fake-1password.mjs';
import { ZelkovaError, createOnePasswordSecretStore, secretStoreModule, validateReference } from './secret-1password.mjs';
import { createSecretWatch } from './secret-watch.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const run = promisify(execFile);
let failures = 0;
function check(name, ok, detail) {
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`);
}
function info(name, detail) {
  console.log(`INFO ${name} ${JSON.stringify(detail)}`);
}
async function failureOf(fn) {
  try {
    await fn();
    return null;
  } catch (error) {
    return error;
  }
}

const VAULTS = [
  {
    id: 'vlt00000000000000000000001',
    title: 'Zelkova',
    items: [
      { id: 'itm00000000000000000000001', title: 'crm-db', fields: [{ id: 'password', label: 'password', value: 'crm-secret-1' }] },
      {
        id: 'itm00000000000000000000002',
        title: 'Anthropic',
        fields: [
          { id: 'credential', label: 'credential', value: 'model-secret-1' },
          { id: 'f1', label: 'token', value: 'slack-secret-1', section: 'Slack app' },
        ],
      },
      { id: 'itm00000000000000000000003', title: 'twin', fields: [{ id: 'password', label: 'password', value: 'twin-a' }] },
      { id: 'itm00000000000000000000004', title: 'twin', fields: [{ id: 'password', label: 'password', value: 'twin-b' }] },
    ],
  },
];
const NO_WAIT = { sleep: async () => {} };
const storeFor = (fake, extra = {}) => createOnePasswordSecretStore({ token: FAKE_TOKEN, createClient: fake.createClient, ...NO_WAIT, ...extra });

// ---------------------------------------------------------------------------------
// Check 1: the client.
{
  const pnpm = join(here, 'node_modules', '.pnpm');
  const packages = readdirSync(pnpm).filter((name) => name !== 'node_modules' && name !== 'lock.yaml');
  let bytes = 0;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) bytes += statSync(path).size;
    }
  };
  walk(pnpm);
  const licences = packages.map((name) => {
    const [, scope, pkg] = name.match(/^(@[^+]+)\+([^@]+)@/) ?? [];
    return JSON.parse(readFileSync(join(pnpm, name, 'node_modules', scope, pkg, 'package.json'), 'utf8')).license;
  });
  info('check 1: @1password/sdk', { version: '0.6.0', packages: packages.length, licences, bytes });

  // A clean process: the import loads and compiles the WebAssembly core.
  const { stdout } = await run(process.execPath, [
    '--input-type=module',
    '-e',
    `const r0 = process.memoryUsage().rss; const t0 = performance.now();
     const { Secrets } = await import('@1password/sdk');
     Secrets.validateSecretReference('op://a/b/c');
     console.log(JSON.stringify({ importMs: Math.round(performance.now() - t0), rssMb: Math.round((process.memoryUsage().rss - r0) / 1e6) }));`,
  ], { cwd: here });
  info('check 1: the import of the SDK in a fresh process', JSON.parse(stdout));

  // The real SDK checks the form of the token before it sends a request.
  const realFetch = globalThis.fetch;
  let sent = 0;
  globalThis.fetch = async () => {
    sent += 1;
    throw new TypeError('fetch failed');
  };
  const messages = [];
  for (const auth of ['ops_bad', 'not-a-token', `ops_${Buffer.from('{}').toString('base64url')}`]) {
    const error = await failureOf(() => sdkCreateClient({ auth, integrationName: 'Zelkova', integrationVersion: '0' }));
    messages.push(error?.message);
  }
  globalThis.fetch = realFetch;
  check('check 1: the real SDK refuses a token of a wrong form with no HTTP request', sent === 0 && messages.every((m) => /token/.test(m)), { sent, messages });

  const missing = await failureOf(async () => secretStoreModule.create({ env: {} }));
  check('check 1: a missing OP_SERVICE_ACCOUNT_TOKEN fails before any call, and names the variable', missing?.code === 'invalid_input' && /OP_SERVICE_ACCOUNT_TOKEN/.test(missing.message), missing?.message);

  const fake = createFakeOnePassword(VAULTS);
  createOnePasswordSecretStore({ token: FAKE_TOKEN, createClient: fake.createClient });
  check('check 1: create() connects to nothing; the first call signs in', fake.state.calls.length === 0);

  const source = readFileSync(join(here, 'secret-1password.mjs'), 'utf8');
  const imports = [...source.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
  check('check 1: the adapter imports only @1password/sdk', JSON.stringify(imports) === '["@1password/sdk"]', imports);
}

// ---------------------------------------------------------------------------------
// Check 2: the reference form.
{
  const valid = [
    'op://Zelkova/crm-db/password',
    'op://Zelkova/Anthropic/Slack app/token',
    'op://My Vault/My Item/pass word',
    'op://vlt00000000000000000000001/itm00000000000000000000001/password',
  ];
  const invalid = ['op://Zelkova/crm-db', 'op://a/b/c/d/e', 'op://Zelkova/crm$db/password', 'OP://Zelkova/crm-db/password', 'https://Zelkova/crm-db/password', ''];
  const accepts = (ref) => {
    try {
      validateReference(ref);
      return true;
    } catch (error) {
      return error;
    }
  };
  check('check 2: the parser of the SDK accepts names with spaces, a section and IDs', valid.every((ref) => accepts(ref) === true));
  const otp = 'op://Zelkova/crm-db/one-time password?attribute=otp';
  let sdkAcceptsOtp = true;
  try {
    Secrets.validateSecretReference(otp);
  } catch {
    sdkAcceptsOtp = false;
  }
  const otpError = accepts(otp);
  check('check 2: the SDK accepts ?attribute=otp, but the adapter refuses each query', sdkAcceptsOtp && otpError?.code === 'invalid_input', otpError?.message);
  const refused = invalid.map((ref) => [ref, accepts(ref)]);
  check(
    'check 2: the parser refuses a reference with 2 or 5 parts, a "$", an upper-case "OP://" and a different scheme, with invalid_input',
    refused.every(([, error]) => error instanceof ZelkovaError && error.code === 'invalid_input'),
    refused.map(([ref, error]) => `${ref} -> ${error.message}`),
  );

  const fake = createFakeOnePassword(VAULTS);
  const store = storeFor(fake);
  const refs = ['op://zelkova/CRM-DB/Password', 'op://Zelkova/twin/password', 'op://Zelkova/itm00000000000000000000003/password'];
  const result = await store.read(refs);
  check('check 2: names match without case', result.get(refs[0]).value === 'crm-secret-1');
  const twin = result.get(refs[1]).error;
  check('check 2: two items with the same title fail with conflict, and the message asks for the ID', twin?.code === 'conflict' && /Use the ID/.test(twin.message), twin?.message);
  check('check 2: the ID form reads one of the two items', result.get(refs[2]).value === 'twin-a');
  check('check 2: a read gives the vault ID and the item ID', result.get(refs[0]).vaultId === VAULTS[0].id && result.get(refs[0]).itemId === 'itm00000000000000000000001');
  const raw = (await (await fake.createClient({ auth: FAKE_TOKEN })).secrets.resolveAll([refs[0], 'op://Zelkova/no-item/password'])).individualResponses;
  check(
    'check 2: as the real SDK, the fake gives error: null for a good read and content: null for a failed one',
    raw[refs[0]].error === null && raw['op://Zelkova/no-item/password'].content === null,
    raw,
  );
}

// ---------------------------------------------------------------------------------
// Check 3: read only.
{
  const fake = createFakeOnePassword(VAULTS);
  const store = storeFor(fake);
  await store.read(['op://Zelkova/crm-db/password']);
  await store.revision();
  store.status();
  const methods = [...new Set(fake.state.calls)];
  check('check 3: the adapter calls only the sign-in, secrets.resolveAll and vaults.list', JSON.stringify(methods) === '["signIn","resolveAll","vaults.list"]', methods);
  check('check 3: the adapter has no method that writes', JSON.stringify(Object.keys(store)) === '["id","validate","read","revision","status"]', Object.keys(store));
}

// ---------------------------------------------------------------------------------
// Check 4: the calls of an instance.
const REFERENCES = new Map([
  ['connection.crm-db', 'op://Zelkova/crm-db/password'],
  ['model.anthropic', 'op://Zelkova/Anthropic/credential'],
  ['identity.link.slack', 'op://Zelkova/Anthropic/Slack app/token'],
  ['connection.crm-db-copy', 'op://Zelkova/crm-db/password'],
  ['connection.reports', 'op://Zelkova/crm-db/password'],
]);
{
  const fake = createFakeOnePassword(VAULTS);
  const watch = createSecretWatch({ store: storeFor(fake), references: REFERENCES });
  await watch.start();
  check('check 4: startup with 5 names makes a sign-in, one vaults.list and one resolveAll', JSON.stringify(fake.state.calls) === '["signIn","vaults.list","resolveAll"]', fake.state.calls);
  fake.resetCalls();
  for (let i = 0; i < 10; i += 1) watch.use('connection.crm-db');
  check('check 4: use() makes no call', fake.state.calls.length === 0);
  await watch.check();
  check('check 4: a check with no change makes one vaults.list', JSON.stringify(fake.state.calls) === '["vaults.list"]', fake.state.calls);
  fake.resetCalls();
  fake.touch('Zelkova');
  await watch.check();
  check('check 4: a check after a change makes one vaults.list and one resolveAll', JSON.stringify(fake.state.calls) === '["vaults.list","resolveAll"]', fake.state.calls);

  // The limits of 1Password on 2026-12-10, from https://www.1password.dev/service-accounts/rate-limits/.
  const perDay = (minutes) => (24 * 60) / minutes;
  info('check 4: the checks for each day of one instance, for each interval', { '1 min': perDay(1), '5 min': perDay(5), '15 min': perDay(15), '60 min': perDay(60) });
  info('check 4: the read limits of a service account', {
    hourlyPerToken: { business: 10000, 'teams, families, individual': 1000 },
    dailyPerAccountReadAndWrite: { business: 50000, teams: 5000, 'families, individual': 1000 },
  });
}

// ---------------------------------------------------------------------------------
// Check 5: a change in 1Password.
{
  const fake = createFakeOnePassword(VAULTS);
  const changes = [];
  const errors = [];
  const watch = createSecretWatch({
    store: storeFor(fake),
    references: REFERENCES,
    onChange: (name) => changes.push(name),
    onError: (name, error) => errors.push([name, error.code]),
  });
  await watch.start();
  check('check 5: startup reads each name', watch.use('model.anthropic') === 'model-secret-1' && watch.use('identity.link.slack') === 'slack-secret-1');

  fake.setField('Zelkova', 'crm-db', 'password', 'crm-secret-2');
  const changed = await watch.check();
  check('check 5: a check after a new value gives each name of that reference, and no other name', JSON.stringify(changed.sort()) === '["connection.crm-db","connection.crm-db-copy","connection.reports"]', changed);
  check('check 5: use() then gives the new value', watch.use('connection.crm-db') === 'crm-secret-2');

  changes.length = 0;
  fake.touch('Zelkova');
  await watch.check();
  check('check 5: a change of a different field in the vault calls onChange for no name', changes.length === 0);

  fake.setField('Zelkova', 'Anthropic', 'credential', 'model-secret-2');
  fake.fail('resolveAll', sdkError('network'), 3);
  await watch.check();
  check('check 5: while the read fails, the old value stays in use', watch.use('model.anthropic') === 'model-secret-1' && errors.some(([n, c]) => n === null && c === 'source_unavailable'), errors);
  const later = await watch.check();
  check('check 5: the next check reads again, because the revision stayed old', JSON.stringify(later) === '["model.anthropic"]', later);

  // An administrator changes the value, and starts a reload at once.
  const quiet = createFakeOnePassword(VAULTS);
  const watch2 = createSecretWatch({ store: storeFor(quiet), references: REFERENCES });
  await watch2.start();
  quiet.setField('Zelkova', 'crm-db', 'password', 'crm-secret-3');
  const reloaded = await watch2.reload();
  check('check 5: a reload reads at once and gives the changed names', reloaded.includes('connection.crm-db') && watch2.use('connection.crm-db') === 'crm-secret-3');

  // An administrator deletes the item in 1Password.
  errors.length = 0;
  quiet.state.vaults[0].items = quiet.state.vaults[0].items.filter((i) => i.title !== 'crm-db');
  quiet.touch('Zelkova');
  const watch3Errors = [];
  const watch3 = createSecretWatch({ store: storeFor(quiet), references: REFERENCES, onError: (n, e) => watch3Errors.push([n, e.code]) });
  await watch3.start();
  check('check 5: an instance that starts after the delete has no value for the name', (await failureOf(async () => watch3.use('connection.crm-db')))?.code === 'not_found');
  await watch2.check();
  check('check 5: an instance that read the value before the delete keeps the old value', watch2.use('connection.crm-db') === 'crm-secret-3');
}

// ---------------------------------------------------------------------------------
// Check 6: errors.
{
  const ref = 'op://Zelkova/crm-db/password';
  const errorOf = async (setup, extra) => {
    const fake = createFakeOnePassword(VAULTS);
    setup(fake);
    const store = storeFor(fake, extra);
    const error = await failureOf(() => store.read([ref]));
    return { error, fake, store };
  };

  {
    const fake = createFakeOnePassword(VAULTS);
    const store = createOnePasswordSecretStore({ token: 'ops_wrong', createClient: fake.createClient, ...NO_WAIT });
    const error = await failureOf(() => store.read([ref]));
    check('check 6: a wrong token fails with unauthenticated, with no retry', error?.code === 'unauthenticated' && error.details.attempts === 1 && fake.state.calls.length === 1, {
      attempts: error?.details?.attempts,
      message: error?.message,
    });
  }
  {
    const { error } = await errorOf((f) => f.fail('resolveAll', sdkError('unauthenticated')));
    check('check 6: "you are not authenticated" fails with unauthenticated, with no retry', error?.code === 'unauthenticated' && error.details.attempts === 1);
  }
  {
    // The text of the failed sign-in in the manual run of 2026-12-12 (issue 718).
    const { error, fake, store } = await errorOf((f) => f.fail('signIn', new Error('authentication error: you are not authenticated')));
    const next = await failureOf(() => store.read([ref]));
    check(
      'check 6: a sign-in that fails with "you are not authenticated" gives unauthenticated; the next call signs in again',
      error?.code === 'unauthenticated' && error.details.attempts === 1 && next === null && JSON.stringify(fake.state.calls) === '["signIn","signIn","resolveAll"]',
      fake.state.calls,
    );
  }
  {
    const { error, fake } = await errorOf((f) => f.fail('resolveAll', sdkError('authExpired')));
    check('check 6: an expired session signs in again once, and the read succeeds', error === null && fake.state.signIns === 2);
  }
  {
    const { error, fake } = await errorOf((f) => f.fail('resolveAll', sdkError('badCredentials')));
    check('check 6: an HTTP 401 ("bad credentials") signs in again once, and the read succeeds', error === null && fake.state.signIns === 2);
  }
  {
    const { error, fake } = await errorOf((f) => f.fail('resolveAll', sdkError('badCredentials'), 2));
    check('check 6: a second HTTP 401 fails with unauthenticated', error?.code === 'unauthenticated' && fake.state.signIns === 2, error?.message);
  }
  {
    const { error } = await errorOf((f) => f.fail('resolveAll', sdkError('serverError'), 5));
    check('check 6: an HTTP 503 fails with source_unavailable after 3 attempts', error?.code === 'source_unavailable' && error.details.attempts === 3, error?.message);
  }
  {
    const { error, store } = await errorOf((f) => f.fail('resolveAll', sdkError('rateLimit'), 5));
    check('check 6: a rate limit fails with rate_limited, with no retry', error?.code === 'rate_limited' && error.details.attempts === 1, error?.message);
    check('check 6: status() then gives unavailable and the code, with no call', store.status().state === 'unavailable' && store.status().code === 'rate_limited');
  }
  {
    const { error } = await errorOf((f) => f.fail('resolveAll', sdkError('permission')));
    check('check 6: a permission failure fails with permission_denied', error?.code === 'permission_denied');
  }
  {
    const fake = createFakeOnePassword(VAULTS);
    const store = storeFor(fake);
    const result = await store.read([ref, 'op://Zelkova/no-item/password', 'op://Zelkova/crm-db']);
    check(
      'check 6: a missing item fails with not_found for that reference only; a wrong form is not sent',
      result.get(ref).value === 'crm-secret-1' &&
        result.get('op://Zelkova/no-item/password').error.code === 'not_found' &&
        result.get('op://Zelkova/crm-db').error.code === 'invalid_input' &&
        fake.state.calls.filter((c) => c === 'resolveAll').length === 1,
    );
  }
  {
    const { error, fake } = await errorOf((f) => f.fail('resolveAll', sdkError('network'), 2));
    check('check 6: two network failures, then a success on the third attempt', error === null && fake.state.calls.filter((c) => c === 'resolveAll').length === 3);
  }
  {
    const { error } = await errorOf((f) => f.fail('resolveAll', sdkError('unavailable'), 5));
    check('check 6: a service that stays unavailable fails with source_unavailable after 3 attempts', error?.code === 'source_unavailable' && error.details.attempts === 3);
  }
  {
    const { error, fake } = await errorOf((f) => f.fail('signIn', sdkError('network')));
    check('check 6: a failed sign-in is not kept; the next attempt signs in again', error === null && fake.state.signIns === 1 && fake.state.calls.filter((c) => c === 'signIn').length === 2);
  }
  {
    const started = Date.now();
    const { error } = await errorOf((f) => f.hang(5), { limits: { timeoutMs: 100, deadlineMs: 250, attempts: 3, backoffMs: 1 } });
    const ms = Date.now() - started;
    check('check 6: a call with no answer times out, and all attempts end within the deadline', error?.code === 'timeout' && ms < 400, { ms, attempts: error?.details?.attempts });
  }
  {
    const { error, fake } = await errorOf((f) => f.hang(1), { limits: { timeoutMs: 50, deadlineMs: 1000, attempts: 3, backoffMs: 1 } });
    check('check 6: a read with no answer keeps the signed-in client; the next attempt does not sign in again', error === null && fake.state.signIns === 1, fake.state.calls);
  }
  {
    const fake = createFakeOnePassword(VAULTS);
    fake.fail('resolveAll', new Error(`bad request with ${FAKE_TOKEN} in it`));
    const error = await failureOf(() => storeFor(fake).read([ref]));
    check('check 6: a message never holds the token', error !== null && !error.message.includes(FAKE_TOKEN) && error.message.includes('<token>'), error?.message);
  }
}

// ---------------------------------------------------------------------------------
// Check 7: a fake secret store for the tests of the core. It belongs in
// `@zelkovajs/adapter-kit/testing`. It reads from a map, and needs no SDK.
function createMemorySecretStore(values) {
  const map = new Map(Object.entries(values));
  let version = 1;
  const fail = () => {
    throw new ZelkovaError('source_unavailable', 'The fake secret store is not reachable.');
  };
  return {
    id: 'memory',
    reachable: true,
    validate() {},
    async read(refs) {
      if (!this.reachable) fail();
      return new Map(refs.map((ref) => [ref, map.has(ref) ? { value: map.get(ref) } : { error: new ZelkovaError('not_found', `No secret ${ref}.`) }]));
    },
    async revision() {
      if (!this.reachable) fail();
      return String(version);
    },
    status: () => ({ state: 'ok', code: null, at: null }),
    set(ref, value) {
      map.set(ref, value);
      version += 1;
    },
  };
}
{
  const memory = createMemorySecretStore({ 'op://Zelkova/crm-db/password': 'a' });
  const changes = [];
  const watch = createSecretWatch({ store: memory, references: new Map([['connection.crm-db', 'op://Zelkova/crm-db/password']]), onChange: (n) => changes.push(n) });
  await watch.start();
  memory.set('op://Zelkova/crm-db/password', 'b');
  memory.reachable = false;
  await watch.check();
  const kept = watch.use('connection.crm-db');
  memory.reachable = true;
  await watch.check();
  check('check 7: the fake store gives a change, and an unreachable store keeps the old value', kept === 'a' && watch.use('connection.crm-db') === 'b' && changes.length === 1);
}

{
  // One onChange that throws does not stop the notice of the other names.
  const memory = createMemorySecretStore({ 'op://v/a/f': '1', 'op://v/b/f': '1' });
  const notified = [];
  const failed = [];
  const watch = createSecretWatch({
    store: memory,
    references: new Map([['connection.a', 'op://v/a/f'], ['connection.b', 'op://v/b/f']]),
    onChange: (n) => {
      notified.push(n);
      if (n === 'connection.a') throw new Error('replace failed');
    },
    onError: (n, e) => failed.push([n, e.message]),
  });
  await watch.start();
  memory.set('op://v/a/f', '2');
  memory.set('op://v/b/f', '2');
  await watch.check();
  check('check 7: a failed onChange goes to onError, and the next name still gets onChange', JSON.stringify(notified) === '["connection.a","connection.b"]' && failed.length === 1, { notified, failed });
}
{
  // A slow check and a reload after it: the reload waits, so the old value does not come back.
  const memory = createMemorySecretStore({ 'op://v/a/f': 'a' });
  const realRead = memory.read.bind(memory);
  let slow = false;
  memory.read = async (refs) => {
    const result = await realRead(refs);
    if (slow) await new Promise((resolve) => setTimeout(resolve, 50));
    return result;
  };
  const watch = createSecretWatch({ store: memory, references: new Map([['connection.a', 'op://v/a/f']]) });
  await watch.start();
  memory.set('op://v/a/f', 'b');
  slow = true;
  const first = watch.check();
  memory.set('op://v/a/f', 'c');
  slow = false;
  const second = watch.reload();
  await Promise.all([first, second]);
  check('check 7: a check and a reload at the same time run one after the other', watch.use('connection.a') === 'c', watch.use('connection.a'));
}

// ---------------------------------------------------------------------------------
// Check 8: manual.mjs against the fake, with the sketch and with the built package.
const packageBuilt = existsSync(join(here, '..', '..', 'packages', 'secrets-op', 'dist', 'index.js'));
if (!packageBuilt) {
  info("check 8: the package mode did not run. In the repository root, run \"pnpm install\", then \"pnpm --filter '@zelkovajs/secrets-op...' build\"", null);
}
for (const adapter of packageBuilt ? ['sketch', 'package'] : ['sketch']) {
  for (const args of [[], ['after-change']]) {
    const env = { ...process.env, ZELKOVA_TRIAL_FAKE: '1', TRIAL_ADAPTER: adapter };
    const result = await run(process.execPath, ['manual.mjs', ...args], { cwd: here, env }).catch((error) => error);
    const output = result.stdout ?? '';
    const passed = output.includes('RESULT: all checks passed') && !output.includes(FAKE_TOKEN);
    check(`check 8: manual.mjs ${args.join(' ') || 'main'} in the ${adapter} mode passes against the fake`, passed && (adapter === 'sketch' || output.includes('packages/secrets-op/dist/index.js')), {
      lines: output.trim().split('\n').length,
      last: output.trim().split('\n').at(-1),
    });
  }
}

console.log(failures === 0 ? 'RESULT: all checks passed' : `RESULT: ${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
