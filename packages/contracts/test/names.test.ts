import { describe, expect, it } from 'vitest';

import { isValidName } from '../src/names.js';

describe('isValidName', () => {
  it.each(['a', 'crm', 'weekly-report', 'sync_contacts', 'a1', 'x'.repeat(63)])(
    'accepts %s',
    (name) => {
      expect(isValidName(name)).toBe(true);
    },
  );

  it.each([
    '',
    '1crm',
    '-crm',
    '_crm',
    'Crm',
    'crm report',
    'crm.read',
    'crm:read',
    'ünicode',
    'x'.repeat(64),
    'crm\n',
  ])('rejects %j', (name) => {
    expect(isValidName(name)).toBe(false);
  });
});
