import { describe, expect, it } from 'vitest';

import { accountPath, accountRolePath, accountsPath, grantsPath, runPath } from '../../console/src/app/client.js';

describe('runPath', () => {
  it('adds wait, and the known status when the page gives one', () => {
    expect(runPath('run_1')).toBe('/v1/runs/run_1');
    expect(runPath('run_1', 30)).toBe('/v1/runs/run_1?wait=30');
    expect(runPath('run_1', 30, 'queued')).toBe('/v1/runs/run_1?wait=30&status=queued');
  });
});

describe('the account paths', () => {
  it('list only people, and encode each ID and role name', () => {
    expect(accountsPath(50)).toBe('/v1/admin/accounts?kind=person&limit=50');
    expect(accountsPath(50, 'c1')).toBe('/v1/admin/accounts?kind=person&limit=50&cursor=c1');
    expect(accountPath('acc_1')).toBe('/v1/admin/accounts/acc_1');
    expect(accountPath('acc_1', 'suspend')).toBe('/v1/admin/accounts/acc_1/suspend');
    expect(accountRolePath('acc/1', 'sales team')).toBe('/v1/admin/accounts/acc%2F1/roles/sales%20team');
  });
});

describe('grantsPath', () => {
  it('names the list, and encodes the ID of one grant', () => {
    expect(grantsPath()).toBe('/v1/me/grants');
    expect(grantsPath('grant_1')).toBe('/v1/me/grants/grant_1');
    expect(grantsPath('grant/1?x')).toBe('/v1/me/grants/grant%2F1%3Fx');
  });
});
