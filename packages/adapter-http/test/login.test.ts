import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { HttpApiAdapter, login } from '../src/index.js';
import { main, readClient } from '../src/login.js';

import { FakeApi } from './support/fake-api.js';
import { CLIENT, FakeOAuth } from './support/fake-oauth.js';

const context = { signal: new AbortController().signal, idempotencyKey: 'test:call' };
const dir = mkdtempSync(join(tmpdir(), 'zelkova-http-login-'));
const oauth = new FakeOAuth();
const api = new FakeApi();

beforeAll(async () => {
  await oauth.listen();
  await api.listen();
});

afterAll(async () => {
  await oauth.close();
  await api.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The browser step of the person: the fake gives the consent, and the browser opens the loopback URL. */
const browser =
  (seen: string[] = []) =>
  async (url: string): Promise<void> => {
    seen.push(url);
    await fetch(oauth.consent(url));
  };

/** The options of `login` for the fake provider. */
const base = (): { authorizeUrl: string; tokenUrl: string; clientId: string; clientSecret: string } => ({
  authorizeUrl: `${oauth.authorizeUrl}?access_type=offline&prompt=consent`,
  tokenUrl: oauth.tokenUrl,
  ...CLIENT,
});

/** Writes a client file, and returns its path. */
const clientFile = (content: unknown = CLIENT): string => {
  const file = join(dir, `client-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(file, JSON.stringify(content));
  return file;
};

/** The arguments of `zelkova-http login` for the fake provider. */
const args = (file: string, ...extra: string[]): string[] => [
  'login',
  '--client',
  file,
  '--authorize-url',
  `${oauth.authorizeUrl}?access_type=offline&prompt=consent`,
  '--token-url',
  oauth.tokenUrl,
  '--scope',
  'https://example.com/auth/read',
  '--scope',
  'openid',
  ...extra,
];

describe('login', () => {
  it('returns a secret that opens the adapter with oauth', async () => {
    const seen: string[] = [];
    const json = await login({ ...base(), scopes: ['a.read', 'b.read'], open: browser(seen) });

    expect(JSON.parse(json)).toEqual({ ...CLIENT, refreshToken: oauth.refreshToken });
    const url = new URL(seen[0]!);
    expect(url.origin + url.pathname).toBe(oauth.authorizeUrl);
    expect(url.searchParams.get('scope')).toBe('a.read b.read');
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('prompt')).toBe('consent');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{16,}$/);
    expect(url.searchParams.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    api.accept = (authorization) => authorization === `Bearer ${oauth.lastAccessToken}`;
    const adapter = new HttpApiAdapter({
      baseUrl: api.baseUrl,
      credentials: 'api',
      oauth: { tokenUrl: oauth.tokenUrl },
      operations: { ping: { method: 'GET', path: '/ping', input: z.object({}), effect: 'read' } },
    });
    await adapter.open(json);
    await expect(adapter.execute('ping', {}, context)).resolves.toMatchObject({ method: 'GET', url: '/ping' });
  });

  it('sends no scope without scopes, and replaces the flow fields of the authorize URL', async () => {
    const seen: string[] = [];
    await login({ ...base(), authorizeUrl: `${oauth.authorizeUrl}?client_id=evil&state=x`, open: browser(seen) });
    const url = new URL(seen[0]!);
    expect(url.searchParams.has('scope')).toBe(false);
    expect(url.searchParams.getAll('client_id')).toEqual([CLIENT.clientId]);
    expect(url.searchParams.getAll('state')).toHaveLength(1);
  });

  it('listens on the given port', async () => {
    const seen: string[] = [];
    // The OS gives a free port. A random port can be busy on a loaded machine.
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    await login({ ...base(), port, open: browser(seen) });
    expect(new URL(seen[0]!).searchParams.get('redirect_uri')).toBe(`http://127.0.0.1:${port}`);
  });

  it('fails when the person refuses the access', async () => {
    const open = async (url: string): Promise<void> => {
      const back = new URL(new URL(url).searchParams.get('redirect_uri')!);
      back.searchParams.set('state', new URL(url).searchParams.get('state')!);
      back.searchParams.set('error', 'access_denied');
      await fetch(back);
    };
    await expect(login({ ...base(), open })).rejects.toThrow('The provider did not give the access: access_denied.');
  });

  it('ignores a request with a wrong state, and stops at the end of the wait', async () => {
    const open = async (url: string): Promise<void> => {
      const back = new URL(oauth.consent(url));
      back.searchParams.set('state', 'wrong');
      expect((await fetch(back)).status).toBe(400);
    };
    await expect(login({ ...base(), open, timeoutMs: 200 })).rejects.toThrow('waited too long');
  });

  it('stops at the end of the wait when the browser step does not end', async () => {
    const open = (): Promise<void> => new Promise<void>(() => undefined);
    await expect(login({ ...base(), open, timeoutMs: 100 })).rejects.toThrow('waited too long');
  });

  it('refuses a URL or a client that is not valid, and opens no browser', async () => {
    const open = (): void => {
      throw new Error('The login must not open a browser.');
    };
    await expect(login({ ...base(), authorizeUrl: 'not a url', open })).rejects.toThrow('The authorize URL is not a URL.');
    await expect(login({ ...base(), tokenUrl: 'ftp://x.example/token', open })).rejects.toThrow('The token URL must use https or http.');
    await expect(login({ ...base(), tokenUrl: 'https://u:p@x.example/token', open })).rejects.toThrow('must not hold a user');
    await expect(login({ ...base(), clientSecret: '', open })).rejects.toThrow('no client secret');
    await expect(login({ ...base(), port: 70000, open })).rejects.toThrow('The port must be');
  });

  it('keeps the secrets out of an error when the provider refuses the code', async () => {
    let code = '';
    const open = async (url: string): Promise<void> => {
      const back = new URL(oauth.consent(url));
      code = back.searchParams.get('code')!;
      back.searchParams.set('code', `${code}-wrong`);
      await fetch(back);
    };
    const error: unknown = await login({ ...base(), open }).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toBe('The provider refused the code: invalid_grant.');
    for (const value of [CLIENT.clientSecret, code, oauth.refreshToken, ...oauth.accessTokens]) expect(message).not.toContain(value);
  });

  it('fails when the provider sends no refresh token', async () => {
    oauth.sendRefreshToken = false;
    try {
      await expect(login({ ...base(), open: browser() })).rejects.toThrow('The provider sent no refresh token.');
    } finally {
      oauth.sendRefreshToken = true;
    }
  });
});

