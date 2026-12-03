import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ZelkovaModule } from '../../src/index.js';
import { startTestInstance } from '../../src/testing/index.js';
import type { TestInstance } from '../../src/testing/index.js';

@ZelkovaModule({})
class EmptyModule {}

const dirs: string[] = [];
const instances: TestInstance[] = [];

afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'zelkova-test-instance-'));
  dirs.push(dir);
  return dir;
}

describe('startTestInstance', () => {
  it('serves the console of consoleRoot and the HTTP API on a local URL', async () => {
    const project = await tempDir();
    const consoleDir = await tempDir();
    await writeFile(join(consoleDir, 'index.html'), '<!doctype html><title>Custom console</title>');

    const instance = await startTestInstance(EmptyModule, { cwd: project, consoleRoot: consoleDir });
    instances.push(instance);

    expect(instance.url).toMatch(/^http:\/\/localhost:\d+$/);
    expect(instance.app.config.values.server.publicUrl).toBe(instance.url);
    const page = await fetch(`${instance.url}/sign-in`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Custom console');
    expect((await fetch(`${instance.url}/readyz`)).status).toBe(200);
  });

  it('serves the console of consoleRoot when console.root holds no index.html or console.enabled is false', async () => {
    const project = await tempDir();
    await writeFile(join(project, 'zelkova.config.ts'), "export default { console: { root: 'missing' } };\n");
    const consoleDir = await tempDir();
    await writeFile(join(consoleDir, 'index.html'), '<!doctype html><title>Custom console</title>');

    const instance = await startTestInstance(EmptyModule, { cwd: project, consoleRoot: consoleDir });
    instances.push(instance);
    expect(await (await fetch(`${instance.url}/sign-in`)).text()).toContain('Custom console');

    const disabled = await startTestInstance(EmptyModule, {
      cwd: project,
      consoleRoot: consoleDir,
      env: { ZELKOVA__CONSOLE__ENABLED: 'false' },
    });
    instances.push(disabled);
    expect(await (await fetch(`${disabled.url}/sign-in`)).text()).toContain('Custom console');
  });

  it('gives the variables of env to the configuration, and the migrations ran', async () => {
    const project = await tempDir();
    const instance = await startTestInstance(EmptyModule, {
      cwd: project,
      consoleRoot: null,
      env: { ZELKOVA__SERVER__ALLOWED_ORIGINS: 'http://localhost:5173' },
    });
    instances.push(instance);

    expect(instance.app.config.values.server.allowedOrigins).toEqual(['http://localhost:5173']);
    const { inviteUrl } = await instance.app.modules()!.identity.createOwner({ email: 'ada@example.com', displayName: 'Ada' });
    expect(inviteUrl.startsWith(`${instance.url}/invite/`)).toBe(true);
    // `null` serves no console.
    expect((await fetch(`${instance.url}/sign-in`)).status).toBe(404);
  });

  it('closes once, and a second close does nothing', async () => {
    const instance = await startTestInstance(EmptyModule, { cwd: await tempDir(), consoleRoot: null });
    await instance.close();
    await instance.close();
    await expect(fetch(`${instance.url}/readyz`)).rejects.toThrow();
  });
});
