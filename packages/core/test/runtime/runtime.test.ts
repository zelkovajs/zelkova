import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createIdGenerator, systemClock } from '../../src/contracts/index.js';
import type { RunId } from '../../src/contracts/index.js';

import { rejection } from '../access/support/fakes.js';
import { IDEMPOTENCY_SECRET, LIST_LIMIT_MAX, Workflow, createIdempotencySecret } from '../../src/runtime/index.js';
import type { RunStatus, WorkflowContext } from '../../src/runtime/index.js';
import { grantCaller, newHarness, request, sessionCaller } from './support/harness.js';
import type { Harness } from './support/harness.js';

const ids = createIdGenerator(systemClock);

@Workflow({ name: 'quick-call', description: 'Finishes in 2 seconds.', input: z.object({}), version: 1, permissions: ['reports:run'] })
class QuickCall {
  async run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
    return ctx.step('draft', async () => {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      return { draft: 'Sales rose.' };
    });
  }
}

let harness: Harness | undefined;

afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

async function start(options: Parameters<typeof newHarness>[0] = {}): Promise<Harness> {
  harness = await newHarness(options);
  return harness;
}

/** Runs `fn` in a permission scope, as an entry point does for each request. */
function scoped<T>(h: Harness, fn: () => Promise<T>): Promise<T> {
  return h.access.scope(fn);
}

async function count(h: Harness, table: string): Promise<number> {
  const { rows } = await h.pg.query<{ n: number }>(`select count(*)::int as n from ${table}`);
  return rows[0]?.n ?? 0;
}

