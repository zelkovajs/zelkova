import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

// The operator guides of the documentation website import the files of
// examples/deployment/. This test checks each file against SPECS.md, section Deployment.
const root = fileURLToPath(new URL('../', import.meta.url));
const read = (path: string): string => readFileSync(join(root, path), 'utf8');

interface Grant {
  src: string[];
  dst: string[];
  ip: string[];
}
interface Policy {
  tagOwners: Record<string, string[]>;
  grants: Grant[];
  ssh?: { action: string; src: string[]; dst: string[]; users: string[] }[];
  autoApprovers?: { routes: Record<string, string[]> };
}
const policy = (path: string): Policy => JSON.parse(read(path)) as Policy;

interface Service {
  image?: string;
  network_mode?: string;
  environment?: Record<string, string | null>;
  devices?: { source: string; target: string }[];
  cap_add?: string[];
  ports?: { published: string; target: number }[];
  volumes?: { type: string; source: string; target: string; read_only?: boolean }[];
  stop_grace_period?: string;
}

const hasCompose = spawnSync('docker', ['compose', 'version']).status === 0;

/** Runs `docker compose config` on the files in `dir`. Docker Compose reads the files without a Docker daemon. */
function composeConfig(dir: string, files: string[], env: Record<string, string>): Record<string, Service> {
  const args = ['compose', ...files.flatMap((file) => ['-f', join(dir, file)]), 'config', '--format', 'json'];
  const result = spawnSync('docker', args, { cwd: dir, env: { ...process.env, ...env }, encoding: 'utf8' });
  expect(result.stderr).toBe('');
  return (JSON.parse(result.stdout) as { services: Record<string, Service> }).services;
}

describe('the tailnet policy of arrangement A', () => {
  const { tagOwners, grants, autoApprovers } = policy('examples/deployment/arrangement-a/tailnet-policy.json');

  it('lets the invited administrators own the tag of the instances and the tag of the office device', () => {
    expect(tagOwners).toEqual({ 'tag:zelkova': ['autogroup:admin'], 'tag:office-router': ['autogroup:admin'] });
  });

  it('grants the instances one port on one office host in each grant, and grants nothing toward the instances', () => {
    for (const grant of grants) {
      expect(grant.src).toEqual(['tag:zelkova']);
      for (const dst of grant.dst) expect(dst).toMatch(/\/32$/);
      for (const port of grant.ip) expect(port).toMatch(/^tcp:\d+$/);
    }
    expect(grants.flatMap((grant) => grant.dst)).not.toContain('tag:zelkova');
  });

  it('approves the office route only for the office device', () => {
    expect(Object.values(autoApprovers!.routes)).toEqual([['tag:office-router']]);
  });
});

describe('the tailnet policy of arrangement B', () => {
  const { tagOwners, grants, ssh } = policy('examples/deployment/arrangement-b/tailnet-policy.json');

  it('lets the staff reach only port 22 and the HTTPS port of the office server', () => {
    expect(tagOwners).toEqual({ 'tag:zelkova-server': ['autogroup:admin'] });
    expect(grants).toEqual([{ src: ['autogroup:admin'], dst: ['tag:zelkova-server'], ip: ['tcp:22', 'tcp:443'] }]);
  });

  it('asks a person to sign in again before a Tailscale SSH session', () => {
    expect(ssh).toEqual([expect.objectContaining({ action: 'check', dst: ['tag:zelkova-server'] })]);
  });
});

describe.skipIf(!hasCompose)('the Compose files of the operator guides', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('runs an instance of arrangement A in the network namespace of a Tailscale sidecar in kernel mode', () => {
    dir = mkdtempSync(join(tmpdir(), 'zelkova-arrangement-a-'));
    writeFileSync(join(dir, 'compose.yaml'), read('examples/deployment/arrangement-a/compose.yaml'));
    writeFileSync(join(dir, 'zelkova.env'), '');
    const services = composeConfig(dir, ['compose.yaml'], { ZELKOVA_IMAGE: 'registry.example/app:1', ZELKOVA_INSTANCE_ID: 'vm-1' });
    const { tailscale, app } = services as { tailscale: Service; app: Service };

    expect(app.network_mode).toBe('service:tailscale');
    expect(app.environment!['ZELKOVA_INSTANCE_ID']).toBe('vm-1');
    expect(app.cap_add).toBeUndefined();
    expect(app.devices).toBeUndefined();
    expect(app.stop_grace_period).toBe('1m0s');

    expect(tailscale.devices).toEqual([expect.objectContaining({ source: '/dev/net/tun', target: '/dev/net/tun' })]);
    expect(tailscale.cap_add).toContain('NET_ADMIN');
    expect(tailscale.environment).toMatchObject({
      TS_USERSPACE: 'false',
      TS_STATE_DIR: '/var/lib/tailscale',
      TS_HOSTNAME: 'vm-1',
      TS_EXTRA_ARGS: '--advertise-tags=tag:zelkova --accept-routes',
    });
    expect(tailscale.volumes).toEqual([expect.objectContaining({ type: 'volume', target: '/var/lib/tailscale' })]);
    expect(tailscale.ports).toEqual([expect.objectContaining({ published: '8080', target: 8080 })]);
  });

  it('gives the instance of arrangement B Cloud KMS, 1Password and a read-only key file over the compose.yaml of a new project', () => {
    dir = mkdtempSync(join(tmpdir(), 'zelkova-arrangement-b-'));
    // The operator copies the compose.yaml of the project with no edit.
    writeFileSync(join(dir, 'compose.yaml'), read('packages/create-zelkova/template/compose.yaml'));
    writeFileSync(join(dir, 'compose.override.yaml'), read('examples/deployment/arrangement-b/compose.override.yaml'));
    const services = composeConfig(dir, ['compose.yaml', 'compose.override.yaml'], {
      // Compose reads an empty variable as an unset one. The empty value also hides a key in the shell of the test.
      ZELKOVA_MASTER_KEY: '',
      POSTGRES_PASSWORD: 'pw',
      ZELKOVA_PUBLIC_URL: 'https://zelkova.example.com',
      ZELKOVA_MASTER_KEY_REF: 'projects/p/locations/l/keyRings/r/cryptoKeys/k',
      OP_SERVICE_ACCOUNT_TOKEN: 'token',
      GCP_KEY_FILE: '/etc/zelkova/gcp-service-account.json',
    });
    const app = services['app']!;

    expect(app.environment).toMatchObject({
      NODE_ENV: 'production',
      ZELKOVA_INSTANCE_ID: 'app',
      ZELKOVA_MASTER_KEY_PROVIDER: 'gcp-kms',
      GOOGLE_APPLICATION_CREDENTIALS: '/run/secrets/gcp-service-account.json',
      ZELKOVA_SECRET_STORE: '1password',
    });
    // The core reads an empty ZELKOVA_MASTER_KEY as an unset one, and the gcp-kms provider does not read it.
    expect(app.environment!['ZELKOVA_MASTER_KEY']).toBe('');
    expect(app.volumes).toEqual([
      expect.objectContaining({ source: '/etc/zelkova/gcp-service-account.json', target: '/run/secrets/gcp-service-account.json', read_only: true }),
    ]);
    expect(app.stop_grace_period).toBe('1m0s');
    // Only the instance publishes a port, and only on 127.0.0.1. The reverse proxy on the server forwards to it.
    expect(app.ports).toEqual([expect.objectContaining({ host_ip: '127.0.0.1', published: '8080' })]);
    expect(services['db']!.ports).toBeUndefined();
  });
});
