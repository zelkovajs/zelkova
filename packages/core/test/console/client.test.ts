import { describe, expect, it } from 'vitest';

import { runPath } from '../../console/src/app/client.js';

describe('runPath', () => {
  it('adds wait, and the known status when the page gives one', () => {
    expect(runPath('run_1')).toBe('/v1/runs/run_1');
    expect(runPath('run_1', 30)).toBe('/v1/runs/run_1?wait=30');
    expect(runPath('run_1', 30, 'queued')).toBe('/v1/runs/run_1?wait=30&status=queued');
  });
});
