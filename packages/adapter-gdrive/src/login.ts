import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

/** The scope that the login asks for. The adapter sees only the files and the folders that it created. */
export const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

/** Options of `login`. */
export interface LoginOptions {
  /** The text of the client secret JSON file of an OAuth client of the type "Desktop app". */
  clientSecret: string;
  /** Gives the authorization URL to the person. The person opens it in a browser. */
  open: (url: string) => void | Promise<void>;
  /** The fetch function of the token request. Default: the global fetch. */
  fetch?: typeof fetch;
  /** The time that `login` waits for the consent of the person. Default: 5 minutes. */
  timeoutMs?: number;
}

/**
 * Runs the loopback flow of OAuth for the scope `drive.file`, and returns the
 * `authorized_user` JSON for the stored secret of the Google Drive adapter.
 *
 * `login` starts a server on 127.0.0.1 on a free port, and gives the authorization URL
 * to `options.open`. Google sends the browser back to the server with a code. `login`
 * then exchanges the code for a refresh token. The flow uses PKCE and a random state.
 *
 * An error message holds no client secret, no code and no token.
 * @throws {Error} if the client secret JSON is not valid, if the person refuses the
 *   access, if the wait ends, or if Google refuses the code.
 */
export async function login(options: LoginOptions): Promise<string> {
  const client = readClient(options.clientSecret);
  const state = randomBytes(16).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');

  let answer!: (code: string) => void;
  let fail!: (error: Error) => void;
  const code = new Promise<string>((resolve, reject) => {
    answer = resolve;
    fail = reject;
  });
  // The code can fail while `open` still runs. The `await code` below reads the failure.
  code.catch(() => undefined);
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const reply = (status: number, text: string): void => {
      response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' }).end(text);
    };
    if (url.pathname !== '/' || request.method !== 'GET') return reply(404, 'Not found.');
    const params = url.searchParams;
    if (params.get('state') !== state) return reply(400, 'The state of the request is not correct. Close this tab.');
    const error = params.get('error');
    if (error !== null) {
      reply(200, 'The login stopped. Close this tab.');
      // Google sends a short code, such as `access_denied`. It holds no secret.
      return fail(new Error(`Google did not give the access: ${error.slice(0, 100)}.`));
    }
    const value = params.get('code');
    if (value === null || value === '') return reply(400, 'The request has no code. Close this tab.');
    reply(200, 'Zelkova has the access to Google Drive. Close this tab.');
    answer(value);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const timer = setTimeout(() => fail(new Error('The login waited too long for the consent in the browser.')), options.timeoutMs ?? 5 * 60_000);

  try {
    const url = new URL(AUTH_URL);
    url.search = new URLSearchParams({
      client_id: client.id,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: DRIVE_FILE_SCOPE,
      // `offline` and `consent` make Google send a refresh token.
      access_type: 'offline',
      prompt: 'consent',
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    }).toString();
    await options.open(url.toString());
    const grant = await code;

    const response = await (options.fetch ?? fetch)(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: grant,
        client_id: client.id,
        client_secret: client.secret,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
    });
    const body = (await response.json().catch(() => ({}))) as { error?: unknown; refresh_token?: unknown };
    if (!response.ok) {
      const reason = typeof body.error === 'string' ? body.error.slice(0, 100) : `status ${response.status}`;
      throw new Error(`Google refused the code: ${reason}.`);
    }
    if (typeof body.refresh_token !== 'string' || body.refresh_token === '') {
      throw new Error('Google sent no refresh token. Remove the access of the app in your Google account, and run the login again.');
    }
    return JSON.stringify({ type: 'authorized_user', client_id: client.id, client_secret: client.secret, refresh_token: body.refresh_token }, null, 2);
  } finally {
    clearTimeout(timer);
    server.closeAllConnections();
    server.close();
  }
}

/**
 * Reads the client secret JSON of an OAuth client of the type "Desktop app".
 * @throws {Error} if the JSON is not one. The message quotes no part of it.
 */
function readClient(text: string): { id: string; secret: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('The client secret file is not JSON.');
  }
  const value = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as { installed?: { client_id?: unknown; client_secret?: unknown } | null; web?: unknown };
  if (typeof value.installed !== 'object' || value.installed === null) {
    throw new Error(
      value.web !== undefined
        ? 'The client secret file is for a "Web application". Make an OAuth client of the type "Desktop app".'
        : 'The client secret file is not the file of an OAuth client of the type "Desktop app".',
    );
  }
  const { client_id: id, client_secret: secret } = value.installed;
  if (typeof id !== 'string' || id === '' || typeof secret !== 'string' || secret === '') {
    throw new Error('The client secret file has no "client_id" or no "client_secret".');
  }
  return { id, secret };
}

/** The streams of `main`. */
export interface MainStreams {
  out: (text: string) => void;
  err: (text: string) => void;
}

const USAGE = 'Usage: zelkova-gdrive login --client <client-secret.json>\n';

/**
 * The command `zelkova-gdrive`. The subcommand `login` writes the `authorized_user` JSON
 * to `out`, and writes the authorization URL and each error to `err`.
 * @returns the exit code.
 */
export async function main(args: readonly string[], streams: MainStreams, options: Partial<Pick<LoginOptions, 'fetch' | 'open' | 'timeoutMs'>> = {}): Promise<number> {
  const [command, flag, file, ...rest] = args;
  if (command !== 'login' || flag !== '--client' || file === undefined || rest.length > 0) {
    streams.err(USAGE);
    return 2;
  }
  try {
    const clientSecret = await readFile(file, 'utf8').catch(() => {
      throw new Error(`The command cannot read the file ${file}.`);
    });
    const open =
      options.open ??
      ((url: string): void => {
        streams.err(`Open this URL in a browser. Sign in, and allow the access to Google Drive:\n\n${url}\n\n`);
      });
    const json = await login({ clientSecret, open, ...(options.fetch !== undefined ? { fetch: options.fetch } : {}), ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}) });
    streams.out(`${json}\n`);
    streams.err('Store this JSON as the secret of the connection. Do not keep a copy of it in a file.\n');
    return 0;
  } catch (error) {
    streams.err(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
