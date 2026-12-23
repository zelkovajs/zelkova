import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { lstat, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join, win32 } from 'node:path';
import { createInterface } from 'node:readline';
import type { Interface } from 'node:readline';

import { filterStorageState, readSessionTicket, sealSessionFile } from '@zelkovajs/adapter-kit/contracts';
import { chromium } from 'playwright-core';
import type { SessionTicket, StorageState } from '@zelkovajs/adapter-kit/contracts';
import type { Browser, BrowserContext } from 'playwright-core';

// The command `zelkova-browser login`. The person logs in on their own computer. The command
// sends no request: it encrypts the session to a one-time key of the instance and writes it
// to a file (#887). The person uploads the file in the console. The command keeps no plain
// copy of the session in a file after its end. No error and no output line holds a cookie or a storage value.

/** The standard streams of the command. */
export interface LoginStreams {
  /** The standard output: the path of the file. */
  out: (text: string) => void;
  /** The standard error: the prompts and the errors. */
  err: (text: string) => void;
  /** The standard input: each press of Enter. */
  in: NodeJS.ReadableStream;
}

/** The browser that the command started, for a test. */
export interface StartedBrowser {
  browser: Browser;
  /** The temporary profile directory. */
  profile: string;
  /** The address of the debugging port. */
  cdpUrl: string;
}

export interface LoginOptions {
  /**
   * More arguments for the browser that the command starts, before the arguments of the
   * flags. A test gives `--headless=new` and `--no-sandbox`. No flag can give them.
   */
  testBrowserArgs?: readonly string[];
  /** Gets the browser that the command started. A test reads it. */
  started?: (started: StartedBrowser) => void;
  /** The source of the signals that end the command. The default is `process`. A test gives its own emitter. */
  signals?: NodeJS.EventEmitter;
}

export const LOGIN_USAGE =
  'Usage: zelkova-browser login --ticket <ticket from the console> [--session-file <path>.json]\n' +
  '         [--executable-path <path>] [--browser-arg <argument>]... [--no-device-bound-sessions]\n' +
  '         [--cdp-url <address of a browser on this computer>]\n';

/** The flag that turns off device-bound session credentials (DBSC) in the login browser (#805). */
const DBSC_FLAG = '--no-device-bound-sessions';

/** The flag that adds one argument to the login browser. The person can give it more than once. */
const ARG_FLAG = '--browser-arg';

/** The flag that connects to a browser that the person started, in place of a start (#896). */
const CDP_FLAG = '--cdp-url';

/** The flags that choose the browser to start. The command starts no browser with `--cdp-url`, so it refuses each one with it. */
const START_FLAGS = ['--executable-path', ARG_FLAG, DBSC_FLAG];

/** The flags that take a value. Each flag except `--browser-arg` can occur once. */
const VALUE_FLAGS = ['--ticket', '--session-file', '--executable-path', ARG_FLAG, CDP_FLAG];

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
 * A browser argument with this text can turn off a part of the Chromium sandbox, for
 * example `--no-sandbox` or `--disable-setuid-sandbox`. `--single-process` runs each page
 * in the browser process, which has no renderer sandbox. The login browser can open any
 * page, so the command refuses such an argument (#830).
 */
const SANDBOX_ARG = /sandbox|single-process/i;

/**
 * The text of a start failure of the Chromium sandbox, for example "No usable sandbox!". Chromium
 * writes it on Linux, for example on Ubuntu 23.10 and later without an AppArmor profile for the browser.
 */
const SANDBOX_FAILURE = /sandbox/i;

/** How long the command waits for the debugging port of the browser that it started. */
const START_TIMEOUT_MS = 30_000;

const DISABLE_FEATURES = '--disable-features=';

/**
 * Puts the features of each `--disable-features` argument and `added` into one switch at
 * the end. Chromium uses only the last switch of a name. Without `added`, the arguments do not change.
 */
function mergeDisabled(args: readonly string[], added: readonly string[]): string[] {
  if (added.length === 0) return [...args];
  const own = args.filter((arg) => arg.startsWith(DISABLE_FEATURES));
  const features = new Set([...own.flatMap((arg) => arg.slice(DISABLE_FEATURES.length).split(',')), ...added]);
  features.delete('');
  return [...args.filter((arg) => !arg.startsWith(DISABLE_FEATURES)), DISABLE_FEATURES + [...features].join(',')];
}

/** An error with a message that the command prints as it is. */
class LoginError extends Error {}

/** The arguments of `zelkova-browser login`. */
export interface LoginArgs {
  ticket: string;
  /** The path of the new session file. The default is in the Downloads folder. */
  sessionFile?: string;
  executablePath?: string;
  browserArgs: string[];
  deviceBoundSessions: boolean;
  /** The address of the debugging port of a browser that the person started (#896). */
  cdpUrl?: string;
}

function readArgs(args: readonly string[]): LoginArgs | undefined {
  const [command, ...rest] = args;
  if (command !== 'login') return undefined;
  const flags = new Map<string, string[]>();
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index]!;
    const value = rest[index + 1];
    let values = flags.get(flag);
    if (values === undefined) flags.set(flag, (values = []));
    if (flag === DBSC_FLAG) values.push('');
    // Only a browser argument can start with "-", for example `--lang=de`.
    else if (VALUE_FLAGS.includes(flag) && value !== undefined && (flag === ARG_FLAG || !value.startsWith('-'))) {
      values.push(value);
      index += 1;
    } else return undefined;
    if (values.length > 1 && flag !== ARG_FLAG) return undefined;
  }
  const ticket = flags.get('--ticket')?.[0];
  if (ticket === undefined) return undefined;
  const cdpUrl = flags.get(CDP_FLAG)?.[0];
  if (cdpUrl !== undefined && START_FLAGS.some((flag) => flags.has(flag))) return undefined;
  const sessionFile = flags.get('--session-file')?.[0];
  const executablePath = flags.get('--executable-path')?.[0];
  return {
    ticket,
    ...(sessionFile !== undefined ? { sessionFile } : {}),
    ...(executablePath !== undefined ? { executablePath } : {}),
    browserArgs: flags.get(ARG_FLAG) ?? [],
    deviceBoundSessions: !flags.has(DBSC_FLAG),
    ...(cdpUrl !== undefined ? { cdpUrl } : {}),
  };
}

