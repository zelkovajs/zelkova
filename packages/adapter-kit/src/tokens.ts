import type { IncomingMessage } from './wire.js';

// An action token is `zk1.` and the base64url of a short JSON array. It holds a
// confirmation, `["c", sessionId, start]`, or an answer, `["a", runId, waitId, value]`.
// A token grants nothing by itself: Zelkova checks who may give the answer.
const PREFIX = 'zk1.';

/** Encodes a `confirm` or an `answer` message into an action token. */
export function encodeAction(message: Exclude<IncomingMessage, { kind: 'text' }>): string {
  const tuple = message.kind === 'confirm' ? ['c', message.sessionId, message.start] : ['a', message.runId, message.waitId, message.value];
  return PREFIX + Buffer.from(JSON.stringify(tuple)).toString('base64url');
}

/** Decodes an action token. Returns null for a token that the kit did not issue. */
export function decodeAction(token: string): IncomingMessage | null {
  if (!token.startsWith(PREFIX) || token.length > 200) return null;
  let tuple: unknown;
  try {
    tuple = JSON.parse(Buffer.from(token.slice(PREFIX.length), 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!Array.isArray(tuple)) return null;
  const id = (value: unknown, prefix: string): value is string => typeof value === 'string' && value.startsWith(prefix) && value.length <= 128;
  const [kind, a, b, value] = tuple as unknown[];
  if (kind === 'c' && tuple.length === 3 && id(a, 'chs_') && typeof b === 'boolean') {
    return { kind: 'confirm', sessionId: a as `chs_${string}`, start: b };
  }
  if (kind === 'a' && tuple.length === 4 && id(a, 'run_') && id(b, 'wait_')) {
    return { kind: 'answer', runId: a as `run_${string}`, waitId: b as `wait_${string}`, value };
  }
  return null;
}
