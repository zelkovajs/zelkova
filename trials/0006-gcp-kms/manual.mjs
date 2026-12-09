// Trial 0006: the manual checks of issue #477 against a real Google Cloud KMS key.
// A person runs this script. README.md states the steps.
//
//   node manual.mjs                  parts 8a to 8g
//   node manual.mjs after-rotation   part 8h, after a new primary key version
//   node manual.mjs after-disable    part 8i, after the old key version is disabled
//
// Settings, from the environment:
//   TRIAL_PROVIDER               sketch (the default): the sketch key-gcp-kms.mjs of the trial
//                                package: the package @zelkovajs/key-gcp-kms, built in packages/key-gcp-kms
//   ZELKOVA_MASTER_KEY_REF       key A: projects/<p>/locations/<l>/keyRings/<r>/cryptoKeys/<k>
//   ZELKOVA_NEW_MASTER_KEY_REF   key B, for the rewrap from one KMS key to another (optional)
//   ZELKOVA_TRIAL_DENIED_REF     a key that the credentials cannot use (optional)
//
// The script prints no access token and no key material. It writes one state file with
// a wrapped test key and the SHA-256 of that test key to the temporary directory.
// Each line of the output starts with the mode in brackets, for example `PASS [package]`.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { GoogleAuth } from 'google-auth-library';

import { loadKeyProvider } from './load-provider.mjs';

const providerMode = process.env.TRIAL_PROVIDER || 'sketch';
const tag = `[${providerMode}]`;
function stop(message) {
  console.error(`${tag} ${message}`);
  process.exit(2);
}
if (providerMode !== 'sketch' && providerMode !== 'package') stop(`TRIAL_PROVIDER "${providerMode}" is not known. Use sketch or package.`);
const packageMode = providerMode === 'package';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, '..', '..');
const PACKAGE = '@zelkovajs/key-gcp-kms';
// The project that installs the package. The loader resolves the package from it, as the
// core does it from the project root. The example depends on the package in the workspace.
const PROJECT = join(ROOT, 'examples', 'monthly-sales-report');

let lib;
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
  console.log(`INFO ${tag} the provider package ${JSON.stringify({ file: relative(ROOT, real), version })}`);
} else {
  lib = await import('./key-gcp-kms.mjs');
}
const { KMS_ENDPOINT, KMS_SCOPE, WRAP_AAD, crc32c } = lib;