describe('router.submit', () => {
  it('acceptance 1: refuses a caller without reports:run, and records no run', async () => {
    const h = await start();
    const bob = sessionCaller(h.bob);

    const error = await scoped(h, () => rejection(h.runtime.router.submit(request(bob, 'monthly-sales-report', { month: '2026-10' }))));

    expect(error.code).toBe('permission_denied');
    expect(error.details).toMatchObject({ missing: ['reports:run'] });
    expect(await count(h, 'runs')).toBe(0);
    expect(h.executor.enqueued).toEqual([]);
    await h.logger.flush();
    const { rows } = await h.pg.query<{ kind: string; name: string; outcome: string; error_code: string }>(
      `select kind, name, outcome, error_code from logs where kind <> 'admin' order by id`,
    );
    expect(rows).toEqual([
      { kind: 'access.denied', name: 'workflow:monthly-sales-report', outcome: 'error', error_code: 'permission_denied' },
      { kind: 'request', name: 'monthly-sales-report', outcome: 'error', error_code: 'permission_denied' },
    ]);
  });

  it('inserts a queued run with encrypted input, writes request and run.state, and hands the run to the executor', async () => {
    const h = await start();
    const alice = sessionCaller(h.alice);
    const changes: [RunId, RunStatus][] = [];
    h.runtime.runs.onChange((id, status) => changes.push([id, status]));
    const marker = 'MARKER-7f3a9c';

    const req = request(alice, 'monthly-sales-report', { month: '2026-10', note: marker, extra: 'dropped' });
    const { run, created } = await scoped(h, () => h.runtime.router.submit(req));

    expect(created).toBe(true);
    expect(run).toMatchObject({ workflow: 'monthly-sales-report', workflowVersion: 2, status: 'queued', trigger: 'api', startedAt: null, finishedAt: null });
    expect(run.id).toMatch(/^run_/);
    expect(h.executor.enqueued).toEqual([{ runId: run.id, workflow: 'monthly-sales-report', version: 2 }]);

    const row = await h.runtime.records.read(run.id);
    expect(row?.caller_account_id).toBe(h.alice);
    expect(row?.caller).toEqual({ accountKind: 'person', via: { kind: 'session' } });
    expect(await h.runtime.records.input(row!)).toEqual({ month: '2026-10', note: marker });

    // The marker is only in a column whose name ends in `_enc`.
    await h.logger.flush();
    const dump = await h.pg.query<{ t: string }>(
      `select row_to_json(r)::text as t from (select id, workflow, status, trigger, caller_account_id, caller, thread from runs) r
       union all select row_to_json(l)::text from (select id, kind, name, meta from logs) l`,
    );
    expect(dump.rows.some((r) => r.t.includes(marker))).toBe(false);

    const { rows } = await h.pg.query<{ kind: string; request_id: string; run_id: string; account_id: string; meta: unknown }>(
      `select kind, request_id, run_id, account_id, meta from logs where kind <> 'admin' order by id`,
    );
    expect(rows).toEqual([
      { kind: 'request', request_id: req.requestId, run_id: run.id, account_id: h.alice, meta: { trigger: 'api', via: 'session' } },
      { kind: 'run.state', request_id: req.requestId, run_id: run.id, account_id: h.alice, meta: { to: 'queued' } },
    ]);

    await waitUntil(() => changes.length > 0);
    expect(changes).toEqual([[run.id, 'queued']]);
  });

  it('refuses a workflow that does not exist with not_found', async () => {
    const h = await start();
    const error = await scoped(h, () => rejection(h.runtime.router.submit(request(sessionCaller(h.alice), 'no-such-workflow', {}))));
    expect(error.code).toBe('not_found');
    expect(await count(h, 'runs')).toBe(0);
  });

  it('refuses input that fails the schema, with the zod issues', async () => {
    const h = await start();
    const error = await scoped(h, () =>
      rejection(h.runtime.router.submit(request(sessionCaller(h.alice), 'monthly-sales-report', { month: 'October' }))),
    );
    expect(error.code).toBe('invalid_input');
    expect(error.details?.issues).toEqual([expect.objectContaining({ code: 'invalid_format', path: ['month'] })]);
    expect(await count(h, 'runs')).toBe(0);
  });

  it('refuses input over runtime.maxInputBytes, and input that is not JSON', async () => {
    const h = await start({ settings: { maxInputBytes: 64 } });
    const alice = sessionCaller(h.alice);
    const large = await scoped(h, () =>
      rejection(h.runtime.router.submit(request(alice, 'monthly-sales-report', { month: '2026-10', note: 'x'.repeat(64) }))),
    );
    expect(large.code).toBe('invalid_input');
    expect(large.details).toMatchObject({ reason: 'too_large', maxBytes: 64 });

    const notJson = await scoped(h, () => rejection(h.runtime.router.submit(request(alice, 'monthly-sales-report', 10n))));
    expect(notJson.code).toBe('invalid_input');
    expect(await count(h, 'runs')).toBe(0);
  });

  it('refuses more than router.startRate starts in a minute with rate_limited', async () => {
    const h = await start({ settings: { startRate: 2 } });
    const alice = sessionCaller(h.alice);
    const submit = () => h.runtime.router.submit(request(alice, 'monthly-sales-report', { month: '2026-10' }));
    await scoped(h, submit);
    await scoped(h, submit);
    const error = await scoped(h, () => rejection(submit()));
    expect(error.code).toBe('rate_limited');
    expect(error.details?.retryAfter).toMatch(/^\d+s$/);
    expect(await count(h, 'runs')).toBe(2);
  });

  it('gives back the start place of each failed submit, also for two submits at once', async () => {
    const h = await start({ settings: { startRate: 2 } });
    // The ghost account has the role, but no account row, so each insert fails.
    const ghost = ids('acc');
    h.roles.set(ghost, { appRoles: ['reporter'] });
    const submit = () =>
      scoped(h, () => rejection(h.runtime.router.submit(request(sessionCaller(ghost), 'monthly-sales-report', { month: '2026-10' }))));
    for (let batch = 0; batch < 2; batch += 1) {
      const errors = await Promise.all([submit(), submit()]);
      expect(errors.map((error) => error.code)).toEqual(['internal', 'internal']);
    }
  });

  it('acceptance 2: a repeated key k1 returns the same run with created false; different input fails with conflict', async () => {
    const h = await start();
    const alice = sessionCaller(h.alice);
    const submit = (input: unknown) =>
      scoped(h, () => h.runtime.router.submit(request(alice, 'monthly-sales-report', input, { idempotencyKey: 'k1' })));

    const first = await submit({ month: '2026-10' });
    expect(first.created).toBe(true);
    const again = await submit({ month: '2026-10' });
    expect(again.created).toBe(false);
    expect(again.run.id).toBe(first.run.id);
    expect(await count(h, 'runs')).toBe(1);
    // The repeat starts no run, so the executor gets the run one time only.
    expect(h.executor.enqueued.map((run) => run.runId)).toEqual([first.run.id]);

    const error = await rejection(submit({ month: '2026-11' }));
    expect(error.code).toBe('conflict');
    expect(await count(h, 'runs')).toBe(1);
  });

  it('acceptance 6 of the core contracts: the same account sends key k again, then with different input', async () => {
    const h = await start();
    const caller = sessionCaller(h.alice);
    const first = await scoped(h, () =>
      h.runtime.router.submit(request(caller, 'monthly-sales-report', { month: '2026-10', note: 'a' }, { idempotencyKey: 'k' })),
    );
    // The keys of the input in a different order are the same input.
    const repeat = await scoped(h, () =>
      h.runtime.router.submit(request(caller, 'monthly-sales-report', { note: 'a', month: '2026-10' }, { idempotencyKey: 'k' })),
    );
    expect(repeat).toMatchObject({ created: false, run: { id: first.run.id } });
    const error = await scoped(h, () =>
      rejection(h.runtime.router.submit(request(caller, 'monthly-sales-report', { month: '2026-10', note: 'b' }, { idempotencyKey: 'k' }))),
    );
    expect(error.code).toBe('conflict');
  });

  it('keeps the key of each account apart, and stores the HMAC of the keyed run', async () => {
    const h = await start();
    h.roles.set(h.bob, { appRoles: ['reporter'] });
    const input = { month: '2026-10' };
    const alice = await scoped(h, () =>
      h.runtime.router.submit(request(sessionCaller(h.alice), 'monthly-sales-report', input, { idempotencyKey: 'shared' })),
    );
    const bob = await scoped(h, () =>
      h.runtime.router.submit(request(sessionCaller(h.bob), 'monthly-sales-report', input, { idempotencyKey: 'shared' })),
    );
    expect(bob.created).toBe(true);
    expect(bob.run.id).not.toBe(alice.run.id);
    const plain = await scoped(h, () => h.runtime.router.submit(request(sessionCaller(h.alice), 'monthly-sales-report', input)));
    const { rows } = await h.pg.query<{ id: string; idempotency_key: string | null; idempotency_hash: Uint8Array | null }>(
      'select id, idempotency_key, idempotency_hash from runs',
    );
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(alice.run.id)?.idempotency_hash?.length).toBe(32);
    expect(byId.get(plain.run.id)).toMatchObject({ idempotency_key: null, idempotency_hash: null });
  });

  it('fails a repeated key with conflict when the workflow is different', async () => {
    const h = await start();
    h.roles.set(h.alice, { appRoles: ['reporter', 'analyst'] });
    const caller = sessionCaller(h.alice);
    await scoped(h, () => h.runtime.router.submit(request(caller, 'crm-export', {}, { idempotencyKey: 'k2' })));
    const error = await scoped(h, () =>
      rejection(h.runtime.router.submit(request(caller, 'monthly-sales-report', { month: '2026-10' }, { idempotencyKey: 'k2' }))),
    );
    expect(error.code).toBe('conflict');
  });

  it('gives back the start place of a repeated key', async () => {
    const h = await start({ settings: { startRate: 2 } });
    const alice = sessionCaller(h.alice);
    const req = () => request(alice, 'monthly-sales-report', { month: '2026-10' }, { idempotencyKey: 'k3' });
    await scoped(h, () => h.runtime.router.submit(req()));
    // Check 4 comes before check 5, so each repeat takes the second place. It then gives the place back.
    for (let repeat = 0; repeat < 3; repeat += 1) {
      expect((await scoped(h, () => h.runtime.router.submit(req()))).created).toBe(false);
    }
    const next = await scoped(h, () => h.runtime.router.submit(request(alice, 'monthly-sales-report', { month: '2026-11' })));
    expect(next.created).toBe(true);
  });

  it('creates runtime.idempotency-key on the first migrate, and keeps it at the next migrate', async () => {
    const h = await start();
    expect((await h.store.secrets.list()).map((secret) => secret.name)).not.toContain(IDEMPOTENCY_SECRET);
    const value = await h.store.internalKeys.use(IDEMPOTENCY_SECRET);
    expect(Buffer.from(value, 'base64').length).toBe(32);
    await createIdempotencySecret(h.store);
    expect(await h.store.internalKeys.use(IDEMPOTENCY_SECRET)).toBe(value);
  });

  it('keeps the run queued and returns it if the executor does not take it', async () => {
    const h = await start();
    h.executor.failEnqueue = true;
    const { run } = await scoped(h, () =>
      h.runtime.router.submit(request(sessionCaller(h.alice), 'monthly-sales-report', { month: '2026-10' })),
    );
    expect(run.status).toBe('queued');
    expect((await h.runtime.records.read(run.id))?.status).toBe('queued');
    expect(h.lines).toContainEqual(expect.objectContaining({ level: 'error', runId: run.id }));
  });
});

