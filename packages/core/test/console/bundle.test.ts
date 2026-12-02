import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'vite';
import type { Rolldown } from 'vite';
import { beforeAll, describe, expect, it } from 'vitest';

// The console reaches Zelkova only through the API, so its bundle must hold no server
// module. It imports the values of the API from one contracts module, and each type
// with `import type`. These tests build the console in memory and read the source
// module of each part of the bundle.

const BUILD_TIMEOUT_MS = 120_000;

const packageDir = fileURLToPath(new URL('../../', import.meta.url));
const consoleDir = join(packageDir, 'console');
const sourceDir = join(packageDir, 'src');

/** The modules of `src` that the console may bundle. Each one holds only constants. */
const ALLOWED_SOURCES = ['contracts/values.ts'];

let moduleIds: string[];

beforeAll(async () => {
  const result = await build({
    configFile: join(consoleDir, 'vite.config.ts'),
    root: consoleDir,
    mode: 'production',
    logLevel: 'error',
    build: { write: false },
  });
  const outputs = (Array.isArray(result) ? result : [result]) as Rolldown.RolldownOutput[];
  moduleIds = outputs.flatMap((output) =>
    output.output.flatMap((part) => (part.type === 'chunk' ? part.moduleIds : [])),
  );
}, BUILD_TIMEOUT_MS);

/** The path of each bundled module of `src`, relative to `src`, with `/` as the separator. */
function bundledSources(): string[] {
  return moduleIds
    .filter((id) => id.startsWith(sourceDir + sep))
    .map((id) => relative(sourceDir, id).split(sep).join('/'))
    .sort();
}

describe('the bundle of the console', () => {
  it('holds the console code, so that the checks below read the real module list', () => {
    expect(moduleIds.some((id) => id.startsWith(join(consoleDir, 'src') + sep))).toBe(true);
  });

  it('holds no module of src except the values of the contracts', () => {
    expect(bundledSources()).toEqual(ALLOWED_SOURCES);
  });

  it('holds no ulid and no other package of the server', () => {
    const packages = ['ulid', 'kysely', 'fastify', 'zod', 'pg', 'better-auth', '@dbos-inc', '@opentelemetry'];
    const found = moduleIds.filter((id) => packages.some((name) => id.includes(`${sep}node_modules${sep}${name}${sep}`)));
    expect(found).toEqual([]);
  });
});
