import type { ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { LOCAL_HOSTS } from '../../src/server/settings.js';

// The shared parts of the opt-in tests on a real PostgreSQL server with the real DBOS:
// `sweeper-postgres.test.ts`, `waits-postgres.test.ts` and `migrate-postgres.test.ts`.

/** The URL of the PostgreSQL server. Each test skips when it is not set. */
export const SERVER_URL = process.env['ZELKOVA_TEST_POSTGRES_URL'];

/** The build of `@zelkovajs/core`. Each instance script imports it. */
const BUILD = fileURLToPath(new URL('../../dist/index.js', import.meta.url));

/**
 * Checks that `SERVER_URL` names a server on this computer, and that the build exists.
 * @throws {Error} for a remote server or a missing build.
 */
export function checkServer(): void {
  const server = new URL(SERVER_URL!);
  if (!LOCAL_HOSTS.has(server.hostname)) {
    throw new Error(`ZELKOVA_TEST_POSTGRES_URL must name a server on this computer, not ${server.hostname}.`);
  }
  if (!existsSync(BUILD)) throw new Error('The build of @zelkovajs/core is missing. Run `pnpm build` first.');
}

/** Parses one line of standard output. DBOS also writes plain-text lines there, so a line that is not a JSON object gives `undefined`. */
export function parseLine<T extends object>(line: string): Partial<T> | undefined {
  try {
    const value = JSON.parse(line) as unknown;
    return typeof value === 'object' && value !== null ? (value as Partial<T>) : undefined;
  } catch {
    return undefined;
  }
}

/** Resolves with the exit code of the child process. */
export function exited(child: ChildProcess): Promise<number | null> {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve) => child.once('exit', (code) => resolve(code)));
}
