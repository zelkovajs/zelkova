import { describe, expect, it } from 'vitest';

import { isPermission } from '../../src/contracts/permissions.js';

describe('isPermission', () => {
  it.each(['crm:read', 'reports:approve', 'model:default', 'zelkova:runs-all', 'a1:b2'])('accepts %s', (value) => {
    expect(isPermission(value)).toBe(true);
  });

  it.each(['', 'crm', 'crm:', ':read', 'Crm:read', 'crm:Read', 'crm:read:all', 'crm_x:read', '1crm:read'])(
    'rejects %j',
    (value) => {
      expect(isPermission(value)).toBe(false);
    },
  );
});
