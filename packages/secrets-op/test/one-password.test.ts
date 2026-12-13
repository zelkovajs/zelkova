import { ZelkovaError } from '@zelkovajs/adapter-kit/contracts';
import type { SecretStoreAdapter } from '@zelkovajs/adapter-kit/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

// The tests of the system store own the store harness. So these tests import it by a
// relative path, as the tests of `@zelkovajs/key-gcp-kms` do.
import { migrate, openSystemStore } from '../../core/src/store/index.js';
import type { AccountId } from '../../core/src/contracts/index.js';
import { manualClock } from '../../core/test/logger/support/clock.js';
import { fakeLogger, newHarness } from '../../core/test/store/support/harness.js';
import { createOnePasswordSecretStore, secretStore } from '../src/index.js';
import type { OnePasswordOptions } from '../src/index.js';
import { FAKE_TOKEN, SDK_TEXTS, createFakeOnePassword, sdkError } from './support/fake-1password.js';
import type { FakeOnePassword } from './support/fake-1password.js';

const VAULT = 'vaultzelkova00000000000001';
const TWIN_A = 'itemtwin000000000000000001';

const fakeVaults = () =>
  createFakeOnePassword([
    {
      id: VAULT,
      title: 'Zelkova',
      items: [
        { id: 'itemcrm0000000000000000001', title: 'crm-db', fields: [{ id: 'password', label: 'password', value: 'postgres://crm' }] },
        { id: 'itemopenai0000000000000001', title: 'openai', fields: [{ id: 'credential', label: 'credential', value: 'sk-openai' }] },
        {
          id: 'itemslack00000000000000001',
          title: 'slack',
          fields: [{ id: 'token', label: 'token', value: 'xoxb-slack', section: 'bot' }],
        },
        { id: 'itemreports000000000000001', title: 'reports', fields: [{ id: 'password', label: 'password', value: 'postgres://reports' }] },
        { id: 'itemanthropic0000000000001', title: 'anthropic', fields: [{ id: 'credential', label: 'credential', value: 'sk-ant' }] },
        { id: TWIN_A, title: 'twin', fields: [{ id: 'password', label: 'password', value: 'twin-a' }] },
        { id: 'itemtwin000000000000000002', title: 'twin', fields: [{ id: 'password', label: 'password', value: 'twin-b' }] },
      ],
    },
  ]);

let fake: FakeOnePassword;
const store = (extra: Partial<OnePasswordOptions> = {}): SecretStoreAdapter =>
  createOnePasswordSecretStore({ token: FAKE_TOKEN, createClient: fake.createClient, baseDelayMs: 1, ...extra });
const failureOf = (promise: Promise<unknown>): Promise<ZelkovaError> =>
  promise.then(
    () => {
      throw new Error('The call did not fail.');
    },
    (e: unknown) => e as ZelkovaError,
  );
const valueOf = (result: Map<string, unknown>, ref: string): unknown => (result.get(ref) as { value?: string }).value;
const codeOf = (result: Map<string, unknown>, ref: string): unknown => (result.get(ref) as { error?: ZelkovaError }).error?.code;

afterEach(() => {
  vi.useRealTimers();
});

