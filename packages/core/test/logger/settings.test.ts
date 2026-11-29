import { describe, expect, it } from 'vitest';

import { resolveLogSettings } from '../../src/logger/index.js';
import type { LogSettingsInput } from '../../src/logger/index.js';

describe('resolveLogSettings', () => {
  it('applies the defaults of the spec', () => {
    expect(resolveLogSettings()).toEqual({
      flushIntervalMs: 1_000,
      batchSize: 200,
      bufferMax: 10_000,
      shutdownFlushMs: 5_000,
      retentionMs: 90 * 86_400_000,
      maxDataBytes: 65_536,
      stdout: true,
    });
  });

  it.each<[string, LogSettingsInput]>([
    ['logs.flushInterval', { flushInterval: '0s' }],
    ['logs.flushInterval', { flushInterval: 'soon' as LogSettingsInput['flushInterval'] }],
    ['logs.batchSize', { batchSize: 0 }],
    ['logs.bufferMax', { bufferMax: 1.5 }],
    ['logs.shutdownFlush', { shutdownFlush: '-1s' as LogSettingsInput['shutdownFlush'] }],
    ['logs.retention', { retention: '0d' }],
    ['logs.maxDataBytes', { maxDataBytes: -1 }],
    ['logs.stdout', { stdout: 'yes' as unknown as boolean }],
  ])('refuses a bad %s', (setting, input) => {
    expect(() => resolveLogSettings(input)).toThrow(expect.objectContaining({ code: 'invalid_input', details: { setting } }));
  });
});
