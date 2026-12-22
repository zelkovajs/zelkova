import { lstat, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import type { Interface } from 'node:readline';

import { filterStorageState, sealSessionFile, sessionFilePublicKey } from '@zelkovajs/adapter-kit/contracts';
import { chromium } from 'playwright-core';
import type { StorageState } from '@zelkovajs/adapter-kit/contracts';
import type { Browser, BrowserContext, LaunchOptions } from 'playwright-core';

import { INSTALL_CHROMIUM } from './install-chromium.js';

// The command `zelkova-browser login`. The person logs in on their own computer, and the command
// sends the session to the instance with a one-time upload code. With `--session-file`, the
// command sends no request: it encrypts the session to a one-time key of the instance and
// writes it to a file (#887). The command keeps no plain copy of the session in a file. No
// error and no output line holds a cookie, a storage value or the code.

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
  /**
   * Opens the browser of the login with the options of the flags. The default is
   * `chromium.launch` of playwright-core. A test gives a headless browser.
   */
  launch?: (options: LaunchOptions) => Promise<Browser>;
  fetch?: typeof fetch;
}

export const LOGIN_USAGE =
  'Usage: zelkova-browser login <connection> --url <instance URL> [--identity-proxy]\n' +
  '         [--channel <channel> | --executable-path <path>] [--browser-arg <argument>]... [--no-device-bound-sessions]\n' +
  '         [--cdp-url <address of a browser on this computer>]\n' +
  '       zelkova-browser login <connection> --url <instance URL> --session-file <path> --public-key <key>\n' +
  '         --login-url <URL> --origin <origin>... [the browser flags above]\n';

/** The text after an error of a used code. */
const NEW_CODE = 'Create a new upload code on the Connections page, and run the command again.';

/** The header of the upload code. */
const CODE_HEADER = 'Zelkova-Upload-Code';

/** The flag for an instance behind an identity proxy. */
const PROXY_FLAG = '--identity-proxy';

/** The flag that turns off device-bound session credentials (DBSC) in the login browser (#805). */
const DBSC_FLAG = '--no-device-bound-sessions';

/** The flag that adds one launch argument to the login browser. The person can give it more than once. */
const ARG_FLAG = '--browser-arg';

/** The flag that connects to a browser that the person started, in place of a launch (#896). */
const CDP_FLAG = '--cdp-url';

/** The flags that choose the launch. The command starts no browser with `--cdp-url`, so it refuses each one with it. */
const LAUNCH_FLAGS = ['--channel', '--executable-path', ARG_FLAG, DBSC_FLAG];

/** The flags of the session file mode (#887). The console gives each one in its command line. */
const FILE_FLAGS = ['--session-file', '--public-key', '--login-url', '--origin'];

/** The flags that take a value. Each flag except `--browser-arg` and `--origin` can occur once. */
const VALUE_FLAGS = ['--url', '--channel', '--executable-path', ARG_FLAG, CDP_FLAG, ...FILE_FLAGS];
const REPEATED_FLAGS = [ARG_FLAG, '--origin'];

/**
 * The Chrome features of DBSC. A bound session needs a key that stays on the login
 * computer, so the session copy on the worker expires (#805). Each name is in the
 * Chromium source:
 * - `EnableBoundSessionCredentials`: the bound sessions of a Google sign-in, in
 *   `components/signin/public/base/signin_switches.cc`.
 * - `DeviceBoundSessions`: the bound sessions of a website, in `net/base/features.cc`.
 *
 * Chrome 159 uses these names. A later version can change them.
 */
export const DEVICE_BOUND_SESSION_FEATURES = ['EnableBoundSessionCredentials', 'DeviceBoundSessions'] as const;

/**
 * The features that playwright-core 1.65 turns off with its own `--disable-features`
 * switch. Chromium uses only the last switch of each name, so a merged switch holds
 * this list too. `worker/chrome-wrapper.sh` has the same problem. A test compares this
 * list and the next one with the switches of playwright-core.
 */
const PLAYWRIGHT_DISABLED_FEATURES = [
  'AvoidUnnecessaryBeforeUnloadCheckSync',
  'DestroyProfileOnBrowserClose',
  'HttpsUpgrades',
  'HttpsFirstBalancedModeAutoEnable',
  'LensOverlay',
  'MediaRouter',
  'PaintHolding',
  'ThirdPartyStoragePartitioning',
  'AvoidCorsURLLoaderRestartOnRedirect',
  'TcpPortRandomizationWin',
  'OptimizationHints',
  'NetworkTimeServiceQuerying',
  'AimEnabled',
  'PreconnectToSearch',
  'msForceBrowserSignIn',
  'msEdgeUpdateLaunchServicesPreferredVersion',
];

