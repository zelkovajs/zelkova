import { describe, expect, it } from 'vitest';

import { safeReturnPath } from '../../console/src/app/return-path.js';

describe('safeReturnPath', () => {
  it('keeps a path of a console page with its query and hash', () => {
    expect(safeReturnPath('/runs')).toBe('/runs');
    expect(safeReturnPath('/runs/run_01J?x=1#top')).toBe('/runs/run_01J?x=1#top');
    expect(safeReturnPath('/workflows/monthly-sales-report')).toBe('/workflows/monthly-sales-report');
    expect(safeReturnPath('/consent?client_id=x&sig=y')).toBe('/consent?client_id=x&sig=y');
    expect(safeReturnPath('/link/abc_DEF-123')).toBe('/link/abc_DEF-123');
  });

  it('gives Home for a return parameter that points outside the console', () => {
    for (const value of [
      'https://evil.example/',
      'http://localhost/runs',
      '//evil.example/runs',
      '/\\evil.example',
      'javascript:alert(1)',
      'runs',
      '/runs\nx',
      '/v1/me',
      '/auth/sign-out',
      '/oauth2/authorize',
      '/auth/oauth2/authorize?client_id=x',
      '/mcp',
      '/jwks',
      '/.well-known/oauth-authorization-server',
      '/healthz',
      '/sign-in',
      '/sign-in?return=/runs',
      '/invite/abc',
      '',
      `/${'a'.repeat(3_000)}`,
    ]) {
      expect(safeReturnPath(value), value).toBe('/');
    }
  });

  it('gives Home for a value that is not a string', () => {
    expect(safeReturnPath(undefined)).toBe('/');
    expect(safeReturnPath(['/runs'])).toBe('/');
  });

  it('keeps a console page whose name only starts like a server path', () => {
    expect(safeReturnPath('/v1x')).toBe('/v1x');
  });
});
