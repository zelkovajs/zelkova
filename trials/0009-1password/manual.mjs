// Trial 0009: the manual check 8 against a real 1Password vault. A person runs it.
//
//   node manual.mjs                 parts 8a to 8j
//   node manual.mjs after-change    part 8k, after a person changes the value in 1Password
//   TRIAL_ADAPTER=package node manual.mjs    the same parts, with the package
//
// The script reads these variables. README.md states the steps.
//
// - OP_SERVICE_ACCOUNT_TOKEN: the token of the service account. The script never
//   prints it and never writes it to a file.
// - ZELKOVA_TRIAL_REF: the reference of a test field, for example
//   op://Zelkova Trial/trial-secret/password.
// - ZELKOVA_TRIAL_REVOKED_TOKEN (optional): the token of a deleted service account.
// - ZELKOVA_TRIAL_FAKE=1: the script uses the fake of fake-1password.mjs in place of
//   1Password. checks.mjs uses it. The parts that need the network of the SDK then
//   print an INFO line and do nothing.
// - TRIAL_ADAPTER: `sketch` (the default) tests the sketch secret-1password.mjs.
//   `package` tests the built package @zelkovajs/secrets-op in packages/secrets-op/dist.
//   The package then uses its own `createClient` and its own copy of the SDK. Only
//   the fake mode gives the package the `createClient` of the fake.
//
// The script prints no secret value. It prints the length of the value and the first
// 16 hex digits of its SHA-256. It counts the HTTP requests of the SDK: the SDK sends
// each request with the global fetch of Node.js.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createClient as sdkCreateClient } from '@1password/sdk';

import { FAKE_TOKEN, createFakeOnePassword } from './fake-1password.mjs';

const fakeMode = process.env.ZELKOVA_TRIAL_FAKE === '1';
const mode = process.argv[2] ?? 'main';
const adapterMode = process.env.TRIAL_ADAPTER || 'sketch';
if (adapterMode !== 'sketch' && adapterMode !== 'package') {
  console.error(`TRIAL_ADAPTER "${adapterMode}" is not known. Use sketch or package.`);
  process.exit(2);
}
const packageMode = adapterMode === 'package';
const stateFile = join(tmpdir(), `zelkova-trial-0009${packageMode ? '-package' : ''}${fakeMode ? '-fake' : ''}.json`);

// The sketch, or the built package.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PACKAGE_FILE = join(ROOT, 'packages', 'secrets-op', 'dist', 'index.js');
let lib;
if (packageMode) {
  if (!existsSync(PACKAGE_FILE)) {
    console.error(`${relative(ROOT, PACKAGE_FILE)} does not exist. In the repository root, run "pnpm install", then "pnpm --filter '@zelkovajs/secrets-op...' build".`);
    process.exit(2);
  }
  lib = await import(pathToFileURL(PACKAGE_FILE).href);
  const { version } = JSON.parse(readFileSync(join(dirname(PACKAGE_FILE), '..', 'package.json'), 'utf8'));
  console.log(`INFO 8: the adapter package ${JSON.stringify({ file: relative(ROOT, PACKAGE_FILE), version })}`);
} else {
  lib = await import('./secret-1password.mjs');
}

let failures = 0;
const lines = [];
const secrets = new Set(); // each token and value, for the last check
function out(line) {
  lines.push(line);
  console.log(line);
}
function check(name, ok, detail) {
  if (!ok) failures += 1;
  out(`${ok ? 'PASS' : 'FAIL'} ${name}${detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`);
}
function info(name, detail) {
  out(`INFO ${name} ${JSON.stringify(detail)}`);
}
const short = (value) => ({ length: value.length, sha256: createHash('sha256').update(value).digest('hex').slice(0, 16) });

// The fake, with one vault that holds the test item.
const fake = createFakeOnePassword([
  {
    id: 'fakevault0000000000000000a',
    title: 'Zelkova Trial',
    items: [{ id: 'fakeitem00000000000000000a', title: 'trial-secret', fields: [{ id: 'password', label: 'password', value: 'fake-value-1-abcdefghijkl' }] }],
  },
]);

