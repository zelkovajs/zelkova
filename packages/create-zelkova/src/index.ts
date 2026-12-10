import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { cp, mkdir, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { basename, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

/** The directory of the template files. It is next to `src` and `dist`. */
export const TEMPLATE_DIR = fileURLToPath(new URL('../template/', import.meta.url));

/** The version of this package. Each `@zelkovajs/*` dependency of a new project gets this version. */
export const VERSION: string = (
  JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
).version;

/**
 * The versions of the other dependencies of a new project. They are the versions
 * that the Zelkova workspace uses. A test checks that the two stay equal.
 */
export const THIRD_PARTY_VERSIONS = {
  zod: '4.6.7',
  // `@zelkovajs/core/testing` runs PostgreSQL in PGlite. Core lists it as an optional peer dependency.
  '@electric-sql/pglite': '0.6.0',
  '@swc/core': '1.16.22',
  '@types/node': '26.6.11',
  typescript: '6.0.3',
  'unplugin-swc': '2.0.0',
  vitest: '5.1.2',
} as const;

export const USAGE = `Usage: create-zelkova <dir> [--no-install]

Writes a new Zelkova project into <dir>, and installs its dependencies.

Options:
  --no-install   Do not install the dependencies
  --help         Print this text`;

export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';

/** What the command reads and where it writes. A test gives each part. */
export interface CreateContext {
  cwd: string;
  env: Record<string, string | undefined>;
  print(line: string): void;
  printError(line: string): void;
  /** Runs the install. The default starts `<manager> install` in `dir`, and resolves to its exit code. */
  install?: (manager: PackageManager, dir: string) => Promise<number>;
}

export function defaultContext(): CreateContext {
  return {
    cwd: process.cwd(),
    env: process.env,
    print: (line) => process.stdout.write(`${line}\n`),
    printError: (line) => process.stderr.write(`${line}\n`),
  };
}

/**
 * The package manager that started the command. Each manager sets
 * `npm_config_user_agent`, for example `pnpm/11.28.5 npm/? node/v24.0.0 linux x64`.
 * The default is npm.
 */
export function detectPackageManager(userAgent: string | undefined): PackageManager {
  const name = userAgent?.split(' ')[0]?.split('/')[0];
  return name === 'pnpm' || name === 'yarn' || name === 'bun' ? name : 'npm';
}

/**
 * The packages whose install scripts a new project allows. The `@swc/core` postinstall
 * checks the native SWC binary. If the binary does not load, the script installs
 * `@swc/wasm` as a fallback. pnpm 11 fails the install when it skips a script that
 * no setting covers. So the new project allows this script for npm and for pnpm.
 */
export const ALLOWED_SCRIPTS: readonly string[] = [`@swc/core@${THIRD_PARTY_VERSIONS['@swc/core']}`];

/** The pnpm-workspace.yaml of a new project. pnpm 11 reads `allowBuilds` from this file only. */
export function projectPnpmWorkspace(): string {
  const lines = ALLOWED_SCRIPTS.map((name) => `  '${name}': true`);
  return `# pnpm runs no dependency build scripts unless this list allows them.\nallowBuilds:\n${lines.join('\n')}\n`;
}

/** The package.json of a new project with the name `name`. */
export function projectPackageJson(name: string, version = VERSION): Record<string, unknown> {
  const v = THIRD_PARTY_VERSIONS;
  return {
    name,
    version: '0.1.0',
    private: true,
    type: 'module',
    scripts: {
      dev: 'zelkova dev',
      // tsconfig.build.json compiles `src/` only. So the entry is `dist/main.js`, the default entry of `zelkova start`.
      build: 'tsc -p tsconfig.build.json',
      start: 'zelkova start',
      migrate: 'zelkova migrate',
      test: 'vitest run',
      typecheck: 'tsc -p tsconfig.json',
    },
    dependencies: {
      // The two adapters name the kit as a peer dependency, so the project lists it.
      '@zelkovajs/adapter-kit': version,
      '@zelkovajs/adapter-postgres': version,
      // The container image runs `zelkova start` and `zelkova migrate`, and it holds no dev dependency.
      '@zelkovajs/cli': version,
      '@zelkovajs/core': version,
      '@zelkovajs/model-anthropic': version,
      zod: v.zod,
    },
    devDependencies: {
      '@electric-sql/pglite': v['@electric-sql/pglite'],
      '@swc/core': v['@swc/core'],
      '@types/node': v['@types/node'],
      typescript: v.typescript,
      'unplugin-swc': v['unplugin-swc'],
      vitest: v.vitest,
    },
    engines: { node: '>=24' },
    // npm reads this field. It runs the scripts of these packages with no warning.
    allowScripts: Object.fromEntries(ALLOWED_SCRIPTS.map((name) => [name, true])),
  };
}

/** A package name from a directory name: lower case, with `-` in place of each other character. */
export function packageName(dir: string): string {
  const name = basename(resolve(dir))
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[._-]+|[-]+$/g, '');
  return name === '' ? 'zelkova-app' : name;
}

/**
 * Writes a new project into `target`. It refuses a `target` that exists and is not
 * an empty directory. Returns the error message, or `null` after the write.
 */
export async function writeProject(target: string, version = VERSION): Promise<string | null> {
  // Only ENOENT means "the target does not exist". Each other error, such as EACCES, goes to the caller.
  const found = await stat(target).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  });
  if (found !== null) {
    if (!found.isDirectory()) return `${target} exists and is not a directory.`;
    if ((await readdir(target)).length > 0) return `The directory ${target} is not empty. Give a new or empty directory.`;
  }
  await mkdir(target, { recursive: true });
  await cp(TEMPLATE_DIR, target, { recursive: true });
  // npm drops a file with the name `.gitignore` from a package. So the template holds `_gitignore`.
  await rename(join(target, '_gitignore'), join(target, '.gitignore'));
  const pkg = projectPackageJson(packageName(target), version);
  await writeFile(join(target, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
  await writeFile(join(target, 'pnpm-workspace.yaml'), projectPnpmWorkspace());
  return null;
}

function runInstall(manager: PackageManager, dir: string): Promise<number> {
  return new Promise((done) => {
    const child = spawn(manager, ['install'], { cwd: dir, stdio: 'inherit', shell: process.platform === 'win32' });
    child.once('error', () => done(1));
    child.once('exit', (code) => done(code ?? 1));
  });
}

/** Runs `create-zelkova`. Returns the exit code: 0 for success, 1 for a failure, 2 for an invalid command line. */
export async function main(argv: readonly string[], context: CreateContext = defaultContext()): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      options: { install: { type: 'boolean', default: true }, help: { type: 'boolean' } },
      allowNegative: true,
      allowPositionals: true,
      strict: true,
    });
  } catch (error) {
    context.printError(`${(error as Error).message}\n\n${USAGE}`);
    return 2;
  }
  if (parsed.values.help) {
    context.print(USAGE);
    return 0;
  }
  const [dir, ...extra] = parsed.positionals;
  if (dir === undefined || extra.length > 0) {
    context.printError(USAGE);
    return 2;
  }

  const target = resolve(context.cwd, dir);
  const problem = await writeProject(target);
  if (problem !== null) {
    context.printError(problem);
    return 1;
  }
  context.print(`Wrote a new Zelkova project into ${target}.`);

  const manager = detectPackageManager(context.env['npm_config_user_agent']);
  if (parsed.values.install) {
    context.print(`create-zelkova runs ${manager} install in ${target}.`);
    const code = await (context.install ?? runInstall)(manager, target);
    if (code !== 0) {
      context.printError(`${manager} install failed with the code ${code}. Run it again in ${target}.`);
      return 1;
    }
  }

  const run = manager === 'npm' ? 'npm run' : manager;
  const steps = [`  cd ${relative(context.cwd, target) || '.'}`];
  if (!parsed.values.install) steps.push(`  ${manager} install`);
  steps.push(`  ${run} test`, `  ${run} dev`);
  context.print(`\nNext steps:\n${steps.join('\n')}\n\nREADME.md in the project states what \`dev\` needs.`);
  return 0;
}
