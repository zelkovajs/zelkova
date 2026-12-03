import { describe, expect, it } from 'vitest';

import {
  authorizationOf,
  grantableGroups,
  permissionGroups,
  isSafeRedirect,
  redirectHost,
  redirectUrlOf,
  signedQuery,
} from '../../console/src/app/oauth.js';

const QUERY =
  'response_type=code&client_id=https%3A%2F%2Fclients.zelkova.test%2Fa.json&redirect_uri=http%3A%2F%2F127.0.0.1%3A43117%2Fcallback' +
  '&scope=zelkova+offline_access&resource=http%3A%2F%2Fh%2Fmcp&resource=http%3A%2F%2Fh%2Fv1&exp=1&sig=abc';

describe('signedQuery', () => {
  it('returns the query of the first page load exactly, without the leading ?', () => {
    expect(signedQuery('/consent', { pathname: '/consent', search: `?${QUERY}` })).toBe(QUERY);
  });

  it('returns nothing for a different page, a query without sig, or a query with two sig values', () => {
    expect(signedQuery('/sign-in', { pathname: '/consent', search: `?${QUERY}` })).toBeUndefined();
    expect(signedQuery('/consent', { pathname: '/consent', search: '?client_id=x' })).toBeUndefined();
    expect(signedQuery('/consent', { pathname: '/consent', search: `?${QUERY}&sig=def` })).toBeUndefined();
    expect(signedQuery('/consent', { pathname: '/consent', search: '' })).toBeUndefined();
  });
});

describe('authorizationOf', () => {
  it('reads the client ID, the scope, each resource and the redirect URI', () => {
    expect(authorizationOf(QUERY)).toEqual({
      clientId: 'https://clients.zelkova.test/a.json',
      scope: 'zelkova offline_access',
      resources: ['http://h/mcp', 'http://h/v1'],
      redirectUri: 'http://127.0.0.1:43117/callback',
    });
  });

  it('returns nothing without client_id or redirect_uri', () => {
    expect(authorizationOf('redirect_uri=x')).toBeUndefined();
    expect(authorizationOf('client_id=x')).toBeUndefined();
  });

  it('shows the host of a redirect URI', () => {
    expect(redirectHost('http://127.0.0.1:43117/callback')).toBe('127.0.0.1:43117');
    expect(redirectHost('cursor://anysphere/callback')).toBe('anysphere');
    expect(redirectHost('not a url')).toBe('not a url');
  });
});

describe('grantableGroups', () => {
  it('groups the permissions by namespace in order, and leaves out zelkova:', () => {
    expect(grantableGroups(['reports:run', 'zelkova:accounts', 'crm:write', 'crm:read', 'model:gpt', 'reports:run', 'bad'])).toEqual([
      { namespace: 'crm', permissions: ['crm:read', 'crm:write'] },
      { namespace: 'model', permissions: ['model:gpt'] },
      { namespace: 'reports', permissions: ['reports:run'] },
    ]);
  });
});

describe('permissionGroups', () => {
  it('groups each namespace in order, zelkova: too, and leaves out a value without a namespace', () => {
    expect(permissionGroups(['reports:run', 'zelkova:accounts', 'crm:read', 'reports:approve', ':x', 'bad'])).toEqual([
      { namespace: 'crm', permissions: ['crm:read'] },
      { namespace: 'reports', permissions: ['reports:approve', 'reports:run'] },
      { namespace: 'zelkova', permissions: ['zelkova:accounts'] },
    ]);
    expect(permissionGroups([])).toEqual([]);
  });
});

describe('redirectUrlOf and isSafeRedirect', () => {
  it('reads the url of { redirect: true, url }', () => {
    expect(redirectUrlOf({ redirect: true, url: '/consent?x=1' })).toBe('/consent?x=1');
    expect(redirectUrlOf({ redirect: false, url: '/x' })).toBeUndefined();
    expect(redirectUrlOf({ token: 't' })).toBeUndefined();
    expect(redirectUrlOf(null)).toBeUndefined();
  });

  it('refuses a URL that runs a script or reads local data', () => {
    const base = 'http://localhost:3000/consent';
    expect(isSafeRedirect('http://127.0.0.1:43117/callback?code=x', base)).toBe(true);
    expect(isSafeRedirect('/consent?x=1', base)).toBe(true);
    expect(isSafeRedirect('cursor://anysphere/callback', base)).toBe(true);
    for (const url of ['javascript:alert(1)', ' JavaScript:alert(1)', 'data:text/html,x', 'vbscript:x', 'file:///etc/passwd']) {
      expect(isSafeRedirect(url, base), url).toBe(false);
    }
  });
});
