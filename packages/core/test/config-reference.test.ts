import { describe, expect, it } from 'vitest';

import { settingReference } from '../src/config-reference.js';
import { SETTING_KINDS } from '../src/config-schema.js';

// The configuration reference of the website comes from `settingReference`.

describe('settingReference', () => {
  const settings = settingReference();

  it('gives a description for each setting', () => {
    const missing = settings.filter((s) => s.description === undefined || s.description.trim() === '').map((s) => s.path);
    expect(missing).toEqual([]);
  });

  it('holds the same settings as SETTING_KINDS', () => {
    expect(settings.map((s) => s.path).sort()).toEqual([...SETTING_KINDS.keys()].sort());
  });

  it('gives the variable, the type and the default of a setting', () => {
    const maxRunning = settings.find((s) => s.path === 'runtime.maxRunning');
    expect(maxRunning).toMatchObject({ variable: 'ZELKOVA__RUNTIME__MAX_RUNNING', type: 'number', default: 10, required: false });
    expect(settings.find((s) => s.path === 'store.retention.maxRuntime')).toMatchObject({
      variable: 'ZELKOVA__STORE__RETENTION__MAX_RUNTIME',
      type: 'duration',
      default: '5m',
    });
    expect(settings.find((s) => s.path === 'server.trustProxy')?.type).toBe('boolean or list of strings');
    expect(settings.find((s) => s.path === 'telemetry.otlpEndpoint')).toMatchObject({ type: 'URL', default: undefined, required: false });
  });

  it('marks server.publicUrl as required, because it has no default', () => {
    expect(settings.find((s) => s.path === 'server.publicUrl')).toMatchObject({ required: true, default: undefined });
    expect(settings.filter((s) => s.required).map((s) => s.path)).toEqual(['server.publicUrl']);
  });
});
