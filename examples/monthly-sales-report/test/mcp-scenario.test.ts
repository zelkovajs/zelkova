import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FileSystemAdapter, ZelkovaModule } from '@zelkovajs/core';
import type { ModelRequest } from '@zelkovajs/adapter-kit/contracts';
import { startTestInstance } from '@zelkovajs/core/testing';
import type { TestInstance } from '@zelkovajs/core/testing';

import { appModuleOptions } from '../src/app.module.js';
import { crmAdapter } from './support/crm-adapter.js';
import { PASSWORD, acceptInvite, mcp, send } from './support/http.js';
import type { Session } from './support/http.js';
import { ScriptedModel } from './support/scripted-model.js';

// The scenario of `docs/milestones/3-from-an-ai-assistant.md`: a person asks for the
// report from an AI assistant. The test starts the application module of the example on
// a local port with `startTestInstance`. It acts as Claude Code on `/mcp` with a bearer
// token, and as the console on `/v1` with a session. Only the model and the database
// server are replaced: the model by a script, the servers by PGlite.
// docs/milestones/3-from-an-ai-assistant.md runs the same scenario by hand with Claude.

const DRAFT = '# Sales summary for kr, 2026-11\n\nAcme led the month with 120,000. We sent a reminder for INV-2026-0912.';
const REMINDER = { customerId: 1, invoice: 'INV-2026-0912', message: 'Please pay the invoice INV-2026-0912 of 15,000.' };
const INPUT = { month: '2026-11', region: 'kr' };
const SAVED = 'monthly/kr/2026-11.md';

let dir: string;
let mount: string;
let crmDb: PGlite;
let instance: TestInstance;
let owner: Session;
let alice: Session;
let bob: Session;
let aliceToken: string;
const requests: ModelRequest[] = [];

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'zelkova-m3-'));
  mount = await mkdtemp(join(tmpdir(), 'zelkova-m3-reports-'));
  crmDb = await PGlite.create();
  await crmDb.exec(await readFile(new URL('../sql/sales.sql', import.meta.url), 'utf8'));

  // The application module of the example, with the embedded crm database and scripted
  // models. The run drafts with `private`. The scenario asks `default` nothing.
  const options = appModuleOptions(FileSystemAdapter.configure({ mount }));
  @ZelkovaModule({
    ...options,
    adapters: { ...options.adapters, 'crm-db': crmAdapter(crmDb) },
    models: {
      default: ScriptedModel.configure({ turns: [], onRequest: (request) => requests.push(request) }),
      private: ScriptedModel.configure({
        turns: [
          { toolCalls: [{ name: 'lookup_customer', input: { email: 'billing@acme.example' } }] },
          { toolCalls: [{ name: 'send_invoice_reminder', input: REMINDER }] },
          { text: DRAFT },
        ],
        onRequest: (request) => requests.push(request),
      }),
    },
  })
  class ScenarioModule {}

  // The owner signs in with a password only, so the test turns off the rule that asks
  // an owner for a second factor.
  instance = await startTestInstance(ScenarioModule, {
    cwd: dir,
    consoleRoot: null,
    env: { ZELKOVA__MCP__QUICK_RUN_WAIT: '1s', ZELKOVA__IDENTITY__REQUIRE_MFA_FOR_ADMINS: 'false' },
  });

  // The owner invites Alice and Bob with their roles, as on the People page.
  const invited = await instance.app.modules()!.identity.createOwner({ email: 'owner@example.com', displayName: 'Owner' });
  owner = await acceptInvite(instance.url, invited.inviteUrl);
  const invite = async (email: string, displayName: string, role: string): Promise<Session> => {
    const response = await send(owner, 'POST', '/v1/admin/accounts', { email, displayName, appRoles: [role] });
    expect(response.status).toBe(201);
    return acceptInvite(instance.url, response.body.inviteUrl as string);
  };
  alice = await invite('alice@example.com', 'Alice', 'sales-analyst');
  bob = await invite('bob@example.com', 'Bob', 'report-approver');

  // Alice connects her MCP client: the OAuth flow with the sign-in and the consent.
  aliceToken = (await instance.accessToken({ email: 'alice@example.com', password: PASSWORD, resource: 'mcp' })).accessToken;
}, 60_000);

afterAll(async () => {
  await instance?.close();
  await crmDb?.close();
  await rm(dir, { recursive: true, force: true });
  await rm(mount, { recursive: true, force: true });
});

/** Sends one JSON-RPC request as the MCP client of Alice, and returns the JSON-RPC body. */
async function rpc(method: string, params: Record<string, unknown>) {
  return (await mcp(instance.url, aliceToken, method, params)).body;
}

/** Calls `tasks/get` until `done` is true for the task, for up to 10 seconds. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each test reads the task fields that it checks.
async function taskUntil(taskId: string, done: (task: Record<string, any>) => boolean) {
  const end = Date.now() + 10_000;
  for (;;) {
    const task = (await rpc('tasks/get', { taskId }))['result'];
    if (done(task) || Date.now() > end) return task;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** The rows of the invoice_reminders table. */
async function reminderRows() {
  return (await crmDb.query('select customer_id, invoice, message from invoice_reminders order by id')).rows;
}