const token = fakeMode ? FAKE_TOKEN : process.env.OP_SERVICE_ACCOUNT_TOKEN;
const ref = fakeMode ? 'op://Zelkova Trial/trial-secret/password' : process.env.ZELKOVA_TRIAL_REF;
if (!token || !ref) {
  console.error('Set OP_SERVICE_ACCOUNT_TOKEN and ZELKOVA_TRIAL_REF. README.md states the steps.');
  process.exit(2);
}
secrets.add(token);
const createClient = fakeMode ? fake.createClient : sdkCreateClient;

// Counts each HTTP request of the SDK. It records the method, the host and the path,
// with each ID of 26 characters replaced. It records no header and no body.
const realFetch = globalThis.fetch;
let requests = [];
let fetchMode = 'real';
globalThis.fetch = (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  const method = init?.method ?? input?.method ?? 'GET';
  requests.push(`${method} ${url.host}${url.pathname.replace(/[a-z0-9]{26}/g, '<id>')}`);
  if (fetchMode === 'throw') return Promise.reject(new TypeError('fetch failed'));
  if (fetchMode === 'hang') return new Promise(() => {});
  if (typeof fetchMode === 'number') {
    const answer = new Response(JSON.stringify({ status: fetchMode }), { status: fetchMode, headers: { 'content-type': 'application/json' } });
    // A Response that the script makes has an empty url. The SDK parses the url of each
    // answer, and an empty one makes its WebAssembly code throw outside the promise.
    Object.defineProperty(answer, 'url', { value: url.href });
    return Promise.resolve(answer);
  }
  return realFetch(input, init);
};
const take = () => {
  const taken = requests;
  requests = [];
  return taken;
};
const network = (name) => {
  if (!fakeMode) return true;
  info(name, 'skipped in the fake mode: the fake sends no HTTP request');
  return false;
};

// Makes a store of the sketch or of the package. Out of the fake mode, the package gets
// no `createClient`, so it uses its own. The package has no `integrationVersion`: it
// sends its own version.
function makeStore(t, limits) {
  if (!packageMode) return lib.createOnePasswordSecretStore({ token: t, createClient, integrationVersion: 'trial-0009', limits });
  return lib.createOnePasswordSecretStore({
    token: t,
    ...(fakeMode ? { createClient } : {}),
    ...(limits ? { timeoutMs: limits.timeoutMs, attempts: limits.attempts, deadlineMs: limits.deadlineMs, baseDelayMs: limits.backoffMs } : {}),
  });
}
const store = makeStore(token);
// A store with short limits, for the parts that replace fetch.
const quickStore = (t = token) => makeStore(t, { timeoutMs: 5_000, attempts: 3, deadlineMs: 15_000, backoffMs: 100 });
const time = async (fn) => {
  const started = performance.now();
  const result = await fn();
  return { result, ms: Math.round(performance.now() - started) };
};
const failureOf = async (fn) => {
  try {
    await fn();
    return null;
  } catch (error) {
    return error;
  }
};

