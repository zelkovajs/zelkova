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
import { acceptInvite, send } from './support/http.js';
import type { Session } from './support/http.js';
import { MemoryChat } from './support/memory-chat.js';
import { ScriptedModel } from './support/scripted-model.js';

// The milestone 4 scenario of WHITEPAPER.md, section Milestones: every night, and from
// Slack. The test starts the application module of the example on a local port with
// `startTestInstance`. A chat service adapter of the adapter kit connects a chat platform in
// memory, not Slack. Only the model and the database server are replaced: the model by a
// script, the servers by PGlite.
// docs/milestones/4-every-night-and-from-slack.md runs the same scenario by hand with Slack.

const NIGHTLY = '# Sales summary for kr\n\nAcme led the month with 120,000.';
const DRAFT = '# Sales summary for kr, 2026-11\n\nAcme led the month with 120,000.';
const SAVED = 'monthly/kr/2026-11.md';
/** A thread of a channel, where Alice asks for the report. */
const THREAD = 'C-sales:1764547200.000100';

let dir: string;
let mount: string;
let crmDb: PGlite;
let instance: TestInstance;
let owner: Session;
let alice: Session;
let bob: Session;
const requests: ModelRequest[] = [];

/** The JSON text of one chat action of the model. The input of a proposal is JSON text too. */
const chatAction = (action: Record<string, unknown>): string => JSON.stringify(action);

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'zelkova-m4-'));
  mount = await mkdtemp(join(tmpdir(), 'zelkova-m4-reports-'));
  crmDb = await PGlite.create();
  await crmDb.exec(await readFile(new URL('../sql/sales.sql', import.meta.url), 'utf8'));

  // The application module of the example, with the embedded crm database and scripted
  // models. The models answer in this order: `private` drafts the nightly run, `default`
  // gives the chat proposal of Alice, and `private` drafts her run.
  const options = appModuleOptions(FileSystemAdapter.configure({ mount }));
  @ZelkovaModule({
    ...options,
    adapters: { ...options.adapters, 'crm-db': crmAdapter(crmDb) },
    models: {
      default: ScriptedModel.configure({
        turns: [{ text: chatAction({ action: 'propose', workflow: 'monthly-sales-report', input: JSON.stringify({ month: '2026-11', region: 'kr' }) }) }],
        onRequest: (request) => requests.push(request),
      }),
      private: ScriptedModel.configure({
        turns: [{ text: NIGHTLY }, { text: DRAFT }],
        onRequest: (request) => requests.push(request),
      }),
    },
  })
  class ScenarioModule {}

  // The owner signs in with a password only, so the test turns off the rule that asks
  // an owner for a second factor.
  instance = await startTestInstance(ScenarioModule, { cwd: dir, consoleRoot: null, env: { ZELKOVA__IDENTITY__REQUIRE_MFA_FOR_ADMINS: 'false' } });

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
}, 60_000);

afterAll(async () => {
  await instance?.close();
  await crmDb?.close();
  await rm(dir, { recursive: true, force: true });
  await rm(mount, { recursive: true, force: true });
});

/** Reads the run as `session` until `done` is true for it, for up to 10 seconds. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each test reads the run fields that it checks.
async function runUntil(session: Session, runId: string, done: (run: Record<string, any>) => boolean) {
  const end = Date.now() + 10_000;
  for (;;) {
    const run = (await send(session, 'GET', `/v1/runs/${runId}`)).body;
    if (done(run) || Date.now() > end) return run;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Calls `read` until it returns a value, for up to 10 seconds. */
async function until<T>(read: () => Promise<T | undefined>): Promise<T> {
  const end = Date.now() + 10_000;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > end) throw new Error('The value did not arrive in 10 seconds.');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * Links the platform user to the account of `session` with the six-digit code: the user
 * sends a message and gets a link, the person confirms the link on the web with a session,
 * and the user sends the code.
 */
async function link(chat: MemoryChat, session: Session, thread: string, platformUser: string): Promise<void> {
  const before = chat.count(thread);
  chat.say(thread, platformUser, 'hello');
  const offer = await chat.waitFor(thread, before);
  expect(offer.link?.url).toMatch(/^http/);
  const token = offer.link!.url.slice(offer.link!.url.lastIndexOf('/') + 1);

  expect((await send(session, 'GET', `/v1/me/link-challenges/${token}`)).status).toBe(200);
  const confirmed = await send(session, 'POST', `/v1/me/link-challenges/${token}/confirm`);
  expect(confirmed.status).toBe(200);

  chat.say(thread, platformUser, confirmed.body.code as string);
  expect((await chat.waitFor(thread, before + 1)).text).toContain('Your chat account is now linked to your Zelkova account.');
}

