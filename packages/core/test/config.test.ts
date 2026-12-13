import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { GIVEN_VALUES, StartupError, defineConfig, loadConfig } from '../src/index.js';
import { BASE_CONFIG, configFile, newProject } from './support/app.js';
import type { Project } from './support/app.js';

const projects: Project[] = [];

async function dirWith(config: unknown): Promise<string> {
  const made = await newProject({ 'zelkova.config.ts': configFile(config) });
  projects.push(made);
  return made.dir;
}

async function problems(promise: Promise<unknown>): Promise<readonly string[]> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(StartupError);
  return (error as StartupError).problems;
}

afterEach(async () => {
  for (const made of projects.splice(0)) await made.remove();
});

describe('configuration', () => {
  it('reads given values in place of the file, and the ZELKOVA__ variables still win', async () => {
    const dir = await dirWith({ ...BASE_CONFIG, runtime: { maxRunning: 7 } });
    const config = await loadConfig({
      cwd: dir,
      env: { ZELKOVA__LOGS__BATCH_SIZE: '3' },
      values: { server: { publicUrl: 'http://localhost' }, runtime: { maxRunning: 100 } },
    });
    expect(config.file).toBeNull();
    expect(config.values.runtime.maxRunning).toBe(100);
    expect(config.source('runtime.maxRunning')).toEqual({ kind: 'file', file: GIVEN_VALUES });
    expect(config.values.logs.batchSize).toBe(3);
  });

  it('applies the defaults, then the file, then the ZELKOVA__ variables', async () => {
    const dir = await dirWith({ ...BASE_CONFIG, logs: { batchSize: 50 }, app: { crm: { host: 'a', port: 5432, tls: false } } });
    const config = await loadConfig({
      cwd: dir,
      env: {
        ZELKOVA__LOGS__STDOUT: 'false',
        ZELKOVA__SERVER__ALLOWED_ORIGINS: 'https://a.example.com, https://b.example.com',
        ZELKOVA__APP__CRM__PORT: '6543',
        ZELKOVA__APP__CRM__TLS: 'true',
        ZELKOVA__APP__REPORT_TITLE: 'Sales',
      },
    });
    expect(config.values.logs.batchSize).toBe(50);
    expect(config.values.logs.flushInterval).toBe('1s');
    expect(config.values.logs.stdout).toBe(false);
    expect(config.values.server.allowedOrigins).toEqual(['https://a.example.com', 'https://b.example.com']);
    expect(config.get('app.crm')).toEqual({ host: 'a', port: 6543, tls: true });
    expect(config.get('app.reportTitle')).toBe('Sales');
    expect(config.get('app.shutdownTimeout')).toBe('45s');
    expect(config.source('app.crm')).toEqual({ kind: 'env', variable: 'ZELKOVA__APP__CRM__PORT' });
  });

  it('uses the defaults and the variables when no file exists, and requires server.publicUrl', async () => {
    const made = await newProject({});
    projects.push(made);
    expect(await problems(loadConfig({ cwd: made.dir, env: {} }))).toEqual(['The setting server.publicUrl is required.']);
    const config = await loadConfig({ cwd: made.dir, env: { ZELKOVA__SERVER__PUBLIC_URL: 'http://localhost:8080' } });
    expect(config.file).toBeNull();
    expect(config.values.server.publicUrl).toBe('http://localhost:8080');
  });

  it('reports every problem of the configuration together', async () => {
    const dir = await dirWith({
      ...BASE_CONFIG,
      runtime: { maxRuning: 20, defaultRunTimeout: 'soon' },
      telemetry: { otlpEndpoint: 'http://otel', tracing: true },
      server: { publicUrl: 'http://localhost:8080', port: 'eighty' },
    });
    expect(await problems(loadConfig({ cwd: dir, env: { ZELKOVA__LOGS__BATCH_SIZE: 'many' } }))).toEqual([
      'The environment variable ZELKOVA__LOGS__BATCH_SIZE must hold a number.',
      'The setting runtime.defaultRunTimeout is not valid: Use a whole number and a unit: ms, s, m, h or d.',
      'The setting runtime.maxRuning is not known. Check the name for a typo.',
      'The setting server.port is not valid: Invalid input: expected number, received string',
      'The setting telemetry.tracing is not known. Check the name for a typo.',
    ]);
  });

  it('runs the checks of each module after the zod validation', async () => {
    const dir = await dirWith({ ...BASE_CONFIG, store: { pool: { max: 1 } }, identity: { session: { lifetime: '1h', extendAfter: '2h' } } });
    expect(await problems(loadConfig({ cwd: dir, env: {} }))).toEqual([
      'The setting store.pool.max must be a whole number of 2 or more.',
      'The setting identity.session.extendAfter must be shorter than identity.session.lifetime.',
    ]);
  });

  it('reads console.links from the file and from ZELKOVA__CONSOLE__LINKS', async () => {
    const services = [{ label: 'Services', href: '/services/' }];
    const dir = await dirWith({ ...BASE_CONFIG, console: { links: services } });
    expect((await loadConfig({ cwd: dir, env: {} })).values.console.links).toEqual(services);
    const handbook = [{ label: 'Handbook', href: 'https://handbook.example.com/' }];
    const config = await loadConfig({ cwd: dir, env: { ZELKOVA__CONSOLE__LINKS: JSON.stringify(handbook) } });
    expect(config.values.console.links).toEqual(handbook);
    expect(config.source('console.links')).toEqual({ kind: 'env', variable: 'ZELKOVA__CONSOLE__LINKS' });
  });

  it('refuses at startup a console link that is not a same-origin path or an https URL', async () => {
    const dir = await dirWith({
      ...BASE_CONFIG,
      console: { links: [{ label: 'Services', href: '/services/' }, { label: 'Old', href: 'http://old.example.com/' }] },
    });
    expect(await problems(loadConfig({ cwd: dir, env: {} }))).toEqual([
      'The setting console.links.1.href must be a path that starts with one "/", or an https URL.',
    ]);
    expect(await problems(loadConfig({ cwd: dir, env: { ZELKOVA__CONSOLE__LINKS: 'Services' } }))).toEqual([
      'The environment variable ZELKOVA__CONSOLE__LINKS must hold a JSON array of objects.',
    ]);
    expect(await problems(loadConfig({ cwd: dir, env: { ZELKOVA__CONSOLE__LINKS: '[{"label":"Services"}]' } }))).toEqual([
      expect.stringMatching(/^The setting console\.links\.0\.href is /),
    ]);
  });

  it('reads console.csp from the file and from ZELKOVA__CONSOLE__CSP__*', async () => {
    const dir = await dirWith({ ...BASE_CONFIG, console: { csp: { fontSrc: ['https://fonts.gstatic.com'] } } });
    expect((await loadConfig({ cwd: dir, env: {} })).values.console.csp).toEqual({
      scriptSrc: [],
      styleSrc: [],
      imgSrc: [],
      fontSrc: ['https://fonts.gstatic.com'],
      mediaSrc: [],
      connectSrc: [],
    });
    const config = await loadConfig({
      cwd: dir,
      env: { ZELKOVA__CONSOLE__CSP__SCRIPT_SRC: 'https://a.example.com,https://b.example.com' },
    });
    expect(config.values.console.csp?.scriptSrc).toEqual(['https://a.example.com', 'https://b.example.com']);
    expect(config.source('console.csp.scriptSrc')).toEqual({ kind: 'env', variable: 'ZELKOVA__CONSOLE__CSP__SCRIPT_SRC' });
  });

  it('refuses at startup a source of console.csp that is not valid', async () => {
    const dir = await dirWith({ ...BASE_CONFIG, console: { csp: { scriptSrc: ["'unsafe-inline'"] } } });
    expect(await problems(loadConfig({ cwd: dir, env: {} }))).toEqual([
      "The setting console.csp.scriptSrc.0 must be an https source with a host, such as https://cdn.example.com, or a hash, such as 'sha256-<base64>'.",
    ]);
    const other = await dirWith({ ...BASE_CONFIG, console: { csp: { frameAncestors: ['https://evil.example.com'] } } });
    expect(await problems(loadConfig({ cwd: other, env: {} }))).toEqual([
      'The setting console.csp.frameAncestors is not known. Check the name for a typo.',
    ]);
  });

  it('reads console.root relative to the project root, and refuses a directory without index.html', async () => {
    const made = await newProject({ 'zelkova.config.ts': configFile({ ...BASE_CONFIG, console: { root: 'web' } }) });
    projects.push(made);
    expect(await problems(loadConfig({ cwd: made.dir, env: {} }))).toEqual([
      `The setting console.root names the directory ${join(made.dir, 'web')}, which holds no index.html.`,
    ]);
    // A disabled console needs no files.
    expect((await loadConfig({ cwd: made.dir, env: { ZELKOVA__CONSOLE__ENABLED: 'false' } })).values.console.enabled).toBe(false);

    await mkdir(join(made.dir, 'web'));
    await writeFile(join(made.dir, 'web', 'index.html'), '<!doctype html>');
    expect((await loadConfig({ cwd: made.dir, env: {} })).values.console.root).toBe('web');
    const config = await loadConfig({ cwd: made.dir, env: { ZELKOVA__CONSOLE__ROOT: './web/' } });
    expect(config.values.console.root).toBe('./web/');
    expect(config.source('console.root')).toEqual({ kind: 'env', variable: 'ZELKOVA__CONSOLE__ROOT' });
  });

  it('checks the directory of the option consoleRoot in place of console.root', async () => {
    const made = await newProject({ 'zelkova.config.ts': configFile({ ...BASE_CONFIG, console: { root: 'web' } }) });
    projects.push(made);
    await mkdir(join(made.dir, 'built'));
    await writeFile(join(made.dir, 'built', 'index.html'), '<!doctype html>');
    // `web` holds no index.html, but the option wins over the setting.
    expect((await loadConfig({ cwd: made.dir, env: {}, consoleRoot: join(made.dir, 'built') })).values.console.root).toBe('web');
    expect((await loadConfig({ cwd: made.dir, env: {}, consoleRoot: 'built' })).values.console.root).toBe('web');
    expect((await loadConfig({ cwd: made.dir, env: {}, consoleRoot: null })).values.console.root).toBe('web');
    // The option also wins over `console.enabled: false`, so startup checks its directory.
    expect(await problems(loadConfig({ cwd: made.dir, env: { ZELKOVA__CONSOLE__ENABLED: 'false' }, consoleRoot: 'empty' }))).toEqual([
      `The option consoleRoot names the directory ${join(made.dir, 'empty')}, which holds no index.html.`,
    ]);
  });

  it('reads the file that ZELKOVA_CONFIG names, and refuses a name with no file', async () => {
    const made = await newProject({ 'other.config.ts': configFile({ ...BASE_CONFIG, runtime: { maxRunning: 3 } }) });
    projects.push(made);
    const config = await loadConfig({ cwd: made.dir, env: { ZELKOVA_CONFIG: 'other.config.ts' } });
    expect(config.values.runtime.maxRunning).toBe(3);
    expect(await problems(loadConfig({ cwd: made.dir, env: { ZELKOVA_CONFIG: 'missing.config.ts' } }))).toContain(
      `ZELKOVA_CONFIG names the file ${made.dir}/missing.config.ts, which does not exist.`,
    );
  });

  it('accepts a secret name under a key such as apiKey, and refuses any other value', async () => {
    const good = await dirWith({ ...BASE_CONFIG, app: { crm: { apiKey: 'crm-api', token: 'crm-token' } } });
    await expect(loadConfig({ cwd: good, env: {} })).resolves.toBeDefined();
    const bad = await dirWith({ ...BASE_CONFIG, app: { crm: { apiKey: 42 } } });
    expect(await problems(loadConfig({ cwd: bad, env: { ZELKOVA__APP__SECRET: 'sk_live/abc' } }))).toEqual([
      'The setting app.crm.apiKey holds a value that is not a secret name. Configuration never holds a secret. Put the secret in the secret store, and give its name here.',
      'The setting app.secret holds a value that is not a secret name. Configuration never holds a secret. Put the secret in the secret store, and give its name here.',
    ]);
  });

  it('accepts a stored secret name with a dot, and refuses a literal password', async () => {
    const good = await dirWith({ ...BASE_CONFIG, app: { crm: { password: 'connection.crm-db' } } });
    const config = await loadConfig({ cwd: good, env: {} });
    expect(config.get('app.crm.password')).toBe('connection.crm-db');
    const bad = await dirWith({ ...BASE_CONFIG, app: { crm: { password: 'Hunter2!' } } });
    expect(await problems(loadConfig({ cwd: bad, env: {} }))).toEqual([
      'The setting app.crm.password holds a value that is not a secret name. Configuration never holds a secret. Put the secret in the secret store, and give its name here.',
    ]);
  });

  it('defineConfig returns the configuration as it is', () => {
    const input = { server: { publicUrl: 'https://zelkova.example.com' }, runtime: { maxRunning: 20 } };
    expect(defineConfig(input)).toBe(input);
  });
});
