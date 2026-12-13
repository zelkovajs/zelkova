import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ZelkovaError } from '../../src/contracts/index.js';
import type { AccountId, Caller, Permission, RunId } from '../../src/contracts/index.js';

import { LOGS_PERMISSION, RUNS_ALL_PERMISSION } from '../../src/logger/index.js';
import type { LogFilter, LogReader, NewLogEntry } from '../../src/logger/index.js';
import { manualClock } from './support/clock.js';
import { newLoggerHarness } from './support/harness.js';
import type { LoggerHarness } from './support/harness.js';

// SPECS.md, section "Logger", part "4. Behavior", the paragraph "Reading". Access
// management is a fake here. The server tests read the logs through the real modules.

const alice = 'acc_01JD3Q0000000000000000000A' as AccountId; // a member who starts a run
const carol = 'acc_01JD3Q0000000000000000000C' as AccountId; // a member who may answer the wait of the run
const admin = 'acc_01JD3Q0000000000000000000D' as AccountId; // an administrator: zelkova:logs and zelkova:runs-all
const auditor = 'acc_01JD3Q0000000000000000000E' as AccountId; // zelkova:logs, without zelkova:runs-all
const aliceRun = 'run_01JD3Q0000000000000000000R' as RunId;
const carolRun = 'run_01JD3Q0000000000000000000S' as RunId;
const missingRun = 'run_01JD3Q0000000000000000000Z' as RunId;

const permissions = new Map<AccountId, readonly Permission[]>([
  [alice, ['reports:run']],
  [carol, ['reports:approve']],
  [admin, [LOGS_PERMISSION, RUNS_ALL_PERMISSION]],
  [auditor, [LOGS_PERMISSION]],
]);

function session(accountId: AccountId): Caller {
  return { accountId, accountKind: 'person', via: { kind: 'session' } };
}

/** Access management as the spec states it: `zelkova:` permissions need a session. */
function fakeReader(denials: { caller: Caller; missing: Permission[] }[]): LogReader {
  const effective = async (caller: Caller): Promise<ReadonlySet<Permission>> =>
    new Set((permissions.get(caller.accountId) ?? []).filter((p) => caller.via.kind === 'session' || !p.startsWith('zelkova:')));
  return {
    access: {
      effectivePermissions: effective,
      async require(caller, needed) {
        const held = await effective(caller);
        const missing = needed.filter((p) => !held.has(p));
        if (missing.length > 0) {
          denials.push({ caller, missing });
          throw new ZelkovaError('permission_denied', 'The caller lacks a permission.', { missing });
        }
      },
    },
    async runStarters(ids) {
      const starters = new Map<string, AccountId>([
        [aliceRun, alice],
        [carolRun, carol],
      ]);
      return new Map(ids.flatMap((id) => (starters.has(id) ? [[id, starters.get(id)!] as const] : [])));
    },
  };
}