/** The features that playwright-core 1.65 turns on with its own `--enable-features` switch. */
const PLAYWRIGHT_ENABLED_FEATURES = ['CDPScreenshotNewSurface', 'SkipListAccountsWithoutGaiaCookies'];

/**
 * A launch argument with this text can turn off a part of the Chromium sandbox, for
 * example `--no-sandbox` or `--disable-setuid-sandbox`. `--single-process` runs each page
 * in the browser process, which has no renderer sandbox. The login browser can open any
 * page, so the command refuses such an argument (#830).
 */
const SANDBOX_ARG = /sandbox|single-process/i;

/**
 * The texts of a launch failure of the Chromium sandbox. playwright-core 1.65 writes
 * the first one, and Chromium writes the second one on Linux, for example on Ubuntu
 * 23.10 and later without an AppArmor profile for the browser.
 */
const SANDBOX_FAILURES = ['Chromium sandboxing failed', 'No usable sandbox'];

const DISABLE_FEATURES = '--disable-features=';
const ENABLE_FEATURES = '--enable-features=';

/**
 * Puts the features of each `switchName` argument, the features of playwright-core and
 * `added` into one switch at the end. Without an argument of the person and without
 * `added`, the arguments do not change.
 */
function mergeFeatures(args: string[], switchName: string, playwright: readonly string[], added: readonly string[]): string[] {
  const own = args.filter((arg) => arg.startsWith(switchName));
  if (own.length === 0 && added.length === 0) return args;
  const features = new Set([...playwright, ...added, ...own.flatMap((arg) => arg.slice(switchName.length).split(','))]);
  features.delete('');
  return [...args.filter((arg) => !arg.startsWith(switchName)), switchName + [...features].join(',')];
}

/** An error with a message that the command prints as it is. */
class LoginError extends Error {}

/** The arguments of `zelkova-browser login`. */
export interface LoginArgs {
  connection: string;
  url: string;
  proxy: boolean;
  channel?: string;
  executablePath?: string;
  browserArgs: string[];
  deviceBoundSessions: boolean;
  /** The address of the debugging port of a browser that the person started (#896). */
  cdpUrl?: string;
  /** The session file mode: the path of the new file and the values of the console. */
  file?: { path: string; publicKey: string; loginUrl: string; origins: string[] };
}

function readArgs(args: readonly string[]): LoginArgs | undefined {
  const [command, connection, ...rest] = args;
  if (command !== 'login' || connection === undefined || connection.startsWith('-')) return undefined;
  const flags = new Map<string, string[]>();
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index]!;
    const value = rest[index + 1];
    let values = flags.get(flag);
    if (values === undefined) flags.set(flag, (values = []));
    if (flag === PROXY_FLAG || flag === DBSC_FLAG) values.push('');
    // Only a launch argument can start with "-", for example `--lang=de`.
    else if (VALUE_FLAGS.includes(flag) && value !== undefined && (flag === ARG_FLAG || !value.startsWith('-'))) {
      values.push(value);
      index += 1;
    } else return undefined;
    if (values.length > 1 && !REPEATED_FLAGS.includes(flag)) return undefined;
  }
  const url = flags.get('--url')?.[0];
  const channel = flags.get('--channel')?.[0];
  const executablePath = flags.get('--executable-path')?.[0];
  // playwright-core uses one of the two, so the command refuses the pair.
  if (url === undefined || (channel !== undefined && executablePath !== undefined)) return undefined;
  const cdpUrl = flags.get(CDP_FLAG)?.[0];
  if (cdpUrl !== undefined && LAUNCH_FLAGS.some((flag) => flags.has(flag))) return undefined;
  // The file mode needs each of its flags. It sends no request, so it has no identity proxy.
  const given = FILE_FLAGS.filter((flag) => flags.has(flag));
  if (given.length > 0 && (given.length < FILE_FLAGS.length || flags.has(PROXY_FLAG))) return undefined;
  const file =
    given.length > 0
      ? { path: flags.get('--session-file')![0]!, publicKey: flags.get('--public-key')![0]!, loginUrl: flags.get('--login-url')![0]!, origins: flags.get('--origin')! }
      : undefined;
  return {
    connection,
    url,
    proxy: flags.has(PROXY_FLAG),
    ...(channel !== undefined ? { channel } : {}),
    ...(executablePath !== undefined ? { executablePath } : {}),
    browserArgs: flags.get(ARG_FLAG) ?? [],
    deviceBoundSessions: !flags.has(DBSC_FLAG),
    ...(cdpUrl !== undefined ? { cdpUrl } : {}),
    ...(file !== undefined ? { file } : {}),
  };
}