describe('router.startable', () => {
  it('lists each workflow whose permissions the caller holds, with its version and JSON Schema', async () => {
    const h = await start();
    const startable = await scoped(h, () => h.runtime.router.startable(sessionCaller(h.alice)));
    expect(startable).toEqual([
      {
        name: 'monthly-sales-report',
        description: 'Drafts the sales report of one month.',
        version: 2,
        inputSchema: expect.objectContaining({
          type: 'object',
          required: ['month'],
          properties: expect.objectContaining({ month: { type: 'string', pattern: '^\\d{4}-\\d{2}$' } }),
        }),
      },
    ]);
    expect(await scoped(h, () => h.runtime.router.startable(sessionCaller(h.bob)))).toEqual([]);
    // A grant narrows the permissions.
    expect(await scoped(h, () => h.runtime.router.startable(grantCaller(h.alice, ['crm:read'])))).toEqual([]);
  });
});

describe('runs.get', () => {
  it('acceptance 19: gives not_found to Bob, who has no wait to answer and is not an administrator', async () => {
    const h = await start();
    const { run } = await scoped(h, () =>
      h.runtime.router.submit(request(sessionCaller(h.alice), 'monthly-sales-report', { month: '2026-10' })),
    );

    const error = await scoped(h, () => rejection(h.runtime.runs.get(sessionCaller(h.bob), run.id)));
    expect(error.code).toBe('not_found');

    // The starter and an administrator in a session see the run.
    expect((await scoped(h, () => h.runtime.runs.get(sessionCaller(h.alice), run.id))).id).toBe(run.id);
    expect((await scoped(h, () => h.runtime.runs.get(sessionCaller(h.carol), run.id))).id).toBe(run.id);
    // An administrator through a client grant does not hold zelkova:runs-all.
    const grant = await scoped(h, () => rejection(h.runtime.runs.get(grantCaller(h.carol, ['zelkova:runs-all']), run.id)));
    expect(grant.code).toBe('not_found');
    // A run that does not exist looks the same as a run that the caller may not see.
    const missing = await scoped(h, () => rejection(h.runtime.runs.get(sessionCaller(h.alice), 'run_01JD3Q0000000000000000000A' as RunId)));
    expect(missing.code).toBe('not_found');
  });

  it('shows the result and the error of a finished run to the starter', async () => {
    const h = await start();
    const alice = sessionCaller(h.alice);
    const submit = () => scoped(h, () => h.runtime.router.submit(request(alice, 'monthly-sales-report', { month: '2026-10' })));
    const first = (await submit()).run;
    const second = (await submit()).run;
    const [q1, q2] = h.executor.enqueued;

    await h.executor.succeed(q1!, { draft: 'Sales rose.' });
    await h.runtime.records.transition({ id: q2!.runId, from: 'queued', to: 'running' });
    await h.runtime.records.transition({
      id: q2!.runId,
      from: 'running',
      to: 'failed',
      error: { code: 'source_unavailable', step: 'load', message: 'The CRM is down.' },
      retentionMs: 1000,
    });

    const succeeded = await scoped(h, () => h.runtime.runs.get(alice, first.id));
    expect(succeeded).toMatchObject({ status: 'succeeded', result: { draft: 'Sales rose.' } });
    expect(succeeded.startedAt).not.toBeNull();
    expect(succeeded.finishedAt).not.toBeNull();
    const failed = await scoped(h, () => h.runtime.runs.get(alice, second.id));
    expect(failed).toMatchObject({ status: 'failed', error: { code: 'source_unavailable', step: 'load', message: 'The CRM is down.' } });
    expect(failed.result).toBeUndefined();

    const row = await h.runtime.records.read(second.id);
    expect(row!.purge_after!.getTime() - row!.finished_at!.getTime()).toBe(1000);
  });
});

