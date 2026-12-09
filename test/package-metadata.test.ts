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
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

const rootPackage = JSON.parse(read('package.json')) as PackageJson;
const packages = readdirSync(`${root}packages`).sort();

// `npm create zelkova` runs the package `create-zelkova`, so that one package has no scope.
const expectedName = (dir: string): string => (dir === 'create-zelkova' ? dir : `@zelkovajs/${dir}`);

// Each integration brings its own third-party dependency. The core holds all the other code.
// An integration builds on the adapter kit, not on the core. Issue #472 states the rule.
const integrations = ['adapter-browser', 'adapter-gdrive', 'adapter-http', 'adapter-postgres', 'key-gcp-kms', 'model-anthropic', 'model-openai', 'secrets-1password'];
// A chat service adapter runs as a separate service. So the adapter kit does not depend on the core.
const standalone = ['adapter-kit', 'create-zelkova'];
// A shipped chat service adapter depends only on the adapter kit, not on the core.
const userAdapters = ['adapter-slack'];
const zelkovaNames = (deps: Record<string, string> | undefined): string[] =>
  Object.keys(deps ?? {}).filter((name) => name.startsWith('@zelkovajs/'));

describe('the published packages', () => {
  it('finds the packages', () => {
    expect(packages.length).toBeGreaterThan(0);
    expect(packages).toContain('create-zelkova');
  });

  // A new internal module goes into packages/core, not into a new package. Issue #216
  // states the rule.
  it('publishes the core, the two commands, the adapter kit, the chat service adapters and one package for each integration', () => {
    expect(packages).toEqual(['adapter-kit', 'cli', 'core', 'create-zelkova', ...userAdapters, ...integrations].sort());
  });

  describe.each(packages)('packages/%s', (dir) => {
    const pkg = JSON.parse(read(`packages/${dir}/package.json`)) as PackageJson;

    it('has the npm metadata', () => {
      expect(pkg.name).toBe(expectedName(dir));
      expect(pkg.private).toBeUndefined();
      expect(pkg.version).toBe(rootPackage.version);
      expect(pkg.description).toBeTruthy();
      expect(pkg.license).toBe('Apache-2.0');
      expect(pkg.repository).toEqual({
        type: 'git',
        url: 'git+https://github.com/zelkovajs/zelkova.git',
        directory: `packages/${dir}`,
      });
      expect(pkg.engines?.node).toBe(rootPackage.engines?.node);
      expect(pkg.publishConfig?.access).toBe('public');
    });

    // The core depends on the adapter kit, and each integration names the kit as a peer
    // dependency. So the project installs one copy of the kit. Two copies would break
    // the decorators of the kit, which the core reads, and the checks of `ZelkovaError`.
    it('depends on no @zelkovajs package other than the core or the adapter kit', () => {
      if (userAdapters.includes(dir)) {
        expect(zelkovaNames(pkg.dependencies)).toEqual(['@zelkovajs/adapter-kit']);
        expect(zelkovaNames(pkg.peerDependencies)).toEqual([]);
      } else if (standalone.includes(dir)) {
        expect(zelkovaNames(pkg.dependencies)).toEqual([]);
        expect(zelkovaNames(pkg.peerDependencies)).toEqual([]);
      } else if (dir === 'core') {
        expect(zelkovaNames(pkg.dependencies)).toEqual(['@zelkovajs/adapter-kit']);
        expect(zelkovaNames(pkg.peerDependencies)).toEqual([]);
      } else if (integrations.includes(dir)) {
        expect(zelkovaNames(pkg.dependencies)).toEqual([]);
        expect(zelkovaNames(pkg.peerDependencies)).toEqual(['@zelkovajs/adapter-kit']);
        expect(pkg.peerDependencies?.['@zelkovajs/adapter-kit']).toBe('workspace:^');
      } else {
        expect(zelkovaNames(pkg.dependencies)).toEqual(['@zelkovajs/core']);
        expect(zelkovaNames(pkg.peerDependencies)).toEqual([]);
      }
    });

    it.runIf(integrations.includes(dir))('imports nothing from @zelkovajs/core in its source', () => {
      for (const file of readdirSync(`${root}packages/${dir}/src`)) {
        expect(read(`packages/${dir}/src/${file}`)).not.toMatch(/from '@zelkovajs\/core/);
      }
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