async function main() {
  info('8: mode', { adapter: adapterMode, fake: fakeMode, sdk: '@1password/sdk 0.6.0', node: process.version });

  // 8a: the first call signs in. revision() is the cheapest call of the adapter.
  {
    const { result: revision, ms } = await time(() => store.revision());
    const taken = take();
    check('8a: the sign-in and the first revision succeed', typeof revision === 'string' && revision.length > 0, { ms });
    if (network('8a: the HTTP requests of the sign-in and one vaults.list')) info('8a: the HTTP requests of the sign-in and one vaults.list', { count: taken.length, requests: taken });
  }

  // 8b: one read of the test reference.
  let first;
  {
    const { result, ms } = await time(() => store.read([ref]));
    const taken = take();
    first = result.get(ref);
    if (first.value !== undefined) secrets.add(first.value);
    check('8b: the read of the test reference gives a value', first.value !== undefined, {
      ms,
      ...(first.value !== undefined ? { ...short(first.value), vaultId: first.vaultId, itemId: first.itemId } : { error: first.error?.message }),
    });
    if (network('8b: the HTTP requests of one read')) info('8b: the HTTP requests of one read', { count: taken.length, requests: taken });
    if (first.value === undefined) return;
    if (first.value.length < 12) info('8b: the value has fewer than 12 characters, so the last check can match text by chance', first.value.length);
    const revision = await store.revision();
    take();
    writeFileSync(stateFile, JSON.stringify({ ref, digest: short(first.value).sha256, revision }), { mode: 0o600 });
    info('8b: the state file for after-change', stateFile);
  }

  // 8c: the ID form and a different letter case give the same value. One read of three references.
  {
    const field = ref.slice('op://'.length).split('/').slice(2).join('/');
    // The package gives no vault ID and no item ID. So in package mode, one direct call
    // of the SDK, outside the package, gets them.
    let ids = first;
    if (packageMode) {
      const answer = await (await sdkClient()).secrets.resolveAll([ref]);
      ids = answer.individualResponses[ref]?.content ?? {};
      take();
      info('8c: the package gives no IDs, so a direct call of the SDK got them', { found: ids.vaultId !== undefined && ids.itemId !== undefined });
    }
    const idRef = `op://${ids.vaultId}/${ids.itemId}/${field}`;
    const upperRef = ref.replace(/^op:\/\/([^/]+)/, (_, vault) => `op://${vault.toUpperCase()}`);
    const { result, ms } = await time(() => store.read([ref, idRef, upperRef]));
    const taken = take();
    const digests = [ref, idRef, upperRef].map((r) => (result.get(r).value === undefined ? result.get(r).error.message : short(result.get(r).value).sha256));
    check('8c: the ID form and an upper-case vault name give the same value', new Set(digests).size === 1, { ms, digests });
    if (network('8c: the HTTP requests of one read of three references')) info('8c: the HTTP requests of one read of three references', { count: taken.length, requests: taken });
  }

  // 8d: a missing vault, item and field fail one by one. The good reference in the same call still reads.
  {
    const [vault, item] = ref.slice('op://'.length).split('/');
    const missing = {
      vaultNotFound: 'op://zelkova-trial-no-vault/x/password',
      itemNotFound: `op://${vault}/zelkova-trial-no-item/password`,
      fieldNotFound: `op://${vault}/${item}/zelkova-trial-no-field`,
    };
    const result = await store.read([ref, ...Object.values(missing)]);
    const taken = take();
    check('8d: the good reference still reads in the same call', result.get(ref).value !== undefined);
    for (const [reason, missingRef] of Object.entries(missing)) {
      const error = result.get(missingRef).error;
      check(`8d: a reference with ${reason} fails with not_found`, error?.code === 'not_found' && error.details.reason === reason, {
        code: error?.code,
        message: error?.message,
      });
    }
    if (network('8d: the HTTP requests of one read of four references')) info('8d: the HTTP requests of one read of four references', { count: taken.length, requests: taken });
  }

  // 8e: two revisions with no change give the same text.
  {
    const a = await store.revision();
    const b = await store.revision();
    const taken = take();
    check('8e: two revisions with no change are equal', a === b, { revision: a });
    if (network('8e: the HTTP requests of two revisions')) info('8e: the HTTP requests of two revisions', { count: taken.length, requests: taken });
  }

  // 8f: a wrong token. The script changes one character in the middle of the token, in memory only.
  {
    const middle = Math.floor(token.length / 2);
    const wrong = token.slice(0, middle) + (token[middle] === 'A' ? 'B' : 'A') + token.slice(middle + 1);
    secrets.add(wrong);
    const error = await failureOf(() => quickStore(wrong).revision());
    const taken = take();
    check('8f: a wrong token fails with unauthenticated, and the message holds no token', error?.code === 'unauthenticated' && !error.message.includes(wrong), {
      code: error?.code,
      attempts: error?.details?.attempts,
      message: error?.message,
      requests: taken.length,
    });
  }
  const revoked = process.env.ZELKOVA_TRIAL_REVOKED_TOKEN;
  if (revoked && !fakeMode) {
    secrets.add(revoked);
    const error = await failureOf(() => quickStore(revoked).revision());
    const taken = take();
    check('8f: the token of a deleted service account fails with unauthenticated', error?.code === 'unauthenticated' && !error.message.includes(revoked), {
      code: error?.code,
      message: error?.message,
      requests: taken.length,
    });
  } else {
    info('8f: no ZELKOVA_TRIAL_REVOKED_TOKEN, so the check of a deleted service account did not run', null);
  }

  // 8g to 8j replace the fetch of Node.js after the sign-in. They show what the SDK does
  // with each failure. An HTTP status in 8i is an answer of this script, not of 1Password.
  if (network('8g-8j: the failures of fetch')) {
    const signedIn = quickStore();
    await signedIn.revision();
    // Sign in the raw client now. Otherwise its first call signs in while fetch fails.
    await sdkRead(ref);
    take();

    fetchMode = 'throw';
    const network1 = await time(() => failureOf(() => signedIn.read([ref])));
    const raw = await failureOf(() => sdkRead(ref));
    fetchMode = 'real';
    take();
    check('8g: a network failure is retried, then fails with source_unavailable', network1.result?.code === 'source_unavailable' && network1.result.details.attempts === 3, {
      ms: network1.ms,
      code: network1.result?.code,
      attempts: network1.result?.details?.attempts,
      message: network1.result?.message,
    });
    info('8g: the error of the SDK itself', { class: raw?.constructor?.name, message: raw?.message });

    for (const status of [401, 429, 503]) {
      fetchMode = status;
      const { result: error, ms } = await time(() => failureOf(() => signedIn.read([ref])));
      const rawError = await failureOf(() => sdkRead(ref));
      fetchMode = 'real';
      take();
      const expected = { 401: 'unauthenticated', 429: 'rate_limited', 503: 'source_unavailable' }[status];
      check(`8h: an HTTP ${status} answer fails with ${expected}`, error?.code === expected, {
        ms,
        code: error?.code,
        attempts: error?.details?.attempts,
        message: error?.message,
      });
      info(`8h: the error of the SDK itself for HTTP ${status}`, { class: rawError?.constructor?.name, message: rawError?.message });
    }

    // The adapter has its own timeout of 5 s here. The SDK itself gets 65 s.
    fetchMode = 'hang';
    const hang = await time(() => failureOf(() => signedIn.read([ref])));
    check('8i: a request with no answer fails with timeout within the deadline', hang.result?.code === 'timeout' && hang.ms < 17_000, {
      ms: hang.ms,
      code: hang.result?.code,
      attempts: hang.result?.details?.attempts,
    });
    const own = await time(() =>
      Promise.race([failureOf(() => sdkRead(ref)), new Promise((resolve) => setTimeout(() => resolve('no answer in 65 s'), 65_000))]),
    );
    fetchMode = 'real';
    take();
    info('8i: the SDK itself with a request that gets no answer', {
      ms: own.ms,
      result: typeof own.result === 'string' ? own.result : { class: own.result?.constructor?.name, message: own.result?.message },
    });

    const after = await failureOf(() => signedIn.read([ref]));
    check('8j: after the failures, the same client reads again', after === null);
    take();
  }
}

