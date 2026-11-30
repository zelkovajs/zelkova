import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PGlite } from '@electric-sql/pglite';
import { Zelkova, loadConfig, migrateApplication, moduleContributions } from '@zelkovajs/core';
import type { ExecutorDeps, StartedApplication } from '@zelkovajs/core';
import { envMasterKeyProvider } from '@zelkovajs/core/internal';
import { pgliteConnection } from '@zelkovajs/core/testing';
import { build } from 'vite';

// The in-memory engine of decision 0001 is not a public export. The core tests import
// it by a relative path, and this test does the same.
import { memoryExecutor } from '../../../../packages/core/src/runtime/index.js';

import { AppModule } from '../../src/app.module.js';

/** The project root of the example. */
export const projectDir = fileURLToPath(new URL('../../', import.meta.url));

export const PASSWORD = 'correct horse battery';

/** Builds the example console with Vite into a new directory, and returns the directory. */
export async function buildConsole(): Promise<string> {
  const outDir = await mkdtemp(join(tmpdir(), 'zelkova-custom-console-'));
  try {
    await build({
      configFile: join(projectDir, 'console', 'vite.config.ts'),
      mode: 'production',
      logLevel: 'error',
      build: { outDir, emptyOutDir: true },
    });
  } catch (error) {
    await rm(outDir, { recursive: true, force: true });
    throw error;
  }
  return outDir;
}

/** A free TCP port on the loopback address. */
export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

export interface Instance {
  /** The public URL, for example `http://localhost:41234`. */
  url: string;
  /** The email of the owner. The owner has the role `greeter`. */
  email: string;
  /** The token of the invitation of the owner. The owner accepts it on `/invite/<token>`. */
  inviteToken: string;
  close(): Promise<void>;
}

/**
 * Starts the application of the example on an embedded PostgreSQL, with the runs on
 * the in-memory engine. The setting `console.root` names the directory of the built
 * console, as `zelkova.config.ts` does in a real project. `extraEnv` adds more
 * `ZELKOVA__` variables, for example `ZELKOVA__SERVER__ALLOWED_ORIGINS`.
 */
export async function startInstance(consoleDir: string, extraEnv: Record<string, string> = {}): Promise<Instance> {
  const port = await freePort();
  const url = `http://localhost:${port}`;
  const env = {
    ZELKOVA__SERVER__PUBLIC_URL: url,
    ZELKOVA__SERVER__PORT: String(port),
    ZELKOVA__CONSOLE__ROOT: consoleDir,
    ...extraEnv,
  };
  const pg = await PGlite.create();
  const connection = pgliteConnection(pg);
  const masterKeyProvider = envMasterKeyProvider(randomBytes(32));
  let app: StartedApplication | undefined;
  try {
    await migrateApplication({
      config: await loadConfig({ cwd: projectDir, env }),
      access: { connection, masterKeyProvider, databaseUrl: null },
      contributions: moduleContributions({ databaseUrl: null }),
      env: {},
      out: () => {},
    });
    app = await Zelkova.create(AppModule, {
      cwd: projectDir,
      env,
      connection,
      masterKeyProvider,
      executor: (deps: ExecutorDeps) => memoryExecutor({ instantiate: deps.instantiate, tools: deps.tools, out: () => {} }).factory,
      host: '127.0.0.1',
      handleSignals: false,
      out: () => {},
    });
    await app.start();

    const email = 'ada@example.com';
    const { inviteUrl } = await app.modules()!.identity.createOwner({ email, displayName: 'Ada', appRoles: ['greeter'] });
    const started = app;
    return {
      url,
      email,
      inviteToken: inviteUrl.slice(inviteUrl.lastIndexOf('/') + 1),
      async close() {
        await started.stop();
        await pg.close();
      },
    };
  } catch (error) {
    await app?.stop();
    await pg.close();
    throw error;
  }
}