describe('readClient', () => {
  it('reads the generic form and the file of a Google "Desktop app" client', () => {
    expect(readClient(JSON.stringify(CLIENT))).toEqual(CLIENT);
    expect(readClient(JSON.stringify({ installed: { client_id: 'id', client_secret: 'secret' } }))).toEqual({ clientId: 'id', clientSecret: 'secret' });
  });

  it('refuses each other file, and quotes no part of it', () => {
    expect(() => readClient('{')).toThrow('not JSON');
    for (const text of ['null', '"text"', '{"clientId":"id"}', '{"installed":{"client_id":"id","client_secret":""}}', '{"web":{"client_id":"id","client_secret":"s-41"}}']) {
      expect(() => readClient(text), text).toThrow('The client file needs');
    }
  });
});

describe('the zelkova-http command', () => {
  it('prints the secret JSON on stdout, and only the URL and notes on stderr', async () => {
    let out = '';
    let err = '';
    const seen: string[] = [];
    const code = await main(args(clientFile()), { out: (text) => (out += text), err: (text) => (err += text) }, { open: browser(seen) });

    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual({ ...CLIENT, refreshToken: oauth.refreshToken });
    expect(new URL(seen[0]!).searchParams.get('scope')).toBe('https://example.com/auth/read openid');
    expect(err).toContain('Store this JSON as the secret of the connection.');
    for (const secret of [CLIENT.clientSecret, oauth.refreshToken, ...oauth.accessTokens]) expect(err).not.toContain(secret);
  });

  it('reads the client file of a Google "Desktop app" client', async () => {
    let out = '';
    const file = clientFile({ installed: { client_id: CLIENT.clientId, client_secret: CLIENT.clientSecret } });
    const code = await main(args(file), { out: (text) => (out += text), err: () => undefined }, { open: browser() });
    expect(code).toBe(0);
    expect(JSON.parse(out)).toMatchObject(CLIENT);
  });

  it('prints the URL on stderr when no browser step is given, and states the ways for a remote computer', async () => {
    let err = '';
    const run = main(args(clientFile()), { out: () => undefined, err: (text) => (err += text) }, { timeoutMs: 5_000 });
    // The person opens the printed URL.
    while (!err.includes('--manual')) await new Promise((resolve) => setTimeout(resolve, 10));
    const url = /http:\/\/127\.0\.0\.1:\d+\/authorize\S+/.exec(err)![0];
    const port = new URL(new URL(url).searchParams.get('redirect_uri')!).port;
    expect(err).toContain(`ssh -L ${port}:127.0.0.1:${port}`);
    await fetch(oauth.consent(url));
    expect(await run).toBe(0);
  });

  it('prints the usage for wrong arguments, and an error for a missing or wrong file', async () => {
    let err = '';
    const streams = { out: (): void => undefined, err: (text: string) => (err += text) };
    const file = clientFile();
    expect(await main([], streams)).toBe(2);
    expect(await main(['login'], streams)).toBe(2);
    expect(await main(['login', '--client', file], streams)).toBe(2);
    expect(await main(['login', '--client', file, '--token-url', 'https://x.example/token'], streams)).toBe(2);
    expect(await main([...args(file), '--manual', '--manual'], streams)).toBe(2);
    expect(await main([...args(file), '--client', file], streams)).toBe(2);
    expect(await main([...args(file), '--port', 'abc'], streams)).toBe(2);
    expect(await main([...args(file), '--other'], streams)).toBe(2);
    expect(await main([...args(file), '--scope'], streams)).toBe(2);
    expect(err).toContain('Usage: zelkova-http login --client');
    expect(await main(args(join(dir, 'missing.json')), streams)).toBe(1);
    expect(err).toContain('cannot read the file');
    expect(await main(args(clientFile({ other: true })), streams)).toBe(1);
    expect(err).toContain('The client file needs');
  });
});