// A client of the SDK, with no adapter around it.
let rawClient;
async function sdkClient() {
  rawClient ??= await createClient({ auth: token, integrationName: 'Zelkova trial', integrationVersion: '0009' });
  return rawClient;
}
// One read with that client.
async function sdkRead(r) {
  return (await sdkClient()).secrets.resolve(r);
}

async function afterChange() {
  let saved;
  try {
    saved = JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch {
    console.error(`No state file ${stateFile}. Run "node manual.mjs" first.`);
    process.exit(2);
  }
  if (saved.ref !== ref) {
    console.error('ZELKOVA_TRIAL_REF is not the reference of the first run.');
    process.exit(2);
  }
  // In the fake mode, the script makes the change of the person itself.
  if (fakeMode) fake.setField('Zelkova Trial', 'trial-secret', 'password', 'fake-value-2-abcdefghijkl');
  const revision = await store.revision();
  const result = (await store.read([ref])).get(ref);
  if (result.value !== undefined) secrets.add(result.value);
  take();
  check('8k: the revision changed after the change in 1Password', revision !== saved.revision, { before: saved.revision, after: revision });
  check('8k: the read gives the new value', result.value !== undefined && short(result.value).sha256 !== saved.digest, {
    before: saved.digest,
    after: result.value === undefined ? result.error.message : short(result.value).sha256,
  });
}

try {
  if (mode === 'after-change') await afterChange();
  else await main();
} catch (error) {
  check('8: the run ends with no unexpected error', false, { message: String(error?.message ?? error) });
}

// The last check: no line of the output holds the token or a secret value.
const leaked = lines.some((line) => [...secrets].some((s) => s.length >= 12 && line.includes(s)));
check('8: no output line holds a token or a secret value', !leaked);
console.log(failures === 0 ? 'RESULT: all checks passed' : `RESULT: ${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