describe('the run record', () => {
  it('refuses a change that the table of transitions does not allow', async () => {
    const h = await start();
    const { run } = await scoped(h, () =>
      h.runtime.router.submit(request(sessionCaller(h.alice), 'monthly-sales-report', { month: '2026-10' })),
    );
    await h.executor.succeed(h.executor.enqueued[0]!, null);
    const error = await rejection(h.runtime.records.transition({ id: run.id, from: 'succeeded', to: 'running' }));
    expect(error.code).toBe('internal');
    expect((await h.runtime.records.read(run.id))?.status).toBe('succeeded');
  });

  it('drops a change whose from status does not hold, and writes a conflict entry', async () => {
    const h = await start();
    const { run } = await scoped(h, () =>
      h.runtime.router.submit(request(sessionCaller(h.alice), 'monthly-sales-report', { month: '2026-10' })),
    );
    const change = { id: run.id, workflow: 'monthly-sales-report', from: 'running', to: 'succeeded', retentionMs: 1 } as const;
    expect(await h.runtime.records.transition(change)).toBe(false);
    expect((await h.runtime.records.read(run.id))?.status).toBe('queued');
    await h.logger.flush();
    const { rows } = await h.pg.query<{ kind: string; workflow: string | null; meta: unknown }>(
      `select kind, workflow, meta from logs where kind = 'conflict'`,
    );
    // Outside the run scope, the caller gives the workflow, so the workflow filter finds the entry.
    expect(rows).toEqual([{ kind: 'conflict', workflow: 'monthly-sales-report', meta: { from: 'running', to: 'succeeded' } }]);
  });
});

