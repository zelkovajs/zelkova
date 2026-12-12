import { createRequire } from 'node:module';

import { AuthExpiredError, RateLimitExceededError, Secrets, createClient as sdkCreateClient } from '@1password/sdk';
import type { ResolveAllResponse, ResolveReferenceError, VaultOverview } from '@1password/sdk';
import { ZelkovaError } from '@zelkovajs/adapter-kit/contracts';
import type { ErrorCode, SecretReadResult, SecretStoreAdapter, SecretStoreModule } from '@zelkovajs/adapter-kit/contracts';

// The `1password` secret store. It reads each secret from 1Password with
// `@1password/sdk` and a service account. It only reads. SPECS.md, section "Shipped
// adapters", part "1Password", and decision record 0009 state the rules.

export const STORE_ID = '1password';
export const TOKEN_VARIABLE = 'OP_SERVICE_ACCOUNT_TOKEN';

// The SDK sends the name and the version of the integration to 1Password.
const { version } = createRequire(import.meta.url)('../package.json') as { version: string };

/** The part of the SDK client that the store uses. A test gives a fake. */
export interface OnePasswordClient {
  secrets: { resolveAll(refs: string[]): Promise<ResolveAllResponse> };
  vaults: { list(): Promise<Pick<VaultOverview, 'id' | 'contentVersion'>[]> };
}

/** The options of `createOnePasswordSecretStore`. Only `token` is required. */
export interface OnePasswordOptions {
  /** The token of the service account. */
  token: string;
  /** The `createClient` of the SDK. The first call signs in with it. A test gives a fake. */
  createClient?: (config: Parameters<typeof sdkCreateClient>[0]) => Promise<OnePasswordClient>;
  /** The limit of one attempt, with the sign-in. The default is 10 seconds. */
  timeoutMs?: number;
  /** The most attempts of one call. The default is 3. */
  attempts?: number;
  /** The limit of all the attempts of one call. The default is 30 seconds. */
  deadlineMs?: number;
  /** The first delay before a second attempt. The delay doubles at each attempt. The default is 250 ms. */
  baseDelayMs?: number;
}

/** No answer within the limit of one attempt. */
class AttemptTimeout extends Error {}

/** The message of an error of the SDK. Its parser throws a JSON text, not an `Error`. */
function messageOf(thrown: unknown): string {
  if (thrown instanceof Error) return thrown.message;
  try {
    const parsed = JSON.parse(String(thrown)) as { message?: unknown };
    return typeof parsed.message === 'string' ? parsed.message : String(thrown);
  } catch {
    return String(thrown);
  }
}

/**
 * Checks the form of a reference with the parser of the SDK. It connects to nothing.
 * The form is `op://<vault>/<item>/[section/]<field>`, with names or IDs.
 * @throws {ZelkovaError} with the code `invalid_input`, also for a reference with a query.
 */
export function validateReference(ref: string): void {
  if (typeof ref !== 'string' || !ref.startsWith('op://')) {
    throw new ZelkovaError('invalid_input', 'A 1Password secret reference starts with "op://".', { ref: String(ref) });
  }
  // A query such as ?attribute=otp gives a value that changes on each read.
  if (ref.includes('?')) {
    throw new ZelkovaError('invalid_input', `The 1Password secret reference "${ref}" has a query. Give the reference of a field with no query.`, {
      ref,
    });
  }
  try {
    Secrets.validateSecretReference(ref);
  } catch (thrown) {
    throw new ZelkovaError('invalid_input', `The 1Password secret reference "${ref}" is not valid: ${messageOf(thrown)}`, { ref });
  }
}

// The error types of one reference in `resolveAll` of @1password/sdk 0.6.0. Each
// other type gives `internal`.
const REFERENCE_CODES: Partial<Record<ResolveReferenceError['type'], ErrorCode>> = {
  parsing: 'invalid_input',
  vaultNotFound: 'not_found',
  itemNotFound: 'not_found',
  noMatchingSections: 'not_found',
  fieldNotFound: 'not_found',
  tooManyVaults: 'conflict',
  tooManyItems: 'conflict',
  tooManyMatchingFields: 'conflict',
};