const STATE = join(tmpdir(), 'zelkova-trial-0006.json');
let failures = 0;
function check(name, ok, detail) {
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${tag} ${name}${detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`);
}
function info(name, detail) {
  console.log(`INFO ${tag} ${name} ${JSON.stringify(detail)}`);
}
async function failureOf(fn) {
  try {
    await fn();
    return null;
  } catch (error) {
    return error;
  }
}
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const b64 = (bytes) => Buffer.from(bytes).toString('base64');
// The sketch keeps the facts of a failure on the error. The package keeps them in `details`.
const facts = (error) => error && {
  status: error.details?.status ?? error.status, attempts: error.details?.attempts ?? error.attempts, code: error.code, message: error.message,
};
const timed = async (fn) => {
  const started = performance.now();
  const value = await fn();
  return [value, Math.round(performance.now() - started)];
};

function envMasterKeyProvider(key) {
  return {
    id: 'env',
    keyRef: `sha256:${sha(key).slice(0, 16)}`,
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

// The rules of `rewrapDataKeys` of the core, on rows in memory. checks.mjs has the same code.
const uses = (row, p) => row.master_key_provider === p.id && row.master_key_ref === p.keyRef;
async function rewrap(rows, oldP, newP) {
  const result = { rewrapped: [], alreadyRewrapped: [] };
  for (const row of rows) {
    if (uses(row, newP)) { result.alreadyRewrapped.push(row.id); continue; }
    if (!uses(row, oldP)) throw new Error(`The data key ${row.id} uses a third master key.`);
    const dataKey = await oldP.unwrap(row.wrapped_key);
    const wrapped = await newP.wrap(dataKey);
    if (!(await newP.unwrap(wrapped)).equals(dataKey)) throw new Error('The new master key gave a different data key back.');
    Object.assign(row, { wrapped_key: wrapped, master_key_provider: newP.id, master_key_ref: newP.keyRef });
    result.rewrapped.push(row.id);
  }
  return result;
}

// Makes the provider for the key in `<prefix>_REF`. In package mode, the loader of the
// trial finds the package and calls its `keyProvider.create`, as the core does it.
function makeProvider(prefix) {
  const refSetting = `${prefix}_REF`;
  if (!packageMode) return lib.createGcpKmsKeyProvider({ keyRef: process.env[refSetting], setting: refSetting });
  const env = { [`${prefix}_PROVIDER`]: 'gcp-kms', [refSetting]: process.env[refSetting] };
  return loadKeyProvider({ env, cwd: PROJECT, prefix, builtIn: () => { throw new Error('The env provider must not run.'); } });
}

// One direct KMS call with the ADC token, outside the provider.
const auth = new GoogleAuth({ scopes: KMS_SCOPE });
async function kms(method, body) {
  const response = await fetch(`${KMS_ENDPOINT}/v1/${keyA}:${method}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${await auth.getAccessToken()}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { ok: response.ok, status: response.status, body: await response.json().catch(() => ({})) };
}
async function kmsOk(method, body) {
  const answer = await kms(method, body);
  if (!answer.ok) throw new Error(`The direct KMS ${method} failed: HTTP ${answer.status} ${JSON.stringify(answer.body.error ?? {})}`);
  return answer.body;
}
// The package does not tell the key version of a wrap, and it does not tell `usedPrimary`.
// In package mode, these direct calls get the two facts.
const primaryVersion = async () => {
  const { name, protectionLevel } = await kmsOk('encrypt', { plaintext: b64(Buffer.alloc(1)) });
  return { version: name, protectionLevel };
};
const usedPrimaryOf = async (wrapped) =>
  (await kmsOk('decrypt', { ciphertext: b64(wrapped), additionalAuthenticatedData: b64(WRAP_AAD) })).usedPrimary;

const mode = process.argv[2] ?? 'main';
const keyA = process.env.ZELKOVA_MASTER_KEY_REF;
if (!keyA) stop('Set ZELKOVA_MASTER_KEY_REF to the resource name of key A. README.md states the steps.');
const a = await makeProvider('ZELKOVA_MASTER_KEY');

if (mode === 'main') {
  // 8a: ADC.
  const client = await auth.getClient();
  const projectId = await auth.getProjectId().catch(() => null);
  const [token, tokenMs] = await timed(() => auth.getAccessToken());
  check('8a: ADC gives an access token', typeof token === 'string' && token.length > 0,
    { client: client.constructor.name, projectId, credentialsFile: process.env.GOOGLE_APPLICATION_CREDENTIALS ? 'GOOGLE_APPLICATION_CREDENTIALS' : 'well-known file or metadata server', tokenMs });

  // 8b: wrap and unwrap.
  const dataKey = randomBytes(32);
  const [wrapped, wrapMs] = await timed(() => a.wrap(dataKey));
  // In package mode, `version` is the primary version just after the wrap, and `usedPrimary`
  // comes from a direct decrypt of the wrap.
  const wrapInfo = packageMode ? await primaryVersion() : a.last;
  const [back, unwrapMs] = await timed(() => a.unwrap(wrapped));
  const usedPrimary = packageMode ? await usedPrimaryOf(wrapped) : a.last.usedPrimary;
  check('8b: wrap and unwrap of a data key of 32 bytes', back.equals(dataKey),
    { ciphertextBytes: wrapped.length, version: wrapInfo.version, protectionLevel: wrapInfo.protectionLevel, usedPrimary, wrapMs, unwrapMs });
  writeFileSync(STATE, JSON.stringify({
    provider: providerMode, keyRef: keyA, wrapped: wrapped.toString('base64'), sha256: sha(dataKey), version: wrapInfo.version,
  }), { mode: 0o600 });
  info('8b: the state file for 8h and 8i', STATE);

  // 8c: KMS refuses a different AAD.
  const other = await kms('decrypt', { ciphertext: b64(wrapped), additionalAuthenticatedData: b64(Buffer.from('other')) });
  check('8c: KMS refuses the wrapped key with a different additional authenticated data', !other.ok,
    { status: other.status, code: other.body.error?.status, message: other.body.error?.message });

  // 8d: integrity fields.
  const crc = await kms('encrypt', { plaintext: b64(dataKey), plaintextCrc32c: String((crc32c(dataKey) + 1) >>> 0) });
  check('8d: KMS refuses a wrong plaintextCrc32c', !crc.ok, { status: crc.status, code: crc.body.error?.status });

  // 8e: rewrap env -> A, and A -> B.
  const env = envMasterKeyProvider(randomBytes(32));
  const plain = [randomBytes(32), randomBytes(32), randomBytes(32)];
  const rows = await Promise.all(plain.map(async (k, i) => ({ id: `dk_${i + 1}`, wrapped_key: await env.wrap(k), master_key_provider: 'env', master_key_ref: env.keyRef })));
  const [toA, toAMs] = await timed(() => rewrap(rows, env, a));
  const okA = (await Promise.all(rows.map((r) => a.unwrap(r.wrapped_key)))).every((k, i) => k.equals(plain[i]));
  check('8e: rewrap env -> gcp-kms of 3 data keys', toA.rewrapped.length === 3 && okA, { ms: toAMs });
  const keyB = process.env.ZELKOVA_NEW_MASTER_KEY_REF;
  if (keyB) {
    const b = await makeProvider('ZELKOVA_NEW_MASTER_KEY');
    const [toB, toBMs] = await timed(() => rewrap(rows, a, b));
    const okB = (await Promise.all(rows.map((r) => b.unwrap(r.wrapped_key)))).every((k, i) => k.equals(plain[i]));
    const again = await rewrap(rows, a, b);
    check('8e: rewrap from key A to key B; a second run changes nothing',
      toB.rewrapped.length === 3 && okB && again.alreadyRewrapped.length === 3, { ms: toBMs });
  } else {
    info('8e: ZELKOVA_NEW_MASTER_KEY_REF is not set, so the rewrap from key A to key B did not run', null);
  }

  // 8f: the time of startup step 4 with 12 data keys (one year of rotation), one after the other.
  const many = await Promise.all(Array.from({ length: 12 }, () => a.wrap(randomBytes(32))));
  const [, startupMs] = await timed(async () => { for (const w of many) await a.unwrap(w); });
  info('8f: 12 unwraps one after the other, as loadDataKeys does them', { ms: startupMs });
  info('8f: the health probe', await a.check());

  // 8g: a key that the credentials cannot use.
  const deniedRef = process.env.ZELKOVA_TRIAL_DENIED_REF;
  if (deniedRef) {
    const denied = facts(await failureOf(async () => (await makeProvider('ZELKOVA_TRIAL_DENIED')).wrap(dataKey)));
    check('8g: a key without permission fails at once, with the IAM role in the message',
      denied?.status === 403 && denied.attempts === 1 && /roles\/cloudkms\.cryptoKeyEncrypterDecrypter/.test(denied.message), denied);
  } else {
    info('8g: ZELKOVA_TRIAL_DENIED_REF is not set, so the check did not run', null);
  }
} else if (mode === 'after-rotation' || mode === 'after-disable') {
  if (!existsSync(STATE)) stop(`${STATE} does not exist. Run "node manual.mjs" first.`);
  const state = JSON.parse(readFileSync(STATE, 'utf8'));
  const stateMode = state.provider ?? 'sketch';
  if (stateMode !== providerMode) stop(`${STATE} is from the ${stateMode} mode. Run "node manual.mjs" again with TRIAL_PROVIDER=${providerMode}.`);
  const wrapped = Buffer.from(state.wrapped, 'base64');
  if (mode === 'after-rotation') {
    const back = await a.unwrap(wrapped);
    const oldUsedPrimary = packageMode ? await usedPrimaryOf(wrapped) : a.last.usedPrimary;
    // The JSON answer of KMS leaves out a field that is false, so a missing usedPrimary is false.
    check('8h: the old wrap still unwraps after a new primary version; usedPrimary is false',
      sha(back) === state.sha256 && oldUsedPrimary !== true, { usedPrimary: oldUsedPrimary ?? 'not in the answer' });
    const fresh = await a.wrap(randomBytes(32));
    if (packageMode) {
      // The new wrap used the primary version, and the primary version is not the one of 8b.
      const after = (await primaryVersion()).version;
      const newUsedPrimary = await usedPrimaryOf(fresh);
      check('8h: a new wrap uses the new primary version; keyRef stays the same',
        newUsedPrimary === true && after !== state.version && a.keyRef === state.keyRef,
        { before: state.version, after, usedPrimary: newUsedPrimary ?? 'not in the answer' });
    } else {
      check('8h: a new wrap uses the new primary version; keyRef stays the same', a.last.version !== state.version && a.keyRef === state.keyRef,
        { before: state.version, after: a.last.version });
    }
  } else {
    const failure = facts(await failureOf(() => a.unwrap(wrapped)));
    check('8i: the wrap of a disabled version fails at once, with no retry', failure !== null && failure.attempts === 1, failure);
  }
} else {
  stop(`Unknown mode "${mode}". Use no argument, after-rotation or after-disable.`);
}

console.log(failures === 0 ? `RESULT ${tag}: all checks passed` : `RESULT ${tag}: ${failures} check(s) failed`);
process.exitCode = failures === 0 ? 0 : 1;