describe('runs.list', () => {
  it('lists the caller own runs, newest first, with a cursor', async () => {
    const h = await start();
    const alice = sessionCaller(h.alice);
    const runIds: RunId[] = [];
    for (let i = 0; i < 5; i += 1) {
      runIds.push((await scoped(h, () => h.runtime.router.submit(request(alice, 'monthly-sales-report', { month: '2026-10' })))).run.id);
    }
    const newest = [...runIds].reverse();

    const first = await scoped(h, () => h.runtime.runs.list(alice, { limit: 2 }));
    expect(first.items.map((r) => r.id)).toEqual(newest.slice(0, 2));
    expect(first.next).toBeDefined();
    const second = await scoped(h, () => h.runtime.runs.list(alice, { limit: 2, cursor: first.next! }));
    expect(second.items.map((r) => r.id)).toEqual(newest.slice(2, 4));
    const third = await scoped(h, () => h.runtime.runs.list(alice, { limit: 2, cursor: second.next! }));
    expect(third.items.map((r) => r.id)).toEqual(newest.slice(4));
    expect(third.next).toBeUndefined();

    expect((await scoped(h, () => h.runtime.runs.list(sessionCaller(h.bob), {}))).items).toEqual([]);
    expect((await scoped(h, () => h.runtime.runs.list(alice, { status: 'succeeded' }))).items).toEqual([]);
    expect((await scoped(h, () => h.runtime.runs.list(alice, { workflow: 'crm-export' }))).items).toEqual([]);
    expect((await scoped(h, () => h.runtime.runs.list(alice, { waiting: 'mine' }))).items).toEqual([]);
  });

  it('lists all runs, or one account, only for an administrator in a session', async () => {
    const h = await start();
    const { run } = await scoped(h, () =>
      h.runtime.router.submit(request(sessionCaller(h.alice), 'monthly-sales-report', { month: '2026-10' })),
    );
    const carol = sessionCaller(h.carol);
    expect((await scoped(h, () => h.runtime.runs.list(carol, {}))).items).toEqual([]);
    expect((await scoped(h, () => h.runtime.runs.list(carol, { all: true }))).items.map((r) => r.id)).toEqual([run.id]);
    expect((await scoped(h, () => h.runtime.runs.list(carol, { account: h.alice }))).items.map((r) => r.id)).toEqual([run.id]);

    const bob = await scoped(h, () => rejection(h.runtime.runs.list(sessionCaller(h.bob), { all: true })));
    expect(bob.code).toBe('permission_denied');
    const grant = await scoped(h, () => rejection(h.runtime.runs.list(grantCaller(h.carol, ['zelkova:runs-all']), { all: true })));
    expect(grant.code).toBe('permission_denied');
  });

  it('issue 708: only the lists with all or account give the account of each run', async () => {
    const h = await start();
    const alice = sessionCaller(h.alice);
    const { run } = await scoped(h, () => h.runtime.router.submit(request(alice, 'monthly-sales-report', { month: '2026-10' })));
    expect(run.accountId).toBeUndefined();
    const carol = sessionCaller(h.carol);
    expect((await scoped(h, () => h.runtime.runs.list(carol, { all: true }))).items.map((r) => r.accountId)).toEqual([h.alice]);
    expect((await scoped(h, () => h.runtime.runs.list(carol, { account: h.alice }))).items.map((r) => r.accountId)).toEqual([h.alice]);
    // The own list and a read of one run leave the field out, also for an administrator.
    expect((await scoped(h, () => h.runtime.runs.list(alice, {}))).items.map((r) => 'accountId' in r)).toEqual([false]);
    expect('accountId' in (await scoped(h, () => h.runtime.runs.get(alice, run.id)))).toBe(false);
    expect('accountId' in (await scoped(h, () => h.runtime.runs.get(carol, run.id)))).toBe(false);
  });

  it('issue 47: gives up to LIST_LIMIT_MAX (200) runs on one page, the /v1 maximum', async () => {
    expect(LIST_LIMIT_MAX).toBe(200);
    const h = await start({ settings: { startRate: 1_000 } });
    const alice = sessionCaller(h.alice);
    for (let i = 0; i < LIST_LIMIT_MAX + 1; i += 1) {
      await scoped(h, () => h.runtime.router.submit(request(alice, 'monthly-sales-report', { month: '2026-10' })));
    }
    const first = await scoped(h, () => h.runtime.runs.list(alice, { limit: LIST_LIMIT_MAX }));
    expect(first.items).toHaveLength(LIST_LIMIT_MAX);
    expect(first.next).toBeDefined();
    const rest = await scoped(h, () => h.runtime.runs.list(alice, { limit: LIST_LIMIT_MAX, cursor: first.next! }));
    expect(rest.items).toHaveLength(1);
    expect(rest.next).toBeUndefined();
  });

  it('refuses a bad cursor, limit, status or account with invalid_input', async () => {
    const h = await start();
    const alice = sessionCaller(h.alice);
    for (const query of [
      { cursor: 'not-a-cursor' },
      { limit: 0 },
      { limit: LIST_LIMIT_MAX + 1 },
      { status: 'done' as RunStatus },
      { account: 'alice' },
    ]) {
      const error = await scoped(h, () => rejection(h.runtime.runs.list(alice, query)));
      expect(error.code).toBe('invalid_input');
    }
  });
});