function referenceError(ref: string, error: ResolveReferenceError): ZelkovaError {
  const code = REFERENCE_CODES[error.type] ?? 'internal';
  const hint = code === 'conflict' ? ' Two or more matched. Use the ID in place of the name.' : '';
  const text = error.message === undefined ? '' : `: ${error.message}`;
  return new ZelkovaError(code, `1Password cannot read "${ref}" (${error.type}${text}).${hint}`, { ref, reason: error.type });
}

/**
 * Sorts a failure of a whole call. The texts come from @1password/sdk-core 0.6.0. The
 * manual run of issue 497 on 2026-12-12 showed the texts of an HTTP 401 and an HTTP 5xx.
 */
function classify(error: unknown): { code: ErrorCode; retry: boolean; signInAgain?: boolean; unreachable?: boolean } {
  const message = messageOf(error);
  if (error instanceof RateLimitExceededError || /rate limit exceeded/i.test(message)) return { code: 'rate_limited', retry: false };
  // An HTTP 401 during a session gives "bad credentials ... failed to authenticate". The manual run of 2026-12-12 showed it.
  if (error instanceof AuthExpiredError || /bad credentials|failed to authenticate/i.test(message)) {
    return { code: 'unauthenticated', retry: false, signInAgain: true };
  }
  // "you are not authenticated" does not sign in again. In the manual run of 2026-12-12,
  // a failed sign-in gave this text, not a call in a live session. The store does not
  // keep a failed sign-in, so the next call signs in again (issue 718).
  if (/invalid service account token|service account token had invalid format|not authenticated/i.test(message)) {
    return { code: 'unauthenticated', retry: false };
  }
  if (/right permissions/i.test(message)) return { code: 'permission_denied', retry: false };
  if (error instanceof AttemptTimeout || /request timeout/i.test(message)) return { code: 'timeout', retry: true };
  // A network failure. The SDK text of the manual run of 2026-12-12 asks for a check of
  // the versions of a request library, so the message names the network failure first (issue 723).
  // A TypeError with a different text is possibly a defect, so its message does not state the network.
  const unreachable = /fetch failed|error sending request|ECONN|ENOTFOUND|EAI_AGAIN/i.test(message);
  if (unreachable || error instanceof TypeError) return { code: 'source_unavailable', retry: true, unreachable };
  if (/temporarily unavailable|unexpected status code in response: 5\d\d/i.test(message)) return { code: 'source_unavailable', retry: true };
  return { code: 'internal', retry: false };
}

/**
 * Makes a `1password` secret store. A test gives `createClient` and the limits. The
 * function connects to nothing: the first call signs in, and the store keeps one client
 * for the life of the process.
 *
 * Each attempt of a call has a limit of `timeoutMs`. A call tries up to `attempts`
 * times, with exponential backoff from `baseDelayMs` and jitter. All attempts of one call
 * end within `deadlineMs`. Only a timeout, a network failure and an unavailable service
 * get a retry. An expired session signs in again once.
 */
