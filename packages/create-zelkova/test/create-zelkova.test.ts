import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { compileProject } from '@zelkovajs/cli';

import {
  ALLOWED_SCRIPTS,
  TEMPLATE_DIR,
  THIRD_PARTY_VERSIONS,
  VERSION,
  detectPackageManager,
  main,
  packageName,
  writeProject,
} from '../src/index.js';
import type { CreateContext, PackageManager } from '../src/index.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const packagesDir = join(root, 'packages');

let dir: string;
let printed: string[];
let errors: string[];
let installs: { manager: PackageManager; dir: string }[];

function context(env: Record<string, string | undefined> = {}): CreateContext {
  return {
    cwd: dir,
    env,
    print: (line) => printed.push(line),
    printError: (line) => errors.push(line),
    install: async (manager, target) => {
      installs.push({ manager, dir: target });
      return 0;
    },
  };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'create-zelkova-'));
  printed = [];
  errors = [];
  installs = [];
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

interface ProjectPackage {
  name: string;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  allowScripts: Record<string, boolean>;
}

const readJson = async <T>(path: string): Promise<T> => JSON.parse(await readFile(path, 'utf8')) as T;

/**
 * Gives the new project a `node_modules` from the workspace, so that the test needs
 * no network. Each `@zelkovajs/*` link points at the workspace package. Each other
 * link points at the copy that a workspace package or the root already installed.
 */
async function linkWorkspaceModules(project: string, pkg: ProjectPackage): Promise<void> {
  const holders = [root, ...(await readdir(packagesDir)).map((name) => join(packagesDir, name)), join(root, 'examples/monthly-sales-report')];
  for (const name of [...Object.keys(pkg.dependencies), ...Object.keys(pkg.devDependencies)]) {
    const source = name.startsWith('@zelkovajs/')
      ? join(packagesDir, name.slice('@zelkovajs/'.length))
      : holders.map((holder) => join(holder, 'node_modules', name)).find((path) => existsSync(path));
    if (source === undefined || !existsSync(source)) throw new Error(`The workspace has no copy of ${name}.`);
    const link = join(project, 'node_modules', name);
    await mkdir(join(link, '..'), { recursive: true });
    await symlink(source, link, 'dir');
  }
  // `npm run build` finds `tsc` in `node_modules/.bin`, as after an install.
  await mkdir(join(project, 'node_modules/.bin'), { recursive: true });
  await symlink('../typescript/bin/tsc', join(project, 'node_modules/.bin/tsc'));
}

/**
 * Runs a command in the new project. The child prints no colour codes, so a match on
 * its output works on GitHub Actions too, where vitest prints colours by default.
 */
function run(command: string, args: string[], cwd: string): { status: number | null; output: string } {
  const inherited = Object.entries(process.env).filter(
    ([key]) => !key.startsWith('VITEST') && key !== 'NODE_OPTIONS' && key !== 'FORCE_COLOR',
  );
  const env = { ...Object.fromEntries(inherited), NO_COLOR: '1' };
  const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', timeout: 240_000 });
  return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
}