describe('runs.settle and runs.onChange', () => {
  it('acceptance 22: resolves in about 2 seconds with the result, for a run that finishes in 2 seconds', async () => {
    // The in-memory engine executes the run. Its one step takes 2 seconds.
    const h = await start({ memory: {}, workflows: [QuickCall] });
    const alice = sessionCaller(h.alice);
    const { run } = await scoped(h, () => h.runtime.router.submit(request(alice, 'quick-call', {})));

    const startedAt = performance.now();
    const settled = await scoped(h, () => h.runtime.runs.settle(alice, run.id, 10_000));
    const elapsed = performance.now() - startedAt;

    expect(settled).toMatchObject({ id: run.id, status: 'succeeded', result: { draft: 'Sales rose.' } });
    expect(elapsed).toBeGreaterThan(1_500);
    expect(elapsed).toBeLessThan(3_500);
  });

  it('returns the current view after ms if the run does not settle, and refuses a run that the caller may not see', async () => {
    const h = await start();
    const alice = sessionCaller(h.alice);
    const { run } = await scoped(h, () => h.runtime.router.submit(request(alice, 'monthly-sales-report', { month: '2026-10' })));

    const view = await scoped(h, () => h.runtime.runs.settle(alice, run.id, 50));
    expect(view.status).toBe('queued');
    const error = await scoped(h, () => rejection(h.runtime.runs.settle(sessionCaller(h.bob), run.id, 50)));
    expect(error.code).toBe('not_found');
  });

  it('acceptance 38 and 39: with a known status, resolves when a queued run starts, and at once if the status already differs', async () => {
    const h = await start();
    const alice = sessionCaller(h.alice);
    const { run } = await scoped(h, () => h.runtime.router.submit(request(alice, 'monthly-sales-report', { month: '2026-10' })));

    const already = await scoped(h, () => h.runtime.runs.settle(alice, run.id, 10_000, 'running'));
    expect(already.status).toBe('queued');

    const startedAt = performance.now();
    const timer = setTimeout(() => void h.executor.host.records.transition({ id: run.id, from: 'queued', to: 'running' }), 300);
    try {
      const view = await scoped(h, () => h.runtime.runs.settle(alice, run.id, 10_000, 'queued'));
      expect(view.status).toBe('running');
      expect(performance.now() - startedAt).toBeLessThan(2_000);
    } finally {
      clearTimeout(timer);
    }
  });

  it('without a known status, does not resolve when a queued run starts', async () => {
    const h = await start();
    const alice = sessionCaller(h.alice);
    const { run } = await scoped(h, () => h.runtime.router.submit(request(alice, 'monthly-sales-report', { month: '2026-10' })));
    await h.executor.host.records.transition({ id: run.id, from: 'queued', to: 'running' });

    const startedAt = performance.now();
    const view = await scoped(h, () => h.runtime.runs.settle(alice, run.id, 1_200));
    expect(view.status).toBe('running');
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(1_100);
  });

  it('with a known status, resolves at once for a finished run, and refuses a status that does not exist', async () => {
    const h = await start();
    const alice = sessionCaller(h.alice);
    const { run } = await scoped(h, () => h.runtime.router.submit(request(alice, 'monthly-sales-report', { month: '2026-10' })));
    await h.executor.succeed(h.executor.enqueued[0]!, { month: '2026-10' });

    const startedAt = performance.now();
    const view = await scoped(h, () => h.runtime.runs.settle(alice, run.id, 10_000, 'succeeded'));
    expect(view.status).toBe('succeeded');
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    const error = await scoped(h, () => rejection(h.runtime.runs.settle(alice, run.id, 50, 'done' as RunStatus)));
    expect(error.code).toBe('invalid_input');
  });

  it('calls each onChange listener after each committed status change', async () => {
    const h = await start();
    expect(h.runtime.listening()).toBe(true);
    const changes: [RunId, RunStatus][] = [];
    h.runtime.runs.onChange((id, status) => changes.push([id, status]));
    h.runtime.runs.onChange(() => {
      throw new Error('A listener that throws does not stop the others.');
    });
    await scoped(h, () => h.runtime.router.submit(request(sessionCaller(h.alice), 'monthly-sales-report', { month: '2026-10' })));
    const queued = h.executor.enqueued[0]!;
    await h.executor.succeed(queued, 1);

    await waitUntil(() => changes.length >= 3);
    expect(changes).toEqual([
      [queued.runId, 'queued'],
      [queued.runId, 'running'],
      [queued.runId, 'succeeded'],
    ]);
  });
});

