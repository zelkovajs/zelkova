import { createHash, randomBytes, randomInt } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createInterface } from 'node:readline';

import { oauthErrorCode } from './oauth.js';

/** Options of `login`. */
export interface LoginOptions {
  /**
   * The URL of the consent page of the provider. `login` keeps its query, and adds the
   * fields of the flow. For Google, add `access_type=offline&prompt=consent`.
   */
  authorizeUrl: string;
  /** The URL of the token endpoint. Use the same URL as `oauth.tokenUrl` of the adapter. */
  tokenUrl: string;
  /** The scopes that the login asks for. */
  scopes?: readonly string[];
  /** The client ID of the OAuth client. */
  clientId: string;
  /** The client secret of the OAuth client. */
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
  /**
   * The port of the redirect URI `http://127.0.0.1:<port>`. Give it if the provider
   * accepts only a registered redirect URI. Default: a free port.
   */
  port?: number;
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
 * Runs the loopback flow of OAuth, and returns the JSON
 * `{ "clientId", "clientSecret", "refreshToken" }` for the stored secret of an HTTP API
 * adapter with `oauth`.
 *
 * `login` starts a server on 127.0.0.1, and gives the authorization URL to
 * `options.open`. The provider sends the browser back to the server with a code.
 * `login` then exchanges the code for a refresh token at the token endpoint. The flow
 * uses PKCE and a random state.
 *
 * If `options.paste` is given, `login` starts no server. The redirect URI stays on
 * 127.0.0.1, and `options.paste` gives the redirect address from the browser.
 *
 * An error message holds no client secret, no code and no token.
 * @throws {Error} if a URL is not valid, if the person refuses the access, if the wait
 *   ends, or if the provider refuses the code.
 */
export async function login(options: LoginOptions): Promise<string> {
  const authorizeUrl = readUrl(options.authorizeUrl, 'authorize URL');
  const tokenUrl = readUrl(options.tokenUrl, 'token URL');
  if (options.clientId === '' || options.clientSecret === '') throw new Error('The OAuth client has no client ID or no client secret.');
  const port = options.port;
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error('The port must be a whole number from 1 to 65535.');
  const state = randomBytes(16).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');

  const redirect = options.paste !== undefined ? manual(options.paste, state, port) : await loopback(state, port);
  let fail!: (error: Error) => void;
  const timeout = new Promise<never>((_, reject) => {
    fail = reject;
  });
  // The wait can end while `open` still runs. The `await` of the code below reads the failure.
  timeout.catch(() => undefined);
  const timer = setTimeout(() => fail(new Error('The login waited too long for the consent in the browser.')), options.timeoutMs ?? 5 * 60_000);

  try {
    const url = new URL(authorizeUrl);
    const fields: Record<string, string> = {
      client_id: options.clientId,
      redirect_uri: redirect.uri,
      response_type: 'code',
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    };
    const scopes = options.scopes ?? [];
    if (scopes.length > 0) fields['scope'] = scopes.join(' ');
    for (const [key, value] of Object.entries(fields)) url.searchParams.set(key, value);
    // The wait also covers `open`, so an `open` that does not end cannot stop the login.
    await Promise.race([options.open(url.toString()), timeout]);
    const grant = await Promise.race([redirect.code(), timeout]);

    let response: Response;
    try {
      response = await fetch(tokenUrl, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: grant,
          client_id: options.clientId,
          client_secret: options.clientSecret,
          redirect_uri: redirect.uri,
          code_verifier: verifier,
        }).toString(),
        redirect: 'manual',
      });
    } catch {
      throw new Error(`The login cannot reach the token endpoint ${tokenUrl.origin}.`);
    }
    const body = (await response.json().catch(() => ({}))) as { error?: unknown; refresh_token?: unknown } | null;
    if (!response.ok) {
      const code = oauthErrorCode(body?.error);
      throw new Error(`The provider refused the code: ${code ?? `status ${response.status}`}.`);
    }
    const refreshToken = body?.refresh_token;
    if (typeof refreshToken !== 'string' || refreshToken === '') {
      throw new Error('The provider sent no refresh token. Check that the authorize URL asks for offline access, and run the login again.');
    }
    return JSON.stringify({ clientId: options.clientId, clientSecret: options.clientSecret, refreshToken }, null, 2);
  } finally {
    clearTimeout(timer);
    redirect.close();
  }
}

/**
 * Reads an https or http URL with no user, no password and no fragment.
 * @throws {Error} if the URL is not one.
 */
function readUrl(value: string, name: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`The ${name} is not a URL.`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(`The ${name} must use https or http.`);
  if (url.username !== '' || url.password !== '' || url.hash !== '') throw new Error(`The ${name} must not hold a user, a password or a fragment.`);
  return url;
}

/** The error of a redirect with `error`. The provider sends a short code, such as `access_denied`. It holds no secret. */
const refused = (error: string): Error => new Error(`The provider did not give the access: ${error.slice(0, 100)}.`);