describe('the 1password secret store', () => {
  it('shipped tests 1 and 2: startup with five secrets makes one sign-in, one vaults.list and one resolveAll; a check with no change makes one vaults.list', async () => {
    fake = fakeVaults();
    const harness = await newHarness();
    const admin = 'acc_01JD3Q0000000000000000000A' as AccountId;
    const refs = {
      'connection.crm-db': 'op://Zelkova/crm-db/password',
      'connection.reports': 'op://Zelkova/reports/password',
      'model.openai': 'op://Zelkova/openai/credential',
      'model.anthropic': 'op://Zelkova/anthropic/credential',
      'adapter.slack': 'op://Zelkova/slack/bot/token',
    };
    try {
      const options = { ...harness.options, secretStore: store() };
      await migrate(options);
      const first = await openSystemStore(options);
      first.attachLogger(fakeLogger);
      for (const [name, ref] of Object.entries(refs)) {
        await first.secrets.put(name, name.split('.')[0] as 'connection' | 'model' | 'adapter', { ref }, admin);
      }
      await first.close();

      fake.calls.length = 0;
      const clock = manualClock();
      const second = await openSystemStore({ ...options, secretStore: store(), clock });
      try {
        expect(fake.calls).toEqual(['signIn', 'vaults.list', 'resolveAll']);
        expect(await second.secrets.use('adapter.slack')).toBe('xoxb-slack');
        expect(await second.secrets.use('model.openai')).toBe('sk-openai');
        expect(fake.calls).toHaveLength(3);

        fake.calls.length = 0;
        clock.advance(15 * 60_000);
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(fake.calls).toEqual(['vaults.list']);
      } finally {
        await second.close();
      }
    } finally {
      await harness.pg.close();
    }
  });

  it('shipped test 3: refuses a reference with ?attribute=otp with invalid_input, and makes no call', async () => {
    fake = fakeVaults();
    const s = store();
    expect(() => s.validate('op://Zelkova/crm-db/one-time password?attribute=otp')).toThrow(
      expect.objectContaining({ code: 'invalid_input', message: expect.stringContaining('has a query') }),
    );
    const result = await s.read(['op://Zelkova/crm-db/password?attribute=otp']);
    expect(codeOf(result, 'op://Zelkova/crm-db/password?attribute=otp')).toBe('invalid_input');
    expect(fake.calls).toEqual([]);
  });

  it('shipped test 4: a rate limit fails with rate_limited after one attempt, and status() gives the code with no call', async () => {
    fake = fakeVaults();
    fake.fail('resolveAll', sdkError('rateLimit'));
    const s = store();
    const error = await failureOf(s.read(['op://Zelkova/crm-db/password']));
    expect(error).toBeInstanceOf(ZelkovaError);
    expect(error).toMatchObject({ code: 'rate_limited', details: { attempts: 1 } });
    expect(fake.calls).toEqual(['signIn', 'resolveAll']);
    expect(s.status()).toMatchObject({ state: 'unavailable', code: 'rate_limited' });
    expect(fake.calls).toHaveLength(2);
  });

  it('shipped test 5: a client that does not answer times out at each attempt, and the call fails within 30 seconds', async () => {
    vi.useFakeTimers();
    fake = fakeVaults();
    fake.hang('resolveAll', 10);
    const s = createOnePasswordSecretStore({ token: FAKE_TOKEN, createClient: fake.createClient });
    const started = Date.now();
    const failure = failureOf(s.read(['op://Zelkova/crm-db/password']));
    await vi.advanceTimersByTimeAsync(30_000);
    const error = await failure;
    expect(error).toMatchObject({ code: 'timeout', details: { attempts: 3 } });
    expect(Date.now() - started).toBeLessThanOrEqual(30_000);
    expect(fake.calls).toEqual(['signIn', 'resolveAll', 'resolveAll', 'resolveAll']);
  });

  it('shipped test 6: a message never holds the token', async () => {
    fake = fakeVaults();
    fake.fail('resolveAll', new Error(`bad request with ${FAKE_TOKEN} in it`));
    const error = await failureOf(store().read(['op://Zelkova/crm-db/password']));
    expect(error.message).toBe('1Password read failed: bad request with <token> in it');
    expect(JSON.stringify(error.details)).not.toContain(FAKE_TOKEN);
  });

  it('reads each reference in one call: names match without case, an ID works, and one missing reference fails alone', async () => {
    fake = fakeVaults();
    const refs = [
      'op://zelkova/CRM-DB/Password',
      `op://${VAULT}/${TWIN_A}/password`,
      'op://Zelkova/slack/bot/token',
      'op://Zelkova/no-such-item/password',
      'op://Zelkova/crm-db/no-such-field',
      'op://Zelkova/twin/password',
      'op://Zelkova/$bad/password',
    ];
    const result = await store().read(refs);
    expect(fake.calls).toEqual(['signIn', 'resolveAll']);
    expect(valueOf(result, refs[0]!)).toBe('postgres://crm');
    expect(valueOf(result, refs[1]!)).toBe('twin-a');
    expect(valueOf(result, refs[2]!)).toBe('xoxb-slack');
    expect(codeOf(result, refs[3]!)).toBe('not_found');
    expect(codeOf(result, refs[4]!)).toBe('not_found');
    expect(codeOf(result, refs[5]!)).toBe('conflict');
    expect((result.get(refs[5]!) as { error: Error }).error.message).toContain('Use the ID in place of the name.');
    expect(codeOf(result, refs[6]!)).toBe('invalid_input');
    expect([...result.values()].some((r) => JSON.stringify(r).includes(FAKE_TOKEN))).toBe(false);
  });

  it('gives a new revision after a change of a value, and the same revision with no change', async () => {
    fake = fakeVaults();
    const s = store();
    const before = await s.revision();
    expect(await s.revision()).toBe(before);
    fake.setField('Zelkova', 'crm-db', 'password', 'postgres://new');
    expect(await s.revision()).not.toBe(before);
    expect(valueOf(await s.read(['op://Zelkova/crm-db/password']), 'op://Zelkova/crm-db/password')).toBe('postgres://new');
    expect(fake.calls).toEqual(['signIn', 'vaults.list', 'vaults.list', 'vaults.list', 'resolveAll']);
  });

  it('module: create needs OP_SERVICE_ACCOUNT_TOKEN, connects to nothing, and the first call signs in once', async () => {
    expect(secretStore.kind).toBe('1password');
    expect(() => secretStore.create({ env: {} })).toThrow(
      expect.objectContaining({ code: 'invalid_input', message: expect.stringContaining('OP_SERVICE_ACCOUNT_TOKEN') }),
    );
    fake = fakeVaults();
    const s = store();
    expect(s.id).toBe('1password');
    expect(s.status()).toEqual({ state: 'unknown', code: null, at: null });
    expect(fake.calls).toEqual([]);
    await s.revision();
    await s.read(['op://Zelkova/crm-db/password']);
    expect(fake.calls).toEqual(['signIn', 'vaults.list', 'resolveAll']);
    expect(s.status()).toMatchObject({ state: 'ok', code: null });
  });

  it('a wrong token fails with unauthenticated, with no retry, and the message does not hold the token', async () => {
    fake = fakeVaults();
    const error = await failureOf(store({ token: 'ops_wrong-token' }).revision());
    expect(error).toMatchObject({ code: 'unauthenticated', details: { attempts: 1 } });
    expect(error.message).not.toContain('ops_wrong-token');
    expect(fake.calls).toEqual(['signIn']);
  });

  it('"you are not authenticated" gives unauthenticated, and a missing permission gives permission_denied', async () => {
    fake = fakeVaults();
    fake.fail('vaults.list', sdkError('unauthenticated'));
    expect(await failureOf(store().revision())).toMatchObject({ code: 'unauthenticated' });
    fake.fail('vaults.list', sdkError('permission'));
    expect(await failureOf(store().revision())).toMatchObject({ code: 'permission_denied' });
  });

  it('a sign-in that fails with "you are not authenticated" gives unauthenticated, and the next call signs in again', async () => {
    fake = fakeVaults();
    // The text of the failed sign-in in the manual run of 2026-12-12 (issue 718).
    fake.fail('signIn', new Error('authentication error: you are not authenticated'));
    const s = store();
    expect(await failureOf(s.revision())).toMatchObject({ code: 'unauthenticated', details: { attempts: 1 } });
    expect(fake.calls).toEqual(['signIn']);
    await s.revision();
    expect(fake.calls).toEqual(['signIn', 'signIn', 'vaults.list']);
  });

  it('an expired session signs in again once, and the call succeeds', async () => {
    fake = fakeVaults();
    fake.fail('vaults.list', sdkError('authExpired'));
    await store().revision();
    expect(fake.calls).toEqual(['signIn', 'vaults.list', 'signIn', 'vaults.list']);
  });

  it('two network failures, then the third attempt succeeds', async () => {
    fake = fakeVaults();
    fake.fail('resolveAll', sdkError('network'), 2);
    const result = await store().read(['op://Zelkova/crm-db/password']);
    expect(valueOf(result, 'op://Zelkova/crm-db/password')).toBe('postgres://crm');
    expect(fake.calls).toEqual(['signIn', 'resolveAll', 'resolveAll', 'resolveAll']);
  });

  it('a service that stays unavailable fails with source_unavailable after 3 attempts', async () => {
    fake = fakeVaults();
    fake.fail('vaults.list', sdkError('unavailable'), 5);
    expect(await failureOf(store().revision())).toMatchObject({ code: 'source_unavailable', details: { attempts: 3 } });
  });

  it('a network failure that stays fails with source_unavailable, and the message states that 1Password is not reachable', async () => {
    fake = fakeVaults();
    // The text of the SDK in part 8g of the manual run of 2026-12-12 (issue 723).
    const text =
      'error resolving secret reference: unable to retrieve vaults: request library compatibility issue, check that the your environment uses compatible versions: reqwest library: error sending request';
    fake.fail('resolveAll', new Error(text), 5);
    const error = await failureOf(store().read(['op://Zelkova/crm-db/password']));
    expect(error).toMatchObject({ code: 'source_unavailable', details: { attempts: 3 } });
    expect(error.message).toBe(`1Password read failed: 1Password is not reachable. Detail: ${text}`);

    // 1Password answered with HTTP 5xx, so the message does not state a network failure.
    fake = fakeVaults();
    fake.fail('vaults.list', sdkError('serverError'), 5);
    expect((await failureOf(store().revision())).message).toBe(`1Password revision failed: ${SDK_TEXTS.serverError}`);
  });

  it('a TypeError with no network text is a defect: it fails with internal and gets no retry', async () => {
    fake = fakeVaults();
    fake.fail('vaults.list', new TypeError('c.vaults.list is not a function'), 5);
    const error = await failureOf(store().revision());
    expect(error).toMatchObject({ code: 'internal', details: { attempts: 1 } });
    expect(error.message).toBe('1Password revision failed: c.vaults.list is not a function');
    expect(fake.calls).toEqual(['signIn', 'vaults.list']);
  });

  it('keeps no failed sign-in and no sign-in with no answer: the next attempt signs in again', async () => {
    fake = fakeVaults();
    fake.fail('signIn', sdkError('network'));
    await store().revision();
    expect(fake.calls).toEqual(['signIn', 'signIn', 'vaults.list']);

    fake = fakeVaults();
    fake.hang('signIn');
    await store({ timeoutMs: 50 }).revision();
    expect(fake.calls).toEqual(['signIn', 'signIn', 'vaults.list']);
  });

  it('takes error: null as a good read and content: null as no value, as the real SDK gives them', async () => {
    fake = fakeVaults();
    const s = createOnePasswordSecretStore({
      token: FAKE_TOKEN,
      createClient: async (config) => {
        const client = await fake.createClient(config);
        return {
          ...client,
          secrets: {
            async resolveAll(refs) {
              const answer = await client.secrets.resolveAll(refs);
              // Show that the fake gives both fields, as the real SDK does.
              for (const response of Object.values(answer.individualResponses)) expect(Object.keys(response).sort()).toEqual(['content', 'error']);
              return answer;
            },
          },
        };
      },
    });
    const good = 'op://Zelkova/crm-db/password';
    const missing = 'op://Zelkova/crm-db/no-such-field';
    const result = await s.read([good, missing]);
    expect(result.get(good)).toEqual({ value: 'postgres://crm' });
    expect(codeOf(result, missing)).toBe('not_found');

    // The type of the SDK states an absent field. The store also takes that form.
    const absent = createOnePasswordSecretStore({
      token: FAKE_TOKEN,
      createClient: async (config) => {
        const client = await fake.createClient(config);
        return {
          ...client,
          secrets: {
            async resolveAll(refs) {
              const answer = await client.secrets.resolveAll(refs);
              for (const response of Object.values(answer.individualResponses)) {
                for (const key of ['content', 'error'] as const) if (response[key] === null) delete response[key];
              }
              return answer;
            },
          },
        };
      },
    });
    const other = await absent.read([good, missing]);
    expect(other.get(good)).toEqual({ value: 'postgres://crm' });
    expect(codeOf(other, missing)).toBe('not_found');
  });

  it('a 401 text ("bad credentials") gives unauthenticated and signs in again one time', async () => {
    fake = fakeVaults();
    fake.fail('vaults.list', sdkError('badCredentials'));
    await store().revision();
    expect(fake.calls).toEqual(['signIn', 'vaults.list', 'signIn', 'vaults.list']);

    fake = fakeVaults();
    fake.fail('vaults.list', sdkError('badCredentials'), 2);
    expect(await failureOf(store().revision())).toMatchObject({ code: 'unauthenticated', details: { attempts: 1 } });
    expect(fake.calls).toEqual(['signIn', 'vaults.list', 'signIn', 'vaults.list']);
  });

  it('a 5xx text gives source_unavailable, with a retry', async () => {
    fake = fakeVaults();
    fake.fail('resolveAll', sdkError('serverError'));
    const result = await store().read(['op://Zelkova/crm-db/password']);
    expect(valueOf(result, 'op://Zelkova/crm-db/password')).toBe('postgres://crm');
    expect(fake.calls).toEqual(['signIn', 'resolveAll', 'resolveAll']);

    fake = fakeVaults();
    fake.fail('resolveAll', sdkError('serverError'), 5);
    expect(await failureOf(store().read(['op://Zelkova/crm-db/password']))).toMatchObject({
      code: 'source_unavailable',
      details: { attempts: 3 },
    });
  });
});
