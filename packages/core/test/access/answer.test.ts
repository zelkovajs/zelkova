import { describe, expect, it } from 'vitest';

import type { AccountId, Caller } from '../../src/contracts/index.js';

import { defineRoles } from '../../src/access/index.js';
import type { AnswerRule } from '../../src/access/index.js';
import { ALICE, BOB, CAROL, DAVE, declared, grantCaller, sessionCaller, startAccess } from './support/fakes.js';

const roles = defineRoles({
  'report-approver': ['reports:approve', 'reports:read'],
});

const declaredPermissions = declared({
  'reports:approve': ['workflow:monthly-sales-report'],
  'reports:read': ['tool:report-read'],
});

function adapterCaller(accountId: AccountId): Caller {
  return {
    accountId,
    accountKind: 'person',
    via: { kind: 'adapter', adapterId: 'uad_01JD3Q00000000000000000000', platformUserId: 'U1' },
  };
}

async function start() {
  const f = await startAccess({ roles, declared: declaredPermissions });
  f.roles.set(BOB, {});
  f.roles.set(CAROL, { appRoles: ['report-approver'] });
  f.roles.set(DAVE, { appRoles: ['report-approver'] });
  f.roles.set(ALICE, { systemRole: 'admin' });
  const mayAnswer = (caller: Caller, rule: AnswerRule, starter: AccountId) =>
    f.access.scope(() => f.access.mayAnswer(caller, rule, starter));
  return { ...f, mayAnswer };
}

describe('mayAnswer', () => {
  it('acceptance 14: with excludeStarter, only a different holder of the permission may answer', async () => {
    const f = await start();
    const rule: AnswerRule = { permission: 'reports:approve', excludeStarter: true };
    expect(await f.mayAnswer(sessionCaller(CAROL), rule, CAROL)).toBe(false);
    expect(await f.mayAnswer(sessionCaller(DAVE), rule, CAROL)).toBe(true);
    // zelkova:runs-all does not let an administrator answer.
    expect(await f.mayAnswer(sessionCaller(ALICE), rule, CAROL)).toBe(false);
  });

  it('acceptance 16: with humanOnly, an answer through an MCP grant is refused, and an answer through the console is accepted', async () => {
    const f = await start();
    const rule: AnswerRule = { starter: true, humanOnly: true };
    expect(await f.mayAnswer(grantCaller(BOB, ['reports:read']), rule, BOB)).toBe(false);
    expect(await f.mayAnswer(sessionCaller(BOB), rule, BOB)).toBe(true);
  });

  it('lets only the active starter answer a starter rule', async () => {
    const f = await start();
    const rule: AnswerRule = { starter: true };
    expect(await f.mayAnswer(sessionCaller(BOB), rule, BOB)).toBe(true);
    // A starter rule does not need a person: a client grant may answer it.
    expect(await f.mayAnswer(grantCaller(BOB, []), rule, BOB)).toBe(true);
    expect(await f.mayAnswer(sessionCaller(CAROL), rule, BOB)).toBe(false);
    expect(await f.mayAnswer(sessionCaller(ALICE), rule, BOB)).toBe(false);

    f.roles.set(BOB, { status: 'suspended' });
    expect(await f.mayAnswer(sessionCaller(BOB), rule, BOB)).toBe(false);
  });

  it('lets only that active account answer an account rule, also when it did not start the run', async () => {
    const f = await start();
    const rule: AnswerRule = { account: BOB, humanOnly: true };
    expect(await f.mayAnswer(sessionCaller(BOB), rule, CAROL)).toBe(true);
    // The starter and an administrator are not the account.
    expect(await f.mayAnswer(sessionCaller(CAROL), rule, CAROL)).toBe(false);
    expect(await f.mayAnswer(sessionCaller(ALICE), rule, CAROL)).toBe(false);
    expect(await f.mayAnswer(grantCaller(BOB, []), rule, CAROL)).toBe(false);

    f.roles.set(BOB, { status: 'suspended' });
    expect(await f.mayAnswer(sessionCaller(BOB), rule, CAROL)).toBe(false);
  });

  it('lets a holder of the permission answer, and the starter too without excludeStarter', async () => {
    const f = await start();
    const rule: AnswerRule = { permission: 'reports:approve' };
    expect(await f.mayAnswer(sessionCaller(CAROL), rule, CAROL)).toBe(true);
    expect(await f.mayAnswer(sessionCaller(DAVE), rule, CAROL)).toBe(true);
  });

  it('refuses a caller without the permission', async () => {
    const f = await start();
    const rule: AnswerRule = { permission: 'reports:approve' };
    expect(await f.mayAnswer(sessionCaller(BOB), rule, CAROL)).toBe(false);
    // A grant scope without the permission narrows it away.
    expect(await f.mayAnswer(grantCaller(DAVE, ['reports:read']), rule, CAROL)).toBe(false);

    f.roles.set(DAVE, { status: 'suspended', appRoles: ['report-approver'] });
    expect(await f.mayAnswer(sessionCaller(DAVE), rule, CAROL)).toBe(false);
  });

  it('with humanOnly, accepts a session or a chat service adapter, and refuses a grant, a service credential, a schedule and a service account', async () => {
    const f = await start();
    const rule: AnswerRule = { permission: 'reports:approve', humanOnly: true };
    expect(await f.mayAnswer(sessionCaller(DAVE), rule, CAROL)).toBe(true);
    expect(await f.mayAnswer(adapterCaller(DAVE), rule, CAROL)).toBe(true);
    expect(await f.mayAnswer(grantCaller(DAVE, ['reports:approve']), rule, CAROL)).toBe(false);
    expect(await f.mayAnswer({ accountId: DAVE, accountKind: 'person', via: { kind: 'service-credentials' } }, rule, CAROL)).toBe(
      false,
    );
    expect(
      await f.mayAnswer(
        { accountId: DAVE, accountKind: 'person', via: { kind: 'schedule', scheduleId: 'sch_01JD3Q00000000000000000000' } },
        rule,
        CAROL,
      ),
    ).toBe(false);
    expect(await f.mayAnswer({ ...adapterCaller(DAVE), accountKind: 'service' }, rule, CAROL)).toBe(false);
  });

  it('writes no access.denied entry for a refusal', async () => {
    const f = await start();
    expect(await f.mayAnswer(sessionCaller(BOB), { permission: 'reports:approve' }, CAROL)).toBe(false);
    expect(f.entries).toEqual([]);
  });
});