/** Waits until the check is true. The notifications of PGlite arrive after the commit. */
async function waitUntil(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error('The condition did not become true.');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

@Workflow({ name: 'outside-step', description: 'Waits outside a step forever.', input: z.object({}), version: 1, permissions: ['reports:run'] })
class OutsideStep {
  async run(): Promise<unknown> {
    await new Promise<never>(() => {});
    return null;
  }
}

describe('the in-memory engine at close', () => {
  it('issue 129: returns after closeTimeoutMs for a run that waits outside a step, and names the run', async () => {
    const h = await start({ memory: { closeTimeoutMs: 100 }, workflows: [OutsideStep] });
    const alice = sessionCaller(h.alice);
    const { run } = await scoped(h, () => h.runtime.router.submit(request(alice, 'outside-step', {})));
    // The first step moves the run to running. After it, the workflow code waits outside a step.
    await expect.poll(() => h.memory!.saved(run.id)?.steps.length ?? 0).toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const before = performance.now();
    await h.runtime.close();
    expect(performance.now() - before).toBeLessThan(1_000);
    expect(h.lines).toContainEqual(
      expect.objectContaining({
        level: 'warn',
        msg: 'The engine closed without the end of some runs. Each one waits outside a step.',
        runIds: [run.id],
      }),
    );
  });
});

describe('runtime.gauges', () => {
  it('counts the unfinished runs by status, and gives the age of the oldest queued run', async () => {
    const h = await start();
    expect(await h.runtime.gauges()).toEqual({ queued: 0, running: 0, waiting: 0, oldestQueuedSeconds: 0 });

    const alice = sessionCaller(h.alice);
    const submit = (month: string) => scoped(h, () => h.runtime.router.submit(request(alice, 'monthly-sales-report', { month })));
    const first = await submit('2026-09');
    const second = await submit('2026-10');
    await submit('2026-11');
    await h.pg.query(`update runs set created_at = now() - interval '90 seconds' where id = $1`, [first.run.id]);
    await h.pg.query(`update runs set status = 'running' where id = $1`, [second.run.id]);

    const gauges = await h.runtime.gauges();
    expect(gauges).toMatchObject({ queued: 2, running: 1, waiting: 0 });
    expect(gauges.oldestQueuedSeconds).toBeGreaterThanOrEqual(89);
    expect(gauges.oldestQueuedSeconds).toBeLessThan(120);
  });
});
