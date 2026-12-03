import { describe, expect, it } from 'vitest';

import { MCP_SETTING_DEFAULTS, resolveMcpSettings } from '../../src/mcp/index.js';
import type { Duration } from '../../src/contracts/index.js';

describe('resolveMcpSettings', () => {
  it('applies the defaults of SPECS.md', () => {
    expect(MCP_SETTING_DEFAULTS).toEqual({ quickRunWait: '10s', toolsListTtl: '60s' });
    expect(resolveMcpSettings()).toEqual({ quickRunWaitMs: 10_000, toolsListTtlMs: 60_000 });
  });

  it('accepts 0s', () => {
    expect(resolveMcpSettings({ quickRunWait: '0s', toolsListTtl: '0s' })).toEqual({ quickRunWaitMs: 0, toolsListTtlMs: 0 });
  });

  it('names the setting of a value that is not a duration', () => {
    expect(() => resolveMcpSettings({ quickRunWait: 'soon' as Duration })).toThrow(/mcp\.quickRunWait/);
  });
});
