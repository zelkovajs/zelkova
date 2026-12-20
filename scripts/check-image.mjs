#!/usr/bin/env node
// Check the container image of a new project with three checks. Then check that the
// example project builds its image with the same runtime stage.
//
// 1. `start` with a database answers /readyz with 200, and the process runs as UID 65532.
// 2. `migrate` as a one-off command applies each migration and ends with exit code 0.
// 3. The image holds no dev dependency of the project and no shell. It holds the
//    `LICENSE` and `NOTICE` of each @zelkovajs package and /usr/share/doc/*/copyright.
//
// Usage: node scripts/check-image.mjs [npm|pnpm|yarn]
//
// Run `pnpm build` first. The script needs Docker and the npm registry. It writes a
// new project with the built create-zelkova. The project takes each @zelkovajs package
// from a tarball of this checkout, not from npm. The script then builds the image,
// applies the migrations to a PostgreSQL container, starts the instance and lists the
// files of the image. Each port binds to 127.0.0.1. At the end, the script removes
// each container, network and image that it made. It exits 1 at the first failure.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const manager = process.argv[2] ?? 'npm';
if (!['npm', 'pnpm', 'yarn'].includes(manager)) {
  console.error('Usage: node scripts/check-image.mjs [npm|pnpm|yarn]');
  process.exit(2);
}
const createBin = join(root, 'packages/create-zelkova/dist/bin.js');
if (!existsSync(createBin)) {
  console.error('check-image: packages/create-zelkova/dist/bin.js does not exist. Run pnpm build first.');
  process.exit(2);
}

const id = `zelkova-check-image-${process.pid}`;
const image = `${id}:app`;
const exampleImage = `${id}:example`;
const work = mkdtempSync(join(tmpdir(), 'zelkova-check-image-'));
const project = join(work, 'app');
const cleanup = [];

/** Runs a command, and returns its standard output. A failure stops the script. */
function run(command, args, options = {}) {
  console.log(`check-image: ${command} ${args.join(' ')}`);
  return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 1 << 30, ...options });
}

function check(ok, message) {
  if (!ok) throw new Error(message);
  console.log(`check-image: OK: ${message}`);
}

async function waitFor(what, test, seconds = 90) {
  for (let i = 0; i < seconds; i += 1) {
    if (await test()) return;
    await new Promise((done) => setTimeout(done, 1000));
  }
  throw new Error(`${what} did not occur in ${seconds} seconds.`);
}

