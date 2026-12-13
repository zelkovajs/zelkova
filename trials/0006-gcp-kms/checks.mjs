// Trial 0006: the automated checks of issue #477. They need no network and no secret.
//
// 1. The key provider contract: the core finds the adapter package before the store opens.
// 2. The client: google-auth-library and fetch, not @google-cloud/kms.
// 3. Application Default Credentials (the metadata server path) and ZELKOVA_MASTER_KEY_REF.
// 4. Encrypt and decrypt of a data key, CRC32C, and a new KMS key version.
// 5. `zelkova keys rewrap` from env to gcp-kms, and from one KMS key to another.
// 6. Timeouts and retries, startup and the health check when KMS is not reachable.
// 7. A fake provider for the automated tests of the core.
// 8. manual.mjs, in the sketch mode and in the package mode, against the fake KMS.
//
// Run: node checks.mjs
// The script prints one PASS, FAIL or INFO line for each result, and a RESULT line.
import { execFile } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { FAKE_TOKEN, startFakeKms } from './fake-kms.mjs';
import { KMS_ENDPOINT, KMS_SCOPE, crc32c, createGcpKmsKeyProvider, parseKeyRef } from './key-gcp-kms.mjs';
import { loadKeyProvider } from './load-provider.mjs';

const here = dirname(fileURLToPath(import.meta.url));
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

// A copy of `envMasterKeyProvider` of the core (packages/core/src/store/master-key.ts).
const WRAP_AAD = Buffer.from('zelkova|data_keys|wrapped_key', 'utf8');
function envMasterKeyProvider(key) {
  return {
    id: 'env',
    keyRef: `sha256:${createHash('sha256').update(key).digest('hex').slice(0, 16)}`,
    async wrap(dataKey) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, nonce);
      cipher.setAAD(WRAP_AAD);
      return Buffer.concat([nonce, cipher.update(dataKey), cipher.final(), cipher.getAuthTag()]);
    },
    async unwrap(wrapped) {
      const decipher = createDecipheriv('aes-256-gcm', key, wrapped.subarray(0, 12));
      decipher.setAAD(WRAP_AAD);
      decipher.setAuthTag(wrapped.subarray(wrapped.length - 16));
      return Buffer.concat([decipher.update(wrapped.subarray(12, wrapped.length - 16)), decipher.final()]);
    },
  };
}

// The rules of `loadDataKeys` and `rewrapDataKeys` of the core
// (packages/core/src/store/data-keys.ts), on rows in memory in place of the table.
const uses = (row, p) => row.master_key_provider === p.id && row.master_key_ref === p.keyRef;
async function loadKeys(rows, provider) {
  const keys = new Map();
  for (const row of rows) {
    if (!uses(row, provider)) {
      throw new Error(`The data key ${row.id} uses the master key ${row.master_key_provider} ${row.master_key_ref}, but this instance has ${provider.id} ${provider.keyRef}.`);
    }
    keys.set(row.id, await provider.unwrap(row.wrapped_key));
  }
  return keys;
}
async function rewrap(rows, oldP, newP) {
  if (oldP.id === newP.id && oldP.keyRef === newP.keyRef) throw new Error('The new master key is the same as the old master key.');
  const next = rows.map((row) => ({ ...row }));
  const result = { rewrapped: [], alreadyRewrapped: [] };
  for (const row of next) {
    if (uses(row, newP)) { result.alreadyRewrapped.push(row.id); continue; }
    if (!uses(row, oldP)) throw new Error(`The data key ${row.id} uses a third master key.`);
    const dataKey = await oldP.unwrap(row.wrapped_key);
    const wrapped = await newP.wrap(dataKey);
    if (!(await newP.unwrap(wrapped)).equals(dataKey)) throw new Error('The new master key gave a different data key back.');
    Object.assign(row, { wrapped_key: wrapped, master_key_provider: newP.id, master_key_ref: newP.keyRef });
    result.rewrapped.push(row.id);
  }
  rows.splice(0, rows.length, ...next); // The transaction commits only when each row succeeded.
  return result;
}

