import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { startTestInstance } from '@zelkovajs/core/testing';
import { build } from 'vite';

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
 * Starts the application of the example with `startTestInstance`. The instance serves
 * the built console from `consoleDir`, in place of the setting `console.root`.
 * `extraEnv` adds more `ZELKOVA__` variables, for example
 * `ZELKOVA__SERVER__ALLOWED_ORIGINS`.
 */
export async function startInstance(consoleDir: string, extraEnv: Record<string, string> = {}): Promise<Instance> {
  // `zelkova.config.ts` sets `console.root` to `console/dist`. Startup checks that this
  // directory holds `index.html`, also when `consoleRoot` replaces the setting. A new
  // checkout has no build in `console/dist`. So the variable sets `console.root` to
  // the console that the test built.
  const env = { ZELKOVA__CONSOLE__ROOT: consoleDir, ...extraEnv };
  // #region start-test-instance
  const instance = await startTestInstance(AppModule, {
    cwd: projectDir,
    consoleRoot: consoleDir,
    env,
  });
  // #endregion start-test-instance
  try {
    // #region invite-owner
    const email = 'ada@example.com';
    const { inviteUrl } = await instance.app.modules()!.identity.createOwner({
      email,
      displayName: 'Ada',
      appRoles: ['greeter'],
    });
    // #endregion invite-owner
    return {
      url: instance.url,
      email,
      inviteToken: inviteUrl.slice(inviteUrl.lastIndexOf('/') + 1),
      close: () => instance.close(),
    };
  } catch (error) {
    await instance.close();
    throw error;
  }
}