/**
 * The arguments of the browser that the command starts (#913): a new profile, a debugging
 * port that Chrome chooses, and the arguments of the person. The command adds no argument
 * that turns off the sandbox. With `--no-device-bound-sessions`, the last `--disable-features`
 * switch also holds the DBSC features.
 */
export function browserArgs(args: Pick<LoginArgs, 'browserArgs' | 'deviceBoundSessions'>, profile: string, testArgs: readonly string[] = []): string[] {
  return [
    `--user-data-dir=${profile}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    // The profile is new and temporary, so its cookies need no key of the keyring or the
    // keychain. Without these switches, Chrome on Linux can wait 25 seconds for a keyring
    // that does not answer, and Chrome on macOS can ask for the keychain password.
    '--password-store=basic',
    '--use-mock-keychain',
    ...testArgs,
    ...mergeDisabled(args.browserArgs, args.deviceBoundSessions ? [] : DEVICE_BOUND_SESSION_FEATURES),
    'about:blank',
  ];
}

/** True for a file that this process can run. */
function canRun(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * The path of the Google Chrome or the Chromium of this computer, or undefined (#913). On
 * Linux, the command looks in each directory of `PATH`.
 */
export function findChrome(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, exists: (path: string) => boolean = canRun): string | undefined {
  let candidates: string[];
  if (platform === 'darwin') {
    const apps = ['Google Chrome.app/Contents/MacOS/Google Chrome', 'Chromium.app/Contents/MacOS/Chromium'];
    candidates = ['/Applications', join(env['HOME'] ?? homedir(), 'Applications')].flatMap((dir) => apps.map((app) => join(dir, app)));
  } else if (platform === 'win32') {
    // `process.env` on Windows ignores the case of a name.
    const dirs = [env['PROGRAMFILES'], env['PROGRAMFILES(X86)'], env['LOCALAPPDATA']].filter((dir): dir is string => dir !== undefined && dir !== '');
    candidates = dirs.flatMap((dir) => [win32.join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe'), win32.join(dir, 'Chromium', 'Application', 'chrome.exe')]);
  } else {
    const names = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'];
    const dirs = (env['PATH'] ?? '').split(delimiter).filter((dir) => dir !== '');
    candidates = names.flatMap((name) => dirs.map((dir) => join(dir, name)));
  }
  return candidates.find((path) => exists(path));
}

/**
 * The path of a new session file (#913): `<connection>-session-<time>.json` in the Downloads
 * folder of the home directory. Without a Downloads folder, the file goes to the current directory.
 */
export function defaultSessionFile(connection: string, home: string = homedir(), now: Date = new Date(), cwd: string = process.cwd()): string {
  const downloads = join(home, 'Downloads');
  let dir = cwd;
  try {
    if (statSync(downloads).isDirectory()) dir = downloads;
  } catch {
    // No Downloads folder.
  }
  const time = now.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  return join(dir, `${connection}-session-${time}.json`);
}

/**
 * The base URL of the instance, with a `/` at the end. The command prints it with the path
 * of the file. The person uploads the file at this URL, so plain `http` is only for this computer.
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

/** Reads the lines of the input. */
function terminal(input: LoginStreams['in']) {
  let lines: Interface | null = null;
  let iterator: AsyncIterator<string> | null = null;
  let stopped = false;
  const line = async (): Promise<string> => {
    if (stopped) throw new LoginError('The login stopped.');
    lines ??= createInterface({ input, terminal: false });
    iterator ??= lines[Symbol.asyncIterator]();
    const next = await iterator.next();
    if (stopped) throw new LoginError('The login stopped.');
    if (next.done === true) throw new LoginError('The standard input ended.');
    return next.value;
  };
  return {
    line,
    close: () => lines?.close(),
    /** Ends the wait for Enter, and each later wait, with an error. */
    stop: () => {
      stopped = true;
      lines?.close();
    },
  };
}

/** The signals that end the command. Without a handler, Node exits at once, and the profile of the browser stays. */
const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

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
 * The session file (#887). The command checks the values of the ticket and the path
 * first, so the person does not log in for nothing. It sends no request. It writes the
 * encrypted file with the mode 0600, and it refuses a path that exists.
 */
async function writeSessionFile(
  ticket: SessionTicket,
  path: string,
  signIn: (origins: readonly string[]) => Promise<StorageState>,
  streams: LoginStreams,
): Promise<number> {
  const base = instanceUrl(ticket.url);
  const origins = ticket.origins.map(originText);
  if (origins.length === 0 || origins.some((origin) => origin === null)) throw new LoginError('Each origin of the ticket must be an http or https origin.');
  if (!origins.includes(originText(ticket.loginUrl))) throw new LoginError('The login URL of the ticket must be on one of the origins.');
  if (!path.endsWith('.json')) throw new LoginError('The --session-file must end in .json.');
  const exists = new LoginError(`The file ${path} exists. Give a path of a new file.`);
  if (await lstat(path).then(() => true, () => false)) throw exists;
  const state = await signIn(origins as string[]);
  const sealed = sealSessionFile(state, ticket.publicKey, ticket.connection);
  await writeFile(path, `${JSON.stringify(sealed)}\n`, { mode: 0o600, flag: 'wx' }).catch((error: unknown) => {
    throw (error as NodeJS.ErrnoException).code === 'EEXIST' ? exists : new LoginError(`The command cannot write the file ${path}.`);
  });
  streams.out(`The command wrote the encrypted session of ${ticket.connection} to ${path}. Drop the file into the dialog in the console at ${base.href}.\n`);
  return 0;
}

/**
 * Starts the browser as a normal process with a new profile and a debugging port, and
 * connects over CDP (#913). A browser that playwright-core starts has the switches of
 * automation, and some sign-in pages refuse it. The debugging port is on 127.0.0.1 for the
 * time of the login. `stop` ends the process and deletes the profile.
 */
async function startBrowser(
  executablePath: string,
  parsed: LoginArgs,
  options: LoginOptions,
): Promise<{ browser: Browser; stop: () => Promise<void> }> {
  // shortcut: a snap Chromium has its own /tmp, so its profile stays there until a restart; prefer Google Chrome.
  const profile = await mkdtemp(join(tmpdir(), 'zelkova-login-'));
  let child: ChildProcess | null = null;
  let browser: Browser | null = null;
  const stop = async (): Promise<void> => {
    await browser?.close().catch(() => {});
    const running = child;
    // A process that did not spawn has no pid, and it gives no exit event.
    if (running !== null && running.pid !== undefined && running.exitCode === null && running.signalCode === null) {
      await new Promise((resolve) => running.once('exit', resolve).kill());
    }
    // A helper process of the browser can write to the profile a moment after the exit.
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  };
  try {
    const started = spawn(executablePath, browserArgs(parsed, profile, options.testBrowserArgs), { stdio: ['ignore', 'ignore', 'pipe'] });
    child = started;
    const cdpUrl = await new Promise<string>((resolve, reject) => {
      let text = '';
      const timer = setTimeout(() => reject(new LoginError(`The browser at ${executablePath} did not open its debugging port. Close it, and run the command again.`)), START_TIMEOUT_MS);
      const fail = (error: LoginError): void => {
        clearTimeout(timer);
        reject(error);
      };
      started.stderr!.on('data', (chunk: Buffer) => {
        // Only the address. The command prints no other text of the browser.
        text = (text + chunk.toString()).slice(-4096);
        const found = /DevTools listening on (ws:\/\/\S+)/.exec(text);
        if (found !== null) {
          clearTimeout(timer);
          resolve(found[1]!);
        }
      });
      started.once('error', () => fail(new LoginError(`The command cannot start the browser at ${executablePath}. Give the path of Chrome with --executable-path.`)));
      // `close` comes after the last chunk of the standard error, and `exit` can come before it.
      started.once('close', () =>
        fail(
          new LoginError(
            SANDBOX_FAILURE.test(text)
              ? 'The browser cannot start with the Chromium sandbox on this computer, and the command does not start it without the sandbox. ' +
                  'On Ubuntu 23.10 and later, install Google Chrome, or allow the sandbox for the browser. The page of the zelkova-browser command states the steps.'
              : `The browser at ${executablePath} stopped before the login. Close each window of it, and run the command again.`,
          ),
        ),
      );
    });
    browser = await chromium.connectOverCDP(cdpUrl).catch(() => {
      throw new LoginError(`The command cannot connect to the browser at ${executablePath}. Run the command again.`);
    });
    options.started?.({ browser, profile, cdpUrl });
    return { browser, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

/**
 * The command `zelkova-browser`. The subcommand `login` reads the ticket of the console,
 * starts Chrome at the login URL, and waits for Enter. It then writes the encrypted session
 * of the allowed origins to the session file (#887, #913). It sends no request. With
 * `--cdp-url`, it connects to a browser that the person started, and it starts no browser (#896).
 * @returns the exit code: 0 for a written file, 1 for an error, 2 for a usage error.
 */
export async function main(args: readonly string[], streams: LoginStreams, options: LoginOptions = {}): Promise<number> {
  const parsed = readArgs(args);
  if (parsed === undefined) {
    streams.err(LOGIN_USAGE);
    return 2;
  }
  const unsafe = parsed.browserArgs.find((arg) => SANDBOX_ARG.test(arg));
  if (unsafe !== undefined) {
    streams.err(`The command does not start the browser with the argument ${unsafe}, because the browser must use the Chromium sandbox.\n`);
    return 2;
  }
  const input = terminal(streams.in);
  // A signal ends the wait, so the `finally` below stops the browser and deletes its profile.
  // The handler runs once, so a second signal ends the process at once.
  const signals = options.signals ?? process;
  const onSignal = (): void => input.stop();
  for (const signal of STOP_SIGNALS) signals.once(signal, onSignal);
  let stop: (() => Promise<void>) | null = null;
  try {
    let ticket: SessionTicket;
    try {
      ticket = readSessionTicket(parsed.ticket);
    } catch (error) {
      throw new LoginError((error as Error).message);
    }
    const name = ticket.connection;
    const path = parsed.sessionFile ?? defaultSessionFile(name.replace(/[^\w.-]/g, '-'));
    const cdpUrl = parsed.cdpUrl === undefined ? undefined : debuggingUrl(parsed.cdpUrl);
    const executablePath = cdpUrl !== undefined ? undefined : (parsed.executablePath ?? findChrome());
    if (cdpUrl === undefined && executablePath === undefined) {
      throw new LoginError(
        'The command cannot find Google Chrome or Chromium on this computer. Install Google Chrome, or give its path with --executable-path. ' +
          'You can also start a browser with --remote-debugging-port, and give its address with --cdp-url.',
      );
    }

    /** Opens the login page, and waits for Enter. */
    const openLogin = async (loginUrl: string): Promise<BrowserContext> => {
      let context: BrowserContext;
      if (cdpUrl !== undefined) {
        // The command opens its own context in the browser of the person. It does not read or
        // change the default context of that browser. `close` then removes only that context
        // and disconnects, and the browser stays open.
        const browser = await chromium.connectOverCDP(cdpUrl).catch(() => {
          throw new LoginError(
            `The command cannot connect to the browser at ${cdpUrl}. Start Chrome with --remote-debugging-port and a new, empty --user-data-dir. Then run the command again.`,
          );
        });
        stop = () => browser.close().catch(() => {});
        context = await browser.newContext();
      } else {
        const started = await startBrowser(executablePath!, parsed, options);
        stop = started.stop;
        // The new profile of the command holds nothing of the person, so the command uses its default context.
        context = started.browser.contexts()[0]!;
      }
      const page = context.pages()[0] ?? (await context.newPage());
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

    return await writeSessionFile(ticket, path, async (origins) => readSession(await openLogin(ticket.loginUrl), origins), streams);
  } catch (error) {
    // Only the messages of the command itself. The error of a library can quote a value.
    const message = error instanceof LoginError ? error.message : `The login failed with an unexpected ${error instanceof Error ? error.name : 'error'}.`;
    streams.err(`${message}\n`);
    return 1;
  } finally {
    await (stop as (() => Promise<void>) | null)?.();
    input.close();
    for (const signal of STOP_SIGNALS) signals.off(signal, onSignal);
  }
}
