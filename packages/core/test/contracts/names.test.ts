import { describe, expect, it } from 'vitest';

import { isSecretName, isValidName } from '../../src/contracts/names.js';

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

describe('isSecretName', () => {
  it.each(['crm-db', 'connection.crm-db', 'identity.link.slack', 'model.openai_main', `a.${'x'.repeat(63)}`])(
    'accepts %s',
    (name) => {
      expect(isSecretName(name)).toBe(true);
    },
  );

  it.each([
    '',
    '.crm',
    'crm.',
    'connection..crm-db',
    'connection.1crm',
    'Connection.crm',
    'hunter2!',
    'sk_live/abc',
    'p@ssw0rd',
    'connection.crm db',
    `a.${'x'.repeat(64)}`,
    'connection.crm-db\n',
  ])('rejects %j', (name) => {
    expect(isSecretName(name)).toBe(false);
  });
});