/** Starts a server on 127.0.0.1. The browser of the person sends the code to it. */
async function loopback(state: string, port = 0): Promise<Redirect> {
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
    reply(200, 'Zelkova has the access to the API. Close this tab.');
    answer(value);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', () => reject(new Error(`The login cannot listen on 127.0.0.1:${port}.`)));
    server.listen(port, '127.0.0.1', () => resolve());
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
 * Without a port, the port is random in the range of the dynamic ports.
 */
function manual(paste: (signal: AbortSignal) => Promise<string>, state: string, port?: number): Redirect {
  const stop = new AbortController();
  const uri = `http://127.0.0.1:${port ?? randomInt(49152, 65536)}`;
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
 * Reads the JSON file of the OAuth client: `{ "clientId", "clientSecret" }`, or the
 * client secret file of a Google OAuth client of the type "Desktop app".
 * @throws {Error} if the JSON is not one of them. The message quotes no part of it.
 */
export function readClient(text: string): { clientId: string; clientSecret: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('The client file is not JSON.');
  }
  const value = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as Record<string, unknown>;
  const installed = value['installed'];
  const pair =
    typeof installed === 'object' && installed !== null
      ? { id: (installed as Record<string, unknown>)['client_id'], secret: (installed as Record<string, unknown>)['client_secret'] }
      : { id: value['clientId'], secret: value['clientSecret'] };
  if (typeof pair.id !== 'string' || pair.id === '' || typeof pair.secret !== 'string' || pair.secret === '') {
    throw new Error('The client file needs JSON { "clientId", "clientSecret" }, or the client secret file of a Google "Desktop app" client.');
  }
  return { clientId: pair.id, clientSecret: pair.secret };
}

/** The streams of `main`. */
export interface MainStreams {
  out: (text: string) => void;
  err: (text: string) => void;
  /** The standard input. `login --manual` reads the redirect address from it. */
  in?: NodeJS.ReadableStream;
}

const USAGE =
  'Usage: zelkova-http login --client <client.json> --authorize-url <url> --token-url <url> [--scope <scope>]... [--port <port>] [--manual]\n';

/** The arguments of `login`. */
interface LoginArgs {
  file: string;
  authorizeUrl: string;
  tokenUrl: string;
  scopes: string[];
  port: number | undefined;
  manual: boolean;
}

/** Reads the arguments of `login`. Returns `undefined` for wrong arguments. */
function readArgs(args: readonly string[]): LoginArgs | undefined {
  const [command, ...rest] = args;
  if (command !== 'login') return undefined;
  const single: Record<string, string | undefined> = {};
  const scopes: string[] = [];
  let manual = false;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    const next = rest[index + 1];
    if (arg === '--manual' && !manual) manual = true;
    else if (arg === '--scope' && next !== undefined) {
      scopes.push(next);
      index += 1;
    } else if (['--client', '--authorize-url', '--token-url', '--port'].includes(arg) && single[arg] === undefined && next !== undefined) {
      single[arg] = next;
      index += 1;
    } else return undefined;
  }
  const file = single['--client'];
  const authorizeUrl = single['--authorize-url'];
  const tokenUrl = single['--token-url'];
  if (file === undefined || authorizeUrl === undefined || tokenUrl === undefined) return undefined;
  const portText = single['--port'];
  let port: number | undefined;
  if (portText !== undefined) {
    if (!/^\d{1,5}$/.test(portText)) return undefined;
    port = Number(portText);
  }
  return { file, authorizeUrl, tokenUrl, scopes, port, manual };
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
 * The command `zelkova-http`. The subcommand `login` writes the secret JSON to `out`,
 * and writes the authorization URL, the notes and each error to `err`. With
 * `--manual`, it reads the redirect address from `in`.
 * @returns the exit code.
 */
export async function main(args: readonly string[], streams: MainStreams, options: Partial<Pick<LoginOptions, 'open' | 'timeoutMs'>> = {}): Promise<number> {
  const parsed = readArgs(args);
  if (parsed === undefined) {
    streams.err(USAGE);
    return 2;
  }
  const { file, manual } = parsed;
  try {
    const text = await readFile(file, 'utf8').catch(() => {
      throw new Error(`The command cannot read the file ${file}.`);
    });
    const client = readClient(text);
    const open =
      options.open ??
      ((url: string): void => {
        const port = new URL(new URL(url).searchParams.get('redirect_uri') ?? '').port;
        streams.err(`Open this URL in a browser. Sign in, and allow the access:\n\n${url}\n\n`);
        streams.err(
          manual
            ? `Then the provider sends the browser to http://127.0.0.1:${port}. No server listens there, so the browser shows an error page. ` +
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
      authorizeUrl: parsed.authorizeUrl,
      tokenUrl: parsed.tokenUrl,
      scopes: parsed.scopes,
      ...client,
      open,
      ...(paste !== undefined ? { paste } : {}),
      ...(parsed.port !== undefined ? { port: parsed.port } : {}),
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