describe('the zelkova-http command with --manual', () => {
  /**
   * Runs `login --manual`. The fake browser step gives the consent, and the person pastes
   * the redirect address that `edit` returns on the fake standard input.
   */
  async function manual(edit: (back: URL) => string = (back) => back.toString(), extra: string[] = []) {
    const input = new PassThrough();
    let out = '';
    let err = '';
    const run = main(args(clientFile(), '--manual', ...extra), { out: (text) => (out += text), err: (text) => (err += text), in: input }, { timeoutMs: 5_000 });
    while (!err.includes('press Enter')) await new Promise((resolve) => setTimeout(resolve, 10));
    // The command prints the URL and the note before the prompt.
    expect(err.indexOf('/authorize?')).toBeLessThan(err.indexOf('address bar'));
    expect(err.indexOf('address bar')).toBeLessThan(err.indexOf('press Enter'));
    const url = /http:\/\/127\.0\.0\.1:\d+\/authorize\S+/.exec(err)![0];
    const pasted = edit(new URL(oauth.consent(url)));
    input.write(`  ${pasted}  \n`);
    const code = await run;
    return { url, code, out, err, pasted };
  }

  it('gives the secret JSON from a pasted redirect address, and starts no server', async () => {
    const { url, code, out, err, pasted } = await manual();

    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual({ ...CLIENT, refreshToken: oauth.refreshToken });
    const redirectUri = new URL(url).searchParams.get('redirect_uri')!;
    expect(redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(err).toContain(`the provider sends the browser to ${redirectUri}`);
    // No server listens on the redirect URI.
    await expect(fetch(redirectUri)).rejects.toThrow();
    const grant = new URL(pasted).searchParams.get('code')!;
    for (const secret of [grant, CLIENT.clientSecret, oauth.refreshToken, ...oauth.accessTokens]) expect(err).not.toContain(secret);
  });

  it('uses the given port in the redirect URI', async () => {
    const { url, code } = await manual(undefined, ['--port', '8765']);
    expect(code).toBe(0);
    expect(new URL(url).searchParams.get('redirect_uri')).toBe('http://127.0.0.1:8765');
  });

  it('refuses a pasted address with a wrong state', async () => {
    const { code, out, err } = await manual((back) => {
      back.searchParams.set('state', 'wrong');
      return back.toString();
    });
    expect(code).toBe(1);
    expect(out).toBe('');
    expect(err).toContain('The state of the pasted address is not correct.');
  });

  it('refuses a pasted address with an error, or with no code', async () => {
    const refused = await manual((back) => {
      back.searchParams.delete('code');
      back.searchParams.set('error', 'access_denied');
      return back.toString();
    });
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('The provider did not give the access: access_denied.');
    const empty = await manual((back) => {
      back.searchParams.delete('code');
      return back.toString();
    });
    expect(empty.code).toBe(1);
    expect(empty.err).toContain('The pasted address has no code.');
  });

  it('refuses a pasted text that is not an address, and quotes no part of it', async () => {
    const { code, err, pasted } = await manual((back) => `code=${back.searchParams.get('code')!}`);
    expect(code).toBe(1);
    expect(err).toContain('The pasted text is not an address.');
    expect(err).not.toContain(pasted);
  });

  it('fails when the standard input ends with no address', async () => {
    let err = '';
    const code = await main(args(clientFile(), '--manual'), { out: () => undefined, err: (text) => (err += text), in: Readable.from([]) }, { open: () => undefined });
    expect(code).toBe(1);
    expect(err).toContain('read no address');
  });

  it('stops at the end of the wait, and releases the standard input', async () => {
    const input = new PassThrough();
    let err = '';
    const code = await main(args(clientFile(), '--manual'), { out: () => undefined, err: (text) => (err += text), in: input }, { open: () => undefined, timeoutMs: 100 });
    expect(code).toBe(1);
    expect(err).toContain('waited too long');
    expect(input.listenerCount('data')).toBe(0);
  });
});
