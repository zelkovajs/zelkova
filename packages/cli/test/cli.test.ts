import { randomBytes } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createAccess } from '@zelkovajs/core/internal';
import { MIGRATE_ACTOR } from '@zelkovajs/core/contracts';
import type { Permission } from '@zelkovajs/core/contracts';
import { moduleContributions, moduleOptionsOf } from '@zelkovajs/core';
import type { ZelkovaModuleOptions } from '@zelkovajs/core';
import { createIdentity } from '@zelkovajs/core/internal';
import { createLogger } from '@zelkovajs/core/internal';
import { envMasterKeyProvider, openSystemStore } from '@zelkovajs/core/internal';
import type { MasterKeyProvider } from '@zelkovajs/core/internal';

// The testing module owns the PGlite connection. The tests import its source file
// by a relative path.
import { PUBLIC_URL, cookiesOf, send, tokenOf } from '../../core/test/identity/support/harness.js';
import { newPglite, pgliteConnection } from '../../core/src/testing/pglite.js';
import { DEV_KEY_FILE, compileProject, devSetup, main, runDev } from '../src/index.js';
import { DEV_WORKER_SECRET_FILE, startDevWorker } from '../src/browser-worker.js';
import type { CliContext } from '../src/index.js';

// zelkova dev reads each new revision in a child process. These hooks let it load the TypeScript sources.
const TS_HOOKS = `--import=${pathToFileURL(join(import.meta.dirname, 'support', 'ts-hooks.mjs')).href}`;
const FIXTURE = pathToFileURL(join(import.meta.dirname, 'fixtures', 'check-app.ts')).href;
const CONFIG = `export default { server: { publicUrl: 'http://localhost:8080' } };\n`;

let pg: PGlite;
let dir: string;
let printed: string[];
let errors: string[];

function context(changes: Partial<CliContext> = {}): CliContext {
  return {
    cwd: dir,
    env: {},
    print: (line) => printed.push(line),
    printError: (line) => errors.push(line),
    out: () => {},
    connection: pgliteConnection(pg),
    ...changes,
  };
}

const withKey = (): Partial<CliContext> => ({ masterKeyProvider: envMasterKeyProvider(randomBytes(32)) });

// PGlite starts in the hook, which takes several seconds on a busy machine.
const HOOK_TIMEOUT_MS = 30_000;

beforeEach(async () => {
  pg = await newPglite();
  dir = await mkdtemp(join(tmpdir(), 'zelkova-cli-'));
  await writeFile(join(dir, 'zelkova.config.ts'), CONFIG);
  printed = [];
  errors = [];
}, HOOK_TIMEOUT_MS);

afterEach(async () => {
  await pg.close();
  await rm(dir, { recursive: true, force: true });
}, HOOK_TIMEOUT_MS);

describe('zelkova dev', () => {
  it('acceptance 9: on an empty database it applies the migrations, creates a dev key and prints an owner invitation URL', async () => {
    const setup = await devSetup(context());
    expect(setup.keyCreated).toBe(true);
    expect(setup.applied.length).toBeGreaterThan(0);
    expect(setup.inviteUrl).toMatch(/^http:\/\/localhost:8080\/invite\/.+/);

    const keyFile = join(dir, DEV_KEY_FILE);
    expect(Buffer.from((await readFile(keyFile, 'utf8')).trim(), 'base64')).toHaveLength(32);
    expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    expect(setup.env['ZELKOVA_MASTER_KEY']).toBe((await readFile(keyFile, 'utf8')).trim());
    // The application process allows each new model.
    expect(setup.env['ZELKOVA_DEV']).toBe('1');
    // zelkova dev keeps the env secret store as its default, and keeps a store that the person names.
    expect(setup.env['ZELKOVA_SECRET_STORE']).toBe('env');
    expect((await devSetup(context({ env: { ...context().env, ZELKOVA_SECRET_STORE: 'database' } }))).env['ZELKOVA_SECRET_STORE']).toBe('database');

    // The second run reuses the key and applies nothing. The owner is still invited only.
    const again = await devSetup(context());
    expect(again.keyCreated).toBe(false);
    expect(again.applied).toEqual([]);
    expect(again.env['ZELKOVA_MASTER_KEY']).toBe(setup.env['ZELKOVA_MASTER_KEY']);
    expect(again.inviteUrl).not.toBeNull();

    // With an active owner, it prints no invitation.
    await pg.query(`update accounts set status = 'active' where system_role = 'owner'`);
    expect((await devSetup(context())).inviteUrl).toBeNull();
  });

  it('refuses to run when NODE_ENV is production', async () => {
    expect(await main(['dev'], context({ env: { NODE_ENV: 'production' } }))).toBe(2);
    expect(errors.join('\n')).toContain('does not run when NODE_ENV is "production"');
    expect(existsSync(join(dir, DEV_KEY_FILE))).toBe(false);
  });

  it('compiles with SWC and keeps the decorator metadata', async () => {
    await mkdir(join(dir, 'src', 'workflows'), { recursive: true });
    await writeFile(join(dir, 'src', 'main.ts'), `import { Report } from './workflows/report.js';\nexport { Report };\n`);
    await writeFile(
      join(dir, 'src', 'workflows', 'report.ts'),
      `const Mark = (): ClassDecorator => () => {};\nexport class Formatter {}\n@Mark()\nexport class Report {\n  constructor(private readonly formatter: Formatter) {}\n}\n`,
    );
    await writeFile(join(dir, 'src', 'types.d.ts'), 'export {};\n');
    expect(await compileProject(dir)).toEqual(['main.js', 'workflows/report.js']);
    const compiled = await readFile(join(dir, '.zelkova', 'dev', 'workflows', 'report.js'), 'utf8');
    expect(compiled).toMatch(/design:paramtypes[\s\S]*Formatter/);
  });
});