describe('milestone 3 scenario: from an AI assistant', () => {
  it('Alice asks for the report over MCP, approves the reminder in the console, Bob approves the report, and Alice reads the result', async () => {
    // The MCP client lists the workflows that Alice may start.
    const listed = await rpc('tools/list', {});
    const names = (listed['result'].tools as Array<{ name: string }>).map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(['monthly-sales-report', 'read-report']));

    // The tool call starts a run. The run waits, so the call returns a task.
    const called = (await rpc('tools/call', { name: 'monthly-sales-report', arguments: INPUT }))['result'];
    expect(called.resultType).toBe('task');
    const taskId = called.taskId as string;
    const link = `${instance.url}/runs/${taskId}`;

    // The model looked up Acme and asked for the reminder. Only a person approves it.
    const reminder = await taskUntil(taskId, (task) => task.status !== 'working');
    expect(reminder.status).toBe('input_required');
    expect(reminder.statusMessage).toContain('send_invoice_reminder');
    expect(reminder.statusMessage).toContain(link);
    const [reminderWait, request] = Object.entries(reminder.inputRequests)[0] as [string, { params: Record<string, unknown> }];
    expect(request.params).toMatchObject({ mode: 'url', url: link, elicitationId: reminderWait });

    // The MCP client cannot approve. Its response to the link changes nothing, and a
    // response with an answer is refused.
    expect((await rpc('tasks/update', { taskId, inputResponses: { [reminderWait]: { action: 'accept' } } }))['result']).toMatchObject({
      resultType: 'complete',
    });
    const forged = await rpc('tasks/update', { taskId, inputResponses: { [reminderWait]: { action: 'accept', content: { approve: true } } } });
    expect(forged['error'].data.error.code).toBe('permission_denied');
    expect((await rpc('tasks/get', { taskId }))['result'].status).toBe('input_required');
    expect(await reminderRows()).toEqual([]);

    // Alice opens the link and approves in the console, with her session.
    const seen = await send(alice, 'GET', `/v1/runs/${taskId}`);
    expect(seen.body.wait).toMatchObject({ id: reminderWait, mayAnswer: true });
    const approved = await send(alice, 'POST', `/v1/runs/${taskId}/answer`, { waitId: reminderWait, value: { approve: true } });
    expect(approved.status).toBe(200);

    // The tool ran, and the model wrote the draft. The task stays open for the second wait.
    const report = await taskUntil(taskId, (task) => task.status !== 'working' && task.inputRequests?.[reminderWait] === undefined);
    expect(report.status).toBe('input_required');
    expect(report.statusMessage).toContain('Publish the kr report for 2026-11?');
    const [reportWait, reportRequest] = Object.entries(report.inputRequests)[0] as [string, { params: Record<string, unknown> }];
    expect(reportRequest.params).toMatchObject({ mode: 'url', url: link });
    expect(await reminderRows()).toEqual([{ customer_id: 1, invoice: REMINDER.invoice, message: REMINDER.message }]);

    // Bob approves the report in the console.
    const answered = await send(bob, 'POST', `/v1/runs/${taskId}/answer`, { waitId: reportWait, value: { approve: true } });
    expect(answered.status).toBe(200);

    // The MCP client of Alice reads the result.
    const done = await taskUntil(taskId, (task) => task.status !== 'working' && task.status !== 'input_required');
    expect(done.status).toBe('completed');
    expect(done.result.isError).toBe(false);
    expect(done.result.structuredContent).toEqual({ status: 'published', path: SAVED });
    expect(await readFile(join(mount, SAVED), 'utf8')).toBe(DRAFT);

    // Three model turns: the lookup, the reminder and the draft. The waits asked the model nothing.
    expect(requests).toHaveLength(3);
    expect(requests[0]?.tools?.map((tool) => tool.name)).toEqual(['lookup_customer', 'send_invoice_reminder']);
    expect(JSON.stringify(requests[1])).toContain('INV-2026-0912');
  });

  it('a model that nobody allowed fails the run with model_not_allowed', async () => {
    const disallowed = await send(owner, 'PUT', '/v1/admin/models/private', { allowed: false });
    expect(disallowed.status).toBe(204);
    try {
      const called = (await rpc('tools/call', { name: 'monthly-sales-report', arguments: INPUT }))['result'];
      // The run fails before the first model turn. A slow run gives a task first.
      const outcome =
        called.resultType === 'task'
          ? (await taskUntil(called.taskId as string, (task) => task.status === 'failed' || task.status === 'completed')).error
          : called;
      expect(JSON.stringify(outcome)).toContain('model_not_allowed');
      expect(requests).toHaveLength(3);
    } finally {
      expect((await send(owner, 'PUT', '/v1/admin/models/private', { allowed: true })).status).toBe(204);
    }
  });

  it('a revoked grant gets 401 on /mcp', async () => {
    expect((await mcp(instance.url, aliceToken, 'tools/list', {})).status).toBe(200);

    // Alice revokes the access of the client on the Connections page.
    const grants = await send(alice, 'GET', '/v1/me/grants');
    const grant = (grants.body.items as Array<{ id: string; clientId: string; revokedAt: string | null }>).find(
      (item) => item.clientId === instance.clientId && item.revokedAt === null,
    );
    expect(grant).toBeDefined();
    expect((await send(alice, 'DELETE', `/v1/me/grants/${grant!.id}`)).status).toBe(204);

    expect((await mcp(instance.url, aliceToken, 'tools/list', {})).status).toBe(401);
  });
});
