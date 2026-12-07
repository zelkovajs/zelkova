import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ZelkovaModule } from '../../src/index.js';
import { TEST_CLIENT_DOCUMENT, TEST_CLIENT_ID, startTestInstance, testClientMetadataTransport } from '../../src/testing/index.js';
import type { TestInstance } from '../../src/testing/index.js';

// SPECS.md, section "Testing module", paragraph "OAuth clients": the in-process
// transport of the Client ID Metadata Documents, and an access token through HTTP.
// The documentation website imports the regions of this file: docs/site/guides/testing.md.

@ZelkovaModule({})
class EmptyModule {}

const dirs: string[] = [];
const instances: TestInstance[] = [];

afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function start(options: Parameters<typeof startTestInstance>[1] = {}): Promise<TestInstance> {
  const dir = await mkdtemp(join(tmpdir(), 'zelkova-test-oauth-'));
  dirs.push(dir);
  // The owner Ada signs in with a password only, so the rule of a second factor is off.
  const env = { ZELKOVA__IDENTITY__REQUIRE_MFA_FOR_ADMINS: 'false', ...options.env };
  const instance = await startTestInstance(EmptyModule, { cwd: dir, consoleRoot: null, ...options, env });
  instances.push(instance);
  return instance;
}

// #region active-owner
/** Invites an owner, and accepts the invitation with a password through HTTP. */
async function activeOwner(instance: TestInstance, email: string, password: string): Promise<void> {
  const { inviteUrl } = await instance.app.modules()!.identity.createOwner({ email, displayName: 'Ada' });
  const token = inviteUrl.slice(inviteUrl.lastIndexOf('/') + 1);
  const accepted = await fetch(`${instance.url}/auth/invite/${token}`, {
    method: 'POST',
    headers: { origin: instance.url, 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  expect(accepted.status).toBe(200);
}
// #endregion active-owner

/** The payload of a JWT, without a check of its signature. */
function claimsOf(jwt: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString('utf8')) as Record<string, unknown>;
}

describe('startTestInstance and OAuth', () => {
  it('gives an access token for <url>/mcp through authorize, sign-in, consent and token', async () => {
    const instance = await start();
    await activeOwner(instance, 'ada@example.com', 'correct horse battery');

    // #region access-token
    const tokens = await instance.accessToken({ email: 'ada@example.com', password: 'correct horse battery', resource: 'mcp' });
    // #endregion access-token

    expect(tokens.resource).toBe(`${instance.url}/mcp`);
    expect(tokens.scope).toBe('zelkova offline_access');
    expect(tokens.refreshToken).toBeTruthy();
    expect(tokens.expiresIn).toBe(3600);
    const claims = claimsOf(tokens.accessToken);
    expect(claims['aud']).toBe(`${instance.url}/mcp`);
    expect(claims['iss']).toBe(`${instance.url}/auth`);
    expect(claims['azp']).toBe(TEST_CLIENT_ID);
    expect(instance.clientId).toBe(TEST_CLIENT_ID);

    // The signing key of the token is on the JWKS endpoint of the instance.
    const { keys } = (await (await fetch(`${instance.url}/auth/jwks`)).json()) as { keys: { kid: string }[] };
    const header = JSON.parse(Buffer.from(tokens.accessToken.split('.')[0] ?? '', 'base64url').toString('utf8')) as { kid: string };
    expect(keys.map((k) => k.kid)).toContain(header.kid);
  });

  it('gives an access token for <url>/v1 when the resource is v1', async () => {
    const instance = await start();
    await activeOwner(instance, 'ada@example.com', 'correct horse battery');
    const tokens = await instance.accessToken({ email: 'ada@example.com', password: 'correct horse battery', resource: 'v1' });
    expect(claimsOf(tokens.accessToken)['aud']).toBe(`${instance.url}/v1`);
  });

  it('gives a token for v1 that the web server accepts on /v1, and a token for mcp that it refuses there', async () => {
    const instance = await start();
    await activeOwner(instance, 'ada@example.com', 'correct horse battery');
    const api = await instance.accessToken({ email: 'ada@example.com', password: 'correct horse battery', resource: 'v1' });
    const me = await fetch(`${instance.url}/v1/me`, { headers: { authorization: `Bearer ${api.accessToken}` } });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ via: 'grant' });

    const mcp = await instance.accessToken({ email: 'ada@example.com', password: 'correct horse battery', resource: 'mcp' });
    const refused = await fetch(`${instance.url}/v1/me`, { headers: { authorization: `Bearer ${mcp.accessToken}` } });
    expect(refused.status).toBe(401);
    expect(refused.headers.get('www-authenticate')).toBe('Bearer');
  });

  it('serves a client of the option clientMetadataDocuments', async () => {
    const clientId = 'https://clients.zelkova.test/second.json';
    const instance = await start({
      clientMetadataDocuments: [{ ...TEST_CLIENT_DOCUMENT, client_id: clientId, client_name: 'Second client' }],
    });
    await activeOwner(instance, 'ada@example.com', 'correct horse battery');
    const tokens = await instance.accessToken({ email: 'ada@example.com', password: 'correct horse battery', clientId });
    expect(claimsOf(tokens.accessToken)['azp']).toBe(clientId);
  });

  it('fails the flow for a client ID that has no document, and names the step', async () => {
    const instance = await start();
    await activeOwner(instance, 'ada@example.com', 'correct horse battery');
    await expect(
      instance.accessToken({ email: 'ada@example.com', password: 'correct horse battery', clientId: 'https://clients.zelkova.test/unknown.json' }),
    ).rejects.toThrow(/OAuth step authorize/);
  });

  it('fails the flow with a wrong password at the step sign-in', async () => {
    const instance = await start();
    await activeOwner(instance, 'ada@example.com', 'correct horse battery');
    await expect(instance.accessToken({ email: 'ada@example.com', password: 'wrong password!!' })).rejects.toThrow(/OAuth step sign-in/);
  });

  it('refuses a client ID that is not an HTTPS URL on a .test host', async () => {
    for (const clientId of ['http://localhost:3000/client.json', 'https://example.com/client.json', 'http://clients.zelkova.test/c.json']) {
      await expect(start({ clientMetadataDocuments: [{ ...TEST_CLIENT_DOCUMENT, client_id: clientId }] })).rejects.toMatchObject({
        code: 'invalid_input',
      });
    }
  });
});

describe('testClientMetadataTransport', () => {
  it('answers a registered client ID, gives 404 for an unknown one on .test, and refuses each other host', async () => {
    const transport = testClientMetadataTransport([TEST_CLIENT_DOCUMENT]);
    const found = await transport(TEST_CLIENT_ID);
    expect(found.status).toBe(200);
    expect(await found.json()).toEqual(TEST_CLIENT_DOCUMENT);
    expect((await transport(new Request('https://clients.zelkova.test/other.json'))).status).toBe(404);
    await expect(transport('https://claude.ai/oauth/claude-code-client-metadata')).rejects.toThrow(/refuses the host claude.ai/);
  });
});
