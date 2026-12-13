// Trial 0009: a sketch of a secret store adapter package for 1Password.
//
// The adapter reads each secret from 1Password with `@1password/sdk` and a service
// account. It only reads: it never creates, changes or deletes an item. The core gives
// it secret references of the form op://<vault>/<item>/[section/]<field>.
//
// The adapter keeps one SDK client for the life of the process. The first call signs
// in, and the sign-in costs requests against the limits of the service account.
import { AuthExpiredError, RateLimitExceededError, Secrets, createClient as sdkCreateClient } from '@1password/sdk';

/** A copy of `ZelkovaError` of `@zelkovajs/adapter-kit`, so the trial imports no package of the workspace. */
export class ZelkovaError extends Error {
  constructor(code, message, details, options) {
    super(message, options);
    this.code = code;
    this.details = details;
  }
}
ZelkovaError.prototype.name = 'ZelkovaError';

export const KIND = '1password';
export const TOKEN_VARIABLE = 'OP_SERVICE_ACCOUNT_TOKEN';

/** The limits of each call. The values are those of trial 0006 for Cloud KMS. */
export const DEFAULT_LIMITS = { timeoutMs: 10_000, attempts: 3, deadlineMs: 30_000, backoffMs: 250 };

class TimeoutError extends Error {}

/**
 * Checks the form of a reference with the parser of the SDK. It connects to nothing.
 * The SDK throws a JSON string, not an Error, so the adapter reads its message.
 */
export function validateReference(ref) {
  if (typeof ref !== 'string' || !ref.startsWith('op://')) {
    throw new ZelkovaError('invalid_input', 'A 1Password secret reference starts with "op://".', { ref: String(ref) });
  }
  // A query such as ?attribute=otp gives a value that changes on each read. Zelkova
  // reads the value of a field only.
  if (ref.includes('?')) {
    throw new ZelkovaError('invalid_input', `The 1Password secret reference "${ref}" has a query. Give the reference of a field with no query.`, { ref });
  }
  try {
    Secrets.validateSecretReference(ref);
  } catch (thrown) {
    throw new ZelkovaError('invalid_input', `The 1Password secret reference "${ref}" is not valid: ${sdkMessage(thrown)}`, { ref });
  }
}

function sdkMessage(thrown) {
  if (thrown instanceof Error) return thrown.message;
  try {
    return JSON.parse(String(thrown)).message ?? String(thrown);
  } catch {
    return String(thrown);
  }
}

// The error types of `resolveAll` in @1password/sdk 0.6.0 (`ResolveReferenceError`).
const REFERENCE_ERRORS = {
  parsing: 'invalid_input',
  vaultNotFound: 'not_found',
  itemNotFound: 'not_found',
  noMatchingSections: 'not_found',
  fieldNotFound: 'not_found',
  tooManyVaults: 'conflict',
  tooManyItems: 'conflict',
  tooManyMatchingFields: 'conflict',
};

function referenceError(ref, error) {
  const code = REFERENCE_ERRORS[error.type] ?? 'internal';
  const hint = code === 'conflict' ? ' Two or more matched. Use the ID in place of the name.' : '';
  const text = error.message === undefined ? '' : `: ${error.message}`;
  return new ZelkovaError(code, `1Password cannot read "${ref}" (${error.type}${text}).${hint}`, { ref, reason: error.type });
}

/**
 * Sorts a failure of a whole call. `retry` is true for a failure that can pass at the
 * next attempt. The messages of the SDK in this list come from @1password/sdk-core 0.6.0.
 */
export function classify(error) {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof RateLimitExceededError || /rate limit exceeded/i.test(message)) {
    return { code: 'rate_limited', retry: false };
  }
  // An HTTP 401 during a session gives "bad credentials ... failed to authenticate". The manual run of 2026-12-12 showed it.
  if (error instanceof AuthExpiredError || /bad credentials|failed to authenticate/i.test(message)) {
    return { code: 'unauthenticated', retry: false, signInAgain: true };
  }
  // "you are not authenticated" does not sign in again. In the manual run of 2026-12-12,
  // a failed sign-in gave this text, not a call in a live session. The adapter does not
  // keep a failed sign-in, so the next call signs in again (issue 718).
  if (/invalid service account token|service account token had invalid format|not authenticated/i.test(message)) {
    return { code: 'unauthenticated', retry: false };
  }
  if (/right permissions/i.test(message)) return { code: 'permission_denied', retry: false };
  if (error instanceof TimeoutError || /request timeout/i.test(message)) return { code: 'timeout', retry: true };
  // A TypeError with a text outside this list is possibly a defect, so it gives `internal` (issue 728).
  if (/temporarily unavailable|fetch failed|error sending request|unexpected status code in response: 5\d\d|ECONN|ENOTFOUND|EAI_AGAIN/i.test(message)) {
    return { code: 'source_unavailable', retry: true };
  }
  return { code: 'internal', retry: false };
}

