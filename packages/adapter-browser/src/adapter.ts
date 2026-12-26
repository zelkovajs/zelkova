import { DatabaseAdapter, ZelkovaError, filterStorageState, markBrowserAdapter } from '@zelkovajs/adapter-kit/contracts';
import type {
  AdapterCallContext, AdapterDescription,
  AdapterOperation,
  BrowserAdapterSettings,
  BrowserConnectionAdapter,
  BrowserDriver,
  BrowserSessions,
  BrowserWorker,
  LoginViewPage,
  StorageState,
} from '@zelkovajs/adapter-kit/contracts';
import type { Browser, BrowserContext, BrowserContextOptions, CDPSession, Page } from 'playwright-core';

import { abortError, connectionFailed, credentialRejected, scriptError } from './errors.js';
import { CONNECT_TIMEOUT_MS, WORKER_PROXY_SERVER, useWorker, workerProxy } from './worker.js';
import type { WorkerHold, WorkerUse } from './worker.js';

// The browser adapter. `@BrowserAdapter`
// turns a class with `isLoggedIn(page)` and `@BrowserOperation` methods into a data
// adapter. The core gives each instance the port and the worker through `bind`.

/** The third argument of each operation method: `(page: Page, input, ctx) => Promise<unknown>`. */
export interface BrowserOperationContext {
  readonly signal: AbortSignal;
  readonly idempotencyKey: string;
  /** Runs the action that starts a download, and gives the bytes. The worker keeps no copy. */
  download(action: () => Promise<void>): Promise<{ body: Uint8Array; contentType: string | null; fileName: string }>;
}

/** The static configure of each @BrowserAdapter class. */
export interface BrowserAdapterConfig {
  /** The name of the browser connection; `^[a-z][a-z0-9-]{0,62}$`. */
  connection: string;
  /** The allowed origins, e.g. `'https://portal.supplier.example'`. */
  origins: readonly string[];
  /** On an allowed origin. The CLI login and the login view open it. */
  loginUrl: string;
  /** The limit of live browser contexts across all instances. Default 1. */
  maxContexts?: number;
}

/** What a class of `@BrowserAdapter` has: the session check, and optionally the sign-in pages of the site. */
export interface BrowserSite {
  isLoggedIn(page: Page): Promise<boolean>;
  /**
   * The URLs of the sign-in pages of the site, for example
   * `'https://accounts.google.com/v3/signin/'`. When `isLoggedIn` or an operation fails
   * on the page of such a URL, the session is logged out (#835). A page URL matches when
   * its origin is the origin of the pattern and its path starts with the path of the
   * pattern. The query and the fragment do not count. So a pattern in the query of a
   * different site does not match. Each pattern is code of the adapter.
   */
  readonly signInUrls?: readonly string[];
}

const OPERATIONS = new WeakMap<object, Map<string, AdapterOperation>>();

/** Lists a method of a `@BrowserAdapter` class as an operation. The method name is the operation name. */
export function BrowserOperation(options: AdapterOperation): MethodDecorator {
  return (target, key) => {
    if (typeof key !== 'string') throw new TypeError('A browser operation needs a method with a string name.');
    let operations = OPERATIONS.get(target);
    if (operations === undefined) {
      operations = new Map();
      OPERATIONS.set(target, operations);
    }
    const { input, output, effect } = options;
    operations.set(key, { input, effect, ...(output !== undefined ? { output } : {}) });
  };
}

/** The operations of a class and of its base classes. A method of the class wins. */
function operationsOf(target: { prototype: object }): Readonly<Record<string, AdapterOperation>> {
  const found: Record<string, AdapterOperation> = {};
  for (let proto: object | null = target.prototype; proto !== null; proto = Object.getPrototypeOf(proto) as object | null) {
    for (const [name, spec] of OPERATIONS.get(proto) ?? []) if (!Object.hasOwn(found, name)) found[name] = spec;
  }
  return Object.freeze(found);
}

/**
 * Marks a class as a browser adapter. The class has `isLoggedIn(page)` and its
 * `@BrowserOperation` methods. The decorator gives back a data adapter class with a
 * static `configure(config: BrowserAdapterConfig)`. Each instance makes one instance of
 * the class with no constructor argument, and calls its methods.
 */
