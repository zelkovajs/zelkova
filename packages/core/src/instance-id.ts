import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { hostname } from 'node:os';
import { resolve } from 'node:path';

import type { Environment } from './config.js';
import { StartupError } from './errors.js';

/** The characters and the length that `ZELKOVA_INSTANCE_ID` permits. */
const INSTANCE_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * The ID of this instance. DBOS uses it as the executor ID, so it must stay the same
 * across restarts. At launch, DBOS recovers only the workflows of its own executor ID.
 *
 * The ID is `ZELKOVA_INSTANCE_ID`, else `<host name>-<8 hex characters>`. The hex
 * characters come from the SHA-256 of the real path of the project root. So each
 * restart of one project on one host gets the same ID.
 *
 * Two instances with the same ID must not run at the same moment. At startup step 4,
 * the application takes the advisory lock `zelkova.instance.<id>`, so a second
 * instance with the ID stops. SPECS.md, section "Router and runs", part "The instance
 * ID", states the rule.
 * @throws {StartupError} at step 1 if `ZELKOVA_INSTANCE_ID` holds a bad value.
 */
export function instanceIdOf(cwd: string, env: Environment, host: string = hostname()): string {
  const fromEnv = env['ZELKOVA_INSTANCE_ID'];
  if (fromEnv !== undefined && fromEnv !== '') {
    if (!INSTANCE_ID_PATTERN.test(fromEnv)) {
      throw new StartupError(1, [
        'ZELKOVA_INSTANCE_ID must have 1 to 128 characters, and only letters, digits, ".", "_" and "-".',
      ]);
    }
    return fromEnv;
  }
  const safeHost = host.replace(/[^A-Za-z0-9.-]/g, '-').slice(0, 100) || 'host';
  const digest = createHash('sha256').update(projectPath(cwd)).digest('hex').slice(0, 8);
  return `${safeHost}-${digest}`;
}

/** The real path of the project root, so that a symbolic link gives the same ID. */
function projectPath(cwd: string): string {
  const absolute = resolve(cwd);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}
