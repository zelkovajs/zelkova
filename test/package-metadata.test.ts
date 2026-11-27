import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

// Each package under packages/ goes to npm. This test checks the metadata that npm
// shows, and checks that each package holds the same LICENSE and NOTICE as the root.
const root = fileURLToPath(new URL('../', import.meta.url));
const read = (path: string): string => readFileSync(`${root}${path}`, 'utf8');

interface PackageJson {
  name: string;
  version: string;
  private?: boolean;
  description?: string;
  license?: string;
  repository?: { type: string; url: string; directory: string };
  files?: string[];
  engines?: { node?: string };
  publishConfig?: { access?: string };
}

const rootPackage = JSON.parse(read('package.json')) as PackageJson;
const packages = readdirSync(`${root}packages`).sort();

describe('the published packages', () => {
  it('finds the packages', () => {
    expect(packages.length).toBeGreaterThan(0);
  });

  describe.each(packages)('packages/%s', (dir) => {
    const pkg = JSON.parse(read(`packages/${dir}/package.json`)) as PackageJson;

    it('has the npm metadata', () => {
      expect(pkg.name).toBe(`@zelkovajs/${dir}`);
      expect(pkg.private).toBeUndefined();
      expect(pkg.version).toBe(rootPackage.version);
      expect(pkg.description).toBeTruthy();
      expect(pkg.license).toBe('Apache-2.0');
      expect(pkg.repository).toEqual({
        type: 'git',
        url: 'git+https://github.com/KontextMachine/zelkova.git',
        directory: `packages/${dir}`,
      });
      expect(pkg.engines?.node).toBe(JSON.parse(read('package.json')).engines.node);
      expect(pkg.publishConfig?.access).toBe('public');
    });

    it('puts dist, LICENSE and NOTICE in the tarball', () => {
      expect(pkg.files).toEqual(expect.arrayContaining(['dist', 'LICENSE', 'NOTICE']));
    });

    it('holds the same LICENSE and NOTICE as the root', () => {
      expect(read(`packages/${dir}/LICENSE`)).toBe(read('LICENSE'));
      expect(read(`packages/${dir}/NOTICE`)).toBe(read('NOTICE'));
    });
  });
});