describe('create-zelkova', () => {
  it('writes a project that the compile step of zelkova dev accepts, that typechecks, and whose own test passes', { timeout: 300_000 }, async () => {
    expect(await main(['my-app', '--no-install'], context({ npm_config_user_agent: 'pnpm/11.28.5 npm/? node/v24.0.0 linux x64' }))).toBe(0);
    expect(errors).toEqual([]);
    expect(installs).toEqual([]);
    const project = join(dir, 'my-app');

    expect((await readdir(project)).sort()).toEqual(
      [
        '.dockerignore',
        '.gitignore',
        'Dockerfile',
        'README.md',
        'compose.yaml',
        'package.json',
        'pnpm-workspace.yaml',
        'sql',
        'src',
        'test',
        'tsconfig.build.json',
        'tsconfig.json',
        'vitest.config.ts',
        'zelkova.config.ts',
      ].sort(),
    );
    const pkg = await readJson<ProjectPackage>(join(project, 'package.json'));
    expect(pkg.name).toBe('my-app');
    const zelkova = Object.entries({ ...pkg.dependencies, ...pkg.devDependencies }).filter(([name]) => name.startsWith('@zelkovajs/'));
    expect(zelkova.map(([name]) => name).sort()).toEqual([
      '@zelkovajs/adapter-kit',
      '@zelkovajs/adapter-postgres',
      '@zelkovajs/cli',
      '@zelkovajs/core',
      '@zelkovajs/model-anthropic',
    ]);
    for (const [, version] of zelkova) expect(version).toBe(VERSION);
    // The container image runs `zelkova start` and holds no dev dependency, so the CLI is a dependency.
    expect(pkg.dependencies['@zelkovajs/cli']).toBe(VERSION);
    // npm and pnpm allow the @swc/core postinstall, at the version that the project installs.
    const swc = `@swc/core@${pkg.devDependencies['@swc/core']}`;
    expect(ALLOWED_SCRIPTS).toEqual([swc]);
    expect(pkg.allowScripts).toEqual({ [swc]: true });
    expect(readFileSync(join(project, 'pnpm-workspace.yaml'), 'utf8')).toContain(`\nallowBuilds:\n  '${swc}': true\n`);
    expect(readFileSync(join(project, 'zelkova.config.ts'), 'utf8')).toContain(`model: 'claude-sonnet-5-5'`);

    // The compile step of `zelkova dev`, with SWC. It checks the syntax, not the types.
    expect(await compileProject(project)).toEqual([
      'app.module.js',
      'contexts/notes.context.js',
      'main.js',
      'queries/notes.js',
      'roles.js',
      'tools/index.js',
      'workflows/summarize-notes.workflow.js',
    ]);

    await linkWorkspaceModules(project, pkg);

    // The workspace packages export their `dist` files, and the tests run before the
    // build. So a second tsconfig maps each `@zelkovajs/*` import to its `src` files.
    await writeFile(
      join(project, 'tsconfig.workspace.json'),
      JSON.stringify({
        extends: './tsconfig.json',
        compilerOptions: {
          paths: {
            '@zelkovajs/core/contracts': [join(packagesDir, 'core/src/exports/contracts.ts')],
            '@zelkovajs/core/testing': [join(packagesDir, 'core/src/testing/index.ts')],
            '@zelkovajs/adapter-kit/contracts': [join(packagesDir, 'adapter-kit/src/contracts.ts')],
            '@zelkovajs/adapter-kit/testing': [join(packagesDir, 'adapter-kit/src/testing.ts')],
            '@zelkovajs/*': [join(packagesDir, '*/src/index.ts')],
          },
        },
      }),
    );
    const tsc = run(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.workspace.json'], project);
    expect(tsc.output.trim()).toBe('');
    expect(tsc.status).toBe(0);

    // The project's own vitest.config.ts, with the same map to the `src` files.
    await writeFile(
      join(project, 'vitest.workspace.config.ts'),
      `import { mergeConfig } from 'vitest/config';
import config from './vitest.config.ts';

export default mergeConfig(config, {
  resolve: {
    alias: [
      { find: /^@zelkovajs\\/core\\/(contracts|internal)$/, replacement: ${JSON.stringify(`${packagesDir}/`)} + 'core/src/exports/$1.ts' },
      { find: /^@zelkovajs\\/core\\/testing$/, replacement: ${JSON.stringify(`${packagesDir}/`)} + 'core/src/testing/index.ts' },
      { find: /^@zelkovajs\\/core\\/testing\\/([a-z-]+)$/, replacement: ${JSON.stringify(`${packagesDir}/`)} + 'core/src/testing/$1.ts' },
      { find: /^@zelkovajs\\/adapter-kit\\/(testing|contracts)$/, replacement: ${JSON.stringify(`${packagesDir}/`)} + 'adapter-kit/src/$1.ts' },
      { find: /^@zelkovajs\\/([a-z-]+)$/, replacement: ${JSON.stringify(`${packagesDir}/`)} + '$1/src/index.ts' },
    ],
  },
});
`,
    );
    const vitest = run(
      process.execPath,
      [join(project, 'node_modules/vitest/vitest.mjs'), 'run', '--config', 'vitest.workspace.config.ts'],
      project,
    );
    expect(vitest.output).toMatch(/Tests\s+2 passed/);
    expect(vitest.status).toBe(0);
  });

  it('writes a project whose build script writes the default entry of zelkova start, without the tests', { timeout: 300_000 }, async () => {
    expect(await main(['my-app', '--no-install'], context())).toBe(0);
    const project = join(dir, 'my-app');
    const pkg = await readJson<ProjectPackage & { scripts: Record<string, string> }>(join(project, 'package.json'));
    expect(pkg.scripts).toMatchObject({ build: 'tsc -p tsconfig.build.json', start: 'zelkova start', typecheck: 'tsc -p tsconfig.json' });
    await linkWorkspaceModules(project, pkg);

    // The workspace packages export their `dist` files, and the tests run before the
    // build. So `--noCheck` skips the types. The test above typechecks the project.
    const build = run('npm', ['run', 'build', '--', '--noCheck'], project);
    expect(build.status, build.output).toBe(0);
    // Without `--entry` and without a `main` field, `zelkova start` reads `dist/main.js`.
    expect(pkg).not.toHaveProperty('main');
    expect(existsSync(join(project, 'dist/main.js'))).toBe(true);
    expect(existsSync(join(project, 'dist/workflows/summarize-notes.workflow.js'))).toBe(true);
    expect(existsSync(join(project, 'dist/test'))).toBe(false);
    expect(existsSync(join(project, 'dist/zelkova.config.js'))).toBe(false);
    expect(readFileSync(join(project, '.gitignore'), 'utf8')).toMatch(/^dist\/$/m);
  });

  // Docker Compose reads the file without a Docker daemon. Without the docker command, the test does not run.
  it.skipIf(spawnSync('docker', ['compose', 'version']).status !== 0)(
    'writes a compose.yaml in which only the instance publishes a port, and the browser worker is not on the network of PostgreSQL',
    () => {
      // No master key: a deployment with a key service sets none. The instance itself refuses the env provider without a key.
      const env = { ...process.env, POSTGRES_PASSWORD: 'pw', ZELKOVA_MASTER_KEY: '' };
      const args = ['compose', '-f', join(TEMPLATE_DIR, 'compose.yaml'), '--profile', 'browser', 'config', '--format', 'json'];
      const result = spawnSync('docker', args, { env, encoding: 'utf8' });
      expect(result.stderr).toBe('');
      const services = (
        JSON.parse(result.stdout) as {
          services: Record<
            string,
            {
              ports?: unknown[];
              networks: object;
              build?: { context: string };
              image?: string;
              environment?: Record<string, string>;
              stop_grace_period?: string;
              depends_on?: Record<string, object>;
              security_opt?: string[];
            }
          >;
        }
      ).services;
      expect(Object.keys(services).sort()).toEqual(['app', 'browser-worker', 'db']);
      expect(services['app']!.ports).toEqual([expect.objectContaining({ host_ip: '127.0.0.1', published: '8080', target: 8080 })]);
      for (const name of ['db', 'browser-worker']) expect(services[name]!.ports).toBeUndefined();
      // The worker shares a network with the instance only, not with PostgreSQL (#820).
      expect(Object.keys(services['app']!.networks).sort()).toEqual(['browser', 'private']);
      expect(Object.keys(services['db']!.networks)).toEqual(['private']);
      expect(Object.keys(services['browser-worker']!.networks)).toEqual(['browser']);
      expect(services['browser-worker']!.build!.context).toMatch(/node_modules\/@zelkovajs\/adapter-browser\/worker$/);
      // The seccomp profile of the package lets Chromium use its sandbox (#765).
      expect(services['browser-worker']!.security_opt).toEqual(['seccomp=./node_modules/@zelkovajs/adapter-browser/worker/seccomp.json']);
      // The instance runs the image of the Dockerfile, with a fixed instance ID.
      expect(services['app']!.build!.context).toBe(TEMPLATE_DIR.replace(/\/$/, ''));
      expect(services['app']!.image).toBe('zelkova-app');
      expect(services['app']!.environment!['ZELKOVA_INSTANCE_ID']).toBe('app');
      expect(services['app']!.environment!['ZELKOVA_MASTER_KEY']).toBe('');
      // More than the default app.shutdownTimeout of 45s, so that Docker does not kill the instance during its shutdown.
      expect(services['app']!.stop_grace_period).toBe('1m0s');
      // The instance starts after the worker is healthy. Without the profile `browser`, Compose skips the worker (#764).
      expect(services['app']!.depends_on!['browser-worker']).toEqual({ condition: 'service_healthy', required: false });
    },
  );

  // SPECS.md, section Deployment: the example builds from the workspace, and its runtime stage is the same.
  it('writes a Dockerfile whose runtime stage the example project also uses', async () => {
    const runtimeStage = (text: string): string => text.slice(text.indexOf('\n# The runtime stage'));
    const template = await readFile(join(TEMPLATE_DIR, 'Dockerfile'), 'utf8');
    const example = await readFile(join(root, 'examples/monthly-sales-report/Dockerfile'), 'utf8');
    expect(runtimeStage(template)).toContain('FROM gcr.io/distroless/nodejs24-debian13:nonroot\n');
    expect(runtimeStage(template)).toContain('ENTRYPOINT ["/nodejs/bin/node", "/app/node_modules/@zelkovajs/cli/dist/bin.js"]\nCMD ["start"]\n');
    expect(runtimeStage(example)).toBe(runtimeStage(template));
    expect(template).toContain('FROM node:24-trixie-slim AS build\n');
    expect(example).toContain('FROM node:24-trixie-slim AS build\n');
    // The development master key of `zelkova dev` never goes into the build context.
    expect(await readFile(join(TEMPLATE_DIR, '.dockerignore'), 'utf8')).toMatch(/^\.zelkova\/$/m);
    expect(await readFile(join(root, 'examples/monthly-sales-report/Dockerfile.dockerignore'), 'utf8')).toMatch(/^\*\*\/\.zelkova\/$/m);
  });

  it('refuses a directory that is not empty, and changes nothing in it', async () => {
    const project = join(dir, 'taken');
    await mkdir(project);
    await writeFile(join(project, 'notes.txt'), 'keep me');

    expect(await main([project], context())).toBe(1);
    expect(errors.join('\n')).toContain('is not empty');
    expect(await readdir(project)).toEqual(['notes.txt']);
    expect(installs).toEqual([]);
  });

  // The root user passes each permission check, so this test needs a normal user.
  it.skipIf(process.getuid?.() === 0)('gives a stat error other than ENOENT to the caller', async () => {
    const locked = join(dir, 'locked');
    await mkdir(locked);
    await chmod(locked, 0o000);
    try {
      await expect(writeProject(join(locked, 'app'))).rejects.toMatchObject({ code: 'EACCES', syscall: 'stat' });
    } finally {
      await chmod(locked, 0o700);
    }
  });

  it('accepts an empty directory, and installs with the package manager that started it', async () => {
    await mkdir(join(dir, 'empty'));

    expect(await main(['empty'], context({ npm_config_user_agent: 'yarn/4.5.0 npm/? node/v24.0.0 linux x64' }))).toBe(0);
    expect(installs).toEqual([{ manager: 'yarn', dir: join(dir, 'empty') }]);
    expect(existsSync(join(dir, 'empty/src/app.module.ts'))).toBe(true);
  });

  it('refuses a command line without a directory', async () => {
    expect(await main([], context())).toBe(2);
    expect(errors.join('\n')).toContain('Usage: create-zelkova <dir>');
  });

  it('detects the package manager from npm_config_user_agent', () => {
    expect(detectPackageManager('npm/11.6.0 node/v24.0.0 linux x64 workspaces/false')).toBe('npm');
    expect(detectPackageManager('pnpm/11.28.5 npm/? node/v24.0.0 linux x64')).toBe('pnpm');
    expect(detectPackageManager('yarn/4.5.0 npm/? node/v24.0.0 linux x64')).toBe('yarn');
    expect(detectPackageManager('bun/1.3.0 npm/? node/v24.0.0 linux x64')).toBe('bun');
    expect(detectPackageManager(undefined)).toBe('npm');
  });

  it('makes a package name from the directory name', () => {
    expect(packageName('/tmp/My App')).toBe('my-app');
    expect(packageName('/tmp/_')).toBe('zelkova-app');
  });

  it('gives the new project the versions that the workspace uses', async () => {
    const workspace = new Map<string, string>();
    const files = [join(root, 'package.json'), ...(await readdir(packagesDir)).map((name) => join(packagesDir, name, 'package.json'))];
    files.push(join(root, 'examples/monthly-sales-report/package.json'));
    for (const file of files) {
      const pkg = await readJson<{ dependencies?: Record<string, string>; devDependencies?: Record<string, string> }>(file);
      for (const [name, version] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) workspace.set(name, version);
    }
    for (const [name, version] of Object.entries(THIRD_PARTY_VERSIONS)) expect([name, workspace.get(name)]).toEqual([name, version]);
  });
});