describe('Logger.query', () => {
  let h: LoggerHarness;
  const clock = manualClock();
  const denials: { caller: Caller; missing: Permission[] }[] = [];

  const write = async (entry: NewLogEntry): Promise<void> => {
    clock.advance(1_000);
    await h.store.transaction((tx) => h.logger.writeInTx(tx, entry));
  };
  const query = (caller: Caller, filter: LogFilter = {}) => h.logger.query(caller, filter);

  beforeAll(async () => {
    h = await newLoggerHarness({ clock, settings: { stdout: false } });
    // 00:00:01 to 00:00:06, one entry each second.
    await write({ kind: 'run.state', runId: aliceRun, accountId: alice, outcome: 'ok', meta: { to: 'running' }, data: { input: 'alice-secret' } });
    await write({ kind: 'step', runId: aliceRun, accountId: alice, name: 'draft', outcome: 'ok', data: { draft: 'alice-draft' } });
    await write({ kind: 'step', runId: carolRun, accountId: carol, name: 'draft', outcome: 'error', errorCode: 'timeout', data: { draft: 'carol-draft' } });
    await write({ kind: 'admin', accountId: admin, outcome: 'ok', meta: { action: 'secret.put' }, data: { note: 'admin-note' } });
    await write({ kind: 'access.denied', accountId: carol, outcome: 'error', errorCode: 'permission_denied', meta: { missing: 'crm:read' } });
    await write({ kind: 'request', accountId: alice, outcome: 'ok', durationMs: 12 });
  });

  afterAll(async () => {
    await h.close();
  });

  it('throws internal before the application attaches the reader', async () => {
    await expect(query(session(admin))).rejects.toMatchObject({ code: 'internal' });
    h.logger.attachReader(fakeReader(denials));
  });

  it('acceptance 9: the starter and an administrator see the data of the run entries, and an approver gets not_found', async () => {
    const own = await query(session(alice), { runId: aliceRun });
    expect(own.items.map((item) => item.data)).toEqual([{ draft: 'alice-draft' }, { input: 'alice-secret' }]);
    expect(own.next).toBeUndefined();

    const byAdmin = await query(session(admin), { runId: aliceRun });
    expect(byAdmin.items.map((item) => item.data)).toEqual([{ draft: 'alice-draft' }, { input: 'alice-secret' }]);

    await expect(query(session(carol), { runId: aliceRun })).rejects.toMatchObject({ code: 'not_found', details: { runId: aliceRun } });
  });

  it('rule 1: a run that does not exist gives not_found, the same as a run of a different account', async () => {
    await expect(query(session(admin), { runId: missingRun })).rejects.toMatchObject({ code: 'not_found' });
    await expect(query(session(admin), { runId: 'nope' as RunId })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('rule 1: zelkova:runs-all counts only in a session', async () => {
    const viaService: Caller = { accountId: admin, accountKind: 'service', via: { kind: 'service-credentials' } };
    await expect(query(viaService, { runId: aliceRun })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('acceptance 13 and rule 2: a member without zelkova:logs who asks for all logs gets permission_denied', async () => {
    denials.length = 0;
    await expect(query(session(alice))).rejects.toMatchObject({ code: 'permission_denied', details: { missing: [LOGS_PERMISSION] } });
    await expect(query(session(alice), { accountId: alice })).rejects.toMatchObject({ code: 'permission_denied' });
    // The query asks access management, and access management records each denial.
    expect(denials.map((denial) => denial.caller.accountId)).toEqual([alice, alice]);
  });

  it('rule 2: zelkova:logs counts only in a session', async () => {
    const viaService: Caller = { accountId: admin, accountKind: 'service', via: { kind: 'service-credentials' } };
    await expect(query(viaService)).rejects.toMatchObject({ code: 'permission_denied' });
  });

  it('rule 3 and 4: an administrator sees each entry newest first, with its data', async () => {
    const page = await query(session(admin));
    expect(page.items.map((item) => item.kind)).toEqual(['request', 'access.denied', 'admin', 'step', 'step', 'run.state']);
    expect(page.items.map((item) => item.data)).toEqual([undefined, undefined, { note: 'admin-note' }, { draft: 'carol-draft' }, { draft: 'alice-draft' }, { input: 'alice-secret' }]);
    expect(page.items[0]).toEqual({
      id: expect.stringMatching(/^log_/),
      at: '2026-11-26T00:00:06.000Z',
      kind: 'request',
      accountId: alice,
      outcome: 'ok',
      durationMs: 12,
    });
    expect(page.items[3]).toMatchObject({ runId: carolRun, name: 'draft', outcome: 'error', errorCode: 'timeout' });
  });

  it('rule 3: a reader with zelkova:logs but without zelkova:runs-all sees no data of a run of a different account', async () => {
    const page = await query(session(auditor));
    expect(page.items).toHaveLength(6);
    const data = Object.fromEntries(page.items.map((item) => [`${item.kind}:${item.runId ?? '-'}`, item.data]));
    expect(data[`step:${aliceRun}`]).toBeUndefined();
    expect(data[`step:${carolRun}`]).toBeUndefined();
    expect(data[`run.state:${aliceRun}`]).toBeUndefined();
    // An entry without a run goes to administrators. A holder of zelkova:logs is one.
    expect(data['admin:-']).toEqual({ note: 'admin-note' });
  });

  it('filters by kind, account, run, since and until', async () => {
    const reader = session(admin);
    const kinds = async (filter: LogFilter) => (await query(reader, filter)).items.map((item) => item.kind);

    expect(await kinds({ kind: ['admin'] })).toEqual(['admin']);
    expect(await kinds({ kind: ['step', 'request'] })).toEqual(['request', 'step', 'step']);
    expect(await kinds({ accountId: carol })).toEqual(['access.denied', 'step']);
    expect(await kinds({ runId: aliceRun, kind: ['step'] })).toEqual(['step']);
    // `since` includes its time, and `until` excludes its time.
    expect(await kinds({ since: '2026-11-26T00:00:04.000Z' })).toEqual(['request', 'access.denied', 'admin']);
    expect(await kinds({ until: '2026-11-26T00:00:02.000Z' })).toEqual(['run.state']);
    expect(await kinds({ since: '2026-11-26T00:00:02.000Z', until: '2026-11-26T00:00:04.000Z' })).toEqual(['step', 'step']);
  });

  it('acceptance 14: the workflow filter gives only the entries of the runs of that workflow', async () => {
    const reader = session(admin);
    const report = 'run_01JD3Q0000000000000000000V' as RunId;
    const reminder = 'run_01JD3Q0000000000000000000W' as RunId;
    try {
      await write({ kind: 'run.state', runId: report, workflow: 'monthly-sales-report', accountId: alice, outcome: 'ok', meta: { to: 'queued' } });
      await write({ kind: 'step', runId: reminder, workflow: 'invoice-reminder', accountId: carol, name: 'send', outcome: 'ok' });
      await write({ kind: 'step', runId: report, workflow: 'monthly-sales-report', accountId: alice, name: 'gather', outcome: 'ok' });
      const page = await query(reader, { workflow: 'monthly-sales-report' });
      expect(page.items.map((item) => [item.kind, item.runId, item.workflow])).toEqual([
        ['step', report, 'monthly-sales-report'],
        ['run.state', report, 'monthly-sales-report'],
      ]);
      // The filter adds to the other filters. It needs zelkova:logs, as each filter without a run does.
      expect((await query(reader, { workflow: 'invoice-reminder', kind: ['run.state'] })).items).toEqual([]);
      await expect(query(session(alice), { workflow: 'monthly-sales-report' })).rejects.toMatchObject({ code: 'permission_denied' });
    } finally {
      // The other tests count the six entries of `beforeAll`.
      await h.store.db.deleteFrom('logs').where('run_id', 'in', [report, reminder]).execute();
    }
  });

  it('pages with an opaque cursor', async () => {
    const reader = session(admin);
    const first = await query(reader, { limit: 4 });
    expect(first.items).toHaveLength(4);
    expect(first.next).toEqual(expect.any(String));
    const second = await query(reader, { limit: 4, cursor: first.next! });
    expect(second.items.map((item) => item.kind)).toEqual(['step', 'run.state']);
    expect(second.next).toBeUndefined();
    const ids = [...first.items, ...second.items].map((item) => item.id);
    expect(new Set(ids).size).toBe(6);
  });

  it.each<[string, LogFilter]>([
    ['a limit of 0', { limit: 0 }],
    ['a limit over 200', { limit: 201 }],
    ['an unknown kind', { kind: ['nope' as 'step'] }],
    ['an empty kind list', { kind: [] }],
    ['an account that is not an account ID', { accountId: 'run_x' as AccountId }],
    ['a workflow that is not a workflow name', { workflow: 'Monthly Report' }],
    ['a since that is not a time', { since: 'yesterday' }],
    ['a cursor that is not valid', { cursor: 'abc' }],
  ])('refuses %s with invalid_input', async (_, filter) => {
    await expect(query(session(admin), filter)).rejects.toMatchObject({ code: 'invalid_input' });
  });
});
