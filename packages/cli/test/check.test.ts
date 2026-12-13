import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { main } from '../src/index.js';
import type { CliContext } from '../src/index.js';

const KEY = Buffer.alloc(32, 7).toString('base64');
const FIXTURE = pathToFileURL(join(import.meta.dirname, 'fixtures', 'check-app.ts')).href;

let dir: string;
let printed: string[];
let errors: string[];

// The context gives no connection, and the environment holds no ZELKOVA_DATABASE_URL.
// So a command that opens the store fails.
function context(env: Record<string, string> = {}): CliContext {
  return {
    cwd: dir,
    env,
    print: (line) => printed.push(line),
    printError: (line) => errors.push(line),
    out: () => {},
  };
}

/** Writes a built entry file that creates the application with the module `name` of the fixture. */
async function entry(name: string): Promise<void> {
  await writeFile(
    join(dir, 'main.js'),
    `import { writeFileSync } from 'node:fs';
import { Zelkova } from '@zelkovajs/core';
import { ${name} } from '${FIXTURE}';
const app = await Zelkova.create(${name});
writeFileSync(new URL('./started', import.meta.url), 'yes');
await app.start();
`,
  );
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'zelkova-check-'));
  await writeFile(join(dir, 'zelkova.config.ts'), `export default { server: { publicUrl: 'http://localhost:8080' } };\n`);
  printed = [];
  errors = [];
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('zelkova check', () => {
  it('exits with the code 0 for an application with no problem, without a database', async () => {
    await entry('GoodModule');
    expect(await main(['check', '--entry', 'main.js'], context())).toBe(0);
    expect(errors).toEqual([]);
    expect(printed).toEqual(['The check found no problem: 1 workflow(s), 1 tool(s), 0 model(s).']);
    expect(existsSync(join(dir, 'started'))).toBe(false);
  });

  it('acceptance 3: a misspelt permission and a tool listed twice give the code 2 and both problems in one run', async () => {
    await entry('BrokenModule');
    expect(await main(['check', '--entry', 'main.js'], context())).toBe(2);
    const message = errors.join('\n');
    expect(message).toContain('step 2');
    expect(message).toContain('The tool registry lists the tool "sales_by_month" twice.');
    expect(message).toContain('The role "analyst" grants "crm:raed", but no workflow, tool, operation or model declares it.');
    expect(existsSync(join(dir, 'started'))).toBe(false);
  });

  it('acceptance 11: a workflow without constructor parameter types gives the code 2, the workflow and the settings', async () => {
    await entry('BundledModule');
    expect(await main(['check', '--entry', 'main.js'], context())).toBe(2);
    const message = errors.join('\n');
    expect(message).toContain('The workflow "bundled-report" (class BundledReport) has constructor parameters that carry no types.');
    expect(message).toContain('experimentalDecorators and emitDecoratorMetadata');
  });

  it('gives the code 2 at step 1 and names ZELKOVA_DATABASE_URL for a database URL that does not parse', async () => {
    await entry('GoodModule');
    const env = { ZELKOVA_DATABASE_URL: 'host=db password=pw-in-dsn', ZELKOVA_MASTER_KEY: KEY };
    expect(await main(['check', '--entry', 'main.js'], context(env))).toBe(2);
    const message = errors.join('\n');
    expect(message).toContain('Startup stopped at step 1: ZELKOVA_DATABASE_URL is not a PostgreSQL URL.');
    expect(message).not.toContain('pw-in-dsn');
  });

  it('stops at step 1 for an unknown ZELKOVA_MASTER_KEY_PROVIDER, as startup does', async () => {
    await entry('BrokenModule');
    const env = { ZELKOVA_DATABASE_URL: 'postgres://zelkova@db/zelkova', ZELKOVA_MASTER_KEY_PROVIDER: 'other' };
    expect(await main(['check', '--entry', 'main.js'], context(env))).toBe(2);
    const message = errors.join('\n');
    expect(message).toContain('Startup stopped at step 1: ZELKOVA_MASTER_KEY_PROVIDER "other" is not known.');
    expect(message).not.toContain('sales_by_month');
  });

  it('reports a missing master key if only ZELKOVA_DATABASE_URL is set, as startup does', async () => {
    await entry('GoodModule');
    expect(await main(['check', '--entry', 'main.js'], context({ ZELKOVA_DATABASE_URL: 'postgres://zelkova@db/zelkova' }))).toBe(2);
    expect(errors.join('\n')).toContain('Startup stopped at step 1: The environment variable ZELKOVA_MASTER_KEY is not set.');
  });

  it('reports each missing bootstrap variable in one run', async () => {
    await entry('GoodModule');
    expect(await main(['check', '--entry', 'main.js'], context({ ZELKOVA_MASTER_KEY_PROVIDER: 'env' }))).toBe(2);
    const message = errors.join('\n');
    expect(message).toContain('Startup stopped at step 1 with 2 problems:');
    expect(message).toContain('The environment variable ZELKOVA_DATABASE_URL is not set.');
    expect(message).toContain('The environment variable ZELKOVA_MASTER_KEY is not set.');
  });

  it('exits with the code 0 for valid bootstrap variables, and connects to no database', async () => {
    await entry('GoodModule');
    // Nothing listens at this address. A connection attempt would fail.
    const env = { ZELKOVA_DATABASE_URL: 'postgres://zelkova:pw@127.0.0.1:1/zelkova', ZELKOVA_MASTER_KEY: KEY };
    expect(await main(['check', '--entry', 'main.js'], context(env))).toBe(0);
    expect(errors).toEqual([]);
  });

  it('exits with the code 0 for a database URL with a Unix socket', async () => {
    await entry('GoodModule');
    const env = { ZELKOVA_DATABASE_URL: 'postgresql://zelkova@localhost/zelkova?host=/var/run/postgresql', ZELKOVA_MASTER_KEY: KEY };
    expect(await main(['check', '--entry', 'main.js'], context(env))).toBe(0);
    expect(errors).toEqual([]);
  });

  it('stops at step 1 for a socket URL with no user name and no host name, as startup does', async () => {
    await entry('GoodModule');
    const env = { ZELKOVA_DATABASE_URL: 'postgresql:///zelkova?host=/var/run/postgresql', ZELKOVA_MASTER_KEY: KEY };
    expect(await main(['check', '--entry', 'main.js'], context(env))).toBe(2);
    const message = errors.join('\n');
    expect(message).toContain('Startup stopped at step 1: ZELKOVA_DATABASE_URL has no user name and no host name.');
    expect(message).toContain('postgresql://<user>@localhost/<database>?host=/var/run/postgresql');
  });

  it('reports an invalid configuration with the code 2', async () => {
    await entry('GoodModule');
    await writeFile(join(dir, 'zelkova.config.ts'), `export default { server: { publicUrl: 'http://localhost:8080' }, runtime: { maxRuning: 1 } };\n`);
    expect(await main(['check', '--entry', 'main.js'], context())).toBe(2);
    expect(errors.join('\n')).toContain('maxRuning');
  });

  it('exits with the code 2 when the entry file does not exist', async () => {
    expect(await main(['check'], context())).toBe(2);
    expect(errors.join('\n')).toContain('dist/main.js');
  });
});