export function BrowserAdapter(options: { kind: string }): ClassDecorator {
  return ((target: new () => BrowserSite) => {
    const operations = operationsOf(target);
    const adapter = class implements BrowserConnectionAdapter {
      readonly browser: BrowserConnectionAdapter['browser'];
      readonly #site: BrowserSite;
      readonly #signIn: readonly URL[];
      #bound: Bound | null = null;

      constructor(config: BrowserAdapterConfig) {
        this.browser = readConfig(config);
        this.#site = new target();
        if (typeof this.#site.isLoggedIn !== 'function') {
          throw new ZelkovaError('invalid_input', `The browser adapter "${options.kind}" has no method isLoggedIn(page).`, { kind: options.kind });
        }
        this.#signIn = readSignIn(this.#site.signInUrls, options.kind);
      }

      operations(): Readonly<Record<string, AdapterOperation>> {
        return operations;
      }

      describe(): AdapterDescription {
        const { connection, origins } = this.browser;
        // The startup check accepts a user, a password and a query in the login URL. The description leaves them out.
        const loginUrl = new URL(this.browser.loginUrl);
        return {
          source: [
            { name: 'Browser connection', value: connection },
            { name: 'Allowed origins', value: origins.join(', ') },
            { name: 'Login URL', value: `${loginUrl.origin}${loginUrl.pathname}` },
          ],
        };
      }

      bind(sessions: BrowserSessions, worker: BrowserWorker, settings: BrowserAdapterSettings): BrowserDriver {
        void this.#bound?.worker.release();
        this.#bound = { sessions, worker: useWorker(worker, settings), secret: worker.secret, proxy: worker.proxy ?? WORKER_PROXY_SERVER, settings };
        return driverOf(this.browser, this.#site, this.#signIn, this.#bound);
      }

      /** A browser adapter has no credential. The session comes from the port at each call. */
      async open(): Promise<void> {}

      async close(): Promise<void> {
        const bound = this.#bound;
        this.#bound = null;
        await bound?.worker.release();
      }

      async execute(operation: string, input: unknown, ctx: AdapterCallContext): Promise<unknown> {
        const { connection } = this.browser;
        const spec = Object.hasOwn(operations, operation) ? operations[operation] : undefined;
        if (spec === undefined) {
          throw new ZelkovaError('internal', `The browser adapter of "${connection}" does not list the operation "${operation}".`, { connection, operation });
        }
        const parsed = spec.input.safeParse(input);
        if (!parsed.success) {
          const fields = parsed.error.issues.map((issue) => issue.path.join('.') || '(input)');
          throw new ZelkovaError('invalid_input', `The input of the browser operation "${operation}" is not valid.`, { connection, operation, fields });
        }
        const bound = this.#bound;
        if (bound === null) throw new ZelkovaError('internal', `The browser adapter of "${connection}" has no port.`, { connection, operation });
        if (ctx.signal.aborted) throw abortError(ctx.signal, connection);
        const lease = await bound.sessions.lease(connection, ctx.signal).catch((error: unknown) => {
          throw ctx.signal.aborted ? abortError(ctx.signal, connection) : error;
        });
        try {
          const session = await bound.sessions.read(connection);
          if (session.state === null) {
            await bound.sessions.markExpired(connection, session.version);
            throw credentialRejected(connection, session.version);
          }
          const { state, version } = session;
          // An abort closes the context, and a session check that catches its own errors
          // then returns false. So no status changes after an abort.
          const stopIfAborted = (): void => {
            if (ctx.signal.aborted) throw abortError(ctx.signal, connection);
          };
          const result = await withContext(this.browser, bound, state, ctx.signal, null, async (context, page, browser) => {
            const valid = await checkSession(this.#site, this.#signIn, page, browser, connection);
            stopIfAborted();
            if (!valid) {
              await bound.sessions.markExpired(connection, version);
              throw credentialRejected(connection, version);
            }
            await bound.sessions.markActive(connection, version);
            const run = (this.#site as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>)[operation]!;
            const opContext: BrowserOperationContext = {
              signal: ctx.signal,
              idempotencyKey: ctx.idempotencyKey,
              download: (action) => download(page, context, action, bound.settings.maxDownloadBytes, connection),
            };
            const atSignIn = watchSignIn(page, this.#signIn);
            let value: unknown;
            try {
              value = await run.call(this.#site, page, parsed.data, opContext);
            } catch (error) {
              if (ctx.signal.aborted) throw abortError(ctx.signal, connection);
              // The script can fail because the site ended the session. A sign-in page, or a
              // second check on a new page of the same context, tells this case from the
              // other errors.
              if (browser.isConnected()) {
                const again = atSignIn()
                  ? false
                  : await context.newPage().then(
                      (second) => checkSession(this.#site, this.#signIn, second, browser, connection),
                      () => null,
                    ).catch(() => null);
                stopIfAborted();
                if (again === false && browser.isConnected()) {
                  await bound.sessions.markExpired(connection, version);
                  throw credentialRejected(connection, version);
                }
              }
              throw scriptError(error, connection, browser.isConnected());
            }
            // The data context checks the result against the output schema after the call.
            // So a result that does not match still saves the new session of the site.
            const fresh = filterStorageState(await context.storageState({ indexedDB: true }), this.browser.origins);
            if (JSON.stringify(fresh) !== JSON.stringify(state)) {
              try {
                await bound.sessions.write(connection, fresh, version);
              } catch (error) {
                // A different run or a login saved a session first. The stored session stays,
                // and the result of the operation stands. The port wrote the conflict entry.
                if (!(error instanceof ZelkovaError && error.code === 'conflict')) throw error;
              }
            }
            return value;
          });
          return result;
        } finally {
          // A lease that does not release ends at browser.leaseTtl. So an error of the
          // release does not replace the result or the error of the call.
          await lease.release().catch(() => {});
        }
      }
    };
    Object.defineProperty(adapter, 'name', { value: target.name });
    DatabaseAdapter({ kind: options.kind })(adapter);
    markBrowserAdapter(adapter);
    return adapter;
  }) as unknown as ClassDecorator;
}

/** The longest wait for the worker to open a context: `browser.workerConnectTimeout`. */
function connectWaitMs(bound: Bound): number {
  return bound.settings.workerConnectTimeoutMs ?? CONNECT_TIMEOUT_MS;
}

/** The port, the worker and the settings of a bound instance. */
interface Bound {
  sessions: BrowserSessions;
  worker: WorkerUse;
  secret: string;
  proxy: string;
  settings: BrowserAdapterSettings;
}

type ConnectionView = BrowserConnectionAdapter['browser'];

/** The connection of the configuration. Startup step 2 of the core checks the same values and lists each problem. */
function readConfig(config: BrowserAdapterConfig): ConnectionView {
  const valid =
    typeof config === 'object' &&
    config !== null &&
    typeof config.connection === 'string' &&
    Array.isArray(config.origins) &&
    config.origins.every((origin) => typeof origin === 'string' && URL.canParse(origin)) &&
    typeof config.loginUrl === 'string';
  if (!valid) throw new ZelkovaError('invalid_input', 'A browser adapter needs a connection, its origins and a loginUrl.');
  return Object.freeze({
    connection: config.connection,
    origins: Object.freeze(config.origins.map((origin) => new URL(origin).origin)),
    loginUrl: config.loginUrl,
    maxContexts: config.maxContexts ?? 1,
  });
}

/**
 * Opens a new browser context with the state and the filter proxy, runs `fn`, and
 * closes the context. It closes the context also after an error and at an abort of the
 * signal. Each error that is not a `ZelkovaError` becomes a mapped error.
 */
async function withContext<T>(
  view: ConnectionView,
  bound: Bound,
  state: StorageState | null,
  signal: AbortSignal | null,
  viewport: { width: number; height: number } | null,
  fn: (context: BrowserContext, page: Page, browser: Browser) => Promise<T>,
): Promise<T> {
  const { connection } = view;
  let browser = null as Browser | null;
  let context: BrowserContext | null = null;
  // A second `close` of Playwright does not wait for the first one. So each close here
  // waits for the same promise, and the call ends only after the context closed.
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> | undefined => (context === null ? undefined : (closing ??= context.close().catch(() => {})));
  const onAbort = (): void => void close();
  signal?.addEventListener('abort', onAbort, { once: true });
  const call = bound.worker.hold();
  try {
    context = await openContext(call, signal, connectWaitMs(bound), (opened) => {
      browser = opened;
      return newContext(opened, view, bound, state, viewport);
    });
    if (signal?.aborted) throw abortError(signal, connection);
    // Playwright does not end a `newPage` when the context closes during it. So the work
    // also ends at the abort, and the `finally` below waits for the close.
    const page = await untilAbort(context.newPage(), signal);
    return await untilAbort(fn(context, page, browser!), signal);
  } catch (error) {
    if (signal?.aborted) throw abortError(signal, connection);
    throw scriptError(error, connection, browser?.isConnected() ?? false);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    await close();
    call.end();
  }
}

/**
 * Opens a context on the browser of the call. If `open` fails and the browser lost its
 * connection, the call connects again once and opens the context on the new browser.
 * No work of the call started yet, so this is safe (#807).
 *
 * The worker must answer each `open` within `waitMs`. Playwright sends no keepalive, so
 * on a half-open WebSocket `open` waits forever and the browser stays connected. At
 * `waitMs`, the call closes that browser. `open` then fails, and the call connects
 * again once (#870).
 */
async function openContext(
  call: WorkerHold,
  signal: AbortSignal | null,
  waitMs: number,
  open: (browser: Browser) => Promise<BrowserContext>,
): Promise<BrowserContext> {
  const browser = await untilAbort(call.browser(), signal);
  try {
    return await answered(browser, open(browser), waitMs, signal);
  } catch (error) {
    if ((browser.isConnected() && !unanswered.has(browser)) || signal?.aborted) throw error;
    const next = await untilAbort(call.reconnect(), signal);
    return answered(next, open(next), waitMs, signal);
  }
}

/**
 * Each browser that the limit of `answered` closed. Playwright can reject `newContext`
 * before `isConnected()` gives false, so `openContext` reads this set too.
 */
const unanswered = new WeakSet<Browser>();

/**
 * Waits for the context from `browser`. Without an answer within `waitMs`, it closes
 * `browser`, and `opening` fails. After an abort, a context that comes later closes.
 */
async function answered(browser: Browser, opening: Promise<BrowserContext>, waitMs: number, signal: AbortSignal | null): Promise<BrowserContext> {
  const timer = setTimeout(() => {
    unanswered.add(browser);
    void browser.close().catch(() => {});
  }, waitMs);
  timer.unref();
  const settled = opening.finally(() => clearTimeout(timer));
  try {
    return await untilAbort(settled, signal);
  } catch (error) {
    if (signal?.aborted) {
      settled.then(
        (context) => context.close().catch(() => {}),
        () => {},
      );
    }
    throw error;
  }
}

/**
 * The user agent of a normal Chrome with the major version of the worker browser. In
 * headless mode, Chromium sends `HeadlessChrome`, and some sites refuse it, for
 * example YouTube Studio (#758). Chrome sends this platform text on each Linux computer.
 */
function chromeUserAgent(browserVersion: string): string {
  const major = browserVersion.split('.')[0];
  return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

/** A new browser context with the state and the filter proxy of the allowed origins. */
function newContext(
  browser: Browser,
  view: ConnectionView,
  bound: Bound,
  state: StorageState | null,
  viewport: { width: number; height: number } | null,
): Promise<BrowserContext> {
  return browser.newContext({
    proxy: workerProxy(view.origins, bound.secret, bound.proxy),
    userAgent: chromeUserAgent(browser.version()),
    acceptDownloads: true,
    ...(state !== null ? { storageState: state as unknown as BrowserContextOptions['storageState'] } : {}),
    ...(viewport !== null ? { viewport } : {}),
  });
}

/** The sign-in URLs of the site, parsed once. Each one must be an `http:` or `https:` URL. */
function readSignIn(urls: readonly string[] | undefined, kind: string): readonly URL[] {
  if (urls === undefined) return [];
  const parsed = Array.isArray(urls) ? urls.map((url: unknown) => (typeof url === 'string' ? URL.parse(url) : null)) : [null];
  if (parsed.some((url) => url === null || (url.protocol !== 'http:' && url.protocol !== 'https:'))) {
    throw new ZelkovaError('invalid_input', `Each signInUrls entry of the browser adapter "${kind}" must be an http: or https: URL.`, { kind });
  }
  return Object.freeze(parsed as URL[]);
}

/**
 * Watches the main frame of the page. The function that it gives is true when the page
 * URL, or the URL of the last navigation request, matches a sign-in URL. The request
 * counts also when the filter proxy refuses it.
 */
function watchSignIn(page: Page, signIn: readonly URL[]): () => boolean {
  if (signIn.length === 0) return () => false;
  let requested: string | null = null;
  page.on('request', (request) => {
    try {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) requested = request.url();
    } catch {
      // A request of a service worker has no frame.
    }
  });
  const matches = (raw: string | null): boolean => {
    const url = raw === null ? null : URL.parse(raw);
    return url !== null && signIn.some((pattern) => url.origin === pattern.origin && url.pathname.startsWith(pattern.pathname));
  };
  return () => matches(page.url()) || matches(requested);
}

/**
 * Runs the session check. It is false when `isLoggedIn` returns false on a browser that
 * is still connected. It is also false when `isLoggedIn` fails on a sign-in page of the
 * site (#835). A lost browser is `connection_failed`.
 */
async function checkSession(site: BrowserSite, signIn: readonly URL[], page: Page, browser: Browser, connection: string): Promise<boolean> {
  const atSignIn = watchSignIn(page, signIn);
  let result: boolean;
  try {
    result = await site.isLoggedIn(page);
  } catch (error) {
    if (browser.isConnected() && atSignIn()) return false;
    throw error;
  }
  if (result === false && !browser.isConnected()) throw connectionFailed(connection, 'lost its browser');
  return result !== false;
}

/** The promise, or the reason of the signal when the signal aborts first. */
function untilAbort<T>(promise: Promise<T>, signal: AbortSignal | null): Promise<T> {
  if (signal === null) return promise;
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason as Error);
      return;
    }
    const onAbort = (): void => reject(signal.reason as Error);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error as Error);
      },
    );
  });
}

