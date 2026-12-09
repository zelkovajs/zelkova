import { ZelkovaError, positiveDuration } from '../contracts/index.js';
import type { Duration } from '../contracts/index.js';

/**
 * The settings of SPECS.md, section "Browser connections", part "6. Configuration",
 * that the browser module reads, and `browser.workerUrl` of the worker (#411).
 * `browser.maxDownloadBytes` comes with the adapter package (#410).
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
}

/** The settings after `resolveBrowserSettings` parsed them. */
export interface BrowserSettings {
  queueTimeoutMs: number;
  leaseTtlMs: number;
  loginViewTimeoutMs: number;
}

export const BROWSER_SETTING_DEFAULTS = {
  queueTimeout: '2m',
  leaseTtl: '60s',
  loginViewTimeout: '10m',
} as const satisfies Required<Omit<BrowserSettingsInput, 'workerUrl'>>;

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
  return {
    queueTimeoutMs: positiveDuration('browser.queueTimeout', input.queueTimeout ?? BROWSER_SETTING_DEFAULTS.queueTimeout),
    leaseTtlMs,
    loginViewTimeoutMs: positiveDuration('browser.loginViewTimeout', input.loginViewTimeout ?? BROWSER_SETTING_DEFAULTS.loginViewTimeout),
  };
}
