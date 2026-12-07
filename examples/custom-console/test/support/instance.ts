import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { startTestInstance } from '@zelkovajs/core/testing';
import type { Page } from 'playwright';
import { build } from 'vite';

import { AppModule } from '../../src/app.module.js';

/** The project root of the example. */
export const projectDir = fileURLToPath(new URL('../../', import.meta.url));

export const PASSWORD = 'correct horse battery';

/**
 * The RFC 6238 code of a TOTP key, as an authenticator app computes it: 6 digits, a
 * step of 30 seconds and HMAC-SHA-1. The key is the base32 text that `/enroll` shows.
 */
export function totpCode(key: string, at: number = Date.now()): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const char of key.replace(/=+$/, '').toUpperCase()) bits += alphabet.indexOf(char).toString(2).padStart(5, '0');
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const mac = createHmac('sha1', Buffer.from(bytes)).update(counter).digest();
  const offset = (mac[mac.length - 1] ?? 0) & 0x0f;
  return ((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).toString().padStart(6, '0');
}

/**
 * The owner needs a second factor, so the invitation opens `/enroll`. The page adds an
 * authenticator app. Returns the TOTP key for the later sign-ins.
 */
export async function enrollTotp(page: Page): Promise<string> {
  await page.waitForURL((current) => current.pathname === '/enroll');
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Add an authenticator app' }).click();
  const key = (await page.locator('[data-totp-key]').textContent()) ?? '';
  await page.getByLabel('Code').fill(totpCode(key));
  await page.getByRole('button', { name: 'Confirm' }).click();
  return key;
}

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
  // #region start-test-instance
  const instance = await startTestInstance(AppModule, {
    cwd: projectDir,
    consoleRoot: consoleDir,
    env: extraEnv,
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