const fake = await startFakeKms();
const KEY_A = 'projects/trial/locations/europe-west3/keyRings/zelkova/cryptoKeys/master-a';
const KEY_B = 'projects/trial/locations/europe-west3/keyRings/zelkova/cryptoKeys/master-b';
fake.addKey(KEY_A);
fake.addKey(KEY_B);
const tokenAuth = { getAccessToken: async () => FAKE_TOKEN };
const kms = (keyRef, extra = {}) =>
  createGcpKmsKeyProvider({ keyRef, endpoint: fake.endpoint, auth: tokenAuth, baseDelayMs: 20, ...extra });
const temp = mkdtempSync(join(tmpdir(), 'zelkova-trial-0006-'));

try {
  // ------------------------------------------------- check 1: the key provider contract
  {
    // A project that installed the package. The package re-exports the trial provider.
    const project = join(temp, 'project');
    const pkg = join(project, 'node_modules', '@zelkovajs', 'key-gcp-kms');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'app', private: true, type: 'module' }));
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({
      name: '@zelkovajs/key-gcp-kms', type: 'module', exports: { '.': { default: './index.mjs' } },
    }));
    writeFileSync(join(pkg, 'index.mjs'), `export * from ${JSON.stringify(pathToFileURL(join(here, 'key-gcp-kms.mjs')).href)};\n`);

    const own = await failureOf(() => import('@zelkovajs/key-gcp-kms'));
    check('check 1: a plain import() from a module outside the project does not see a package of the project', own?.code === 'ERR_MODULE_NOT_FOUND', own?.code);

    const env = { ZELKOVA_MASTER_KEY_PROVIDER: 'gcp-kms', ZELKOVA_MASTER_KEY_REF: KEY_A };
    const builtIn = () => { throw new Error('builtIn must not run'); };
    const provider = await loadKeyProvider({ env, cwd: project, builtIn });
    check('check 1: the loader resolves @zelkovajs/key-gcp-kms from the project root, and creates the provider',
      provider.id === 'gcp-kms' && provider.keyRef === KEY_A, { id: provider.id, keyRef: provider.keyRef });
    check('check 1: create() connects to nothing', fake.log.length === 0, fake.log.length);

    const newer = await loadKeyProvider({
      env: { ZELKOVA_NEW_MASTER_KEY_PROVIDER: 'gcp-kms', ZELKOVA_NEW_MASTER_KEY_REF: KEY_B },
      cwd: project, prefix: 'ZELKOVA_NEW_MASTER_KEY', builtIn,
    });
    check('check 1: the same loader reads the ZELKOVA_NEW_MASTER_KEY variables of keys rewrap', newer.keyRef === KEY_B);

    let builtInKey;
    const envProvider = await loadKeyProvider({ env: { ZELKOVA_MASTER_KEY: 'k' }, cwd: project, builtIn: (k) => { builtInKey = k; return { id: 'env' }; } });
    check('check 1: the default provider env stays in the core, and imports no package', envProvider.id === 'env' && builtInKey === 'k');

    const empty = join(temp, 'empty');
    mkdirSync(empty);
    writeFileSync(join(empty, 'package.json'), '{}');
    const missing = await failureOf(() => loadKeyProvider({ env, cwd: empty, builtIn }));
    check('check 1: without the package, the error names the package and the install command',
      /pnpm add @zelkovajs\/key-gcp-kms/.test(missing?.message ?? ''), missing?.message);

    const unknown = await failureOf(() => loadKeyProvider({ env: { ZELKOVA_MASTER_KEY_PROVIDER: 'aws-kms' }, cwd: project, builtIn }));
    check('check 1: a provider with no package (aws-kms) gets "not known"', /not known/.test(unknown?.message ?? ''), unknown?.message);

    const noRef = await failureOf(() => loadKeyProvider({ env: { ZELKOVA_MASTER_KEY_PROVIDER: 'gcp-kms' }, cwd: project, builtIn }));
    check('check 1: a missing ZELKOVA_MASTER_KEY_REF fails before any KMS call', /ZELKOVA_MASTER_KEY_REF is missing/.test(noRef?.message ?? ''), noRef?.message);
  }

  // ------------------------------------------------------------------ check 2: the client
  {
    const source = readFileSync(join(here, 'key-gcp-kms.mjs'), 'utf8');
    const imports = [...source.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
    check('check 2: the provider imports only google-auth-library, and calls KMS with fetch', imports.join() === 'google-auth-library', imports);
    const store = join(here, 'node_modules', '.pnpm');
    const packages = readdirSync(store).filter((d) => d.includes('@') && !d.startsWith('.'));
    const size = (p) => { const s = lstatSync(p); return s.isDirectory() ? readdirSync(p).reduce((n, f) => n + size(join(p, f)), 0) : s.isFile() ? s.size : 0; };
    const gal = JSON.parse(readFileSync(join(here, 'node_modules', 'google-auth-library', 'package.json'), 'utf8'));
    info('check 2: google-auth-library', { version: gal.version, license: gal.license, packages: packages.length, bytes: size(store) });
  }

  // ------------------------------------------ check 3: ADC and the value of ZELKOVA_MASTER_KEY_REF
  {
    // ADC on Cloud Run, GKE and Compute Engine: the metadata server. GCE_METADATA_HOST
    // points google-auth-library at the fake. CLOUDSDK_CONFIG hides the gcloud file.
    const saved = { ...process.env };
    process.env.GCE_METADATA_HOST = fake.host;
    process.env.CLOUDSDK_CONFIG = join(temp, 'no-gcloud');
    delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
    try {
      const provider = createGcpKmsKeyProvider({ keyRef: KEY_A, endpoint: fake.endpoint });
      const dataKey = randomBytes(32);
      const back = await provider.unwrap(await provider.wrap(dataKey));
      check('check 3: ADC gets a token from the metadata server, with the cloudkms scope, and KMS accepts it',
        back.equals(dataKey) && fake.tokenRequests.length > 0 && fake.tokenRequests.every((s) => s === KMS_SCOPE),
        { tokenRequests: fake.tokenRequests.length, scope: fake.tokenRequests[0] });
      await provider.wrap(dataKey);
      check('check 3: google-auth-library keeps the token for the next call', fake.tokenRequests.length === 1, fake.tokenRequests.length);
    } finally {
      process.env = saved;
    }

    const valid = parseKeyRef(KEY_A);
    const version = await failureOf(() => parseKeyRef(`${KEY_A}/cryptoKeyVersions/1`));
    const other = await failureOf(() => parseKeyRef('arn:aws:kms:eu-central-1:1:key/x'));
    check('check 3: ZELKOVA_MASTER_KEY_REF holds the CryptoKey name; a key version and a different form fail',
      valid === KEY_A && /names a key version/.test(version?.message ?? '') && /not the resource name/.test(other?.message ?? ''),
      { version: version?.message, other: other?.message });
  }

  // ----------------------------------------- check 4: encrypt, decrypt and a new key version
  {
    check('check 4: crc32c("123456789") is 0xe3069283', crc32c(Buffer.from('123456789')) === 0xe3069283);
    const a = kms(KEY_A);
    const dataKey = randomBytes(32);
    const wrapped = await a.wrap(dataKey);
    const wrapInfo = a.last;
    const back = await a.unwrap(wrapped);
    check('check 4: wrap and unwrap give the data key back; encrypt names the key version it used',
      back.equals(dataKey) && wrapInfo.version === `${KEY_A}/cryptoKeyVersions/1` && a.last.usedPrimary === true,
      { version: wrapInfo.version, usedPrimary: a.last.usedPrimary });

    fake.faults.push('corrupt');
    const again = await a.unwrap(wrapped);
    check('check 4: a CRC32C mismatch in the response is retryable, and the second attempt succeeds',
      again.equals(dataKey) && a.last.attempts === 2, { attempts: a.last.attempts });

    // A new primary version in KMS (manual or automatic rotation).
    fake.rotate(KEY_A);
    const old = await a.unwrap(wrapped);
    check('check 4: after a new primary version, an old wrap still unwraps; usedPrimary is false',
      old.equals(dataKey) && a.last.usedPrimary === false, { usedPrimary: a.last.usedPrimary });
    await a.wrap(dataKey);
    check('check 4: a new wrap uses the new primary version; keyRef does not change, so master_key_ref still matches',
      a.last.version === `${KEY_A}/cryptoKeyVersions/2` && a.keyRef === KEY_A, { version: a.last.version });

    fake.setState(KEY_A, 1, 'DISABLED');
    const disabled = await failureOf(() => a.unwrap(wrapped));
    check('check 4: a disabled old version fails at once (FAILED_PRECONDITION), with no retry',
      disabled?.status === 400 && disabled.attempts === 1 && /FAILED_PRECONDITION/.test(disabled.message), disabled?.message);
    fake.setState(KEY_A, 1, 'ENABLED');
  }

  // ----------------------------------------------------------- check 5: zelkova keys rewrap
  {
    const env = envMasterKeyProvider(randomBytes(32));
    const a = kms(KEY_A);
    const b = kms(KEY_B);
    const plain = [randomBytes(32), randomBytes(32)];
    const rows = await Promise.all(plain.map(async (k, i) => ({
      id: `dk_${i + 1}`, wrapped_key: await env.wrap(k), master_key_provider: env.id, master_key_ref: env.keyRef,
    })));

    const first = await rewrap(rows, env, a);
    const loadedA = await loadKeys(rows, a);
    check('check 5: rewrap env -> gcp-kms; the instance then loads each data key with gcp-kms',
      first.rewrapped.length === 2 && plain.every((k, i) => loadedA.get(`dk_${i + 1}`).equals(k)) && rows.every((r) => r.master_key_ref === KEY_A),
      first);
    const stale = await failureOf(() => loadKeys(rows, env));
    check('check 5: an instance that still has the env key refuses to start', /uses the master key gcp-kms/.test(stale?.message ?? ''), stale?.message);

    const second = await rewrap(rows, a, b);
    const loadedB = await loadKeys(rows, b);
    check('check 5: rewrap from one KMS key to another', second.rewrapped.length === 2 && plain.every((k, i) => loadedB.get(`dk_${i + 1}`).equals(k)), second);
    const third = await rewrap(rows, a, b);
    check('check 5: a second run changes nothing', third.rewrapped.length === 0 && third.alreadyRewrapped.length === 2, third);
    const same = await failureOf(() => rewrap(rows, b, kms(KEY_B)));
    check('check 5: the same KMS key as old and new key fails, also after a new key version', /same as the old/.test(same?.message ?? ''), same?.message);

    fake.denied.add(KEY_A);
    const before = rows.map((r) => r.master_key_ref);
    const denied = await failureOf(() => rewrap(rows, b, a));
    check('check 5: a rewrap to a key without permission fails with the IAM role in the message, and changes no row',
      denied?.status === 403 && /cryptoKeyEncrypterDecrypter/.test(denied.message) && rows.every((r, i) => r.master_key_ref === before[i]),
      denied?.message);
    fake.denied.delete(KEY_A);
  }

  // -------------------------------------------- check 6: timeouts, retries, startup, health
  {
    const a = kms(KEY_A, { timeoutMs: 200, attempts: 3 });
    const dataKey = randomBytes(32);
    const wrapped = await a.wrap(dataKey);

    fake.faults.push('unavailable', 'unavailable');
    await a.unwrap(wrapped);
    check('check 6: two 503 answers, then a success on the third attempt', a.last.attempts === 3, { attempts: a.last.attempts });

    fake.faults.push('reset');
    await a.unwrap(wrapped);
    check('check 6: a reset connection is retryable', a.last.attempts === 2, { attempts: a.last.attempts });

    fake.faults.push('hang', 'hang', 'hang');
    let started = Date.now();
    const hung = await failureOf(() => a.unwrap(wrapped));
    let ms = Date.now() - started;
    check('check 6: a KMS that does not answer: each attempt times out, and the call fails after 3 attempts',
      hung?.attempts === 3 && /no answer in 200 ms/.test(hung.message) && ms < 1500, { ms, message: hung?.message });

    const bounded = kms(KEY_A, { timeoutMs: 200, attempts: 10, deadlineMs: 500 });
    fake.faults.push(...Array(10).fill('hang'));
    started = Date.now();
    const late = await failureOf(() => bounded.unwrap(wrapped));
    ms = Date.now() - started;
    fake.faults.length = 0;
    check('check 6: all attempts of one call end within deadlineMs', late !== null && ms < 900, { ms, attempts: late?.attempts });

    // ADC that answers late, for example a slow metadata server.
    let slowCalls = 0;
    const slowAuth = { getAccessToken: () => { slowCalls += 1; return slowCalls === 1 ? new Promise(() => {}) : Promise.resolve(FAKE_TOKEN); } };
    const slow = kms(KEY_A, { auth: slowAuth, timeoutMs: 200, attempts: 3 });
    await slow.unwrap(wrapped);
    check('check 6: a token request with no answer times out within timeoutMs, and the next attempt succeeds',
      slow.last.attempts === 2, { attempts: slow.last.attempts });
    const stuck = kms(KEY_A, { auth: { getAccessToken: () => new Promise(() => {}) }, timeoutMs: 200, attempts: 10, deadlineMs: 500 });
    started = Date.now();
    const noToken = await failureOf(() => stuck.unwrap(wrapped));
    ms = Date.now() - started;
    check('check 6: the deadline also bounds the token requests of ADC',
      noToken !== null && /no token in/.test(noToken.message) && ms < 900, { ms, attempts: noToken?.attempts });
    const noCredentials = kms(KEY_A, { auth: { getAccessToken: () => Promise.reject(new Error('Could not load the default credentials.')) } });
    const absent = await failureOf(() => noCredentials.unwrap(wrapped));
    check('check 6: missing credentials are not retried', absent?.attempts === 1 && /default credentials/.test(absent.message), absent?.message);

    fake.denied.add(KEY_A);
    const denied = await failureOf(() => a.unwrap(wrapped));
    fake.denied.delete(KEY_A);
    check('check 6: PERMISSION_DENIED is not retried', denied?.status === 403 && denied.attempts === 1, { attempts: denied?.attempts });

    // A port with no listener: KMS is not reachable.
    const closed = await new Promise((resolve) => {
      const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
    });
    const down = createGcpKmsKeyProvider({ keyRef: KEY_A, endpoint: `http://127.0.0.1:${closed}`, auth: tokenAuth, attempts: 3, baseDelayMs: 20 });
    const rows = [{ id: 'dk_1', wrapped_key: wrapped, master_key_provider: 'gcp-kms', master_key_ref: KEY_A }];
    const startup = await failureOf(() => loadKeys(rows, down));
    check('check 6: startup with KMS not reachable fails after the retries; the message names the key and the cause',
      startup?.attempts === 3 && startup.message.includes(KEY_A) && /ECONNREFUSED/.test(startup.message), startup?.message);

    check('check 6: the health probe gives ok while KMS answers', (await a.check()) === 'ok');
    fake.faults.push('unavailable');
    const health = await a.check();
    check('check 6: the health probe gives unavailable after one failed attempt, and does not retry',
      health === 'unavailable' && fake.faults.length === 0, health);
    check('check 6: the health probe gives unavailable for an unreachable KMS', (await down.check()) === 'unavailable');
  }

  // --------------------------------------------- check 7: a fake provider for the tests
  {
    // The provider that the tests of the core use in place of KMS. It needs no network.
    // `reachable = false` gives acceptance test 14: the key service becomes unreachable.
    function fakeKeyProvider(keyRef = 'fake-key-1') {
      const key = randomBytes(32);
      const env = envMasterKeyProvider(key);
      const p = {
        id: 'fake', keyRef, reachable: true, calls: 0,
        async wrap(k) { p.calls += 1; if (!p.reachable) throw new Error('The fake key service is not reachable.'); return env.wrap(k); },
        async unwrap(w) { p.calls += 1; if (!p.reachable) throw new Error('The fake key service is not reachable.'); return env.unwrap(w); },
        async check() { return p.reachable ? 'ok' : 'unavailable'; },
      };
      return p;
    }
    const env = envMasterKeyProvider(randomBytes(32));
    const one = fakeKeyProvider('fake-key-1');
    const two = fakeKeyProvider('fake-key-2');
    const dataKey = randomBytes(32);
    const rows = [{ id: 'dk_1', wrapped_key: await env.wrap(dataKey), master_key_provider: 'env', master_key_ref: env.keyRef }];
    await rewrap(rows, env, one);
    await rewrap(rows, one, two);
    const inMemory = await loadKeys(rows, two);
    two.reachable = false;
    check('check 7: a fake provider gives rewrap env -> fake -> fake and an unreachable key service, with no network',
      inMemory.get('dk_1').equals(dataKey) && (await two.check()) === 'unavailable' && (await failureOf(() => two.wrap(dataKey))) !== null);
  }

  // ------------------------------------------ check 8: manual.mjs against the fake KMS
  {
    // A preload sends the calls to the KMS endpoint to the fake. ADC gets its token from
    // the fake metadata server. TMPDIR keeps the state file of a real run.
    const preload = join(temp, 'to-fake-kms.mjs');
    writeFileSync(preload, `const real = globalThis.fetch;
const endpoint = ${JSON.stringify(KMS_ENDPOINT)};
globalThis.fetch = (url, init) => real(typeof url === 'string' && url.startsWith(endpoint) ? process.env.TRIAL_FAKE_KMS + url.slice(endpoint.length) : url, init);
`);
    const env = { ...process.env, GCE_METADATA_HOST: fake.host, CLOUDSDK_CONFIG: join(temp, 'no-gcloud'), TRIAL_FAKE_KMS: fake.endpoint };
    delete env.GOOGLE_APPLICATION_CREDENTIALS;
    const run = (extra, part) => new Promise((resolve) => {
      const args = ['--import', pathToFileURL(preload).href, join(here, 'manual.mjs'), ...(part === undefined ? [] : [part])];
      execFile(process.execPath, args, { env: { ...env, ...extra }, encoding: 'utf8' }, (error, stdout, stderr) => {
        resolve({ code: error === null ? 0 : error.code, out: stdout + stderr });
      });
    });

    let packageFile = null;
    try {
      packageFile = createRequire(join(here, '..', '..', 'examples', 'monthly-sales-report', 'package.json')).resolve('@zelkovajs/key-gcp-kms');
    } catch {
      info("check 8: the package mode did not run. In the repository root, run \"pnpm install\", then \"pnpm --filter '@zelkovajs/key-gcp-kms...' build\"", null);
    }
    for (const mode of packageFile === null ? ['sketch'] : ['sketch', 'package']) {
      const keyA = `projects/trial/locations/europe-west3/keyRings/zelkova/cryptoKeys/manual-${mode}-a`;
      const keyB = `projects/trial/locations/europe-west3/keyRings/zelkova/cryptoKeys/manual-${mode}-b`;
      fake.addKey(keyA);
      fake.addKey(keyB);
      const dir = join(temp, `manual-${mode}`);
      mkdirSync(dir);
      const extra = {
        TRIAL_PROVIDER: mode, TMPDIR: dir, ZELKOVA_MASTER_KEY_REF: keyA, ZELKOVA_NEW_MASTER_KEY_REF: keyB,
        ZELKOVA_TRIAL_DENIED_REF: 'projects/denied/locations/europe-west3/keyRings/x/cryptoKeys/y',
      };
      const runs = [await run(extra)];
      fake.rotate(keyA);
      runs.push(await run(extra, 'after-rotation'));
      fake.setState(keyA, 1, 'DISABLED');
      runs.push(await run(extra, 'after-disable'));
      const out = runs.map((r) => r.out).join('');
      const lines = out.split('\n').filter((l) => l !== '');
      const passed = new Set([...out.matchAll(/^PASS \[\w+\] (8[a-i]):/gm)].map((m) => m[1]));
      check(`check 8: manual.mjs in the ${mode} mode passes parts 8a to 8i against the fake KMS; each line names the mode`,
        runs.every((r) => r.code === 0) && !/^FAIL/m.test(out) && passed.size === 8 && lines.every((l) => l.includes(`[${mode}]`))
          && (mode === 'sketch' || out.includes('packages/key-gcp-kms/dist/index.js')),
        { codes: runs.map((r) => r.code), passed: [...passed], other: lines.filter((l) => !/^(PASS|INFO|RESULT)/.test(l)) });
    }
  }
} finally {
  await fake.close();
  rmSync(temp, { recursive: true, force: true });
}

console.log(failures === 0 ? 'RESULT: all checks passed' : `RESULT: ${failures} check(s) failed`);
process.exitCode = failures === 0 ? 0 : 1;