describe('milestone 4 scenario: every night, and from Slack', () => {
  it('a schedule at 02:00 in Asia/Seoul starts a run as the service account', async () => {
    const created = await send(owner, 'POST', '/v1/admin/service-accounts', {
      serviceName: 'nightly-reports',
      displayName: 'Nightly reports',
      appRoles: ['sales-analyst'],
    });
    expect(created.status).toBe(201);
    const serviceAccount = created.body.id as string;

    const schedule = await send(owner, 'POST', '/v1/admin/schedules', {
      name: 'nightly-kr-report',
      workflow: 'monthly-sales-report',
      input: { region: 'kr', sendReminders: false },
      when: { cron: '0 2 * * *', timezone: 'Asia/Seoul' },
      runAs: serviceAccount,
    });
    expect(schedule.status).toBe(201);

    // "Fire now" in the console. The unit test checks the firing at 02:00 with the test clock.
    const fired = await send(owner, 'POST', `/v1/admin/schedules/${schedule.body.id}/fire`);
    expect(fired.status).toBe(200);
    expect(fired.body.outcome).toBe('started');
    const runId = fired.body.runId as string;

    const run = await runUntil(owner, runId, (r) => r.status === 'waiting');
    expect(run).toMatchObject({ workflow: 'monthly-sales-report', workflowVersion: 6, trigger: 'schedule', status: 'waiting' });
    // The logger writes its entries in batches, so the test reads the log until the entry is there.
    const request = await until(async () => (await send(owner, 'GET', `/v1/admin/logs?run=${runId}&kind=request`)).body.items[0]);
    expect(request.accountId).toBe(serviceAccount);

    // The nightly run gives the model no action tool, so it waits only for the report approver.
    expect(requests).toHaveLength(1);
    expect(requests[0]?.tools?.map((tool) => tool.name)).toEqual(['lookup_customer']);
  });

  it('a revoked adapter registration stops the kit', async () => {
    const registered = await send(owner, 'POST', '/v1/admin/adapters', { name: 'memory-chat-revoked', provider: 'memory' });
    expect(registered.status).toBe(201);
    const chat = new MemoryChat({ url: instance.url, credential: registered.body.credential as string, outboxWait: '1s' });
    const running = chat.run();

    expect((await send(owner, 'DELETE', `/v1/admin/adapters/${registered.body.registration.id}`)).status).toBe(204);

    await expect(running).rejects.toMatchObject({ status: 401 });
  });

  it('Alice and Bob link their chat accounts, Alice starts the report in a thread, and Bob approves it there', async () => {
    const registered = await send(owner, 'POST', '/v1/admin/adapters', { name: 'memory-chat', provider: 'memory' });
    expect(registered.status).toBe(201);
    const chat = new MemoryChat({ url: instance.url, credential: registered.body.credential as string, outboxWait: '1s' });
    const running = chat.run();
    running.catch(() => {});

    try {
      await link(chat, alice, THREAD, 'U-alice');
      await link(chat, bob, 'D-bob', 'U-bob');

      // Alice asks in the thread. The reply is a proposal with the month and the region.
      const asked = chat.count(THREAD);
      chat.say(THREAD, 'U-alice', 'November sales for Korea');
      const proposal = await chat.waitFor(THREAD, asked);
      expect(proposal.text).toContain('monthly-sales-report');
      expect(proposal.text).toContain('2026-11');
      expect(proposal.text).toContain('kr');
      expect(JSON.stringify(requests[1])).toContain('November sales for Korea');

      // Alice presses Start. One run starts, with the trigger `chat`.
      const pressed = chat.count(THREAD);
      chat.press(proposal, 'U-alice', 'Start');
      const question = await chat.waitFor(THREAD, pressed, (post) => post.buttons !== undefined);
      const runs = (await send(alice, 'GET', '/v1/runs')).body.items as Array<{ id: string; trigger: string }>;
      const chatRuns = runs.filter((r) => r.trigger === 'chat');
      expect(chatRuns).toHaveLength(1);
      const runId = chatRuns[0]!.id;
      expect((await chat.waitFor(THREAD, pressed, (post) => post.text.includes(runId))).buttons).toBeUndefined();

      // The approval question arrives in the same thread, with buttons.
      expect(question.text).toContain('Publish the kr report for 2026-11?');
      expect(question.buttons?.map((b) => b.label)).toEqual(['Yes', 'No']);

      // A second press of Start starts no second run.
      const again = chat.count(THREAD);
      chat.press(proposal, 'U-alice', 'Start');
      expect((await chat.waitFor(THREAD, again)).text).toBe('This proposal is not open any more. Tell me again what you want to run.');

      // Alice cannot approve her own report.
      const own = chat.count(THREAD);
      chat.press(question, 'U-alice', 'Yes');
      expect((await chat.waitFor(THREAD, own)).text).toBe('You cannot answer this question.');
      expect((await send(alice, 'GET', `/v1/runs/${runId}`)).body.status).toBe('waiting');

      // Bob presses Yes in the thread. The result arrives in the same thread.
      const approved = chat.count(THREAD);
      chat.press(question, 'U-bob', 'Yes');
      expect((await chat.waitFor(THREAD, approved)).text).toBe('I sent your answer to the run.');
      await chat.waitFor(THREAD, approved, (post) => post.text.includes(SAVED));
      const done = await runUntil(alice, runId, (r) => r.status === 'succeeded');
      expect(done.result).toEqual({ status: 'published', path: SAVED });
      expect(await readFile(join(mount, SAVED), 'utf8')).toBe(DRAFT);
      expect(requests).toHaveLength(3);
      // Each post of the thread arrived once.
      expect(chat.count(THREAD)).toBe(approved + 2);
    } finally {
      await chat.stop().catch(() => {});
    }
  });
});