describe('zelkova dev with application migrations (#831)', () => {
  let crm: PGlite;
  const MIGRATIONS_FIXTURE = pathToFileURL(join(import.meta.dirname, 'fixtures', 'migrations-app.ts')).href;

  beforeEach(async () => {
    crm = await newPglite();
  }, HOOK_TIMEOUT_MS);

  afterEach(async () => {
    await crm.close();
  }, HOOK_TIMEOUT_MS);

  const ids = async (db: PGlite): Promise<string[]> =>
    (await db.query<{ id: string }>(`select id from schema_migrations where module = 'app' order by id`)).rows.map((r) => r.id);

  /**
   * Writes `src/main.ts`. The application process writes `run.txt`, and ends. zelkova dev
   * reads `module` from it. Each read adds the ID of the process that reads to `read.txt`.
   */
  async function entry(module: string): Promise<void> {
    await mkdir(join(dir, 'src'), { recursive: true });
    await writeFile(
      join(dir, 'src', 'main.ts'),
      `import { appendFileSync, writeFileSync } from 'node:fs';
if (process.env.ZELKOVA_DEV === '1') {
  writeFileSync('run.txt', 'started');
} else {
  appendFileSync(${JSON.stringify(join(dir, 'read.txt'))}, process.pid + '\\n');
  const { Zelkova, ZelkovaModule } = await import('@zelkovajs/core');
  ${module}
}
`,
    );
  }

  async function started(): Promise<void> {
    const file = join(dir, 'run.txt');
    for (let i = 0; i < 300 && !existsSync(file); i++) await new Promise((wait) => setTimeout(wait, 100));
    expect(existsSync(file)).toBe(true);
    await rm(file);
  }

  it('the setup applies the migrations of the system store and of an adapter with a migration connection', async () => {
    await entry(`await Zelkova.create((await import('${MIGRATIONS_FIXTURE}')).MigrationsModule);`);
    const setup = await devSetup(context({ migrateConnection: () => pgliteConnection(crm) }));
    expect(setup.applied).toEqual(expect.arrayContaining(['202701010000_app_audit', '202701010100_crm_notes', '202701010200_crm_tags']));
    expect(await ids(pg)).toEqual(['202701010000_app_audit']);
    expect(await ids(crm)).toEqual(['202701010100_crm_notes', '202701010200_crm_tags']);
    expect(errors).toEqual([]);
  });

  it('the setup names the variable of an adapter without ZELKOVA_MIGRATE_URL__<ADAPTER>, and does not change its database', async () => {
    await entry(`await Zelkova.create((await import('${MIGRATIONS_FIXTURE}')).MigrationsModule);`);
    const setup = await devSetup(context());
    expect(setup.applied).toContain('202701010000_app_audit');
    expect(printed).toContain('The adapter "crm-db" has migrations. Set ZELKOVA_MIGRATE_URL__CRM_DB to let zelkova dev apply them.');
    expect((await crm.query<{ t: string | null }>(`select to_regclass('schema_migrations') as t`)).rows[0]?.t).toBeNull();
  });

  it('applies the migrations of each new revision before it starts the application again', async () => {
    const app = (ids: string[], table = 't'): string =>
      `class App {}\n  ZelkovaModule({ migrations: ${JSON.stringify(ids.map((id) => ({ id, sql: [`create table ${table}_${id.slice(-1)} (id int)`] })))} })(App);\n  await Zelkova.create(App);`;
    await entry(app(['202701010000_app_a']));
    // A structured clone cannot copy a function. The read of a new revision still works (#847).
    await writeFile(join(dir, 'zelkova.config.ts'), `export default { server: { publicUrl: 'http://localhost:8080' }, app: { format: (s: string) => s.trim() } };\n`);
    const end = new AbortController();
    const done = runDev(context({ env: { NODE_OPTIONS: TS_HOOKS } }), { signal: end.signal });
    await started();
    expect(await ids(pg)).toEqual(['202701010000_app_a']);

    await entry(app(['202701010000_app_a', '202701020000_app_b']));
    await started();
    expect(await ids(pg)).toEqual(['202701010000_app_a', '202701020000_app_b']);

    // A changed migration prints the error, and the application still starts. It reports the problem itself.
    await entry(app(['202701010000_app_a', '202701020000_app_b'], 'u'));
    await started();
    expect(errors.join('\n')).toContain('zelkova dev could not apply the application migrations of the new source.');
    expect(await ids(pg)).toEqual(['202701010000_app_a', '202701020000_app_b']);
    end.abort();
    expect(await done).toBe(0);
    // The setup reads the first revision in this process. A child process reads each new revision (#847).
    const readers = (await readFile(join(dir, 'read.txt'), 'utf8')).trim().split('\n');
    expect(readers[0]).toBe(String(process.pid));
    expect(readers.length).toBeGreaterThanOrEqual(3);
    expect(readers.slice(1)).not.toContain(String(process.pid));
  }, 60_000);
});

// A fake `docker` command. It writes each call to the file FAKE_DOCKER_LOG. `run` prints
// the ready line of the worker, and waits for SIGTERM, as `docker run` of the worker does.
// The first FAKE_DOCKER_BUSY calls of `run` fail, as Docker fails for a port in use.
const FAKE_DOCKER = `#!${process.execPath}
const { appendFileSync, readFileSync } = process.getBuiltinModule('node:fs');
const log = (line) => appendFileSync(process.env.FAKE_DOCKER_LOG, line + '\\n');
const args = process.argv.slice(2);
log(JSON.stringify({ args, secret: process.env.ZELKOVA_BROWSER_WORKER_SECRET ?? null }));
if (args[0] !== 'run') process.exit(0);
const runs = readFileSync(process.env.FAKE_DOCKER_LOG, 'utf8').split('\\n').filter((line) => line.startsWith('{"args":["run"')).length;
if (runs <= Number(process.env.FAKE_DOCKER_BUSY ?? 0)) {
  const published = args[args.indexOf('-p') + 1].split(':');
  process.stderr.write('docker: Error response from daemon: driver failed programming external connectivity on endpoint x: Bind for ' + published[0] + ':' + published[1] + ' failed: port is already allocated.\\n');
  process.exit(125);
}
process.on('SIGTERM', () => { log('stopped'); process.exit(0); });
console.log('The browser worker is ready on 0.0.0.0:3000.');
setInterval(() => {}, 1000);
`;

