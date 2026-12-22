import type { DataAdapter } from './adapters.js';

// The browser contracts of milestone 7. `@zelkovajs/core` gives the port, and
// `@zelkovajs/adapter-browser` gives the driver, so neither package depends on the
// other. `markBrowserAdapter`, `isBrowserAdapter`, `BrowserConnectionConfig` and
// `filterStorageState` are additions: the core reads the connection of an adapter
// class before an instance exists, and the core and the adapter use one filter. Startup
// step 2 also checks the worker URL for a marked class (#411).

/** The Playwright storageState, with IndexedDB, after the filter of the allowed origins. */
export interface StorageState {
  cookies: ReadonlyArray<Record<string, unknown>>;
  origins: ReadonlyArray<{ origin: string; localStorage: ReadonlyArray<{ name: string; value: string }>; indexedDB?: readonly unknown[] }>;
}

export type BrowserStatus = 'needs-login' | 'active' | 'expired';

/**
 * The port that the core gives each browser adapter (#409). Each function accepts only the
 * connection name of that adapter. A different name fails with `internal` (#824).
 */
export interface BrowserSessions {
  /** Checks connections:<name> for the caller of the current operation, then waits for a free context. */
  lease(name: string, signal: AbortSignal): Promise<BrowserLease>;
  /**
   * The session and its version. `state` is null when the connection has no session.
   * The version is then the current session_version, for `markExpired` and the error.
   */
  read(name: string): Promise<{ state: StorageState | null; version: number }>;
  /** Stores the state only if the stored version is still `version`; otherwise throws conflict. */
  write(name: string, state: StorageState, version: number): Promise<{ version: number }>;
  /** From 'active', only while the stored version is still `version`; 'needs-login' stays. */
  markExpired(name: string, version: number): Promise<void>;
  /** From 'expired', only while the stored version is still `version`. */
  markActive(name: string, version: number): Promise<void>;
}
export interface BrowserLease { release(): Promise<void> }

/** What the adapter package gives the core for each connection (#410). */
export interface BrowserDriver {
  /** Opens a context with the state, runs isLoggedIn, and closes the context. Gives the filtered state when the check passes. */
  check(state: StorageState | null): Promise<StorageState | null>;
  /** Opens a context with the state at the loginUrl, for the login view (#417). */
  openLoginView(state: StorageState | null, viewport: { width: number; height: number }): Promise<LoginViewPage>;
}
/** The page that the view relays: the login page, or the last open popup of the site (#884). */
export interface LoginViewPage {
  /** One CDP call on the page, e.g. Page.startScreencast or Input.insertText. */
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  onFrame(listener: (frame: { data: string; sessionId: number }) => void): void; // Page.screencastFrame
  /** A navigation of the main frame of the relayed page, or a change of the relayed page (#885). */
  onNavigate(listener: () => void): void;
  /** Runs isLoggedIn on a second page of the same context. Gives the filtered state when it passes. */
  loggedIn(): Promise<StorageState | null>;
  close(): Promise<void>;
}

/** The browser worker of the instance: `browser.workerUrl` and `ZELKOVA_BROWSER_WORKER_SECRET`. */
export interface BrowserWorker {
  url: string;
  secret: string;
  /**
   * The filter proxy as the browser in the worker reaches it. The default is
   * `http://127.0.0.1:3128`, the proxy in the worker container. A local test worker
   * gives its own port.
   */
  proxy?: string;
}

/** The settings of the browser module that a browser adapter reads. */
export interface BrowserAdapterSettings {
  /** `browser.maxDownloadBytes`: the largest download of one operation. */
  maxDownloadBytes: number;
  /**
   * `browser.workerIdleTimeout` in milliseconds. The adapter closes the connection to the
   * worker after this time with no call. Without it, the connection stays open. A core
   * before 0.12 does not send it.
   */
  workerIdleTimeoutMs?: number;
  /** `browser.workerConnectTimeout` in milliseconds: the longest connect to the worker, and the longest wait for a new context. A core before 0.12 does not send it. */
  workerConnectTimeoutMs?: number;
  /**
   * `browser.workerMaxAge` in milliseconds. A new call after this age of the connection
   * gets a new connection. Without it, the connection has no maximum age. A core before
   * 0.12 does not send it.
   */
  workerMaxAgeMs?: number;
}

/** Each browser adapter instance is a DataAdapter with these additions. */
export interface BrowserConnectionAdapter extends DataAdapter {
  readonly browser: { connection: string; origins: readonly string[]; loginUrl: string; maxContexts: number };
  /** Access management calls it once at startup step 6, just before open(null), and gives the driver to the browser module. */
  bind(sessions: BrowserSessions, worker: BrowserWorker, settings: BrowserAdapterSettings): BrowserDriver;
}

/**
 * The part of the configuration of a browser adapter that the core reads at startup
 * step 2. The `configure` of a browser adapter class takes it, with more fields.
 */
export interface BrowserConnectionConfig {
  connection: string;
  origins: readonly string[];
  loginUrl: string;
  maxContexts?: number;
}

const BROWSER_ADAPTERS = new WeakSet<object>();

/**
 * Marks an adapter class as a browser adapter. `@BrowserAdapter` of
 * `@zelkovajs/adapter-browser` calls it, beside `@DatabaseAdapter`. The core then reads
 * the configuration of the class as a `BrowserConnectionConfig`, and it knows that the
 * application needs a browser worker.
 */
export function markBrowserAdapter(target: object): void {
  BROWSER_ADAPTERS.add(target);
}

/** True for a class that `markBrowserAdapter` marked. */
export function isBrowserAdapter(target: object): boolean {
  return BROWSER_ADAPTERS.has(target);
}

/**
 * Keeps only the state of the allowed origins. An entry of `origins` stays if its
 * origin is on the list. A cookie stays if the host of an allowed origin domain-matches
 * the domain of the cookie, as RFC 6265 states. A cookie names a host, not a port or a
 * scheme, so the cookie filter compares host names only.
 */
export function filterStorageState(state: StorageState, allowed: readonly string[]): StorageState {
  const origins = new Set(allowed.map((item) => new URL(item).origin));
  const hosts = [...origins].map((origin) => new URL(origin).hostname.toLowerCase());
  const cookieAllowed = (cookie: Record<string, unknown>): boolean => {
    const raw = cookie['domain'];
    if (typeof raw !== 'string') return false;
    const domain = raw.toLowerCase().replace(/^\./, '');
    if (domain === '') return false;
    // An IP address domain-matches only itself.
    return hosts.some((host) => host === domain || (host.endsWith(`.${domain}`) && !/^[\d.]+$|:/.test(host)));
  };
  return {
    cookies: state.cookies.filter(cookieAllowed),
    origins: state.origins.filter((entry) => {
      try {
        return origins.has(new URL(entry.origin).origin);
      } catch {
        return false;
      }
    }),
  };
}