export function createOnePasswordSecretStore(options: OnePasswordOptions): SecretStoreAdapter {
  const { token } = options;
  const createClient = options.createClient ?? sdkCreateClient;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const attempts = options.attempts ?? 3;
  const deadlineMs = options.deadlineMs ?? 30_000;
  const baseDelayMs = options.baseDelayMs ?? 250;
  let client: Promise<OnePasswordClient> | null = null;
  let last: ReturnType<SecretStoreAdapter['status']> = { state: 'unknown', code: null, at: null };

  // No message and no detail holds the token.
  const redact = (text: string): string => (token === '' ? text : text.split(token).join('<token>'));

  /** The client. A failed sign-in is not kept, so the next attempt signs in again. */
  function signIn(): Promise<OnePasswordClient> {
    if (client === null) {
      const pending = createClient({ auth: token, integrationName: 'Zelkova', integrationVersion: version });
      client = pending;
      pending.catch(() => {
        if (client === pending) client = null;
      });
    }
    return client;
  }

  async function within<T>(promise: Promise<T>, ms: number): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new AttemptTimeout(`no answer in ${ms} ms`)), ms);
    });
    try {
      return await Promise.race([promise, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** One attempt: the sign-in, if needed, and the call, both within `limitMs`. */
  async function attempt<T>(fn: (c: OnePasswordClient) => Promise<T>, limitMs: number): Promise<T> {
    const started = Date.now();
    const pending = signIn();
    let signedIn: OnePasswordClient;
    try {
      signedIn = await within(pending, limitMs);
    } catch (error) {
      // A sign-in with no answer is not kept, so the next attempt signs in again.
      if (error instanceof AttemptTimeout && client === pending) client = null;
      throw error;
    }
    return within(fn(signedIn), Math.max(1, limitMs - (Date.now() - started)));
  }

  async function call<T>(what: string, fn: (c: OnePasswordClient) => Promise<T>): Promise<T> {
    const started = Date.now();
    const remaining = (): number => deadlineMs - (Date.now() - started);
    let tries = 0;
    let signedInAgain = false;
    for (;;) {
      tries += 1;
      try {
        const result = await attempt(fn, Math.max(1, Math.min(timeoutMs, remaining())));
        last = { state: 'ok', code: null, at: new Date().toISOString() };
        return result;
      } catch (error) {
        const sorted = classify(error);
        if (sorted.signInAgain === true && !signedInAgain && remaining() > 0) {
          // The session of the client ended. Sign in again once with the same token.
          signedInAgain = true;
          client = null;
          tries -= 1;
          continue;
        }
        const delay = baseDelayMs * 2 ** (tries - 1);
        const wait = delay / 2 + Math.random() * (delay / 2);
        if (sorted.retry && tries < attempts && wait < remaining()) {
          await new Promise((resolve) => setTimeout(resolve, wait));
          continue;
        }
        last = { state: 'unavailable', code: sorted.code, at: new Date().toISOString() };
        const reason = sorted.unreachable === true ? `1Password is not reachable. Detail: ${messageOf(error)}` : messageOf(error);
        throw new ZelkovaError(sorted.code, redact(`1Password ${what} failed: ${reason}`), {
          source: 'secret-store',
          attempts: tries,
        });
      }
    }
  }

  return {
    id: STORE_ID,

    validate: validateReference,

    /**
     * Reads each reference in one `resolveAll` call. A reference of a wrong form gets
     * its error and is not sent. One failed reference does not fail the others.
     */
    async read(refs) {
      const results = new Map<string, SecretReadResult>();
      const valid: string[] = [];
      for (const ref of new Set(refs)) {
        try {
          validateReference(ref);
          valid.push(ref);
        } catch (error) {
          results.set(ref, { error: error as ZelkovaError });
        }
      }
      if (valid.length === 0) return results;
      const answer = await call('read', (c) => c.secrets.resolveAll(valid));
      for (const ref of valid) {
        const response = answer.individualResponses[ref];
        // The SDK gives `null`, not an absent field, for the field that does not apply.
        if (response?.error != null) results.set(ref, { error: referenceError(ref, response.error) });
        else if (response?.content != null) results.set(ref, { value: response.content.secret });
        else results.set(ref, { error: new ZelkovaError('internal', `1Password gave no answer for "${ref}".`, { ref }) });
      }
      return results;
    },

    /**
     * The ID and the content version of each vault of the service account, in one
     * `vaults.list` call. A content version increases when an item in its vault changes.
     */
    async revision() {
      const vaults = await call('revision', (c) => c.vaults.list());
      return vaults
        .map((v) => `${v.id}:${v.contentVersion}`)
        .sort()
        .join(',');
    },

    /** The result of the last call. It makes no call, so a health check costs nothing against the rate limits. */
    status: () => ({ ...last }),
  };
}

/**
 * The secret store module that the core imports from this package. `kind` is the value
 * of `ZELKOVA_SECRET_STORE`. `create` connects to nothing.
 * @throws {ZelkovaError} with the code `invalid_input` if `OP_SERVICE_ACCOUNT_TOKEN` is missing.
 */
export const secretStore: SecretStoreModule = {
  kind: STORE_ID,
  create({ env }) {
    const token = env[TOKEN_VARIABLE];
    if (token === undefined || token === '') {
      throw new ZelkovaError('invalid_input', `${TOKEN_VARIABLE} is missing. Give the token of a 1Password service account.`, {
        setting: TOKEN_VARIABLE,
      });
    }
    return createOnePasswordSecretStore({ token });
  },
};