describe('zelkova dev with a browser adapter', () => {
  let bin: string;
  let log: string;

  /** A project that lists the browser adapter package, with the package installed. */
  async function browserProject(): Promise<void> {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'app', type: 'module', dependencies: { '@zelkovajs/adapter-browser': '0.8.0' } }));
    const pkg = join(dir, 'node_modules', '@zelkovajs', 'adapter-browser');
    await mkdir(join(pkg, 'worker'), { recursive: true });
    await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: '@zelkovajs/adapter-browser', version: '0.8.0' }));
    await writeFile(join(pkg, 'worker', 'Dockerfile'), 'FROM scratch\n');
  }

  /**
   * Writes `src/main.ts`. zelkova dev reads the module in its own process, which has no
   * ZELKOVA_DEV. There the entry gives the module `name` of the fixture to Zelkova.create.
   * The application process has ZELKOVA_DEV, and it cannot import the TypeScript fixture.
   * There the entry writes the worker settings that it got, and ends. `beforeRead` runs
   * before the read.
   */
  async function devEntry(name: string, beforeRead = ''): Promise<void> {
    await mkdir(join(dir, 'src'), { recursive: true });
    await writeFile(
      join(dir, 'src', 'main.ts'),
      `import { writeFileSync } from 'node:fs';
if (process.env.ZELKOVA_DEV === '1') {
  writeFileSync('worker.json', JSON.stringify({ url: process.env.ZELKOVA__BROWSER__WORKER_URL, secret: process.env.ZELKOVA_BROWSER_WORKER_SECRET }));
} else {
  ${beforeRead}
  const { Zelkova } = await import('@zelkovajs/core');
  const fixture = await import('${FIXTURE}');
  await Zelkova.create(fixture.${name});
}
`,
    );
  }

  /** Waits for the worker settings that the application process writes. */
  async function workerSettings(): Promise<{ url?: string; secret?: string }> {
    const settings = join(dir, 'worker.json');
    for (let i = 0; i < 300 && !existsSync(settings); i++) await new Promise((wait) => setTimeout(wait, 100));
    return JSON.parse(await readFile(settings, 'utf8')) as { url?: string; secret?: string };
  }

  const calls = async (): Promise<Array<{ args: string[]; secret: string | null } | 'stopped'>> =>
    (await readFile(log, 'utf8').catch(() => ''))
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => (line === 'stopped' ? 'stopped' : JSON.parse(line)));

  beforeEach(async () => {
    bin = join(dir, 'bin');
    log = join(dir, 'docker.log');
    await mkdir(bin);
    await writeFile(join(bin, 'docker'), FAKE_DOCKER, { mode: 0o755 });
  });

  const dockerEnv = (): Record<string, string> => ({ PATH: `${bin}:${process.env['PATH']}`, FAKE_DOCKER_LOG: log, NODE_OPTIONS: TS_HOOKS });

  it('acceptance 25: starts a local worker with a new secret, gives the application its URL, and stops the worker at its end', async () => {
    await browserProject();
    await devEntry('BrowserModule');
    const end = new AbortController();
    const done = runDev(context({ env: dockerEnv() }), { signal: end.signal });
    const got = (await workerSettings()) as { url: string; secret: string };
    expect(await calls()).not.toContain('stopped');
    end.abort();
    expect(await done).toBe(0);

    const secret = (await readFile(join(dir, DEV_WORKER_SECRET_FILE), 'utf8')).trim();
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(join(dir, DEV_WORKER_SECRET_FILE)).mode & 0o777).toBe(0o600);
    expect(got.secret).toBe(secret);
    const run = (await calls()).find((call) => call !== 'stopped' && call.args[0] === 'run') as { args: string[]; secret: string };
    // The secret goes to the worker in the environment, never in the arguments.
    expect(run.secret).toBe(secret);
    expect(run.args.join(' ')).not.toContain(secret);
    const published = run.args[run.args.indexOf('-p') + 1]!;
    expect(published).toMatch(/^127\.0\.0\.1:\d+:3000$/);
    expect(got.url).toBe(`ws://127.0.0.1:${published.split(':')[1]}/`);
    // The seccomp profile of the package lets Chromium use its sandbox (#765).
    expect(run.args[run.args.indexOf('--security-opt') + 1]).toMatch(/^seccomp=.*node_modules\/@zelkovajs\/adapter-browser\/worker\/seccomp\.json$/);
    // The name has no value, so Docker passes the variable on only if the developer set it (#820).
    expect(run.args).toContain('ZELKOVA_WORKER_ALLOW_NO_SANDBOX');
    expect((await calls()).at(-1)).toBe('stopped');
    expect(printed.join('\n')).toContain(`Started a local browser worker at ${got.url}.`);
  }, 60_000);

  it('starts no worker and reads no module when the configuration has browser.workerUrl, or the project has no browser adapter package', async () => {
    let reads = 0;
    const read = async (): Promise<ZelkovaModuleOptions> => {
      reads++;
      return moduleOptionsOf((await import(FIXTURE)).BrowserModule)!;
    };
    const config = (await devSetup(context())).config;
    expect(await startDevWorker(context({ env: dockerEnv() }), config, read)).toBeNull();
    await browserProject();
    // A new file name, because Node keeps each imported configuration file.
    await writeFile(join(dir, 'worker.config.ts'), `export default { server: { publicUrl: 'http://localhost:8080' }, browser: { workerUrl: 'ws://worker:3000/' } };\n`);
    const withUrl = (await devSetup(context({ env: { ZELKOVA_CONFIG: 'worker.config.ts' } }))).config;
    expect(await startDevWorker(context({ env: dockerEnv() }), withUrl, read)).toBeNull();
    expect(reads).toBe(0);
    expect(await calls()).toEqual([]);
  });

  it('#633: starts no worker for an application module without a browser adapter, in a project with the browser adapter package', async () => {
    await browserProject();
    await devEntry('GoodModule');
    const end = new AbortController();
    const done = runDev(context({ env: dockerEnv() }), { signal: end.signal });
    const got = await workerSettings();
    end.abort();
    expect(await done).toBe(0);
    expect(got.url).toBeUndefined();
    expect(got.secret).toBeUndefined();
    expect(await calls()).toEqual([]);
    expect(existsSync(join(dir, DEV_WORKER_SECRET_FILE))).toBe(false);
    expect(errors).toEqual([]);
  }, 60_000);

  it('starts no worker, and prints the error, when it cannot read the application module', async () => {
    await browserProject();
    const config = (await devSetup(context())).config;
    expect(await startDevWorker(context({ env: dockerEnv() }), config, () => Promise.reject(new Error('The compile failed.')))).toBeNull();
    expect(errors.join('\n')).toContain('could not read the application module, so it started no local browser worker');
    expect(errors.join('\n')).toContain('The compile failed.');
    expect(await calls()).toEqual([]);
  });

  it('stops the worker when the command fails after the worker start', async () => {
    await browserProject();
    // The entry deletes the source directory while zelkova dev reads it. So the watch of
    // the source directory fails after the worker start.
    await devEntry('BrowserModule', `(await import('node:fs')).rmSync(${JSON.stringify(join(dir, 'src'))}, { recursive: true });`);
    await expect(runDev(context({ env: dockerEnv() }))).rejects.toThrow(/ENOENT/);
    expect((await calls()).some((call) => call !== 'stopped' && call.args[0] === 'run')).toBe(true);
    expect((await calls()).at(-1)).toBe('stopped');
  });

  it('#654: runs the worker again on a new free port when Docker finds the port in use', async () => {
    await browserProject();
    const config = (await devSetup(context())).config;
    const read = async (): Promise<ZelkovaModuleOptions> => moduleOptionsOf((await import(FIXTURE)).BrowserModule)!;
    const worker = (await startDevWorker(context({ env: { ...dockerEnv(), FAKE_DOCKER_BUSY: '1' } }), config, read))!;
    await worker.stop();

    const docker = (await calls()).filter((call) => call !== 'stopped').map((call) => call.args[0]);
    // A `docker rm` before each `docker run` removes the container of the earlier attempt.
    expect(docker).toEqual(['build', 'rm', 'run', 'rm', 'run']);
    const run = (await calls()).filter((call) => call !== 'stopped' && call.args[0] === 'run').at(-1) as { args: string[] };
    expect(worker.url).toBe(`ws://127.0.0.1:${run.args[run.args.indexOf('-p') + 1]!.split(':')[1]}/`);
  });

  it('#654: stops with the error of Docker after three ports in use', async () => {
    await browserProject();
    const config = (await devSetup(context())).config;
    const read = async (): Promise<ZelkovaModuleOptions> => moduleOptionsOf((await import(FIXTURE)).BrowserModule)!;
    await expect(startDevWorker(context({ env: { ...dockerEnv(), FAKE_DOCKER_BUSY: '3' } }), config, read)).rejects.toThrow(/did not start\.\n.*port is already allocated/);
    expect((await calls()).filter((call) => call !== 'stopped' && call.args[0] === 'run')).toHaveLength(3);
  });

  it('says what to install when Docker is missing', async () => {
    await browserProject();
    const config = (await devSetup(context())).config;
    const read = async (): Promise<ZelkovaModuleOptions> => moduleOptionsOf((await import(FIXTURE)).BrowserModule)!;
    await expect(startDevWorker(context({ env: { PATH: join(dir, 'empty') } }), config, read)).rejects.toThrow(/needs Docker to start a local browser worker\. Install Docker/);
  });
});