const sleepFor = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Makes the adapter. It connects to nothing: the first `read` or `revision` signs in.
 *
 * - `token`: the service account token, from the environment only.
 * - `createClient`: the `createClient` of the SDK. A test gives a fake.
 */
export function createOnePasswordSecretStore(options) {
  const { token, createClient = sdkCreateClient, integrationVersion = '0.0.0' } = options;
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  const sleep = options.sleep ?? sleepFor;
  let client = null;
  let last = { state: 'unknown', code: null, at: null };

  // The token must never reach a message, a log line or a detail.
  const redact = (text) => (token ? String(text).split(token).join('<token>') : String(text));

  const getClient = () => {
    client ??= createClient({ auth: token, integrationName: 'Zelkova', integrationVersion }).catch((error) => {
      client = null;
      throw error;
    });
    return client;
  };

  const withTimeout = (promise, ms) => {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new TimeoutError(`no answer in ${ms} ms`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  };

  /** One call with a timeout for each attempt, retries with backoff, and a deadline for all attempts. */
  async function call(what, fn) {
    const started = Date.now();
    let attempt = 0;
    let signedInAgain = false;
    for (;;) {
      attempt += 1;
      const left = limits.deadlineMs - (Date.now() - started);
      const limit = Math.min(limits.timeoutMs, Math.max(left, 1));
      const attemptStarted = Date.now();
      const pending = getClient();
      try {
        let signedIn;
        try {
          signedIn = await withTimeout(pending, limit);
        } catch (error) {
          // A sign-in with no answer is not kept, so the next attempt signs in again. The package does the same.
          if (error instanceof TimeoutError && client === pending) client = null;
          throw error;
        }
        const result = await withTimeout(fn(signedIn), Math.max(1, limit - (Date.now() - attemptStarted)));
        last = { state: 'ok', code: null, at: new Date().toISOString() };
        return result;
      } catch (error) {
        const sorted = classify(error);
        if (sorted.signInAgain && !signedInAgain) {
          // The session of the client ended. Sign in again once with the same token.
          signedInAgain = true;
          client = null;
          attempt -= 1;
          continue;
        }
        const wait = limits.backoffMs * 2 ** (attempt - 1) * (0.5 + Math.random() / 2);
        const elapsed = Date.now() - started;
        if (sorted.retry && attempt < limits.attempts && elapsed + wait < limits.deadlineMs) {
          await sleep(wait);
          continue;
        }
        last = { state: 'unavailable', code: sorted.code, at: new Date().toISOString() };
        const cause = error instanceof Error ? error.message : String(error);
        throw new ZelkovaError(sorted.code, redact(`1Password ${what} failed: ${cause}`), { attempts: attempt });
      }
    }
  }

  return {
    id: KIND,

    /** Throws `invalid_input` for a reference with a wrong form. It connects to nothing. */
    validate: validateReference,

    /**
     * Reads each reference in one `resolveAll` call. The map holds `{ value, vaultId,
     * itemId }` or `{ error }` for each reference. One failed reference does not fail
     * the others. A failure of the whole call throws.
     */
    async read(refs) {
      const results = new Map();
      const valid = [];
      for (const ref of new Set(refs)) {
        try {
          validateReference(ref);
          valid.push(ref);
        } catch (error) {
          results.set(ref, { error });
        }
      }
      if (valid.length === 0) return results;
      const answer = await call('read', (c) => c.secrets.resolveAll(valid));
      for (const ref of valid) {
        const response = answer.individualResponses[ref];
        // The SDK gives `error: null` and `content: null` for a field that it did not set.
        if (response == null || (response.error == null && response.content == null)) {
          results.set(ref, { error: new ZelkovaError('internal', `1Password gave no answer for "${ref}".`, { ref }) });
        } else if (response.error != null) {
          results.set(ref, { error: referenceError(ref, response.error) });
        } else {
          const { secret, vaultId, itemId } = response.content;
          results.set(ref, { value: secret, vaultId, itemId });
        }
      }
      return results;
    },

    /**
     * A text that changes when an item in a vault of the service account changes. It
     * holds the content version of each vault. One call, and no secret value.
     */
    async revision() {
      const vaults = await call('revision', (c) => c.vaults.list());
      return vaults
        .map((v) => `${v.id}:${v.contentVersion}`)
        .sort()
        .join(',');
    },

    /**
     * The state of the last call, for the health check. It connects to nothing: each
     * call to 1Password counts against the limits of the service account.
     */
    status() {
      return { ...last };
    },
  };
}

/** What the package exports as `secretStore`, as `KeyProviderModule` does for a key provider. */
export const secretStoreModule = {
  kind: KIND,
  create({ env, integrationVersion }) {
    const token = env[TOKEN_VARIABLE];
    if (token === undefined || token === '') {
      throw new ZelkovaError('invalid_input', `${TOKEN_VARIABLE} is missing. Give the token of a 1Password service account.`);
    }
    return createOnePasswordSecretStore({ token, integrationVersion });
  },
};