/**
 * Runs the action, waits for its download, and reads the bytes into memory up to the
 * limit. Then it deletes the file on the worker, so the worker keeps no copy.
 * @throws {ZelkovaError} `invalid_input` with `details.reason = 'download_too_large'`
 *   for a larger file.
 */
async function download(
  page: Page,
  context: BrowserContext,
  action: () => Promise<void>,
  maxBytes: number,
  connection: string,
): Promise<{ body: Uint8Array; contentType: string | null; fileName: string }> {
  // Playwright gives no content type and no length for a download, so the adapter reads
  // them from the reply.
  const replies = new Map<string, Record<string, string>>();
  const onResponse = (response: { url(): string; headers(): Record<string, string> }): void => {
    replies.set(response.url(), response.headers());
  };
  const tooLarge = (): ZelkovaError =>
    new ZelkovaError('invalid_input', `A download of the browser connection "${connection}" is larger than browser.maxDownloadBytes.`, {
      reason: 'download_too_large',
      connection,
      maxDownloadBytes: maxBytes,
    });
  // The stream of Playwright starts only after the worker has the whole file. A reply
  // with no length can be larger, so the adapter watches the progress of the download
  // on the worker. Chromium sends `Page.downloadProgress` about each 500 ms.
  const cdp = await context.newCDPSession(page);
  context.on('response', onResponse);
  let onOverLimit!: () => void;
  const overLimit = new Promise<null>((resolve) => (onOverLimit = () => resolve(null)));
  // One action can start more downloads. Only the progress of the download that the call
  // gives counts. The adapter finds its `guid` from its URL: the first download with that URL.
  const urls = new Map<string, string>();
  const over = new Set<string>();
  let wanted: string | null = null;
  let guid: string | undefined;
  const check = (): void => {
    if (guid === undefined && wanted !== null) guid = [...urls].find(([, url]) => url === wanted)?.[0];
    if (guid !== undefined && over.has(guid)) onOverLimit();
  };
  cdp.on('Page.downloadWillBegin', (event) => {
    urls.set(event.guid, event.url);
    check();
  });
  cdp.on('Page.downloadProgress', (event) => {
    if (event.receivedBytes <= maxBytes) return;
    over.add(event.guid);
    check();
  });
  try {
    await cdp.send('Page.enable');
    const [file] = await Promise.all([page.waitForEvent('download'), action()]);
    wanted = file.url();
    check();
    try {
      // A reply that states a larger length stops the download on the worker at once.
      // A larger reply with no length stops at the first progress over the limit.
      const stream =
        Number(replies.get(file.url())?.['content-length']) > maxBytes ? null : await Promise.race([file.createReadStream(), overLimit]);
      if (stream === null) {
        await file.cancel().catch(() => {});
        throw tooLarge();
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of stream as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > maxBytes) {
          stream.destroy();
          throw tooLarge();
        }
        chunks.push(chunk);
      }
      return { body: new Uint8Array(Buffer.concat(chunks)), contentType: replies.get(file.url())?.['content-type'] ?? null, fileName: file.suggestedFilename() };
    } finally {
      await file.delete().catch(() => {});
    }
  } finally {
    context.off('response', onResponse);
    await cdp.detach().catch(() => {});
  }
}

