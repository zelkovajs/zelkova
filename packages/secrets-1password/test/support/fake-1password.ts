// A fake SDK client of 1Password for the tests. It needs no network and no account.
//
// The SDK signs in with SRP and decrypts the vault data itself, so a fake server over
// HTTP cannot answer it. This fake replaces `createClient` of @1password/sdk 0.6.0. It
// comes from `trials/0009-1password/fake-1password.mjs`.
//
// - `secrets.resolveAll` and `vaults.list` answer from vaults in memory.
// - The names of vaults, items, sections and fields match without case.
// - The error texts are those of @1password/sdk-core 0.6.0. The manual run of issue 497
//   on 2026-12-12 showed the texts of an HTTP 401 and an HTTP 503.
import { AuthExpiredError, RateLimitExceededError, Secrets } from '@1password/sdk';
import type { ResolveReferenceError, ResolvedReference, Response } from '@1password/sdk';

import type { OnePasswordClient } from '../../src/index.js';

export const FAKE_TOKEN = 'ops_fake-token-for-the-tests';

export const SDK_TEXTS = {
  badToken:
    'invalid service account token, please make sure you provide a valid service account token as parameter:  service account deserialization failed, please create another token',
  unauthenticated: 'you are not authenticated',
  permission: "you don't have the right permissions to access this resource",
  rateLimit: 'rate limit exceeded',
  unavailable: 'the service is temporarily unavailable',
  badCredentials: 'bad credentials, please retry: failed to authenticate',
  serverError: 'unexpected status code in response: 503 Service Unavailable',
} as const;

export type FakeErrorKind = keyof typeof SDK_TEXTS | 'authExpired' | 'network';

/** Makes an error as the SDK throws it. */
export function sdkError(kind: FakeErrorKind): Error {
  if (kind === 'rateLimit') return new RateLimitExceededError(SDK_TEXTS.rateLimit);
  if (kind === 'authExpired') return new AuthExpiredError('session expired');
  if (kind === 'network') return new TypeError('fetch failed');
  return new Error(SDK_TEXTS[kind]);
}

export interface FakeField {
  id: string;
  label: string;
  value: string;
  section?: string;
}
export interface FakeVault {
  id: string;
  title: string;
  contentVersion?: number;
  items: Array<{ id: string; title: string; fields: FakeField[] }>;
}

type Method = 'signIn' | 'resolveAll' | 'vaults.list';

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
function byIdOrName<T extends { id: string }>(list: T[], key: string, name: (x: T) => string): T[] {
  return list.filter((x) => x.id === key || same(name(x), key));
}

export interface FakeOnePassword {
  /** The name of each call, in order: `signIn`, `resolveAll` or `vaults.list`. */
  calls: Method[];
  /** The `auth` of each sign-in. */
  tokens: string[];
  /** The same shape as `createClient` of the SDK. */
  createClient(config: { auth?: unknown }): Promise<OnePasswordClient>;
  /** The next `times` calls of `method` fail with `error`. */
  fail(method: Method, error: Error, times?: number): void;
  /** The next `times` calls of `method` get no answer. */
  hang(method: Method, times?: number): void;
  /** A person changes a field in 1Password. The vault gets a new content version. */
  setField(vault: string, item: string, label: string, value: string): void;
}

export function createFakeOnePassword(vaults: FakeVault[]): FakeOnePassword {
  const state = structuredClone(vaults).map((v) => ({ ...v, contentVersion: v.contentVersion ?? 1 }));
  const plans: Array<{ method: Method; outcome: Error | 'hang'; times: number }> = [];

  const run = async <T>(method: Method, fn: () => T): Promise<T> => {
    fake.calls.push(method);
    const index = plans.findIndex((p) => p.method === method);
    if (index !== -1) {
      const plan = plans[index]!;
      plan.times -= 1;
      if (plan.times === 0) plans.splice(index, 1);
      if (plan.outcome === 'hang') return new Promise<T>(() => {});
      throw plan.outcome;
    }
    return fn();
  };

  function resolveOne(ref: string): Response<ResolvedReference, ResolveReferenceError> {
    try {
      Secrets.validateSecretReference(ref);
    } catch (thrown) {
      return { error: { type: 'parsing', message: (JSON.parse(String(thrown)) as { message: string }).message } };
    }
    const parts = ref.slice('op://'.length).split('/');
    const [vaultKey = '', itemKey = ''] = parts;
    const sectionKey = parts.length === 4 ? parts[2] : undefined;
    const fieldKey = parts[parts.length - 1] ?? '';
    const vaultsFound = byIdOrName(state, vaultKey, (v) => v.title);
    if (vaultsFound.length === 0) return { error: { type: 'vaultNotFound' } };
    if (vaultsFound.length > 1) return { error: { type: 'tooManyVaults' } };
    const vault = vaultsFound[0]!;
    const items = byIdOrName(vault.items, itemKey, (i) => i.title);
    if (items.length === 0) return { error: { type: 'itemNotFound' } };
    if (items.length > 1) return { error: { type: 'tooManyItems' } };
    const item = items[0]!;
    let fields = item.fields;
    if (sectionKey !== undefined) {
      fields = fields.filter((f) => f.section !== undefined && same(f.section, sectionKey));
      if (fields.length === 0) return { error: { type: 'noMatchingSections' } };
    }
    fields = byIdOrName(fields, fieldKey, (f) => f.label);
    if (fields.length === 0) return { error: { type: 'fieldNotFound' } };
    if (fields.length > 1) return { error: { type: 'tooManyMatchingFields' } };
    return { content: { secret: fields[0]!.value, vaultId: vault.id, itemId: item.id } };
  }

  const fake: FakeOnePassword = {
    calls: [],
    tokens: [],
    async createClient(config) {
      fake.tokens.push(String(config.auth));
      await run('signIn', () => undefined);
      if (config.auth !== FAKE_TOKEN) throw new Error(SDK_TEXTS.badToken);
      return {
        secrets: {
          resolveAll: (refs) =>
            run('resolveAll', () => ({
              // The real SDK sets the field that does not apply to null. It does not leave it out,
              // although its type says so.
              individualResponses: Object.fromEntries(
                refs.map((ref) => [ref, { content: null, error: null, ...resolveOne(ref) } as unknown as Response<ResolvedReference, ResolveReferenceError>]),
              ),
            })),
        },
        vaults: {
          list: () => run('vaults.list', () => state.map(({ id, contentVersion }) => ({ id, contentVersion }))),
        },
      };
    },
    fail(method, error, times = 1) {
      plans.push({ method, outcome: error, times });
    },
    hang(method, times = 1) {
      plans.push({ method, outcome: 'hang', times });
    },
    setField(vaultTitle, itemTitle, label, value) {
      const vault = state.find((v) => v.title === vaultTitle)!;
      vault.items.find((i) => i.title === itemTitle)!.fields.find((f) => f.label === label)!.value = value;
      vault.contentVersion += 1;
    },
  };
  return fake;
}
