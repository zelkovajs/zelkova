import { ZelkovaError, positiveDuration } from '../contracts/index.js';
import type { Duration } from '../contracts/index.js';

/**
 * The settings of SPECS.md, section "Browser connections", part "6. Configuration",
 * that the browser module reads, `browser.workerUrl` of the worker (#411), and
 * `browser.maxDownloadBytes`, which the module gives to each browser adapter (#410).
 * The module also gives each browser adapter the times of the worker connection (#806, #807).
 */
export interface BrowserSettingsInput {
  /** `browser.queueTimeout`: how long a lease waits for a free context. */
  queueTimeout?: Duration;
  /** `browser.leaseTtl`: the life of a lease that its holder does not renew. At least `15s`. */
  leaseTtl?: Duration;
  /** `browser.loginViewTimeout`: the life of a login view, and the wait of a lease while a login view is open. */
  loginViewTimeout?: Duration;
  /** `browser.workerUrl`: the `ws` or `wss` URL of the browser worker. No default. */
  workerUrl?: string;
  /** `browser.maxDownloadBytes`: the largest download of one browser operation, in bytes. */
  maxDownloadBytes?: number;
  /** `browser.workerIdleTimeout`: the adapter closes the worker connection after this time with no call. No default: the connection stays open. */
  workerIdleTimeout?: Duration;
  /** `browser.workerConnectTimeout`: the longest connect to the worker. */
  workerConnectTimeout?: Duration;
  /** `browser.workerMaxAge`: a new call after this age of the worker connection gets a new connection. No default. */
  workerMaxAge?: Duration;
}

/** The settings after `resolveBrowserSettings` parsed them. */
export interface BrowserSettings {
  queueTimeoutMs: number;
  leaseTtlMs: number;
  loginViewTimeoutMs: number;
  maxDownloadBytes: number;
  workerIdleTimeoutMs: number | undefined;
  workerConnectTimeoutMs: number;
  workerMaxAgeMs: number | undefined;
}

export const BROWSER_SETTING_DEFAULTS = {
  queueTimeout: '2m',
  leaseTtl: '60s',
  loginViewTimeout: '10m',
  maxDownloadBytes: 100 * 1024 * 1024,
  workerConnectTimeout: '30s',
} as const satisfies Required<Omit<BrowserSettingsInput, 'workerUrl' | 'workerIdleTimeout' | 'workerMaxAge'>>;

/** The shortest `browser.leaseTtl`. */
export const MIN_LEASE_TTL_MS = 15_000;

/**
 * Applies the defaults and parses the durations.
 * @throws {ZelkovaError} `invalid_input` if a value is not valid. Startup then stops.
 */
export function resolveBrowserSettings(input: BrowserSettingsInput = {}): BrowserSettings {
  const leaseTtlMs = positiveDuration('browser.leaseTtl', input.leaseTtl ?? BROWSER_SETTING_DEFAULTS.leaseTtl);
  if (leaseTtlMs < MIN_LEASE_TTL_MS) {
    throw new ZelkovaError('invalid_input', 'The setting browser.leaseTtl must be 15s or more.', { setting: 'browser.leaseTtl' });
  }
  const maxDownloadBytes = input.maxDownloadBytes ?? BROWSER_SETTING_DEFAULTS.maxDownloadBytes;
  if (!Number.isSafeInteger(maxDownloadBytes) || maxDownloadBytes < 1) {
    throw new ZelkovaError('invalid_input', 'The setting browser.maxDownloadBytes must be a whole number of 1 or more.', {
      setting: 'browser.maxDownloadBytes',
    });
  }
  return {
    queueTimeoutMs: positiveDuration('browser.queueTimeout', input.queueTimeout ?? BROWSER_SETTING_DEFAULTS.queueTimeout),
    leaseTtlMs,
    loginViewTimeoutMs: positiveDuration('browser.loginViewTimeout', input.loginViewTimeout ?? BROWSER_SETTING_DEFAULTS.loginViewTimeout),
    maxDownloadBytes,
    workerIdleTimeoutMs: input.workerIdleTimeout === undefined ? undefined : positiveDuration('browser.workerIdleTimeout', input.workerIdleTimeout),
    workerConnectTimeoutMs: positiveDuration('browser.workerConnectTimeout', input.workerConnectTimeout ?? BROWSER_SETTING_DEFAULTS.workerConnectTimeout),
    workerMaxAgeMs: input.workerMaxAge === undefined ? undefined : positiveDuration('browser.workerMaxAge', input.workerMaxAge),
  };
}