/**
 * The relay of a login view (#884). The view relays one page at a time. A popup of a
 * relayed page becomes the relayed page, and the page before it comes back when the
 * popup closes. A popup is a page of the same context, so the filter proxy of the
 * allowed origins applies to it too. A popup gets the viewport of the view, so its frames
 * fill the screen of the console.
 */
async function relayPages(context: BrowserContext, first: Page, viewport: { width: number; height: number }): Promise<Pick<LoginViewPage, 'send' | 'onFrame' | 'onNavigate'>> {
  interface Relayed {
    page: Page;
    cdp: CDPSession;
  }
  const frameListeners: Array<Parameters<LoginViewPage['onFrame']>[0]> = [];
  const navigateListeners: Array<() => void> = [];
  /** The open pages, the oldest first. The last one is the relayed page. */
  const pages: Relayed[] = [];
  /** The parameters of the last Page.startScreencast, or null when no screencast runs. */
  let screencast: Record<string, unknown> | null = null;
  /** The screencast moves from page to page one change after the other. */
  let moves: Promise<void> = Promise.resolve();

  const navigated = (): void => {
    for (const listener of navigateListeners) listener();
  };

  const show = (from: Relayed | undefined, to: Relayed | undefined): void => {
    // A new relayed page counts as a navigation, so the core reads its URL (#885).
    if (from !== to && to !== undefined) navigated();
    if (screencast === null || from === to) return;
    const params = screencast;
    moves = moves.then(async () => {
      await from?.cdp.send('Page.stopScreencast').catch(() => {});
      await to?.cdp.send('Page.startScreencast', params as never).catch(() => {});
    });
  };

  const add = async (page: Page): Promise<void> => {
    // A site can ask for a small popup, for example `width=400`.
    if (page !== first) await page.setViewportSize(viewport);
    const cdp = await context.newCDPSession(page);
    const entry: Relayed = { page, cdp };
    cdp.on('Page.screencastFrame', (frame) => {
      // A late frame of a page that the view no longer relays does not go to the console.
      if (pages.at(-1) !== entry) return;
      for (const listener of frameListeners) listener({ data: frame.data, sessionId: frame.sessionId });
    });
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) navigated();
    });
    page.on('popup', (popup) => void add(popup).catch(() => {}));
    page.once('close', () => {
      const index = pages.indexOf(entry);
      if (index === -1) return;
      const relayed = index === pages.length - 1;
      pages.splice(index, 1);
      if (relayed) show(undefined, pages.at(-1));
    });
    if (page.isClosed()) return;
    const previous = pages.at(-1);
    pages.push(entry);
    show(previous, entry);
  };

  await add(first);
  return {
    send(method, params) {
      if (method === 'Page.startScreencast') screencast = params ?? {};
      if (method === 'Page.stopScreencast') screencast = null;
      const relayed = pages.at(-1);
      if (relayed === undefined) return Promise.reject(new Error('The login view has no open page.'));
      return relayed.cdp.send(method as never, params as never) as Promise<unknown>;
    },
    onFrame: (listener) => void frameListeners.push(listener),
    onNavigate: (listener) => void navigateListeners.push(listener),
  };
}

