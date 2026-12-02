import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../scripts/release-stage.sh', import.meta.url));

// A fake `npm` on PATH. No real npm call happens. `npm view` answers 404 for
// each name in FAKE_NPM_MISSING. `npm stage publish` fails for each name in
// FAKE_NPM_FAIL. The fake writes each call to FAKE_NPM_LOG.
const fakeNpm = `#!/usr/bin/env bash
name_in() { case " $1 " in *" $2 "*) return 0 ;; esac; return 1; }
if [ "$1" = view ]; then
  echo "view $2 userconfig=\${NPM_CONFIG_USERCONFIG:-}" >> "$FAKE_NPM_LOG"
  if name_in "\${FAKE_NPM_MISSING:-}" "$2"; then
    echo "npm error code E404" >&2
    echo "npm error 404 Not Found - GET https://registry.npmjs.org/$2 - Not found" >&2
    exit 1
  fi
  if name_in "\${FAKE_NPM_VIEW_ERROR:-}" "$2"; then
    echo "npm error code ECONNRESET" >&2
    exit 1
  fi
  echo "$2"
  exit 0
fi
if [ "$1" = stage ] && [ "$2" = publish ]; then
  name=$(node -p 'require("./package.json").name')
  echo "stage $name $3 $4" >> "$FAKE_NPM_LOG"
  if name_in "\${FAKE_NPM_FAIL:-}" "$name"; then
    echo "npm error code E401" >&2
    exit 1
  fi
  exit 0
fi
echo "unexpected npm call: $*" >&2
exit 2
`;

let dir: string;
let tarballs: string;
let log: string;
let summary: string;
let bin: string;

function addPackage(name: string, version = '0.5.0'): void {
  const file = name.replace(/^@/, '').replace('/', '-');
  const src = join(dir, 'src', file, 'package');
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, 'package.json'), JSON.stringify({ name, version }));
  const tar = spawnSync('tar', ['-czf', join(tarballs, `${file}-${version}.tgz`), '-C', join(dir, 'src', file), 'package']);
  expect(tar.status).toBe(0);
}

function run(env: Record<string, string> = {}) {
  const result = spawnSync('bash', [script, tarballs], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      FAKE_NPM_LOG: log,
      GITHUB_STEP_SUMMARY: summary,
      ...env,
    },
  });
  const calls = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
  return { status: result.status, out: result.stdout + result.stderr, calls, summary: readFileSync(summary, 'utf8') };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'release-stage-'));
  tarballs = join(dir, 'tarballs');
  bin = join(dir, 'bin');
  log = join(dir, 'npm.log');
  summary = join(dir, 'summary.md');
  mkdirSync(tarballs);
  mkdirSync(bin);
  writeFileSync(join(bin, 'npm'), fakeNpm);
  chmodSync(join(bin, 'npm'), 0o755);
  writeFileSync(log, '');
  writeFileSync(summary, '');
  addPackage('@zelkovajs/adapter-gdrive');
  addPackage('@zelkovajs/core');
  addPackage('create-zelkova');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('release-stage.sh', () => {
  it('stages each package that npm has', () => {
    const result = run();
    expect(result.status).toBe(0);
    expect(result.calls.filter((c) => c.startsWith('stage ')).sort()).toEqual([
      'stage @zelkovajs/adapter-gdrive --access public',
      'stage @zelkovajs/core --access public',
      'stage create-zelkova --access public',
    ]);
    expect(result.summary).toContain('| Staged | `@zelkovajs/core@0.5.0` |');
  });

  it('reads npm with an empty user config, not the placeholder token', () => {
    const result = run();
    const views = result.calls.filter((c) => c.startsWith('view '));
    expect(views).toHaveLength(3);
    for (const view of views) expect(view).toMatch(/userconfig=\S+anonymous\.npmrc$/);
  });

  it('skips a package that npm does not have, and stages the others', () => {
    const result = run({ FAKE_NPM_MISSING: '@zelkovajs/adapter-gdrive' });
    expect(result.status).toBe(0);
    expect(result.calls.filter((c) => c.startsWith('stage ')).sort()).toEqual([
      'stage @zelkovajs/core --access public',
      'stage create-zelkova --access public',
    ]);
    expect(result.out).toContain(
      '::warning::npm does not have @zelkovajs/adapter-gdrive. The job did not stage @zelkovajs/adapter-gdrive@0.5.0.',
    );
    expect(result.summary).toContain('| Skipped: not on npm | `@zelkovajs/adapter-gdrive@0.5.0` |');
    expect(result.summary).toContain('npm-tarballs');
  });

  it('fails if a package that npm has fails to stage, after it tries the others', () => {
    const result = run({ FAKE_NPM_MISSING: '@zelkovajs/adapter-gdrive', FAKE_NPM_FAIL: '@zelkovajs/core' });
    expect(result.status).toBe(1);
    expect(result.calls).toContain('stage create-zelkova --access public');
    expect(result.out).toContain('::error::npm did not stage @zelkovajs/core@0.5.0.');
    expect(result.summary).toContain('| Failed | `@zelkovajs/core@0.5.0` |');
    expect(result.summary).toContain('| Skipped: not on npm | `@zelkovajs/adapter-gdrive@0.5.0` |');
    expect(result.summary).toContain('| Staged | `create-zelkova@0.5.0` |');
  });

  it('fails if npm view fails for a reason other than 404', () => {
    const result = run({ FAKE_NPM_VIEW_ERROR: '@zelkovajs/core' });
    expect(result.status).toBe(1);
    expect(result.calls).not.toContain('stage @zelkovajs/core --access public');
    expect(result.out).toContain('::error::The script cannot ask npm for @zelkovajs/core.');
  });

  it('fails if the folder holds no tarball', () => {
    rmSync(tarballs, { recursive: true });
    mkdirSync(tarballs);
    const result = run();
    expect(result.status).toBe(1);
    expect(result.out).toContain('holds no tarball');
  });
});
