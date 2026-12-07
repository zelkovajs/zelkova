/**
 * Turns a run result into text. A string stays as it is. Each other value becomes
 * JSON with two spaces of indent. The console shows the text in a `<pre>` element as
 * text, never as HTML.
 */
export function formatValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return '';
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

/** The time of an ISO timestamp in the local form of the browser, or `null` for no time. */
export function formatTime(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

/** The time of an ISO timestamp in an IANA time zone. An unknown zone gives the local form of the browser. */
export function formatTimeIn(value: string, timeZone: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  try {
    return date.toLocaleString(undefined, { timeZone, dateStyle: 'medium', timeStyle: 'short' });
  } catch {
    return date.toLocaleString();
  }
}

/** The time from `from` to `to`, for example `1.2 s` or `3 min 4 s`. Without `to`, the time is not known. */
export function formatDuration(from: string | null, to: string | null): string | null {
  if (from === null || to === null) return null;
  const ms = new Date(to).getTime() - new Date(from).getTime();
  if (!Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1_000) return `${ms} ms`;
  // Each part rounds down, so a part never shows 60 seconds.
  if (ms < 60_000) return `${(Math.floor(ms / 100) / 10).toFixed(1)} s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.floor((ms % 60_000) / 1_000);
  return `${minutes} min ${seconds} s`;
}

/** An amount in USD, for example `$0.75`. The store keeps a cost with six decimals, so the text keeps up to six. */
export function formatUsd(value: number): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 6 }).format(value);
}