describe('zelkova migrate', () => {
  it('applies the migrations, and --status lists them', async () => {
    expect(await main(['migrate', '--status'], context(withKey()))).toBe(0);
    expect(printed[0]).toBe('Applied migrations: 0');
    printed = [];

    expect(await main(['migrate'], context(withKey()))).toBe(0);
    expect(printed[0]).toMatch(/^Applied \d+ migration\(s\):$/);
    printed = [];

    expect(await main(['migrate', '--status'], context(withKey()))).toBe(0);
    expect(printed).toContain('Pending migrations: 0');
    expect(printed.some((line) => line.includes('202611260000_store_init'))).toBe(true);
  });

  it('exits with the code 2 for an invalid configuration', async () => {
    await writeFile(join(dir, 'zelkova.config.ts'), `export default { server: { publicUrl: 'http://localhost:8080' }, runtime: { maxRuning: 1 } };\n`);
    expect(await main(['migrate'], context(withKey()))).toBe(2);
    expect(errors.join('\n')).toContain('runtime.maxRuning');
  });

  it('exits with the code 2 when ZELKOVA_DATABASE_URL is not set', async () => {
    expect(await main(['migrate'], context({ connection: undefined }))).toBe(2);
    expect(errors.join('\n')).toContain('ZELKOVA_DATABASE_URL');
  });

  it('acceptance 16: cancels the unfinished runs of a workflow version that the application does not have', async () => {
    const key = withKey();
    expect(await main(['migrate'], context(key))).toBe(0);
    expect(printed).toContain('The project has no application, so the command cancelled no run of an old workflow version.');

    // The fixture application has the workflow `report` at version 1. Version 0 stands for the old code.
    const fixture = pathToFileURL(join(import.meta.dirname, 'fixtures', 'check-app.ts')).href;
    await writeFile(
      join(dir, 'main.js'),
      `import { Zelkova } from '@zelkovajs/core';\nimport { GoodModule } from '${fixture}';\nawait (await Zelkova.create(GoodModule)).start();\n`,
    );
    await pg.query(`insert into accounts (id, kind, display_name, email, status) values ('acc_alice', 'person', 'Alice', 'alice@example.com', 'active')`);
    for (const [id, version] of [['run_old', 0], ['run_kept', 1]] as const) {
      await pg.query(
        `insert into runs (id, workflow, workflow_version, status, trigger, caller_account_id, caller, input_enc)
         values ($1, 'report', $2, 'waiting', 'api', 'acc_alice', '{}', '\\x00')`,
        [id, version],
      );
    }
    printed = [];
    expect(await main(['migrate', '--entry', 'main.js'], context(key))).toBe(0);
    expect(errors).toEqual([]);
    expect(printed).toEqual(['The database has no pending migrations.']);
    const { rows } = await pg.query<{ id: string; status: string; cancel_reason: string | null }>(
      'select id, status, cancel_reason from runs order by id',
    );
    expect(rows).toEqual([
      { id: 'run_kept', status: 'waiting', cancel_reason: null },
      { id: 'run_old', status: 'cancelled', cancel_reason: 'upgrade' },
    ]);
  });
});