/** Writes a new project whose @zelkovajs dependencies come from the tarballs of this checkout. */
function writeProject() {
  run(process.execPath, [createBin, project, '--no-install']);
  const vendor = join(project, 'vendor');
  run('pnpm', ['-r', '--filter', './packages/*', 'exec', 'pnpm', 'pack', '--pack-destination', vendor], { cwd: root });
  const tarballs = {};
  for (const file of readdirSync(vendor)) {
    const name = execFileSync('tar', ['-xzOf', join(vendor, file), 'package/package.json'], { encoding: 'utf8' });
    const { name: packageName } = JSON.parse(name);
    if (packageName.startsWith('@zelkovajs/')) tarballs[packageName] = `file:vendor/${file}`;
  }
  const pkgPath = join(project, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  for (const deps of [pkg.dependencies, pkg.devDependencies]) {
    for (const name of Object.keys(deps)) if (tarballs[name] !== undefined) deps[name] = tarballs[name];
  }
  // Each manager reads its own field for the dependencies of a dependency.
  if (manager === 'npm') pkg.overrides = tarballs;
  if (manager === 'yarn') pkg.resolutions = tarballs;
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  if (manager === 'pnpm') {
    const lines = Object.entries(tarballs).map(([name, spec]) => `  '${name}': ${spec}`);
    appendFileSync(join(project, 'pnpm-workspace.yaml'), `overrides:\n${lines.join('\n')}\n`);
  }
  // The Dockerfile needs a lockfile. A person makes it with the first install. For
  // yarn, the script uses Yarn 1, because the project has no .yarnrc.yml. Yarn 1 keeps
  // a tarball of an earlier run in its global cache, so the script gives it a new cache.
  const lockOnly = {
    npm: ['npm', 'install', '--package-lock-only', '--ignore-scripts'],
    pnpm: ['pnpm', 'install', '--lockfile-only'],
    yarn: ['npx', '--yes', 'yarn@1', 'install', '--ignore-scripts', '--cache-folder', join(work, 'yarn-cache')],
  }[manager];
  run(lockOnly[0], lockOnly.slice(1), { cwd: project });
}

async function checkProjectImage() {
  writeProject();
  run('docker', ['build', '-t', image, project], { stdio: ['ignore', 'inherit', 'inherit'] });
  cleanup.push(['rmi', '-f', image]);

  const network = `${id}-net`;
  run('docker', ['network', 'create', network]);
  cleanup.unshift(['network', 'rm', network]);
  const db = `${id}-db`;
  run('docker', ['run', '-d', '--name', db, '--network', network, '-e', 'POSTGRES_PASSWORD=check', '-e', 'POSTGRES_DB=zelkova', 'postgres:17']);
  cleanup.unshift(['rm', '-f', db]);
  await waitFor('PostgreSQL readiness', () => spawnSync('docker', ['exec', db, 'pg_isready', '-U', 'postgres', '-d', 'zelkova', '-h', '127.0.0.1']).status === 0);

  const env = ['-e', `ZELKOVA_DATABASE_URL=postgres://postgres:check@${db}:5432/zelkova`, '-e', `ZELKOVA_MASTER_KEY=${Buffer.alloc(32, 7).toString('base64')}`];

  // Check 2: `migrate` as a one-off command on an empty database.
  const migrate = spawnSync('docker', ['run', '--rm', '--network', network, ...env, image, 'migrate'], { encoding: 'utf8' });
  console.log(migrate.stdout, migrate.stderr);
  check(migrate.status === 0 && /^Applied [1-9]\d* migration\(s\):$/m.test(migrate.stdout), 'migrate applies the migrations and ends with the exit code 0');
  const status = run('docker', ['run', '--rm', '--network', network, ...env, image, 'migrate', '--status']);
  check(/^Applied migrations: [1-9]/m.test(status) && /^Pending migrations: 0$/m.test(status), 'migrate --status shows no pending migration');

  // Check 1: `start` answers /readyz with 200, as the user with UID 65532.
  const app = `${id}-app`;
  run('docker', ['run', '-d', '--name', app, '--network', network, '-p', '127.0.0.1::8080', ...env, image]);
  cleanup.unshift(['rm', '-f', app]);
  const port = run('docker', ['port', app, '8080/tcp']).trim().split('\n')[0].split(':').pop();
  let ready = 0;
  await waitFor('/readyz 200', async () => {
    ready = await fetch(`http://127.0.0.1:${port}/readyz`).then((r) => r.status, () => 0);
    return ready === 200;
  }).catch((error) => {
    console.log(spawnSync('docker', ['logs', app], { encoding: 'utf8' }).stdout);
    throw error;
  });
  check(ready === 200, '/readyz answers 200');
  const proc = run('docker', ['exec', app, '/nodejs/bin/node', '-e', "process.stdout.write(require('fs').readFileSync('/proc/1/status', 'utf8'))"]);
  check(/^Uid:\s+65532\s/m.test(proc), 'the process runs as UID 65532');

  // Check 3: the files of the image.
  const container = run('docker', ['create', image]).trim();
  cleanup.unshift(['rm', '-f', container]);
  const files = run('sh', ['-c', `docker export ${container} | tar -t`]).split('\n');
  const has = (pattern) => files.some((file) => pattern.test(file));
  check(!has(/^(usr\/)?bin\/(sh|bash|dash)$/), 'the image holds no shell');
  const pkg = JSON.parse(readFileSync(join(project, 'package.json'), 'utf8'));
  for (const name of Object.keys(pkg.devDependencies)) {
    // @swc/core is also a dependency of @zelkovajs/cli, so the production install holds it.
    if (name === '@swc/core') continue;
    const escaped = name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    check(!has(new RegExp(`^app/(.+/)?node_modules/${escaped}/package\\.json$`)), `the image holds no dev dependency ${name}`);
  }
  const zelkova = new Set(files.map((file) => /^app\/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?(@zelkovajs\/[^/]+)\/package\.json$/.exec(file)?.[1]).filter(Boolean));
  check(zelkova.size >= 5, `the image holds the @zelkovajs packages: ${[...zelkova].join(', ')}`);
  for (const name of zelkova) {
    for (const notice of ['LICENSE', 'NOTICE']) {
      check(has(new RegExp(`^app/node_modules/(\\.pnpm/[^/]+/node_modules/)?${name}/${notice}$`)), `${name} has its ${notice} file`);
    }
  }
  check(has(/^usr\/share\/doc\/[^/]+\/copyright$/), 'the image holds /usr/share/doc/*/copyright');
}

/** The example project builds from the root of the repository, and `zelkova check` passes in its image. */
function checkExampleImage() {
  run('docker', ['build', '-t', exampleImage, '-f', 'examples/monthly-sales-report/Dockerfile', '.'], { cwd: root, stdio: ['ignore', 'inherit', 'inherit'] });
  cleanup.push(['rmi', '-f', exampleImage]);
  run('docker', ['run', '--rm', exampleImage, 'check'], { stdio: ['ignore', 'inherit', 'inherit'] });
  check(true, 'the image of the example passes zelkova check');
}

let code = 0;
try {
  await checkProjectImage();
  checkExampleImage();
  console.log('check-image: each check passed.');
} catch (error) {
  console.error(`check-image: FAILED: ${error.message}`);
  code = 1;
} finally {
  for (const args of cleanup) spawnSync('docker', args, { stdio: 'ignore' });
  rmSync(work, { recursive: true, force: true });
}
process.exit(code);
