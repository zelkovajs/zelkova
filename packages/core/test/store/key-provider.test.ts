import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { fakeKeyProvider } from '@zelkovajs/adapter-kit/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { StartupError, loadConfig, storeAccess } from '../../src/index.js';
import { checkStoreEnvironment, readNewMasterKeyProvider, readSecretStore, readStoreEnvironment } from '../../src/store/index.js';

const DATABASE_URL = 'postgres://zelkova@db/zelkova';
const KEY = 'projects/p/locations/europe-west3/keyRings/r/cryptoKeys/k';

let dir: string;

// The bin shim of pnpm sets NODE_PATH to the hoisted packages of this workspace, and
// Node.js resolves a package from NODE_PATH too. So the tests clear NODE_PATH: then
// only the project root in `dir` holds the package.
const initPaths = (Module as unknown as { _initPaths(): void })._initPaths;
const nodePath = process.env['NODE_PATH'];

beforeEach(async () => {
  delete process.env['NODE_PATH'];
  initPaths();
  dir = await mkdtemp(join(tmpdir(), 'zelkova-key-provider-'));
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'project', type: 'module' }));
});

afterEach(async () => {
  if (nodePath !== undefined) process.env['NODE_PATH'] = nodePath;
  initPaths();
  await rm(dir, { recursive: true, force: true });
});

/**
 * Writes a stand-in for `@zelkovajs/key-gcp-kms` into the project. Its provider holds
 * the arguments of `create`. The core does not depend on the package, so only the
 * project root can resolve it.
 */
async function installPackage(kind = 'gcp-kms'): Promise<void> {
  const root = join(dir, 'node_modules', '@zelkovajs', 'key-gcp-kms');
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ name: '@zelkovajs/key-gcp-kms', type: 'module', exports: { '.': { default: './index.js' } } }),
  );
  await writeFile(
    join(root, 'index.js'),
    `export const keyProvider = { kind: '${kind}', create: ({ keyRef, setting }) => {
      if (keyRef === undefined) throw new Error(setting + ' is missing.');
      return { id: '${kind}', keyRef, setting, wrap: async (k) => k, unwrap: async (k) => k };
    } };\n`,
  );
}

const gcpEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
  ZELKOVA_DATABASE_URL: DATABASE_URL,
  ZELKOVA_MASTER_KEY_PROVIDER: 'gcp-kms',
  ZELKOVA_MASTER_KEY_REF: KEY,
  ...extra,
});

