import { createHash, randomBytes, randomInt } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createInterface } from 'node:readline';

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
  /**
   * Reads the redirect address that the person pastes from the address bar of the
   * browser. If you give it, `login` starts no loopback server. Use it when the browser
   * runs on a different computer. `login` aborts the signal at its end, for example
   * when the wait ends.
   */
  paste?: (signal: AbortSignal) => Promise<string>;
  /** The fetch function of the token request. Default: the global fetch. */
  fetch?: typeof fetch;
  /** The time that `login` waits for the consent of the person. Default: 5 minutes. */
  timeoutMs?: number;
}

/** The redirect step of the flow: the redirect URI, and the code that the redirect gives. */
interface Redirect {
  uri: string;
  /** Gives the code. `login` calls it after `open`. */
  code: () => Promise<string>;
  close: () => void;
}

/**
 * Runs the loopback flow of OAuth for the scope `drive.file`, and returns the
 * `authorized_user` JSON for the stored secret of the Google Drive adapter.
 *
 * `login` starts a server on 127.0.0.1 on a free port, and gives the authorization URL
 * to `options.open`. Google sends the browser back to the server with a code. `login`
 * then exchanges the code for a refresh token. The flow uses PKCE and a random state.
 *
 * If `options.paste` is given, `login` starts no server. The redirect URI stays on
 * 127.0.0.1, and `options.paste` gives the redirect address from the browser.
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

  const redirect = options.paste !== undefined ? manual(options.paste, state) : await loopback(state);
  let fail!: (error: Error) => void;
  const timeout = new Promise<never>((_, reject) => {
    fail = reject;
  });
  // The wait can end while `open` still runs. The `await` of the code below reads the failure.
  timeout.catch(() => undefined);
  const timer = setTimeout(() => fail(new Error('The login waited too long for the consent in the browser.')), options.timeoutMs ?? 5 * 60_000);

  try {
    const url = new URL(AUTH_URL);
    url.search = new URLSearchParams({
      client_id: client.id,
      redirect_uri: redirect.uri,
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
    const grant = await Promise.race([redirect.code(), timeout]);

    const response = await (options.fetch ?? fetch)(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: grant,
        client_id: client.id,
        client_secret: client.secret,
        redirect_uri: redirect.uri,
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
    redirect.close();
  }
}

/** The error of a redirect with `error`. Google sends a short code, such as `access_denied`. It holds no secret. */
const refused = (error: string): Error => new Error(`Google did not give the access: ${error.slice(0, 100)}.`);

/** Starts a server on 127.0.0.1 on a free port. The browser of the person sends the code to it. */
async function loopback(state: string): Promise<Redirect> {
  let answer!: (code: string) => void;
  let fail!: (error: Error) => void;
  const code = new Promise<string>((resolve, reject) => {
    answer = resolve;
    fail = reject;
  });
  // The code can fail while `open` still runs. The `await` in `login` reads the failure.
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
      return fail(refused(error));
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
  return {
    uri: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    code: () => code,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

/**
 * Reads the code from a redirect address that the person pastes. No server listens on
 * the redirect URI, so the browser shows an error page with the address of the redirect.
 * A "Desktop app" client allows only a loopback redirect URI, so the URI stays on
 * 127.0.0.1. The port is random in the range of the dynamic ports.
 */
function manual(paste: (signal: AbortSignal) => Promise<string>, state: string): Redirect {
  const stop = new AbortController();
  const uri = `http://127.0.0.1:${randomInt(49152, 65536)}`;
  const code = async (): Promise<string> => {
    const text = (await paste(stop.signal)).trim();
    let params: URLSearchParams;
    try {
      params = new URL(text).searchParams;
    } catch {
      // The message quotes no part of the text, because the text can hold the code.
      throw new Error('The pasted text is not an address. Copy the full address from the address bar of the browser.');
    }
    if (params.get('state') !== state) throw new Error('The state of the pasted address is not correct. Paste the address of this login.');
    const error = params.get('error');
    if (error !== null) throw refused(error);
    const value = params.get('code');
    if (value === null || value === '') throw new Error('The pasted address has no code.');
    return value;
  };
  return { uri, code, close: () => stop.abort() };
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
  /** The standard input. `login --manual` reads the redirect address from it. */
  in?: NodeJS.ReadableStream;
}

const USAGE = 'Usage: zelkova-gdrive login --client <client-secret.json> [--manual]\n';

/** Reads the arguments of `login`. Returns `undefined` for wrong arguments. */
function readArgs(args: readonly string[]): { file: string; manual: boolean } | undefined {
  const [command, ...rest] = args;
  if (command !== 'login') return undefined;
  let file: string | undefined;
  let manual = false;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === '--manual' && !manual) manual = true;
    else if (arg === '--client' && file === undefined && rest[index + 1] !== undefined) file = rest[(index += 1)];
    else return undefined;
  }
  return file === undefined ? undefined : { file, manual };
}

/**
 * Reads one line from a stream.
 * @throws {Error} if the stream ends before a line.
 */
async function readLine(input: NodeJS.ReadableStream, signal: AbortSignal): Promise<string> {
  const lines = createInterface({ input, terminal: false });
  // The close ends the loop below, so the stream does not hold the process open.
  signal.addEventListener('abort', () => lines.close(), { once: true });
  try {
    for await (const line of lines) return line;
  } finally {
    lines.close();
  }
  throw new Error('The command read no address from the standard input.');
}

/**
 * The command `zelkova-gdrive`. The subcommand `login` writes the `authorized_user` JSON
 * to `out`, and writes the authorization URL, the notes and each error to `err`. With
 * `--manual`, it reads the redirect address from `in`.
 * @returns the exit code.
 */
export async function main(args: readonly string[], streams: MainStreams, options: Partial<Pick<LoginOptions, 'fetch' | 'open' | 'timeoutMs'>> = {}): Promise<number> {
  const parsed = readArgs(args);
  if (parsed === undefined) {
    streams.err(USAGE);
    return 2;
  }
  const { file, manual } = parsed;
  try {
    const clientSecret = await readFile(file, 'utf8').catch(() => {
      throw new Error(`The command cannot read the file ${file}.`);
    });
    const open =
      options.open ??
      ((url: string): void => {
        const port = new URL(new URL(url).searchParams.get('redirect_uri') ?? '').port;
        streams.err(`Open this URL in a browser. Sign in, and allow the access to Google Drive:\n\n${url}\n\n`);
        streams.err(
          manual
            ? `Then Google sends the browser to http://127.0.0.1:${port}. No server listens there, so the browser shows an error page. ` +
                'This is correct. Copy the full address from the address bar of the browser.\n\n'
            : `The command waits on http://127.0.0.1:${port} of this computer. If the browser runs on a different computer, ` +
                `stop the command and run it again with --manual. Or forward the port with an SSH tunnel: ssh -L ${port}:127.0.0.1:${port} <this-computer>\n\n`,
        );
      });
    let paste: ((signal: AbortSignal) => Promise<string>) | undefined;
    if (manual) {
      const input = streams.in;
      if (input === undefined) throw new Error('The command has no standard input for --manual.');
      paste = async (signal) => {
        streams.err('Paste the address here, and press Enter: ');
        return readLine(input, signal);
      };
    }
    const json = await login({
      clientSecret,
      open,
      ...(paste !== undefined ? { paste } : {}),
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    streams.out(`${json}\n`);
    streams.err('Store this JSON as the secret of the connection. Do not keep a copy of it in a file.\n');
    return 0;
  } catch (error) {
    streams.err(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
