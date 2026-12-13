// Trial 0009: a fake 1Password for the automated checks. It needs no network and no
// account.
//
// The SDK signs in with SRP and reads encrypted vault data, so a fake server over HTTP
// cannot answer it. This fake replaces the SDK client itself: it gives `createClient`
// with the same shape as `createClient` of @1password/sdk 0.6.0.
//
// - `secrets.resolveAll` and `vaults.list` answer from vaults in memory.
// - The names of vaults, items, sections and fields match without case, as in a
//   secret reference.
// - The error texts are the texts of @1password/sdk-core 0.6.0. A real run can give
//   different texts. The manual run checks them.
import { AuthExpiredError, RateLimitExceededError, Secrets } from '@1password/sdk';

export const FAKE_TOKEN = 'ops_fake-token-for-trial-0009';

// The texts of @1password/sdk-core 0.6.0, from the strings in core_bg.wasm.
export const SDK_TEXTS = {
  badToken:
    'invalid service account token, please make sure you provide a valid service account token as parameter:  service account deserialization failed, please create another token',
  unauthenticated: 'you are not authenticated',
  permission: "you don't have the right permissions to access this resource",
  rateLimit: 'rate limit exceeded',
  unavailable: 'the service is temporarily unavailable',
  timeout: 'request timeout',
  // The texts of an HTTP 401 and an HTTP 503 in the manual run of 2026-12-12.
  badCredentials: 'bad credentials, please retry: failed to authenticate',
  serverError: 'unexpected status code in response: 503 Service Unavailable',
};

/** Makes an error as the SDK throws it for each kind. */
export function sdkError(kind) {
  switch (kind) {
    case 'rateLimit':
      return new RateLimitExceededError(SDK_TEXTS.rateLimit);
    case 'authExpired':
      return new AuthExpiredError('session expired');
    case 'network':
      return new TypeError('fetch failed');
    default:
      return new Error(SDK_TEXTS[kind]);
  }
}

const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const byIdOrName = (list, key, nameField) => list.filter((x) => x.id === key || same(x[nameField], key));

/**
 * `vaults`: `[{ id, title, items: [{ id, title, fields: [{ id, label, value, section? }] }] }]`.
 * A field can name a section by its label.
 */
export function createFakeOnePassword(vaults) {
  const state = { vaults: structuredClone(vaults), calls: [], signIns: 0, failures: [], hangs: 0 };
  for (const vault of state.vaults) vault.contentVersion ??= 1;

  // Takes the next planned failure of a method, if any.
  const plannedFailure = (method) => {
    const index = state.failures.findIndex((f) => f.method === method || f.method === '*');
    if (index === -1) return null;
    const failure = state.failures[index];
    failure.times -= 1;
    if (failure.times === 0) state.failures.splice(index, 1);
    return failure.error;
  };

  const run = async (method, fn) => {
    state.calls.push(method);
    if (state.hangs > 0) {
      state.hangs -= 1;
      return new Promise(() => {});
    }
    const error = plannedFailure(method);
    if (error !== null) throw error;
    return fn();
  };

  function resolveOne(ref) {
    try {
      Secrets.validateSecretReference(ref);
    } catch (thrown) {
      return { error: { type: 'parsing', message: JSON.parse(thrown).message } };
    }
    const parts = ref.slice('op://'.length).split('?')[0].split('/');
    const [vaultKey, itemKey] = parts;
    const sectionKey = parts.length === 4 ? parts[2] : undefined;
    const fieldKey = parts[parts.length - 1];
    const vaults = byIdOrName(state.vaults, vaultKey, 'title');
    if (vaults.length === 0) return { error: { type: 'vaultNotFound' } };
    if (vaults.length > 1) return { error: { type: 'tooManyVaults' } };
    const items = byIdOrName(vaults[0].items, itemKey, 'title');
    if (items.length === 0) return { error: { type: 'itemNotFound' } };
    if (items.length > 1) return { error: { type: 'tooManyItems' } };
    let fields = items[0].fields;
    if (sectionKey !== undefined) {
      fields = fields.filter((f) => f.section !== undefined && same(f.section, sectionKey));
      if (fields.length === 0) return { error: { type: 'noMatchingSections' } };
    }
    fields = byIdOrName(fields, fieldKey, 'label');
    if (fields.length === 0) return { error: { type: 'fieldNotFound' } };
    if (fields.length > 1) return { error: { type: 'tooManyMatchingFields' } };
    return { content: { secret: fields[0].value, vaultId: vaults[0].id, itemId: items[0].id } };
  }

  const fake = {
    state,

    /** The same shape as `createClient` of the SDK. */
    async createClient(config) {
      state.calls.push('signIn');
      const error = plannedFailure('signIn');
      if (error !== null) throw error;
      if (config.auth !== FAKE_TOKEN) throw new Error(SDK_TEXTS.badToken);
      state.signIns += 1;
      return {
        secrets: {
          resolveAll: (refs) =>
            run('resolveAll', () => ({
              // The real SDK sets the field that does not apply to null. It does not leave it out.
              individualResponses: Object.fromEntries(refs.map((ref) => {
                const { content = null, error = null } = resolveOne(ref);
                return [ref, { content, error }];
              })),
            })),
          async resolve(ref) {
            const answer = await this.resolveAll([ref]);
            const response = answer.individualResponses[ref];
            if (response.error) throw new Error(response.error.type);
            return response.content.secret;
          },
        },
        vaults: {
          list: () =>
            run('vaults.list', () =>
              state.vaults.map(({ id, title, contentVersion, items }) => ({
                id,
                title,
                contentVersion,
                activeItemCount: items.length,
              })),
            ),
        },
      };
    },

    /** The next `times` calls of `method` fail with `error`. `method` '*' matches each call. */
    fail(method, error, times = 1) {
      state.failures.push({ method, error, times });
    },

    /** The next `times` calls get no answer. */
    hang(times = 1) {
      state.hangs += times;
    },

    /** An administrator changes a field in 1Password. The vault gets a new content version. */
    setField(vaultTitle, itemTitle, label, value) {
      const vault = state.vaults.find((v) => v.title === vaultTitle);
      const field = vault.items.find((i) => i.title === itemTitle).fields.find((f) => f.label === label);
      field.value = value;
      vault.contentVersion += 1;
    },

    /** An administrator changes an item, but not the field that Zelkova reads. */
    touch(vaultTitle) {
      state.vaults.find((v) => v.title === vaultTitle).contentVersion += 1;
    },

    resetCalls() {
      state.calls.length = 0;
    },
  };
  return fake;
}
