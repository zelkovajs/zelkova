import { createInterface } from 'node:readline';
import type { Interface } from 'node:readline';

import { filterStorageState } from '@zelkovajs/adapter-kit/contracts';
import { chromium } from 'playwright-core';
import type { Browser, BrowserContext } from 'playwright-core';

import { INSTALL_CHROMIUM } from './install-chromium.js';

// The command `zelkova-browser login` of SPECS.md, section "Browser connections",
// part 4, "The CLI login". The person logs in on their own computer, and the command
// sends the session to the instance with a one-time upload code. The command keeps no
// copy of the session in a file. No error and no output line holds a cookie, a storage
// value or the code.

/** The standard streams of the command. */
export interface LoginStreams {
  /** The standard output: the new status. */
  out: (text: string) => void;
  /** The standard error: the prompts and the errors. */
  err: (text: string) => void;
  /** The standard input: the upload code and each press of Enter. */
  in: NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?: (mode: boolean) => unknown };
}

export interface LoginOptions {
  /** Opens the browser of the login. The default is a headed Chromium of playwright-core. A test gives a headless one. */
  launch?: () => Promise<Browser>;
  fetch?: typeof fetch;
}

export const LOGIN_USAGE = 'Usage: zelkova-browser login <connection> --url <instance URL> [--identity-proxy]\n';

/** The text after an error of a used code. */
const NEW_CODE = 'Create a new upload code on the Connections page, and run the command again.';

/** The header of the upload code. */
const CODE_HEADER = 'Zelkova-Upload-Code';

/** The flag for an instance behind an identity proxy. */
const PROXY_FLAG = '--identity-proxy';

/** An error with a message that the command prints as it is. */
class LoginError extends Error {}

function readArgs(args: readonly string[]): { connection: string; url: string; proxy: boolean } | undefined {
  const [command, connection, ...rest] = args;
  if (command !== 'login' || connection === undefined || connection.startsWith('-')) return undefined;
  const proxy = rest.includes(PROXY_FLAG);
  const options = rest.filter((arg) => arg !== PROXY_FLAG);
  if (rest.length - options.length > 1) return undefined;
  if (options.length !== 2 || options[0] !== '--url' || options[1] === undefined) return undefined;
  return { connection, url: options[1], proxy };
}

/**
 * The base URL of the instance, with a `/` at the end. Plain `http` is only for this
 * computer, because the code and the session go over the connection.
 */
function instanceUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new LoginError(`The instance URL "${value}" is not a URL.`);
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new LoginError('The instance URL must use https. Plain http is only for localhost.');
  }
  url.search = '';
  url.hash = '';
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url;
}

/** Reads the lines of the input. The upload code comes with hidden input on a terminal. */
function terminal(input: LoginStreams['in']) {
  let lines: Interface | null = null;
  let iterator: AsyncIterator<string> | null = null;
  const line = async (): Promise<string> => {
    lines ??= createInterface({ input, terminal: false });
    iterator ??= lines[Symbol.asyncIterator]();
    const next = await iterator.next();
    if (next.done === true) throw new LoginError('The standard input ended.');
    return next.value;
  };
  return {
    line,
    /** One line that the terminal does not show, so the shell history does not keep it. */
    hidden(): Promise<string> {
      if (input.isTTY !== true || typeof input.setRawMode !== 'function' || lines !== null) return line();
      const setRawMode = input.setRawMode.bind(input);
      return new Promise((resolve, reject) => {
        let text = '';
        const end = (): void => {
          input.off('data', onData);
          setRawMode(false);
          input.pause();
        };
        const onData = (chunk: Buffer | string): void => {
          for (const char of chunk.toString()) {
            if (char === '\r' || char === '\n') {
              end();
              resolve(text);
              return;
            }
            if (char === '\u0003' || char === '\u0004') {
              end();
              reject(new LoginError('The command stopped.'));
              return;
            }
            if (char === '\u007f' || char === '\b') text = text.slice(0, -1);
            else text += char;
          }
        };
        setRawMode(true);
        input.on('data', onData);
        input.resume();
      });
    },
    close: () => lines?.close(),
  };
}

interface Connection {
  name: string;
  status: string;
  loginUrl: string;
  origins: string[];
  inUse: boolean;
}

/**
 * The message of an API error reply. The API puts no cookie and no code in a message.
 * With `used`, the server used the code, so the message asks for a new one.
 */