/**
 * The launch options of the login browser. Only the flags of the person set them. A
 * value from the instance never chooses the browser or an argument of it, because the
 * instance is a different computer (#805). Each browser starts with the Chromium
 * sandbox, also with `--channel` and `--executable-path` (#830). Without
 * `chromiumSandbox`, playwright-core adds `--no-sandbox`. The command adds no argument
 * of its own, except the merged `--disable-features` and `--enable-features` switches. Each merged
 * switch holds the features of playwright-core and of each argument of the person. The
 * `--disable-features` switch also holds the features of `--no-device-bound-sessions`.
 */
export function launchOptions(args: LoginArgs): LaunchOptions {
  const disabled = mergeFeatures(args.browserArgs, DISABLE_FEATURES, PLAYWRIGHT_DISABLED_FEATURES, args.deviceBoundSessions ? [] : DEVICE_BOUND_SESSION_FEATURES);
  const browserArgs = mergeFeatures(disabled, ENABLE_FEATURES, PLAYWRIGHT_ENABLED_FEATURES, []);
  return {
    headless: false,
    chromiumSandbox: true,
    ...(args.channel !== undefined ? { channel: args.channel } : {}),
    ...(args.executablePath !== undefined ? { executablePath: args.executablePath } : {}),
    ...(browserArgs.length > 0 ? { args: browserArgs } : {}),
  };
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

/**
 * The debugging address of a browser on this computer (#896). The port gives full control
 * of the browser, so the command connects to no other computer.
 */
function debuggingUrl(value: string): string {
  let url: URL | null = null;
  try {
    url = new URL(value);
  } catch {
    // The check below refuses it.
  }
  if (url === null || !['http:', 'ws:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new LoginError('The --cdp-url must be an http or ws address on localhost, 127.0.0.1 or [::1].');
  }
  return url.href;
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

/** The text of an http or https origin, or null. */
function originText(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * The session file mode (#887). The command checks the values of the console and the
 * path first, so the person does not log in for nothing. It sends no request. It writes
 * the encrypted file with the mode 0600, and it refuses a path that exists.
 */
async function writeSessionFile(
  file: NonNullable<LoginArgs['file']>,
  name: string,
  base: URL,
  signIn: (origins: readonly string[]) => Promise<StorageState>,
  streams: LoginStreams,
): Promise<number> {
  try {
    sessionFilePublicKey(file.publicKey);
  } catch {
    throw new LoginError('The public key is not valid. Copy the command line from the Connections page again.');
  }
  const origins = file.origins.map(originText);
  if (origins.some((origin) => origin === null)) throw new LoginError('Each --origin must be an http or https origin.');
  if (!origins.includes(originText(file.loginUrl))) throw new LoginError('The --login-url must be on one of the origins.');
  const exists = new LoginError(`The file ${file.path} exists. Give a path of a new file.`);
  if (await lstat(file.path).then(() => true, () => false)) throw exists;
  const state = await signIn(origins as string[]);
  const sealed = sealSessionFile(state, file.publicKey, name);
  await writeFile(file.path, `${JSON.stringify(sealed)}\n`, { mode: 0o600, flag: 'wx' }).catch((error: unknown) => {
    throw (error as NodeJS.ErrnoException).code === 'EEXIST' ? exists : new LoginError(`The command cannot write the file ${file.path}.`);
  });
  streams.out(
    `The command wrote the encrypted session of ${name} to ${file.path}. Upload the file on the page of ${name} in the console at ${base.href}. ` +
      'The key of the file works for one upload, until the time that the console showed. Delete the file after the upload.\n',
  );
  return 0;
}

/**
 * The command `zelkova-browser`. The subcommand `login` asks for the upload code, opens
 * Chromium at the `loginUrl` of the connection, and waits for Enter. It then sends the
 * session of the allowed origins, and prints the new status. With `--identity-proxy`, it
 * first opens the instance URL in a separate context of the same Chromium. The person
 * signs in to the proxy there, and each request to the instance carries the cookies of
 * that context for the instance URL. With `--session-file`, it asks for no code and sends
 * no request: it writes the encrypted session to the file (#887). With `--cdp-url`, it
 * connects to a browser that the person started, and it starts no browser (#896).
 * @returns the exit code: 0 for a saved session or a written file, 1 for an error, 2 for a usage error.
 */
export async function main(args: readonly string[], streams: LoginStreams, options: LoginOptions = {}): Promise<number> {
  const parsed = readArgs(args);
  if (parsed === undefined) {
    streams.err(LOGIN_USAGE);
    return 2;
  }
  const { connection: name } = parsed;
  const unsafe = parsed.browserArgs.find((arg) => SANDBOX_ARG.test(arg));
  if (unsafe !== undefined) {
    streams.err(`The command does not start the browser with the argument ${unsafe}, because the browser must use the Chromium sandbox.\n`);
    return 2;
  }
  const request = options.fetch ?? fetch;
  const launch = options.launch ?? ((launchWith: LaunchOptions) => chromium.launch(launchWith));
  const input = terminal(streams.in);
  // `start` sets it in a closure, so the type stays wide.
  let browser = null as Browser | null;
  try {
    const base = instanceUrl(parsed.url);
    const chosen = parsed.channel !== undefined || parsed.executablePath !== undefined;
    const cdpUrl = parsed.cdpUrl === undefined ? undefined : debuggingUrl(parsed.cdpUrl);
    // With `--cdp-url`, the command opens its own context in the browser of the person. It
    // does not read or change the default context of that browser. `close` in `finally`
    // then removes only that context and disconnects, and the browser stays open.
    const connect = (url: string): Promise<Browser> =>
      chromium.connectOverCDP(url).catch(() => {
        throw new LoginError(
          `The command cannot connect to the browser at ${url}. Start Chrome with --remote-debugging-port and a new, empty --user-data-dir. Then run the command again.`,
        );
      });
    const start = async (): Promise<Browser> =>
      (browser ??= cdpUrl !== undefined ? await connect(cdpUrl) : await launch(launchOptions(parsed)).catch((error: unknown) => {
        // The command does not try again without the sandbox.
        const text = error instanceof Error ? error.message : '';
        if (SANDBOX_FAILURES.some((failure) => text.includes(failure))) {
          throw new LoginError(
            'The browser cannot start with the Chromium sandbox on this computer, and the command does not start it without the sandbox. ' +
              'On Ubuntu 23.10 and later, use --channel chrome with Google Chrome installed, or allow the sandbox for the Chromium of playwright-core. ' +
              'The page of the zelkova-browser command states the steps.',
          );
        }
        throw new LoginError(
          chosen
            ? 'The command cannot start the browser of --channel or --executable-path. Make sure that the browser is on the computer. Then run the command again.'
            : `The command cannot start Chromium. ${INSTALL_CHROMIUM} Then run the command again.`,
        );
      }));

    /** Opens the login page in a new context, and waits for Enter. */
    const openLogin = async (loginUrl: string): Promise<BrowserContext> => {
      const context = await (await start()).newContext();
      const page = await context.newPage();
      await page.goto(loginUrl).catch(() => {
        throw new LoginError(`The browser cannot open ${loginUrl}.`);
      });
      streams.err(`Log in to ${name} in the browser window. Then press Enter here: `);
      await input.line();
      return context;
    };
    /** The state of the allowed origins. An empty state asks for Enter again. */
    const readSession = async (context: BrowserContext, origins: readonly string[]): Promise<StorageState> => {
      for (;;) {
        const state = filterStorageState(
          await context.storageState({ indexedDB: true }).catch(() => {
            throw new LoginError('The browser closed before the command read the session. Run the command again.');
          }),
          origins,
        );
        if (state.cookies.length > 0 || state.origins.length > 0) return state;
        streams.err('The browser holds no session of the site. Log in in the browser window. Then press Enter here: ');
        await input.line();
      }
    };

    if (parsed.file !== undefined) {
      const file = parsed.file;
      return await writeSessionFile(file, name, base, async (origins) => readSession(await openLogin(file.loginUrl), origins), streams);
    }

    const target = new URL(`v1/browser-connections/${encodeURIComponent(name)}`, base);
    streams.err('Paste the upload code from the Connections page, and press Enter: ');
    const code = (await input.hidden()).trim();
    if (streams.in.isTTY === true) streams.err('\n');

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

    const context = await openLogin(connection.loginUrl);
    for (;;) {
      // An Enter before the login sends no empty session, so the code stays valid.
      const state = await readSession(context, connection.origins);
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