describe('zelkova migrate with application migrations (#800)', () => {
  let crm: PGlite;

  beforeEach(async () => {
    crm = await newPglite();
    const fixture = pathToFileURL(join(import.meta.dirname, 'fixtures', 'migrations-app.ts')).href;
    await writeFile(
      join(dir, 'main.js'),
      `import { Zelkova } from '@zelkovajs/core';\nimport { MigrationsModule } from '${fixture}';\nawait (await Zelkova.create(MigrationsModule)).start();\n`,
    );
  }, HOOK_TIMEOUT_MS);

  afterEach(async () => {
    await crm.close();
  }, HOOK_TIMEOUT_MS);

  const withCrm = (key: Partial<CliContext>): CliContext => context({ ...key, migrateConnection: () => pgliteConnection(crm) });
  const ids = async (db: PGlite, module: string): Promise<string[]> =>
    (await db.query<{ id: string }>('select id from schema_migrations where module = $1 order by id', [module])).rows.map((r) => r.id);

  it('applies the migrations of the system store and of the adapter, and --status lists both', async () => {
    const key = withKey();
    expect(await main(['migrate', '--entry', 'main.js'], withCrm(key)), errors.join('\n')).toBe(0);
    expect(await ids(pg, 'app')).toEqual(['202701010000_app_audit']);
    expect(await ids(crm, 'app')).toEqual(['202701010100_crm_notes', '202701010200_crm_tags']);
    expect(printed).toContain('The database of the adapter "crm-db": applied 2 migration(s):');

    printed = [];
    expect(await main(['migrate', '--entry', 'main.js', '--status'], withCrm(key))).toBe(0);
    expect(printed).toContain('The database of the adapter "crm-db":');
    expect(printed.filter((line) => line === 'Pending migrations: 0')).toHaveLength(2);
  });

  it('needs ZELKOVA_MIGRATE_URL__CRM_DB, and changes no database without it', async () => {
    expect(await main(['migrate', '--entry', 'main.js'], context(withKey()))).toBe(2);
    expect(errors.join('\n')).toContain('Set ZELKOVA_MIGRATE_URL__CRM_DB');
    expect((await pg.query<{ t: string | null }>(`select to_regclass('schema_migrations') as t`)).rows[0]?.t).toBeNull();
  });

  it('--baseline records the migrations up to the ID in the target that holds it, and runs none', async () => {
    const key = withKey();
    expect(await main(['migrate', '--entry', 'main.js', '--baseline', '202701010100_crm_notes'], withCrm(key)), errors.join('\n')).toBe(0);
    expect(printed).toEqual(['Recorded 1 migration(s) as applied in the database of the adapter "crm-db", without a run:', '  202701010100_crm_notes']);
    expect(await ids(crm, 'app')).toEqual(['202701010100_crm_notes']);
    expect((await crm.query<{ t: string | null }>(`select to_regclass('notes') as t`)).rows[0]?.t).toBeNull();

    expect(await main(['migrate', '--entry', 'main.js', '--baseline', '202601010000_app_none'], withCrm(key))).toBe(2);
    expect(errors.join('\n')).toContain('The application has no migration "202601010000_app_none"');
    expect(await main(['migrate', '--status', '--baseline', 'x'], withCrm(key))).toBe(2);
  });
});

describe('zelkova accounts create-owner', () => {
  it('creates the first owner and prints the invitation URL', async () => {
    const key = withKey();
    expect(await main(['migrate'], context(key))).toBe(0);
    printed = [];
    expect(await main(['accounts', 'create-owner', '--email', 'Alice@Example.com', '--name', 'Alice'], context(key))).toBe(0);
    expect(printed[0]).toBe('Created the owner alice@example.com. The invitation URL is valid for 24 hours:');
    expect(printed[1]).toMatch(/^http:\/\/localhost:8080\/invite\/.+/);
  });

  it('exits with the code 1 while a migration is pending, and 2 without --email', async () => {
    expect(await main(['accounts', 'create-owner', '--email', 'a@example.com', '--name', 'A'], context(withKey()))).toBe(1);
    expect(errors.join('\n')).toContain('Run zelkova migrate');
    expect(await main(['accounts', 'create-owner', '--name', 'A'], context(withKey()))).toBe(2);
  });
});

describe('zelkova accounts reset-factors', () => {
  /** Accepts an invitation with a password through identity, and returns the response body. */
  async function accept(inviteUrl: string, masterKeyProvider: MasterKeyProvider): Promise<unknown> {
    const store = await openSystemStore({
      connection: pgliteConnection(pg),
      masterKeyProvider,
      contributions: moduleContributions({ databaseUrl: null }),
      nodeEnv: 'test',
      out: () => {},
    });
    const logger = createLogger({ store, out: () => {} });
    store.attachLogger(logger);
    try {
      const identity = await createIdentity({ store, logger, settings: { publicUrl: PUBLIC_URL } });
      const accepted = await send(identity, 'POST', `/auth/invite/${tokenOf(inviteUrl)}`, { body: { password: 'correct horse battery' } });
      expect(accepted.status).toBe(200);
      return await accepted.json();
    } finally {
      await logger.close();
      await store.close();
    }
  }

  async function count(query: string): Promise<number> {
    return ((await pg.query<{ n: number }>(query)).rows[0]?.n ?? -1);
  }

  it('acceptance 28: issues an invitation for an active owner, prints its URL, and writes one entry; an unknown email exits with 2 and changes nothing', async () => {
    const key = withKey();
    expect(await main(['migrate'], context(key))).toBe(0);
    printed = [];
    expect(await main(['accounts', 'create-owner', '--email', 'alice@example.com', '--name', 'Alice'], context(key))).toBe(0);
    // An invited owner is not active yet.
    expect(await main(['accounts', 'reset-factors', '--email', 'alice@example.com'], context(key))).toBe(2);
    expect(await accept(printed[1] ?? '', key.masterKeyProvider!)).toEqual({ enroll: true });
    await pg.query(`insert into auth_passkeys (id, public_key, user_id, credential_id, counter, device_type, backed_up)
      select 'pk1', 'key', id, 'cred', 0, 'singleDevice', false from accounts where email = 'alice@example.com'`);

    const invitations = await count('select count(*)::int as n from invitations');
    errors = [];
    expect(await main(['accounts', 'reset-factors', '--email', 'nobody@example.com'], context(key))).toBe(2);
    expect(errors.join('\n')).toContain('No active account has the email nobody@example.com');
    expect(await count('select count(*)::int as n from invitations')).toBe(invitations);
    expect(await count(`select count(*)::int as n from logs where meta->>'action' = 'account.reset-factors'`)).toBe(0);

    printed = [];
    expect(await main(['accounts', 'reset-factors', '--email', 'Alice@Example.com'], context(key))).toBe(0);
    expect(printed[0]).toBe('Issued a new invitation for alice@example.com. The invitation URL is valid for 24 hours:');
    expect(printed[1]).toMatch(/^http:\/\/localhost:8080\/invite\/.+/);
    expect(await count('select count(*)::int as n from invitations')).toBe(invitations + 1);
    const entries = await pg.query<{ account_id: string; meta: Record<string, string> }>(
      `select account_id, meta from logs where meta->>'action' = 'account.reset-factors'`,
    );
    expect(entries.rows).toHaveLength(1);
    expect(entries.rows[0]?.account_id).toBe(MIGRATE_ACTOR);

    // The acceptance deletes the passkey, and the owner enrolls again.
    expect(await accept(printed[1] ?? '', key.masterKeyProvider!)).toEqual({ enroll: true });
    expect(await count('select count(*)::int as n from auth_passkeys')).toBe(0);
  });

  it('exits with the code 2 without --email', async () => {
    expect(await main(['accounts', 'reset-factors'], context(withKey()))).toBe(2);
    expect(errors.join('\n')).toContain('zelkova accounts reset-factors needs --email.');
  });
});