/** The driver of one connection, for the session check, the upload check and the login view of the core. */
function driverOf(view: ConnectionView, site: BrowserSite, signIn: readonly URL[], bound: Bound): BrowserDriver {
  const filtered = async (context: BrowserContext): Promise<StorageState> =>
    filterStorageState(await context.storageState({ indexedDB: true }), view.origins);
  return {
    check: (state) =>
      withContext(view, bound, state, null, null, async (context, page, browser) =>
        (await checkSession(site, signIn, page, browser, view.connection)) ? filtered(context) : null,
      ),

    async openLoginView(state, viewport) {
      // An open login view keeps the connection open until its close.
      const call = bound.worker.hold();
      let browser = null as Browser | null;
      let opened: BrowserContext | null = null;
      try {
        const context = await openContext(call, null, connectWaitMs(bound), (current) => {
          browser = current;
          return newContext(current, view, bound, state, viewport);
        });
        opened = context;
        const page = await context.newPage();
        const relay = await relayPages(context, page, viewport);
        await page.goto(view.loginUrl);
        return {
          ...relay,
          async loggedIn() {
            const second = await context.newPage();
            try {
              return (await site.isLoggedIn(second)) === false ? null : await filtered(context);
            } finally {
              await second.close().catch(() => {});
            }
          },
          close: () => context.close().catch(() => {}).finally(call.end),
        };
      } catch (error) {
        await opened?.close().catch(() => {});
        call.end();
        throw scriptError(error, view.connection, browser?.isConnected() ?? false);
      }
    },
  };
}
