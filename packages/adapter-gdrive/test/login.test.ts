import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';

import { afterAll, describe, expect, it } from 'vitest';

import { DRIVE_FILE_SCOPE, GoogleDriveAdapter, login } from '../src/index.js';
import { main } from '../src/login.js';

import { createFakeDrive } from './support/fake-drive.js';

const context = { signal: new AbortController().signal, idempotencyKey: 'test:call' };
const dir = mkdtempSync(join(tmpdir(), 'zelkova-gdrive-login-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** The browser step of the person: the fake gives the consent, and the browser opens the loopback URL. */
const browser =
  (drive: ReturnType<typeof createFakeDrive>, seen: string[] = []) =>
  async (url: string): Promise<void> => {
    seen.push(url);
    await fetch(drive.consent(url));
  };

describe('login', () => {
  it('returns an authorized_user JSON that opens the adapter in My Drive', async () => {
    const drive = createFakeDrive();
    const seen: string[] = [];
    const json = await login({ clientSecret: drive.clientSecretJson, open: browser(drive, seen), fetch: drive.fetch });

    expect(JSON.parse(json)).toEqual(JSON.parse(drive.userCredential));
    const url = new URL(seen[0]!);
    expect(url.searchParams.get('scope')).toBe(DRIVE_FILE_SCOPE);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{16,}$/);

    const adapter = new GoogleDriveAdapter({ myDrive: true, rootFolder: 'zelkova', credentials: 'gdrive' }, { fetch: drive.fetch });
    await adapter.open(json);
    await adapter.put('hello.txt', new TextEncoder().encode('hello'), {}, context);
    expect(new TextDecoder().decode((await adapter.get('hello.txt', context))!.body)).toBe('hello');
  });

  it('fails when the person refuses the access', async () => {
    const drive = createFakeDrive();
    const open = async (url: string): Promise<void> => {
      const back = new URL(new URL(url).searchParams.get('redirect_uri')!);
      back.searchParams.set('state', new URL(url).searchParams.get('state')!);
      back.searchParams.set('error', 'access_denied');
      await fetch(back);
    };
    await expect(login({ clientSecret: drive.clientSecretJson, open, fetch: drive.fetch })).rejects.toThrow('access_denied');
  });

  it('ignores a request with a wrong state, and stops at the end of the wait', async () => {
    const drive = createFakeDrive();
    const open = async (url: string): Promise<void> => {
      const back = new URL(drive.consent(url));
      back.searchParams.set('state', 'wrong');
      expect((await fetch(back)).status).toBe(400);
    };
    await expect(login({ clientSecret: drive.clientSecretJson, open, fetch: drive.fetch, timeoutMs: 200 })).rejects.toThrow('waited too long');
  });

  it('refuses a client secret file that is not for a "Desktop app"', async () => {
    const drive = createFakeDrive();
    const installed = (JSON.parse(drive.clientSecretJson) as { installed: Record<string, string> }).installed;
    const open = (): void => {
      throw new Error('The login must not open a browser.');
    };
    await expect(login({ clientSecret: JSON.stringify({ web: installed }), open })).rejects.toThrow('Desktop app');
    await expect(login({ clientSecret: '{', open })).rejects.toThrow('not JSON');
    for (const text of ['{"installed":null}', 'null', '"text"']) await expect(login({ clientSecret: text, open })).rejects.toThrow('Desktop app');
    await expect(login({ clientSecret: JSON.stringify({ installed: { ...installed, client_secret: '' } }), open })).rejects.toThrow('client_secret');
  });

  it('keeps the secrets out of an error when Google refuses the code', async () => {
    const drive = createFakeDrive();
    const { installed } = JSON.parse(drive.clientSecretJson) as { installed: Record<string, string> };
    let code = '';
    const open = async (url: string): Promise<void> => {
      const back = new URL(drive.consent(url));
      code = back.searchParams.get('code')!;
      await fetch(back);
    };
    // The fake knows the code only once, so a second exchange fails.
    const twice: typeof fetch = async (input, init) => {
      await drive.fetch(input, init);
      return drive.fetch(input, init);
    };
    const error: unknown = await login({ clientSecret: drive.clientSecretJson, open, fetch: twice }).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain('invalid_grant');
    const refresh = (JSON.parse(drive.userCredential) as { refresh_token: string }).refresh_token;
    for (const value of [installed['client_secret']!, code, refresh, ...drive.accessTokens]) expect(message).not.toContain(value);
  });
});

describe('the zelkova-gdrive command', () => {
  it('prints the authorized_user JSON on stdout, and only the URL and notes on stderr', async () => {
    const drive = createFakeDrive();
    const file = join(dir, 'client-secret.json');
    writeFileSync(file, drive.clientSecretJson);
    let out = '';
    let err = '';
    const code = await main(['login', '--client', file], { out: (text) => (out += text), err: (text) => (err += text) }, { open: browser(drive), fetch: drive.fetch });

    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual(JSON.parse(drive.userCredential));
    const value = JSON.parse(drive.userCredential) as Record<string, string>;
    for (const secret of [value['client_secret']!, value['refresh_token']!, ...drive.accessTokens]) expect(err).not.toContain(secret);
  });

  it('prints the URL on stderr when no browser step is given', async () => {
    const drive = createFakeDrive();
    const file = join(dir, 'client-secret-2.json');
    writeFileSync(file, drive.clientSecretJson);
    let err = '';
    const out = (): void => undefined;
    const run = main(['login', '--client', file], { out, err: (text) => (err += text) }, { fetch: drive.fetch, timeoutMs: 5_000 });
    // The person opens the printed URL.
    while (!err.includes('https://')) await new Promise((resolve) => setTimeout(resolve, 10));
    await fetch(drive.consent(/https:\/\/\S+/.exec(err)![0]));
    expect(await run).toBe(0);
  });

  it('states the two ways for a remote computer when it waits on the loopback address', async () => {
    const drive = createFakeDrive();
    const file = join(dir, 'client-secret-3.json');
    writeFileSync(file, drive.clientSecretJson);
    let err = '';
    const run = main(['login', '--client', file], { out: () => undefined, err: (text) => (err += text) }, { fetch: drive.fetch, timeoutMs: 5_000 });
    while (!err.includes('--manual')) await new Promise((resolve) => setTimeout(resolve, 10));
    const url = /https:\/\/\S+/.exec(err)![0];
    const port = new URL(new URL(url).searchParams.get('redirect_uri')!).port;
    expect(err).toContain(`ssh -L ${port}:127.0.0.1:${port}`);
    await fetch(drive.consent(url));
    expect(await run).toBe(0);
  });

  it('prints the usage for wrong arguments, and an error for a missing file', async () => {
    let err = '';
    const streams = { out: (): void => undefined, err: (text: string) => (err += text) };
    expect(await main([], streams)).toBe(2);
    expect(await main(['login'], streams)).toBe(2);
    expect(await main(['login', '--manual'], streams)).toBe(2);
    expect(await main(['login', '--client', 'a.json', '--manual', '--manual'], streams)).toBe(2);
    expect(await main(['login', '--client', 'a.json', '--other'], streams)).toBe(2);
    expect(err).toContain('Usage: zelkova-gdrive login --client');
    expect(await main(['login', '--client', join(dir, 'missing.json')], streams)).toBe(1);
    expect(err).toContain('cannot read the file');
  });
});

describe('the zelkova-gdrive command with --manual', () => {
  /**
   * Runs `login --manual`. The fake browser step gives the consent, and the person pastes
   * the redirect address that `edit` returns on the fake standard input.
   */
  async function manual(edit: (back: URL) => string = (back) => back.toString()) {
    const drive = createFakeDrive();
    const file = join(dir, `client-secret-manual-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(file, drive.clientSecretJson);
    const input = new PassThrough();
    let out = '';
    let err = '';
    const run = main(['login', '--manual', '--client', file], { out: (text) => (out += text), err: (text) => (err += text), in: input }, { fetch: drive.fetch, timeoutMs: 5_000 });
    while (!err.includes('press Enter')) await new Promise((resolve) => setTimeout(resolve, 10));
    // The command prints the URL and the note before the prompt.
    expect(err.indexOf('https://')).toBeLessThan(err.indexOf('address bar'));
    expect(err.indexOf('address bar')).toBeLessThan(err.indexOf('press Enter'));
    const url = /https:\/\/\S+/.exec(err)![0];
    const pasted = edit(new URL(drive.consent(url)));
    input.write(`  ${pasted}  \n`);
    const code = await run;
    return { drive, url, code, out, err, pasted };
  }

  it('gives the authorized_user JSON from a pasted redirect address, and starts no server', async () => {
    const { drive, url, code, out, err, pasted } = await manual();

    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual(JSON.parse(drive.userCredential));
    const params = new URL(url).searchParams;
    expect(params.get('scope')).toBe(DRIVE_FILE_SCOPE);
    expect(params.get('code_challenge_method')).toBe('S256');
    const redirectUri = params.get('redirect_uri')!;
    expect(redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(err).toContain(`Google sends the browser to ${redirectUri}`);
    // No server listens on the redirect URI.
    await expect(fetch(redirectUri)).rejects.toThrow();

    const value = JSON.parse(drive.userCredential) as Record<string, string>;
    const grant = new URL(pasted).searchParams.get('code')!;
    for (const secret of [grant, value['client_secret']!, value['refresh_token']!, ...drive.accessTokens]) expect(err).not.toContain(secret);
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

  it('refuses a pasted address with an error', async () => {
    const { code, out, err } = await manual((back) => {
      back.searchParams.delete('code');
      back.searchParams.set('error', 'access_denied');
      return back.toString();
    });
    expect(code).toBe(1);
    expect(out).toBe('');
    expect(err).toContain('Google did not give the access: access_denied.');
  });

  it('refuses a pasted address with no code', async () => {
    const { code, out, err } = await manual((back) => {
      back.searchParams.delete('code');
      return back.toString();
    });
    expect(code).toBe(1);
    expect(out).toBe('');
    expect(err).toContain('The pasted address has no code.');
  });

  it('refuses a pasted text that is not an address, and quotes no part of it', async () => {
    const { code, err, pasted } = await manual((back) => `code=${back.searchParams.get('code')!}`);
    expect(code).toBe(1);
    expect(err).toContain('The pasted text is not an address.');
    expect(err).not.toContain(pasted);
  });

  it('fails when the standard input ends with no address', async () => {
    const drive = createFakeDrive();
    const file = join(dir, 'client-secret-empty.json');
    writeFileSync(file, drive.clientSecretJson);
    let err = '';
    const code = await main(['login', '--client', file, '--manual'], { out: () => undefined, err: (text) => (err += text), in: Readable.from([]) }, { fetch: drive.fetch, open: () => undefined });
    expect(code).toBe(1);
    expect(err).toContain('read no address');
  });

  it('stops at the end of the wait, and releases the standard input', async () => {
    const drive = createFakeDrive();
    const file = join(dir, 'client-secret-wait.json');
    writeFileSync(file, drive.clientSecretJson);
    const input = new PassThrough();
    let err = '';
    const code = await main(['login', '--client', file, '--manual'], { out: () => undefined, err: (text) => (err += text), in: input }, { fetch: drive.fetch, open: () => undefined, timeoutMs: 100 });
    expect(code).toBe(1);
    expect(err).toContain('waited too long');
    expect(input.listenerCount('data')).toBe(0);
  });
});