// A built entry file, as `zelkova start` imports it. The application must not start
// while create-owner reads it, so `start` writes a marker that the test checks.
const ENTRY = `import { writeFileSync } from 'node:fs';
import { Zelkova, ZelkovaModule, defineRoles } from '@zelkovajs/core';
const roles = defineRoles({ 'sales-analyst': ['reports:run', 'crm:read'], approver: ['reports:approve'] });
class AppModule {}
ZelkovaModule({ roles })(AppModule);
const app = await Zelkova.create(AppModule);
writeFileSync(new URL('./started', import.meta.url), 'yes');
await app.start();
`;

// The source of a project with no build output. The decorator needs the compile of SWC.
// The compiled entry is in `.zelkova/<temporary directory>`, so `../../started` is in the project.
const SOURCE_ROLES = `import { defineRoles } from '@zelkovajs/core';
export const roles = defineRoles({ 'sales-analyst': ['reports:run', 'crm:read'], approver: ['reports:approve'] });
`;
const SOURCE_ENTRY = `import { writeFileSync } from 'node:fs';
import { Zelkova, ZelkovaModule } from '@zelkovajs/core';
import { roles } from './roles.js';
@ZelkovaModule({ roles })
class AppModule {}
const app = await Zelkova.create(AppModule);
writeFileSync(new URL('../../started', import.meta.url), 'yes');
await app.start();
`;

/** Accepts the invitation as the owner, and returns the permissions of the owner's session. */
async function permissionsAfterInvitation(inviteUrl: string, masterKeyProvider: MasterKeyProvider): Promise<Permission[]> {
  const store = await openSystemStore({
    connection: pgliteConnection(pg),
    masterKeyProvider,
    contributions: moduleContributions({ databaseUrl: null }),
    nodeEnv: 'test',
    out: () => {},
  });
  const logger = createLogger({ store, out: () => {} });
  store.attachLogger(logger);
  try {
    // The owner signs in with a password only, so the factor rule is off.
    const identity = await createIdentity({ store, logger, settings: { publicUrl: PUBLIC_URL, requireMfaForAdmins: false } });
    const accepted = await send(identity, 'POST', `/auth/invite/${tokenOf(inviteUrl)}`, { body: { password: 'correct horse battery' } });
    expect(accepted.status).toBe(200);
    const caller = await identity.authenticate.session(new Headers({ cookie: cookiesOf(accepted) }));
    const declared = new Map<Permission, string[]>(
      (['reports:run', 'crm:read', 'reports:approve'] as const).map((p) => [p, [`workflow:${p}`]]),
    );
    const access = await createAccess({
      roles: { 'sales-analyst': ['reports:run', 'crm:read'], approver: ['reports:approve'] },
      declared: { all: () => declared },
      identity: identity.roles,
      logger,
      secrets: store.secrets,
      out: () => {},
    });
    try {
      return (await access.scope(() => access.explain(caller!))).permissions;
    } finally {
      await access.close();
    }
  } finally {
    await logger.close();
    await store.close();
  }
}