async function apiError(response: Response, used = false, proxy = false): Promise<string> {
  const body = (await response.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
  // A reply with no API error comes from a server in front of the instance. A redirect, 401
  // or 403 is a refusal of an identity proxy, so the instance did not use the code.
  if (body?.error === undefined) {
    const status = `The instance answered with the status ${response.status}.`;
    const refused = response.status === 401 || response.status === 403 || (response.status >= 300 && response.status < 400);
    if (!refused) return used ? `${status} ${NEW_CODE}` : status;
    return proxy
      ? `${status} The identity proxy refused the request. Sign in to the proxy in the browser window before you press Enter, and run the command again.`
      : `${status} If an identity proxy protects the instance, run the command with ${PROXY_FLAG}, and sign in to the proxy.`;
  }
  // The API takes only the upload code, so its 401 means that the code is not valid. The
  // message of the server also asks for a new code, so the command uses its own text.
  if (response.status === 401) return `The upload code is not valid. ${NEW_CODE}`;
  const message = body.error.message ?? `The instance answered with the status ${response.status}.`;
  return used ? `${message} ${NEW_CODE}` : message;
}

/**
 * The command `zelkova-browser`. The subcommand `login` asks for the upload code, opens
 * Chromium at the `loginUrl` of the connection, and waits for Enter. It then sends the
 * session of the allowed origins, and prints the new status. With `--identity-proxy`, it
 * first opens the instance URL in a separate context of the same Chromium. The person
 * signs in to the proxy there, and each request to the instance carries the cookies of
 * that context for the instance URL.
 * @returns the exit code: 0 for a saved session, 1 for an error, 2 for a usage error.
 */
export async function main(args: readonly string[], streams: LoginStreams, options: LoginOptions = {}): Promise<number> {
  const parsed = readArgs(args);
  if (parsed === undefined) {
    streams.err(LOGIN_USAGE);
    return 2;
  }
  const { connection: name } = parsed;
  const request = options.fetch ?? fetch;
  const launch = options.launch ?? (() => chromium.launch({ headless: false }));
  const input = terminal(streams.in);
  // `start` sets it in a closure, so the type stays wide.
  let browser = null as Browser | null;
  try {
    const base = instanceUrl(parsed.url);
    const target = new URL(`v1/browser-connections/${encodeURIComponent(name)}`, base);
    streams.err('Paste the upload code from the Connections page, and press Enter: ');
    const code = (await input.hidden()).trim();
    if (streams.in.isTTY === true) streams.err('\n');
    const start = async (): Promise<Browser> =>
      (browser ??= await launch().catch(() => {
        throw new LoginError(`The command cannot start Chromium. ${INSTALL_CHROMIUM} Then run the command again.`);
      }));

    // The proxy sign-in has its own context, so the session of the site never holds the
    // proxy cookies, and the proxy never gets the cookies of the site.
    let proxy: BrowserContext | null = null;
    if (parsed.proxy) {
      proxy = await (await start()).newContext();
      const page = await proxy.newPage();
      await page.goto(base.href).catch(() => {
        throw new LoginError(`The browser cannot open ${base.href}.`);
      });
      streams.err('Sign in to the identity proxy in the browser window. Then press Enter here: ');
      await input.line();
      await page.close();
    }

    const call = async (method: 'GET' | 'PUT', url: URL, body?: unknown): Promise<Response> => {
      // Only the cookies that the browser itself sends to this URL of the instance.
      const cookies = proxy === null ? [] : await proxy.cookies(url.href);
      return request(url, {
        method,
        headers: {
          [CODE_HEADER]: code,
          ...(cookies.length > 0 ? { cookie: cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ') } : {}),
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        // A redirect can lead to a different origin, and the code and the cookies go only to the instance.
        redirect: 'manual',
      }).catch(() => {
        throw new LoginError(`The command cannot reach the instance at ${base.origin}.`);
      });
    };

    const read = await call('GET', target);
    if (!read.ok) throw new LoginError(await apiError(read, false, parsed.proxy));
    const connection = (await read.json()) as Connection;
    // The server refuses such an upload, so the person does not log in for nothing.
    if (connection.inUse === false) throw new LoginError(`The code of the application no longer declares the connection ${name}.`);

    const context = await (await start()).newContext();
    const page = await context.newPage();
    await page.goto(connection.loginUrl).catch(() => {
      throw new LoginError(`The browser cannot open ${connection.loginUrl}.`);
    });
    streams.err(`Log in to ${name} in the browser window. Then press Enter here: `);
    await input.line();

    for (;;) {
      const state = filterStorageState(
        await context.storageState({ indexedDB: true }).catch(() => {
          throw new LoginError('The browser closed before the command read the session. Run the command again.');
        }),
        connection.origins,
      );
      // An Enter before the login sends no empty session, so the code stays valid.
      if (state.cookies.length === 0 && state.origins.length === 0) {
        streams.err('The browser holds no session of the site. Log in in the browser window. Then press Enter here: ');
        await input.line();
        continue;
      }
      const sent = await call('PUT', new URL(`${target.pathname}/session`, base), state);
      // 503: no free browser context or no browser worker. The code stays valid.
      if (sent.status === 503) {
        streams.err(`${await apiError(sent, false, parsed.proxy)}\nPress Enter to send the session again: `);
        await input.line();
        continue;
      }
      // Each other answer of the PUT comes after the server used the code.
      if (!sent.ok) throw new LoginError(await apiError(sent, true, parsed.proxy));
      const saved = (await sent.json()) as Connection;
      streams.out(`The status of ${name} is ${saved.status}.\n`);
      return 0;
    }
  } catch (error) {
    // Only the messages of the command itself. The error of a library can quote a value.
    const message = error instanceof LoginError ? error.message : `The login failed with an unexpected ${error instanceof Error ? error.name : 'error'}.`;
    streams.err(`${message}\n`);
    return 1;
  } finally {
    await browser?.close().catch(() => {});
    input.close();
  }
}