describe('the browser worker settings', () => {
  const WORKER_CONFIG = `export default { server: { publicUrl: 'http://localhost:8080' }, browser: { workerUrl: 'ws://browser-worker:3000/' } };\n`;
  const BOOTSTRAP = { ZELKOVA_DATABASE_URL: 'postgres://zelkova:pw@127.0.0.1:1/zelkova', ZELKOVA_MASTER_KEY: KEY };

  it('acceptance 25: zelkova start exits with the code 2 for a browser adapter without browser.workerUrl, and names the setting', async () => {
    // The entry gives the project directory and the environment, as an instance reads them.
    await writeFile(
      join(dir, 'main.js'),
      `import { Zelkova } from '@zelkovajs/core';
import { BrowserModule } from '${FIXTURE}';
const app = await Zelkova.create(BrowserModule, { cwd: ${JSON.stringify(dir)}, env: ${JSON.stringify(BOOTSTRAP)} });
await app.start();
`,
    );
    expect(await main(['start', '--entry', 'main.js'], context())).toBe(2);
    const message = errors.join('\n');
    expect(message).toContain('step 2');
    expect(message).toContain('The browser adapter "portal-web" needs the setting browser.workerUrl');
  });

  it('accepts a browser adapter with browser.workerUrl, and needs no worker secret without the bootstrap variables', async () => {
    await entry('BrowserModule');
    await writeFile(join(dir, 'zelkova.config.ts'), WORKER_CONFIG);
    expect(await main(['check', '--entry', 'main.js'], context())).toBe(0);
    expect(errors).toEqual([]);
  });

  it('stops at step 1 for browser.workerUrl without ZELKOVA_BROWSER_WORKER_SECRET, when it reads the bootstrap variables', async () => {
    await entry('BrowserModule');
    await writeFile(join(dir, 'zelkova.config.ts'), WORKER_CONFIG);
    expect(await main(['check', '--entry', 'main.js'], context(BOOTSTRAP))).toBe(2);
    expect(errors.join('\n')).toContain('Startup stopped at step 1: The setting browser.workerUrl needs the variable ZELKOVA_BROWSER_WORKER_SECRET');
  });

  it('refuses a worker secret that is not 32 bytes as hex, and does not print it', async () => {
    await entry('BrowserModule');
    await writeFile(join(dir, 'zelkova.config.ts'), WORKER_CONFIG);
    const env = { ...BOOTSTRAP, ZELKOVA_BROWSER_WORKER_SECRET: 'not-a-good-secret' };
    expect(await main(['check', '--entry', 'main.js'], context(env))).toBe(2);
    const message = errors.join('\n');
    expect(message).toContain('ZELKOVA_BROWSER_WORKER_SECRET must hold 32 random bytes as hex');
    expect(message).not.toContain('not-a-good-secret');
    errors = [];
    const good = { ...BOOTSTRAP, ZELKOVA_BROWSER_WORKER_SECRET: 'ab'.repeat(32) };
    expect(await main(['check', '--entry', 'main.js'], context(good))).toBe(0);
  });
});