describe('zelkova accounts create-owner --role', () => {
  it('acceptance 1: gives the owner the permissions of the role, without a start of the application', async () => {
    const key = withKey();
    await writeFile(join(dir, 'main.js'), ENTRY);
    expect(await main(['migrate'], context(key))).toBe(0);
    printed = [];
    const args = ['accounts', 'create-owner', '--email', 'owner@example.com', '--name', 'Owner', '--role', 'sales-analyst', '--entry', 'main.js'];
    expect(await main(args, context(key)), errors.join('\n')).toBe(0);
    expect(printed[2]).toBe('The owner holds the roles: sales-analyst.');
    expect(existsSync(join(dir, 'started'))).toBe(false);

    // A null assigner means the system. The owner did not give the role to the owner.
    const assigned = await pg.query<{ role: string; assigned_by: string | null; account_id: string }>(`select * from role_assignments`);
    expect(assigned.rows).toHaveLength(1);
    expect(assigned.rows[0]?.role).toBe('sales-analyst');
    expect(assigned.rows[0]?.assigned_by).toBeNull();

    const permissions = await permissionsAfterInvitation(printed[1]!, key.masterKeyProvider!);
    expect(permissions).toEqual(expect.arrayContaining(['reports:run', 'crm:read', 'zelkova:admins']));
    expect(permissions).not.toContain('reports:approve');
  });

  it('acceptance 2: exits with the code 2 for an undeclared role, and creates no account', async () => {
    const key = withKey();
    await writeFile(join(dir, 'main.js'), ENTRY);
    expect(await main(['migrate'], context(key))).toBe(0);
    const args = ['accounts', 'create-owner', '--email', 'owner@example.com', '--name', 'Owner', '--entry', 'main.js'];
    expect(await main([...args, '--role', 'sales-analyst', '--role', 'auditor'], context(key))).toBe(2);
    expect(errors.join('\n')).toContain('does not declare the role "auditor"');
    expect(errors.join('\n')).not.toContain('"sales-analyst"');
    expect((await pg.query(`select id from accounts`)).rows).toEqual([]);
    expect(existsSync(join(dir, 'started'))).toBe(false);
  });

  it('acceptance 1 (issue #86): without a build, it compiles the source, gives the owner the role, and leaves no compiled files', async () => {
    const key = withKey();
    await mkdir(join(dir, 'src'), { recursive: true });
    await writeFile(join(dir, 'src', 'roles.ts'), SOURCE_ROLES);
    await writeFile(join(dir, 'src', 'main.ts'), SOURCE_ENTRY);
    expect(await main(['migrate'], context(key)), errors.join('\n')).toBe(0);
    printed = [];
    const args = ['accounts', 'create-owner', '--email', 'owner@example.com', '--name', 'Owner', '--role', 'sales-analyst'];
    expect(await main(args, context(key)), errors.join('\n')).toBe(0);
    expect(printed[2]).toBe('The owner holds the roles: sales-analyst.');
    expect(existsSync(join(dir, 'started'))).toBe(false);
    expect(existsSync(join(dir, 'dist'))).toBe(false);
    expect(await readdir(join(dir, '.zelkova'))).toEqual([]);

    const permissions = await permissionsAfterInvitation(printed[1]!, key.masterKeyProvider!);
    expect(permissions).toEqual(expect.arrayContaining(['reports:run', 'crm:read', 'zelkova:admins']));
    expect(permissions).not.toContain('reports:approve');
  });

  it('without a build, it exits with the code 2 for a role that the source does not declare', async () => {
    const key = withKey();
    await mkdir(join(dir, 'src'), { recursive: true });
    await writeFile(join(dir, 'src', 'roles.ts'), SOURCE_ROLES);
    await writeFile(join(dir, 'src', 'main.ts'), SOURCE_ENTRY);
    expect(await main(['migrate'], context(key))).toBe(0);
    const args = ['accounts', 'create-owner', '--email', 'owner@example.com', '--name', 'Owner', '--role', 'auditor'];
    expect(await main(args, context(key))).toBe(2);
    expect(errors.join('\n')).toContain('does not declare the role "auditor"');
    expect((await pg.query(`select id from accounts`)).rows).toEqual([]);
    expect(await readdir(join(dir, '.zelkova'))).toEqual([]);
  });

  it('exits with the code 2 when the entry file does not exist, and reads --entry only with --role', async () => {
    const key = withKey();
    expect(await main(['migrate'], context(key))).toBe(0);
    const args = ['accounts', 'create-owner', '--email', 'owner@example.com', '--name', 'Owner'];
    expect(await main([...args, '--role', 'sales-analyst'], context(key))).toBe(2);
    expect(errors.join('\n')).toContain('dist/main.js');
    expect(await main([...args, '--entry', 'main.js'], context(key))).toBe(2);
    expect((await pg.query(`select id from accounts`)).rows).toEqual([]);
  });
});

describe('zelkova start', () => {
  it('exits with the code 2 when the built entry does not exist', async () => {
    expect(await main(['start'], context())).toBe(2);
    expect(errors.join('\n')).toContain('dist/main.js');
  });

  it('exits with the code 2 for an unknown command', async () => {
    expect(await main(['stat'], context())).toBe(2);
  });
});

describe('zelkova keys rewrap', () => {
  // The connection comes from the context, so ZELKOVA_DATABASE_URL only has to be set.
  const keyEnv = (oldKey: Buffer, newKey?: Buffer): Record<string, string> => ({
    ZELKOVA_DATABASE_URL: 'postgres://zelkova@unused/zelkova',
    ZELKOVA_MASTER_KEY: oldKey.toString('base64'),
    ...(newKey !== undefined ? { ZELKOVA_NEW_MASTER_KEY: newKey.toString('base64') } : {}),
  });
  const openWith = (key: Buffer) =>
    openSystemStore({
      connection: pgliteConnection(pg),
      masterKeyProvider: envMasterKeyProvider(key),
      contributions: moduleContributions({ databaseUrl: null }),
      nodeEnv: 'test',
      out: () => {},
    });
  const ctx = { table: 't', column: 'c_enc', rowId: 'r' };
  const rewrapEntries = async () =>
    (
      await pg.query<{ account_id: string; meta: Record<string, unknown>; data_enc: Buffer | null }>(
        `select account_id, meta, data_enc from logs where meta->>'action' = 'keys.rewrap' order by id`,
      )
    ).rows;

  it('acceptance 7: wraps each data key with the new master key, and the old rows still decrypt', async () => {
    const oldKey = randomBytes(32);
    const newKey = randomBytes(32);
    expect(await main(['migrate'], context({ masterKeyProvider: envMasterKeyProvider(oldKey) }))).toBe(0);
    const store = await openWith(oldKey);
    const blob = await store.crypto.encrypt('old row', ctx);
    await store.close();
    const { rows: before } = await pg.query<{ id: string }>('select id from data_keys order by id');

    printed = [];
    expect(await main(['keys', 'rewrap'], context({ env: keyEnv(oldKey, newKey) }))).toBe(0);
    expect(printed[0]).toBe(`Rewrapped 1 data key(s) with the master key env ${envMasterKeyProvider(newKey).keyRef}:`);
    expect(printed[1]).toBe(`  ${before[0]!.id}`);
    expect(printed.at(-1)).toContain('restart each instance');

    const reopened = await openWith(newKey);
    expect(await reopened.crypto.decrypt(blob, ctx)).toBe('old row');
    await reopened.close();

    expect(await rewrapEntries()).toEqual([
      {
        account_id: MIGRATE_ACTOR,
        data_enc: null,
        meta: {
          action: 'keys.rewrap',
          dataKeys: 1,
          alreadyRewrapped: 0,
          oldMasterKeyProvider: 'env',
          oldMasterKeyRef: envMasterKeyProvider(oldKey).keyRef,
          newMasterKeyProvider: 'env',
          newMasterKeyRef: envMasterKeyProvider(newKey).keyRef,
        },
      },
    ]);

    // A second run changes nothing, so it writes no second entry.
    expect(await main(['keys', 'rewrap'], context({ env: keyEnv(oldKey, newKey) }))).toBe(0);
    expect(printed.join('\n')).toContain('No data key changed.');
    expect(await rewrapEntries()).toHaveLength(1);
  });

  it('exits with the code 2 without the new key, and prints the help with --help', async () => {
    expect(await main(['keys', 'rewrap'], context({ env: keyEnv(randomBytes(32)) }))).toBe(2);
    expect(errors.join('\n')).toContain('ZELKOVA_NEW_MASTER_KEY is not set');

    expect(await main(['keys', 'rewrap', '--help'], context())).toBe(0);
    expect(printed.join('\n')).toContain('ZELKOVA_NEW_MASTER_KEY_PROVIDER');
    expect(await main(['keys', 'other'], context())).toBe(2);
  });

  it('exits with the code 1 and changes nothing for a wrong old master key', async () => {
    const oldKey = randomBytes(32);
    expect(await main(['migrate'], context({ masterKeyProvider: envMasterKeyProvider(oldKey) }))).toBe(0);
    await (await openWith(oldKey)).close();
    const { rows: before } = await pg.query('select * from data_keys');
    expect(await main(['keys', 'rewrap'], context({ env: keyEnv(randomBytes(32), randomBytes(32)) }))).toBe(1);
    expect(errors.join('\n')).toContain('Give the master key that wrapped it');
    expect((await pg.query('select * from data_keys')).rows).toEqual(before);
    expect(await rewrapEntries()).toEqual([]);
  });
});