describe('the key provider loader', () => {
  it('acceptance 15: gcp-kms without the package stops startup before the store opens, and names the package', async () => {
    const config = await loadConfig({ cwd: dir, env: {}, values: { server: { publicUrl: 'http://localhost:8080' } } });
    const error = await storeAccess(config, gcpEnv(), {}, dir).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(StartupError);
    expect((error as StartupError).step).toBe(1);
    expect((error as StartupError).message).toContain(
      'ZELKOVA_MASTER_KEY_PROVIDER is "gcp-kms", but the project has no package @zelkovajs/key-gcp-kms. Install it: pnpm add @zelkovajs/key-gcp-kms',
    );
    expect(await checkStoreEnvironment(gcpEnv(), dir)).toEqual([
      'ZELKOVA_MASTER_KEY_PROVIDER is "gcp-kms", but the project has no package @zelkovajs/key-gcp-kms. Install it: pnpm add @zelkovajs/key-gcp-kms',
    ]);
  });

  it('acceptance 16: aws-kms is not known, and the message names env and gcp-kms', async () => {
    await expect(readStoreEnvironment(gcpEnv({ ZELKOVA_MASTER_KEY_PROVIDER: 'aws-kms' }), dir)).rejects.toThrow(
      expect.objectContaining({
        code: 'invalid_input',
        message: 'ZELKOVA_MASTER_KEY_PROVIDER "aws-kms" is not known. Use env or gcp-kms.',
      }),
    );
    // A name of an Object property is not a provider either.
    await expect(readStoreEnvironment(gcpEnv({ ZELKOVA_MASTER_KEY_PROVIDER: 'toString' }), dir)).rejects.toThrow('is not known');
  });

  it('imports the package from the project root, and gives it the key reference and the name of its variable', async () => {
    await installPackage();
    const { masterKeyProvider } = await readStoreEnvironment(gcpEnv(), dir);
    expect(masterKeyProvider).toMatchObject({ id: 'gcp-kms', keyRef: KEY, setting: 'ZELKOVA_MASTER_KEY_REF' });
    expect(await checkStoreEnvironment(gcpEnv(), dir)).toEqual([]);
    expect(await checkStoreEnvironment({ ZELKOVA_DATABASE_URL: DATABASE_URL, ZELKOVA_MASTER_KEY_PROVIDER: 'gcp-kms' }, dir)).toEqual([
      'ZELKOVA_MASTER_KEY_REF is missing.',
    ]);
  });

  it('reads the new key of zelkova keys rewrap from the ZELKOVA_NEW_MASTER_KEY variables with the same loader', async () => {
    await installPackage();
    const provider = await readNewMasterKeyProvider({ ZELKOVA_NEW_MASTER_KEY_PROVIDER: 'gcp-kms', ZELKOVA_NEW_MASTER_KEY_REF: KEY }, dir);
    expect(provider).toMatchObject({ id: 'gcp-kms', keyRef: KEY, setting: 'ZELKOVA_NEW_MASTER_KEY_REF' });
  });

  it('accepts gcp-kms when NODE_ENV is production', async () => {
    await installPackage();
    const { masterKeyProvider } = await readStoreEnvironment(gcpEnv({ NODE_ENV: 'production' }), dir);
    expect(masterKeyProvider.id).toBe('gcp-kms');
  });

  it('refuses a package that does not export a key provider of the kind', async () => {
    await installPackage('other');
    await expect(readStoreEnvironment(gcpEnv(), dir)).rejects.toThrow(
      'The package @zelkovajs/key-gcp-kms does not export a key provider of the kind "gcp-kms".',
    );
  });

  it('loads no package when the option masterKeyProvider gives the provider', async () => {
    const config = await loadConfig({ cwd: dir, env: {}, values: { server: { publicUrl: 'http://localhost:8080' } } });
    const fake = fakeKeyProvider();
    const access = await storeAccess(config, gcpEnv(), { masterKeyProvider: fake }, dir);
    expect(access.masterKeyProvider).toBe(fake);
    expect(access.databaseUrl).toBe(DATABASE_URL);
  });
});

describe('the secret store loader', () => {
  it('uses the database store when ZELKOVA_SECRET_STORE is not set, also in production', async () => {
    expect(await readSecretStore({}, dir)).toBe('database');
    expect(await readSecretStore({ NODE_ENV: 'production', ZELKOVA_SECRET_STORE: '' }, dir)).toBe('database');
    expect(await readSecretStore({ NODE_ENV: 'production', ZELKOVA_SECRET_STORE: 'database' }, dir)).toBe('database');
  });

  it('refuses the env store in production, and an unknown store', async () => {
    await expect(readSecretStore({ NODE_ENV: 'production', ZELKOVA_SECRET_STORE: 'env' }, dir)).rejects.toThrow(
      'ZELKOVA_SECRET_STORE is "env", and NODE_ENV is "production". The env store keeps each credential beside the process in plain text. Use database or 1password in production.',
    );
    await expect(readSecretStore({ ZELKOVA_SECRET_STORE: 'vault' }, dir)).rejects.toThrow(
      'ZELKOVA_SECRET_STORE "vault" is not known. Use database, env or 1password.',
    );
  });

  it('names the package @zelkovajs/secrets-op when the project lacks it', async () => {
    await expect(readSecretStore({ ZELKOVA_SECRET_STORE: '1password' }, dir)).rejects.toThrow(
      expect.objectContaining({
        code: 'invalid_input',
        message:
          'ZELKOVA_SECRET_STORE is "1password", but the project has no package @zelkovajs/secrets-op. Install it: pnpm add @zelkovajs/secrets-op',
      }),
    );
  });
});

describe('fakeKeyProvider', () => {
  it('wraps and unwraps in the process, and fails with source_unavailable while it is not reachable', async () => {
    const fake = fakeKeyProvider({ id: 'fake', keyRef: 'key-1' });
    const dataKey = randomBytes(32);
    const wrapped = await fake.wrap(dataKey);
    expect(wrapped.includes(dataKey)).toBe(false);
    expect(await fake.unwrap(wrapped)).toEqual(dataKey);
    expect(await fake.check?.()).toBe('ok');

    fake.reachable = false;
    await expect(fake.unwrap(wrapped)).rejects.toThrow(expect.objectContaining({ code: 'source_unavailable' }));
    expect(await fake.check?.()).toBe('unavailable');
    expect(fake.calls()).toBe(5);
  });
});
