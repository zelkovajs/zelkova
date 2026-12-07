import { startTestInstance } from '@zelkovajs/core/testing';
import type { TestInstance } from '@zelkovajs/core/testing';
import type { InvitedAccount } from '@zelkovajs/core/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AppModule } from '../src/app.module.js';
import { ApiError, acceptInvitation, answer, followRun, request, runsWaitingForMe, signIn, startRun } from '../src/client.js';

// The test starts the application of the example with `startTestInstance`, on a local
// port. The client then calls the HTTP API as a separate program does.

const PASSWORD = 'correct horse battery';

let instance: TestInstance | undefined;

beforeAll(async () => {
  // The owner Ada signs in with a password only, so the test turns off the rule that
  // asks an owner for a second factor.
  instance = await startTestInstance(AppModule, { consoleRoot: null, env: { ZELKOVA__IDENTITY__REQUIRE_MFA_FOR_ADMINS: 'false' } });
  // Ada is the owner and a requester. She invites Bob as an approver.
  const { inviteUrl } = await instance.app.modules()!.identity.createOwner({
    email: 'ada@example.com',
    displayName: 'Ada',
    appRoles: ['requester'],
  });
  const ada = await acceptInvitation(instance.url, tokenOf(inviteUrl), PASSWORD);
  const bob = await request<InvitedAccount>(ada, 'POST', '/v1/admin/accounts', {
    body: { email: 'bob@example.com', displayName: 'Bob', appRoles: ['approver'] },
  });
  await acceptInvitation(instance.url, tokenOf(bob.body.inviteUrl), PASSWORD);
});

afterAll(async () => {
  await instance?.close();
});

function tokenOf(inviteUrl: string): string {
  return inviteUrl.slice(inviteUrl.lastIndexOf('/') + 1);
}

describe('a program that calls a workflow through the HTTP API', () => {
  it('starts a run, follows it to the wait, answers as an approver and reads the result', async () => {
    const url = instance!.url;
    // #region flow
    // Ada starts a run. A retry with the same key returns the same run.
    const ada = await signIn(url, 'ada@example.com', PASSWORD);
    const input = { amount: 120, purpose: 'Train ticket' };
    const first = await startRun(ada, 'expense-approval', input, 'expense-2026-001');
    const retry = await startRun(ada, 'expense-approval', input, 'expense-2026-001');
    expect(first.created).toBe(true);
    expect(first.location).toBe(`/v1/runs/${first.run.id}`);
    expect(retry.created).toBe(false);
    expect(retry.run.id).toBe(first.run.id);

    // The run stops at the wait. Ada sees the question, but she may not answer it.
    const waiting = await followRun(ada, first.run);
    expect(waiting.status).toBe('waiting');
    expect(waiting.wait?.question).toBe('Approve an expense of 120 for "Train ticket"?');
    expect(waiting.wait?.mayAnswer).toBe(false);

    // Bob finds the runs that wait for him, and answers the wait.
    const bob = await signIn(url, 'bob@example.com', PASSWORD);
    const [open] = await runsWaitingForMe(bob);
    expect(open?.id).toBe(first.run.id);
    expect(open?.wait?.mayAnswer).toBe(true);
    await answer(bob, open!, true);

    // Ada follows the run to the end, and reads the result.
    const done = await followRun(ada, waiting);
    expect(done.status).toBe('succeeded');
    expect(done.result).toEqual({ amount: 120, approved: true });
    // #endregion flow
  });

  it('refuses an input that does not match the schema of the workflow', async () => {
    const ada = await signIn(instance!.url, 'ada@example.com', PASSWORD);
    const refused = await startRun(ada, 'expense-approval', { amount: -5 }, 'expense-2026-002').catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ApiError);
    expect((refused as ApiError).status).toBe(400);
    expect((refused as ApiError).code).toBe('invalid_input');
  });

  it('refuses an answer from a person who may not answer', async () => {
    const ada = await signIn(instance!.url, 'ada@example.com', PASSWORD);
    const { run } = await startRun(ada, 'expense-approval', { amount: 9, purpose: 'Coffee' }, 'expense-2026-003');
    const waiting = await followRun(ada, run);
    const refused = await answer(ada, waiting, true).catch((error: unknown) => error);
    expect((refused as ApiError).code).toBe('permission_denied');
  });

  it('refuses an Authorization header that is not a Bearer token', async () => {
    const response = await fetch(new URL('/v1/workflows', instance!.url), { headers: { authorization: 'Basic YWRhOnNlY3JldA==' } });
    expect(response.status).toBe(401);
    const body = (await response.json()) as { error: { code: string; details: { reason: string } } };
    expect(body.error.code).toBe('unauthenticated');
    expect(body.error.details.reason).toBe('unsupported_credential');
  });

  it('refuses a cookie write without the Origin header', async () => {
    const ada = await signIn(instance!.url, 'ada@example.com', PASSWORD);
    const response = await fetch(new URL('/v1/workflows/expense-approval/runs', instance!.url), {
      method: 'POST',
      headers: { cookie: ada.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ input: { amount: 1, purpose: 'Pen' } }),
    });
    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: { code: string; details: { reason: string } } };
    expect(body.error.details.reason).toBe('origin');
  });
});