describe('zelkova keys reset', () => {
  const openWith = (key: Buffer) =>
    openSystemStore({
      connection: pgliteConnection(pg),
      masterKeyProvider: envMasterKeyProvider(key),
      contributions: moduleContributions({ databaseUrl: null }),
      nodeEnv: 'test',
      out: () => {},
    });

  it('changes nothing without --confirm-data-loss, and lets the store open with the new key after it', async () => {
    const lostKey = randomBytes(32);
    const newKey = randomBytes(32);
    expect(await main(['migrate'], context({ masterKeyProvider: envMasterKeyProvider(lostKey) }))).toBe(0);
    const ctx = { table: 't', column: 'c_enc', rowId: 'r' };
    const old = await openWith(lostKey);
    const blob = await old.crypto.encrypt('old row', ctx);
    await old.close();
    const { rows: before } = await pg.query<{ id: string }>('select id from data_keys order by id');

    printed = [];
    expect(await main(['keys', 'reset'], context({ masterKeyProvider: envMasterKeyProvider(newKey) }))).toBe(1);
    expect(printed[0]).toBe('Nobody can unwrap these 1 data key(s). Each value that they encrypt is lost:');
    expect(printed[1]).toContain(`  ${before[0]!.id} (env `);
    expect(printed.at(-1)).toBe('The command changed nothing. To make the change, run: zelkova keys reset --confirm-data-loss');
    expect((await pg.query('select id from data_keys where lost_at is not null')).rows).toEqual([]);

    printed = [];
    expect(await main(['keys', 'reset', '--confirm-data-loss'], context({ masterKeyProvider: envMasterKeyProvider(newKey) }))).toBe(0);
    expect(printed.join('\n')).toContain('Gave a new value to these internal keys: identity.auth-secret, runtime.idempotency-key.');
    const reopened = await openWith(newKey);
    await expect(reopened.crypto.decrypt(blob, ctx)).rejects.toMatchObject({ code: 'non_retryable', details: { reason: 'data_key_lost' } });
    expect(await reopened.crypto.decrypt(await reopened.crypto.encrypt('new row', ctx), ctx)).toBe('new row');
    await reopened.close();

    // A second run finds nothing lost.
    expect(await main(['keys', 'reset', '--confirm-data-loss'], context({ masterKeyProvider: envMasterKeyProvider(newKey) }))).toBe(1);
    expect(errors.join('\n')).toContain('No data key is lost.');
  });

  it('prints the help, and exits with the code 2 for an unknown option', async () => {
    expect(await main(['keys', 'reset', '--help'], context())).toBe(0);
    expect(printed.join('\n')).toContain('Usage: zelkova keys reset [--confirm-data-loss]');
    expect(await main(['keys', 'reset', '--yes'], context())).toBe(2);
    expect(errors.join('\n')).toContain('zelkova keys reset does not know: --yes.');
  });
});

describe('zelkova secrets', () => {
  /** Writes a credential to the table `secrets`, as v0.8.0 did. */
  async function legacySecret(key: Buffer, name: string, value: string): Promise<void> {
    const store = await openSystemStore({
      connection: pgliteConnection(pg),
      masterKeyProvider: envMasterKeyProvider(key),
      contributions: moduleContributions({ databaseUrl: null }),
      nodeEnv: 'test',
      out: () => {},
    });
    const valueEnc = await store.crypto.encrypt(value, { table: 'secrets', column: 'value_enc', rowId: name });
    await store.close();
    await pg.query(`insert into secrets (name, kind, value_enc, updated_by) values ($1, 'connection', $2, $3)`, [name, valueEnc, MIGRATE_ACTOR]);
  }

  it('exports the old values to a new file, and purge refuses until each credential has a reference', async () => {
    const key = randomBytes(32);
    const env = { ZELKOVA_DATABASE_URL: 'postgres://zelkova@unused/zelkova', ZELKOVA_MASTER_KEY: key.toString('base64') };
    expect(await main(['migrate'], context({ masterKeyProvider: envMasterKeyProvider(key) }))).toBe(0);
    await legacySecret(key, 'connection.crm-db', 'postgres-password-123');

    const file = join(dir, 'secrets.jsonl');
    printed = [];
    expect(await main(['secrets', 'export', '--out', file], context({ env }))).toBe(0);
    expect(printed).toContain('  connection.crm-db');
    expect(printed.join('\n')).not.toContain('postgres-password-123');
    expect(JSON.parse((await readFile(file, 'utf8')).trim())).toEqual({ name: 'connection.crm-db', kind: 'connection', value: 'postgres-password-123' });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    // A second export does not replace the file.
    expect(await main(['secrets', 'export', '--out', file], context({ env }))).toBe(2);

    expect(await main(['secrets', 'purge'], context({ env }))).toBe(2);
    expect(errors.join('\n')).toContain('connection.crm-db');
    expect((await pg.query('select name from secrets')).rows).toHaveLength(1);

    printed = [];
    expect(await main(['secrets', 'purge', '--force'], context({ env }))).toBe(0);
    expect(printed).toContain('  connection.crm-db');
    expect((await pg.query('select name from secrets')).rows).toEqual([]);
  });

  it('exits with the code 2 for a bad command line', async () => {
    expect(await main(['secrets', 'export'], context())).toBe(2);
    expect(await main(['secrets', 'other'], context())).toBe(2);
  });
});
