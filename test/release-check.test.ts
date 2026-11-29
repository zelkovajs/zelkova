import { describe, expect, it } from 'vitest';

// @ts-expect-error The script is plain JavaScript and has no type declarations.
import { releaseProblems } from '../scripts/release-check.mjs';

const check = releaseProblems as (
  tag: string | undefined,
  rootPackage: { version: string },
  packages: Array<{ name: string; version: string; private?: boolean }>,
) => string[];

const packages = [
  { name: '@zelkovajs/core', version: '0.1.0' },
  { name: '@zelkovajs/cli', version: '0.1.0' },
];

describe('releaseProblems', () => {
  it('accepts a tag that matches each version', () => {
    expect(check('v0.1.0', { version: '0.1.0' }, packages)).toEqual([]);
  });

  it('accepts a prerelease tag', () => {
    const pre = packages.map((p) => ({ ...p, version: '0.2.0-rc.1' }));
    expect(check('v0.2.0-rc.1', { version: '0.2.0-rc.1' }, pre)).toEqual([]);
  });

  it('refuses a tag that differs from the versions', () => {
    expect(check('v0.2.0', { version: '0.1.0' }, packages)).toEqual([
      'The root package.json has the version 0.1.0, not 0.2.0.',
      '@zelkovajs/core has the version 0.1.0, not 0.2.0.',
      '@zelkovajs/cli has the version 0.1.0, not 0.2.0.',
    ]);
  });

  it('refuses a tag that is not in the form vX.Y.Z', () => {
    expect(check('release-1', { version: '0.1.0' }, packages)).toEqual([
      'The tag "release-1" is not in the form vX.Y.Z.',
    ]);
  });

  it('refuses a package with a different version, without a tag', () => {
    const mixed = [...packages, { name: '@zelkovajs/model-anthropic', version: '0.0.9' }];
    expect(check(undefined, { version: '0.1.0' }, mixed)).toEqual(['@zelkovajs/model-anthropic has the version 0.0.9, not 0.1.0.']);
  });

  it('refuses a private package under packages/', () => {
    const hidden = [{ name: '@zelkovajs/core', version: '0.1.0', private: true }];
    expect(check('v0.1.0', { version: '0.1.0' }, hidden)).toEqual([
      '@zelkovajs/core is private, but it is under packages/.',
    ]);
  });
});
