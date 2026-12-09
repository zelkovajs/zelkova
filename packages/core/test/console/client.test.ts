import { describe, expect, it } from 'vitest';

import {
  accountPath,
  accountRolePath,
  accountsPath,
  adminLinkPath,
  credentialPath,
  grantsPath,
  linkBlockPagePath,
  linkBlocksPath,
  runPath,
} from '../../console/src/app/client.js';

describe('runPath', () => {
  it('adds wait, and the known status when the page gives one', () => {
    expect(runPath('run_1')).toBe('/v1/runs/run_1');
    expect(runPath('run_1', 30)).toBe('/v1/runs/run_1?wait=30');
    expect(runPath('run_1', 30, 'queued')).toBe('/v1/runs/run_1?wait=30&status=queued');
  });
});

describe('the account paths', () => {
  it('list one kind of account, and encode each ID and role name', () => {
    expect(accountsPath('person', 50)).toBe('/v1/admin/accounts?kind=person&limit=50');
    expect(accountsPath('service', 50, 'c1')).toBe('/v1/admin/accounts?kind=service&limit=50&cursor=c1');
    expect(accountPath('acc_1')).toBe('/v1/admin/accounts/acc_1');
    expect(accountPath('acc_1', 'suspend')).toBe('/v1/admin/accounts/acc_1/suspend');
    expect(accountPath('acc_1', 'credentials')).toBe('/v1/admin/accounts/acc_1/credentials');
    expect(credentialPath('svc/1')).toBe('/v1/admin/credentials/svc%2F1');
    expect(accountPath('acc_1', 'links')).toBe('/v1/admin/accounts/acc_1/links');
    expect(adminLinkPath('lnk/1')).toBe('/v1/admin/links/lnk%2F1');
    expect(linkBlocksPath({ provider: 'slack', tenant: '', externalId: 'U 1&x' })).toBe(
      '/v1/admin/link-blocks?provider=slack&tenant=&externalId=U+1%26x',
    );
    expect(linkBlockPagePath(50)).toBe('/v1/admin/link-blocks?limit=50');
    expect(linkBlockPagePath(50, 'a+b=')).toBe('/v1/admin/link-blocks?limit=50&cursor=a%2Bb%3D');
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
