// Trial 0006: the manual checks of issue #477 against a real Google Cloud KMS key.
// A person runs this script. README.md states the steps.
//
//   node manual.mjs                  parts 8a to 8g
//   node manual.mjs after-rotation   part 8h, after a new primary key version
//   node manual.mjs after-disable    part 8i, after the old key version is disabled
//
// Settings, from the environment:
//   ZELKOVA_MASTER_KEY_REF       key A: projects/<p>/locations/<l>/keyRings/<r>/cryptoKeys/<k>
//   ZELKOVA_NEW_MASTER_KEY_REF   key B, for the rewrap from one KMS key to another (optional)
//   ZELKOVA_TRIAL_DENIED_REF     a key that the credentials cannot use (optional)
//
// The script prints no access token and no key material. It writes one state file with
// a wrapped test key and the SHA-256 of that test key to the temporary directory.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { GoogleAuth } from 'google-auth-library';

import { KMS_ENDPOINT, KMS_SCOPE, WRAP_AAD, crc32c, createGcpKmsKeyProvider } from './key-gcp-kms.mjs';

const STATE = join(tmpdir(), 'zelkova-trial-0006.json');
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
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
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

const mode = process.argv[2] ?? 'main';
const keyA = process.env.ZELKOVA_MASTER_KEY_REF;
if (!keyA) {
  console.error('Set ZELKOVA_MASTER_KEY_REF to the resource name of key A. README.md states the steps.');
  process.exit(2);
}
const a = createGcpKmsKeyProvider({ keyRef: keyA });

if (mode === 'main') {
  // 8a: ADC.
  const auth = new GoogleAuth({ scopes: KMS_SCOPE });
  const client = await auth.getClient();
  const projectId = await auth.getProjectId().catch(() => null);
  const [token, tokenMs] = await timed(() => auth.getAccessToken());
  check('8a: ADC gives an access token', typeof token === 'string' && token.length > 0,
    { client: client.constructor.name, projectId, credentialsFile: process.env.GOOGLE_APPLICATION_CREDENTIALS ? 'GOOGLE_APPLICATION_CREDENTIALS' : 'well-known file or metadata server', tokenMs });

  // 8b: wrap and unwrap.
  const dataKey = randomBytes(32);
  const [wrapped, wrapMs] = await timed(() => a.wrap(dataKey));
  const wrapInfo = a.last;
  const [back, unwrapMs] = await timed(() => a.unwrap(wrapped));
  check('8b: wrap and unwrap of a data key of 32 bytes', back.equals(dataKey),
    { ciphertextBytes: wrapped.length, version: wrapInfo.version, protectionLevel: wrapInfo.protectionLevel, usedPrimary: a.last.usedPrimary, wrapMs, unwrapMs });
  writeFileSync(STATE, JSON.stringify({ keyRef: keyA, wrapped: wrapped.toString('base64'), sha256: sha(dataKey), version: wrapInfo.version }), { mode: 0o600 });
  info('8b: the state file for 8h and 8i', STATE);

  // 8c: KMS refuses a different AAD.
  const response = await fetch(`${KMS_ENDPOINT}/v1/${keyA}:decrypt`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ ciphertext: wrapped.toString('base64'), additionalAuthenticatedData: Buffer.from('other').toString('base64') }),
  });
  const body = await response.json().catch(() => ({}));
  check('8c: KMS refuses the wrapped key with a different additional authenticated data', !response.ok,
    { status: response.status, code: body.error?.status, message: body.error?.message });

  // 8d: integrity fields.
  const crcResponse = await fetch(`${KMS_ENDPOINT}/v1/${keyA}:encrypt`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ plaintext: dataKey.toString('base64'), plaintextCrc32c: String((crc32c(dataKey) + 1) >>> 0) }),
  });
  const crcBody = await crcResponse.json().catch(() => ({}));
  check('8d: KMS refuses a wrong plaintextCrc32c', !crcResponse.ok, { status: crcResponse.status, code: crcBody.error?.status });

  // 8e: rewrap env -> A, and A -> B.
  const env = envMasterKeyProvider(randomBytes(32));
  const plain = [randomBytes(32), randomBytes(32), randomBytes(32)];
  const rows = await Promise.all(plain.map(async (k, i) => ({ id: `dk_${i + 1}`, wrapped_key: await env.wrap(k), master_key_provider: 'env', master_key_ref: env.keyRef })));
  const [toA, toAMs] = await timed(() => rewrap(rows, env, a));
  const okA = (await Promise.all(rows.map((r) => a.unwrap(r.wrapped_key)))).every((k, i) => k.equals(plain[i]));
  check('8e: rewrap env -> gcp-kms of 3 data keys', toA.rewrapped.length === 3 && okA, { ms: toAMs });
  const keyB = process.env.ZELKOVA_NEW_MASTER_KEY_REF;
  if (keyB) {
    const b = createGcpKmsKeyProvider({ keyRef: keyB, setting: 'ZELKOVA_NEW_MASTER_KEY_REF' });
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
    const denied = await failureOf(() => createGcpKmsKeyProvider({ keyRef: deniedRef }).wrap(dataKey));
    check('8g: a key without permission fails at once, with the IAM role in the message',
      denied?.status === 403 && denied.attempts === 1, { status: denied?.status, attempts: denied?.attempts, message: denied?.message });
  } else {
    info('8g: ZELKOVA_TRIAL_DENIED_REF is not set, so the check did not run', null);
  }
} else if (mode === 'after-rotation' || mode === 'after-disable') {
  if (!existsSync(STATE)) {
    console.error(`${STATE} does not exist. Run "node manual.mjs" first.`);
    process.exit(2);
  }
  const state = JSON.parse(readFileSync(STATE, 'utf8'));
  const wrapped = Buffer.from(state.wrapped, 'base64');
  if (mode === 'after-rotation') {
    const back = await a.unwrap(wrapped);
    // The JSON answer of KMS leaves out a field that is false, so a missing usedPrimary is false.
    check('8h: the old wrap still unwraps after a new primary version; usedPrimary is false',
      sha(back) === state.sha256 && a.last.usedPrimary !== true, { usedPrimary: a.last.usedPrimary ?? 'not in the answer' });
    await a.wrap(randomBytes(32));
    check('8h: a new wrap uses the new primary version; keyRef stays the same', a.last.version !== state.version && a.keyRef === state.keyRef,
      { before: state.version, after: a.last.version });
  } else {
    const failure = await failureOf(() => a.unwrap(wrapped));
    check('8i: the wrap of a disabled version fails at once, with no retry', failure !== null && failure.attempts === 1,
      { status: failure?.status, attempts: failure?.attempts, message: failure?.message });
  }
} else {
  console.error(`Unknown mode "${mode}". Use no argument, after-rotation or after-disable.`);
  process.exit(2);
}

console.log(failures === 0 ? 'RESULT: all checks passed' : `RESULT: ${failures} check(s) failed`);
process.exitCode = failures === 0 ? 0 : 1;
