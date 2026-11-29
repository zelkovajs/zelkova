import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { loadConfig } from '@zelkovajs/core';

// The configuration guide and the deploy guide of the documentation website show
// these two files. The test loads each file as the instance does at startup.
const root = fileURLToPath(new URL('..', import.meta.url));

describe('the configuration files of the example', () => {
  it('loads zelkova.config.ts, and a ZELKOVA__ variable overrides a value of the file', async () => {
    const config = await loadConfig({ cwd: root, env: { ZELKOVA__APP__CRM__HOST: 'crm-db.internal' } });

    expect(config.file).toBe(`${root}zelkova.config.ts`);
    expect(config.get('app.crm.host')).toBe('crm-db.internal');
    expect(config.source('app.crm.host')).toEqual({ kind: 'env', variable: 'ZELKOVA__APP__CRM__HOST' });
    expect(config.source('app.crm.port')).toEqual({ kind: 'file', file: `${root}zelkova.config.ts` });
    expect(config.values.telemetry.otlpEndpoint).toBeUndefined();
  });

  it('loads zelkova.deploy.config.ts when ZELKOVA_CONFIG names it', async () => {
    const config = await loadConfig({ cwd: root, env: { ZELKOVA_CONFIG: 'zelkova.deploy.config.ts' } });

    expect(config.file).toBe(`${root}zelkova.deploy.config.ts`);
    expect(config.values.server.publicUrl).toBe('https://zelkova.example.com');
    expect(config.values.telemetry).toEqual({ otlpEndpoint: 'http://otel-collector:4318', interval: '30s' });
    expect(config.values.app.shutdownTimeout).toBe('60s');
  });
});
