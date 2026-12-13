import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { SECRET_PLACEHOLDER, main } from '../src/index.js';
import type { CliContext } from '../src/index.js';

let dir: string;
let printed: string[];
let errors: string[];

function context(env: Record<string, string> = {}): CliContext {
  return { cwd: dir, env, print: (line) => printed.push(line), printError: (line) => errors.push(line) };
}

/** The line of the table for a setting or a variable. */
function row(name: string): string {
  const line = printed.find((l) => l.startsWith(`${name} `));
  if (line === undefined) throw new Error(`The output has no line for ${name}:\n${printed.join('\n')}`);
  return line;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'zelkova-config-'));
  printed = [];
  errors = [];
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('zelkova config', () => {
  it('acceptance 1: the file sets runtime.maxRunning to 20, and the environment sets 5', async () => {
    const file = join(dir, 'zelkova.config.ts');
    await writeFile(file, `export default { server: { publicUrl: 'http://localhost:8080' }, runtime: { maxRunning: 20 } };\n`);
    expect(await main(['config'], context({ ZELKOVA__RUNTIME__MAX_RUNNING: '5' }))).toBe(0);
    expect(errors).toEqual([]);
    expect(printed[0]).toBe(`Configuration file: ${file}`);
    expect(row('runtime.maxRunning')).toMatch(/^runtime\.maxRunning\s+5\s+environment ZELKOVA__RUNTIME__MAX_RUNNING$/);
    expect(row('server.publicUrl')).toMatch(new RegExp(`"http://localhost:8080"\\s+file ${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
    expect(row('app.shutdownTimeout')).toMatch(/"45s"\s+default$/);
  });

  it('prints each section that the configuration holds, with no list of sections in the command', async () => {
    expect(await main(['config'], context({ ZELKOVA__SERVER__PUBLIC_URL: 'http://localhost:8080' }))).toBe(0);
    expect(printed[0]).toBe('Configuration file: none. The defaults and the environment give each value.');
    const sections = new Set(printed.map((line) => /^([a-z]+)\.\S+\s/.exec(line)?.[1]).filter((s) => s !== undefined));
    expect([...sections].sort()).toEqual(['access', 'app', 'browser', 'chat', 'console', 'data', 'identity', 'llm', 'logs', 'mcp', 'router', 'runtime', 'scheduler', 'server', 'store', 'telemetry', 'tools']);
    expect(row('console.links')).toMatch(/^console\.links\s+\[\]\s+default$/);
  });

  it('prints console.root from ZELKOVA__CONSOLE__ROOT, and refuses a directory without index.html', async () => {
    const env = { ZELKOVA__SERVER__PUBLIC_URL: 'http://localhost:8080', ZELKOVA__CONSOLE__ROOT: 'web' };
    expect(await main(['config'], context(env))).toBe(2);
    expect(errors.join('\n')).toContain(`The setting console.root names the directory ${join(dir, 'web')}, which holds no index.html.`);

    errors = [];
    await mkdir(join(dir, 'web'));
    await writeFile(join(dir, 'web', 'index.html'), '<!doctype html>');
    expect(await main(['config'], context(env)), errors.join('\n')).toBe(0);
    expect(row('console.root')).toMatch(/^console\.root\s+"web"\s+environment ZELKOVA__CONSOLE__ROOT$/);
    expect(row('console.enabled')).toMatch(/^console\.enabled\s+true\s+default$/);
  });

  it('prints console.csp.fontSrc from ZELKOVA__CONSOLE__CSP__FONT_SRC, and refuses a source that is not valid', async () => {
    const env = { ZELKOVA__SERVER__PUBLIC_URL: 'http://localhost:8080', ZELKOVA__CONSOLE__CSP__FONT_SRC: 'https://fonts.gstatic.com' };
    expect(await main(['config'], context(env)), errors.join('\n')).toBe(0);
    expect(row('console.csp.fontSrc')).toMatch(/^console\.csp\.fontSrc\s+\["https:\/\/fonts\.gstatic\.com"\]\s+environment ZELKOVA__CONSOLE__CSP__FONT_SRC$/);
    expect(row('console.csp.scriptSrc')).toMatch(/^console\.csp\.scriptSrc\s+\[\]\s+default$/);

    expect(await main(['config'], context({ ...env, ZELKOVA__CONSOLE__CSP__SCRIPT_SRC: '*' }))).toBe(2);
    expect(errors.join('\n')).toContain('The setting console.csp.scriptSrc.0 must be an https source with a host');
  });

  it('prints no secret value', async () => {
    const secrets = ['s3cr3t-db-pass', 'k3y-material-base64', 'otherpass', 'q-token-value'];
    await writeFile(
      join(dir, 'zelkova.config.ts'),
      `export default {
  server: { publicUrl: 'https://ops:${secrets[2]}@zelkova.example.com' },
  app: { crm: { host: 'crm-db.internal', password: 'connection.crm-db', dsn: 'postgres://crm@db.internal/crm?sslpassword=${secrets[3]}' } },
};\n`,
    );
    const env = {
      ZELKOVA_DATABASE_URL: `postgres://zelkova:${secrets[0]}@localhost:5432/zelkova`,
      ZELKOVA_MASTER_KEY_PROVIDER: 'env',
      ZELKOVA_MASTER_KEY: secrets[1]!,
    };
    expect(await main(['config'], context(env)), errors.join('\n')).toBe(0);
    const output = printed.join('\n');
    for (const secret of secrets) expect(output).not.toContain(secret);
    expect(row('ZELKOVA_DATABASE_URL')).toContain(`postgres://zelkova:${SECRET_PLACEHOLDER}@localhost:5432/zelkova`);
    expect(row('ZELKOVA_MASTER_KEY')).toMatch(new RegExp(`ZELKOVA_MASTER_KEY\\s+${SECRET_PLACEHOLDER}\\s+environment$`));
    expect(row('ZELKOVA_MASTER_KEY_PROVIDER')).toContain('env');
    expect(row('server.publicUrl')).toContain(`"https://ops:${SECRET_PLACEHOLDER}@zelkova.example.com/"`);
    expect(row('app.crm.dsn')).toContain(`sslpassword=${SECRET_PLACEHOLDER}`);
    // A key such as `password` holds the name of a stored secret, not the secret.
    expect(row('app.crm.password')).toContain('"connection.crm-db"');
    expect(row('ZELKOVA_INSTANCE_ID')).toMatch(/\(not set\)$/);
  });

  it('prints <secret> for the collector headers, and never their value', async () => {
    const tokens = ['otlp-general-token', 'otlp-metrics-token'];
    const env = {
      ZELKOVA__SERVER__PUBLIC_URL: 'http://localhost:8080',
      OTEL_EXPORTER_OTLP_HEADERS: `authorization=Bearer%20${tokens[0]}`,
      OTEL_EXPORTER_OTLP_METRICS_HEADERS: `x-api-key=${tokens[1]}`,
    };
    expect(await main(['config'], context(env)), errors.join('\n')).toBe(0);
    const output = printed.join('\n');
    for (const token of tokens) expect(output).not.toContain(token);
    expect(output).not.toContain('authorization');
    expect(row('OTEL_EXPORTER_OTLP_HEADERS')).toMatch(new RegExp(`OTEL_EXPORTER_OTLP_HEADERS\\s+${SECRET_PLACEHOLDER}\\s+environment$`));
    expect(row('OTEL_EXPORTER_OTLP_METRICS_HEADERS')).toMatch(
      new RegExp(`OTEL_EXPORTER_OTLP_METRICS_HEADERS\\s+${SECRET_PLACEHOLDER}\\s+environment$`),
    );
  });

  it('prints (not set) for a collector header variable that the environment does not set', async () => {
    expect(await main(['config'], context({ ZELKOVA__SERVER__PUBLIC_URL: 'http://localhost:8080' }))).toBe(0);
    expect(row('OTEL_EXPORTER_OTLP_HEADERS')).toMatch(/\(not set\)$/);
    expect(row('OTEL_EXPORTER_OTLP_METRICS_HEADERS')).toMatch(/\(not set\)$/);
  });

  it('hides a database URL that is not a URL', async () => {
    const env = { ZELKOVA__SERVER__PUBLIC_URL: 'http://localhost:8080', ZELKOVA_DATABASE_URL: 'host=db password=pw-in-dsn' };
    expect(await main(['config'], context(env))).toBe(0);
    expect(printed.join('\n')).not.toContain('pw-in-dsn');
    expect(row('ZELKOVA_DATABASE_URL')).toContain(SECRET_PLACEHOLDER);
  });

  it('exits with the code 2 and names the problem for a configuration that is not valid', async () => {
    expect(await main(['config'], context({ ZELKOVA__RUNTIME__MAX_RUNING: '5' }))).toBe(2);
    expect(errors.join('\n')).toContain('ZELKOVA__RUNTIME__MAX_RUNING');
  });

  it('exits with the code 2 for an argument', async () => {
    expect(await main(['config', 'extra'], context())).toBe(2);
  });
});
