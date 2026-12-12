import { afterEach, describe, expect, it } from 'vitest';

import type { Caller, Reply, RunId, RunOutboxItem, ThreadRef } from '../../src/contracts/index.js';
import { RELOGIN_PREFIX } from '../../src/contracts/index.js';
import { chatContribution } from '../../src/chat/index.js';
import { encodeBlob, runRetention } from '../../src/store/index.js';
import { PUBLIC_URL, newChatHarness, say, script } from './support/harness.js';
import type { ChatHarness } from './support/harness.js';

// SPECS.md, section "Chat session manager": the relays, the outbox and the answer flow.
// Acceptance tests 9, 10 and 11. The model is scripted.

const DAY_MS = 24 * 60 * 60_000;
// PGlite and the application start in each test, which takes several seconds on a busy machine.
const TIMEOUT_MS = 30_000;
const POLL_MS = 10_000;

let harness: ChatHarness | undefined;

afterEach(async () => {
  await harness?.close();
  harness = undefined;
}, TIMEOUT_MS);

async function open(config: Record<string, unknown> = {}): Promise<ChatHarness> {
  harness = await newChatHarness(config);
  return harness;
}

const THREAD = 'C1:1700000000.0001';

/** A person linked as the Slack user, and the caller of the Slack adapter for that person. */
async function slackUser(h: ChatHarness, person: Caller, platformUserId: string): Promise<Caller> {
  await h.link(person, platformUserId);
  return h.modules.identity.authenticate.adapter(h.credential, platformUserId);
}

/** Alice starts the workflow from the Slack thread, through the chat session manager. */
async function startFromChat(h: ChatHarness, workflow: string): Promise<{ alice: Caller; thread: ThreadRef; runId: RunId }> {
  const alice = await slackUser(h, h.alice, 'U1');
  const thread = { adapterId: h.adapterId, thread: THREAD };
  script.replies.push(say({ action: 'propose', workflow, input: {} }));
  expect((await h.send(alice, thread, { kind: 'text', text: `run ${workflow}` })).kind).toBe('confirm');
  const started = await h.send(alice, thread, { kind: 'text', text: 'yes' });
  expect(started.kind).toBe('started');
  return { alice, thread, runId: (started as Extract<Reply, { kind: 'started' }>).runId };
}

/** The next items of the outbox of the Slack adapter after the cursor. Without the notices, each item is a run item. */
async function next(h: ChatHarness, after: string | null = null): Promise<RunOutboxItem[]> {
  return (await h.modules.chat.outbox(h.adapterId, after, POLL_MS)).items as RunOutboxItem[];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each test reads the columns that it selects.
async function rows(h: ChatHarness, query: string, params: unknown[] = []): Promise<any[]> {
  return (await h.db.pg.query(query, params)).rows;
}

describe('the relays', () => {
  it('gives one question item for a wait, also when the relay runs again, and encrypts it', async () => {
    const h = await open();
    const { runId } = await startFromChat(h, 'send-report');
    const [item, ...rest] = await next(h);
    expect(rest).toEqual([]);
    expect(item).toMatchObject({
      thread: THREAD,
      runId,
      kind: 'question',
      text: 'Send the report?',
      question: { humanOnly: false, consoleUrl: `${PUBLIC_URL}/runs/${runId}` },
    });
    expect(item!.question!.answerSchema).toMatchObject({ type: 'object', properties: { approve: { type: 'boolean' } } });
    await h.modules.chat.sweep();
    await h.modules.chat.sweep();
    const stored = await rows(h, 'select seq, event, item_enc from chat_outbox');
    expect(stored).toHaveLength(1);
    expect(String(stored[0].seq)).toBe(item!.id);
    expect(stored[0].event).toBe(`wait:${item!.question!.waitId}`);
    expect(Buffer.from(stored[0].item_enc).toString('utf8')).not.toContain('Send the report?');
  }, TIMEOUT_MS);

  it('lets the sweep add the item of a change that the listener did not see', async () => {
    const h = await open();
    h.muteRuns(true);
    const { alice, runId } = await startFromChat(h, 'send-report');
    const run = await h.modules.access.scope(() => h.modules.runtime.runs.settle(alice, runId, POLL_MS));
    expect(run.status).toBe('waiting');
    // The relay directly after the start does not go through the listener, so it can add the
    // item before the sweep. The start waits for that relay, so it has ended here. Remove its
    // item: the sweep is then the only path that adds it.
    await h.db.pg.query(`delete from chat_outbox where run_id = $1`, [runId]);
    expect((await h.modules.chat.outbox(h.adapterId, null, 0)).items).toEqual([]);
    h.muteRuns(false);
    await h.modules.chat.sweep();
    expect(await next(h)).toMatchObject([{ runId, kind: 'question' }]);
  }, TIMEOUT_MS);

  it('gives a result item cut at chat.maxResultChars, with the console link, and ends the chat run', async () => {
    // A slash at the end of server.publicUrl does not give a double slash in the link.
    const h = await open({ chat: { maxResultChars: 10 }, server: { publicUrl: `${PUBLIC_URL}/`, port: 0 } });
    const { runId } = await startFromChat(h, 'export-data');
    const [item] = await next(h);
    expect(item).toMatchObject({ runId, kind: 'result' });
    expect(item!.text).toBe(`{"rows":"…\n\nOpen the run in the Zelkova console: ${PUBLIC_URL}/runs/${runId}`);
    const [chatRun] = await rows(h, 'select finished_at, purge_after from chat_runs');
    expect(chatRun.purge_after.getTime() - chatRun.finished_at.getTime()).toBe(DAY_MS);
  }, TIMEOUT_MS);

  it('gives a failed item with the error code and the message, and a cancelled item with the reason', async () => {
    const h = await open();
    const { runId: failed } = await startFromChat(h, 'broken-job');
    const [failure] = await next(h);
    expect(failure).toMatchObject({ runId: failed, kind: 'failed' });
    expect(failure!.text).toContain('non_retryable');
    expect(failure!.text).toContain('The source is gone.');

    script.replies.push(say({ action: 'propose', workflow: 'send-report', input: {} }));
    const alice = await h.modules.identity.authenticate.adapter(h.credential, 'U1');
    const thread = { adapterId: h.adapterId, thread: 'C1:2' };
    await h.send(alice, thread, { kind: 'text', text: 'send the report' });
    const started = (await h.send(alice, thread, { kind: 'text', text: 'yes' })) as Extract<Reply, { kind: 'started' }>;
    const [question] = await next(h, failure!.id);
    expect(question).toMatchObject({ runId: started.runId, kind: 'question', thread: 'C1:2' });
    await h.modules.access.scope(() => h.modules.runtime.runs.cancel(alice, started.runId));
    const [cancelled] = await next(h, question!.id);
    expect(cancelled).toMatchObject({ runId: started.runId, kind: 'cancelled' });
    expect(cancelled!.text).toContain('user');
  }, TIMEOUT_MS);

  it('gives an item that states a lost question, result or error message after zelkova keys reset, and the sweep stops (#732)', async () => {
    const h = await open();
    // Only the sweep relays a run in this test, so no relay of the listener adds the item before the lost value.
    h.muteRuns(true);
    // A data key that zelkova keys reset marked lost, and a value that names it.
    await h.db.pg.query(
      `insert into data_keys (id, wrapped_key, master_key_provider, master_key_ref, retired_at, lost_at) values ('dk_lost', '\\x00', 'env', 'lost', now(), now())`,
    );
    const lostBlob = encodeBlob({ keyId: 'dk_lost', nonce: Buffer.alloc(12), ciphertext: Buffer.alloc(1), tag: Buffer.alloc(16) });
    /** Removes the item of the run, puts the lost value in the column, and lets the sweep relay the run again. */
    const relayLost = async (runId: RunId, update: string): Promise<RunOutboxItem> => {
      await h.db.pg.query(`delete from chat_outbox where run_id = $1`, [runId]);
      await h.db.pg.query(`update chat_runs set finished_at = null, purge_after = null where run_id = $1`, [runId]);
      await h.db.pg.query(update, [lostBlob, runId]);
      await h.modules.chat.sweep();
      await h.modules.chat.sweep();
      const items = (await rows(h, 'select seq from chat_outbox where run_id = $1', [runId])).length;
      expect(items).toBe(1);
      const [chatRun] = await rows(h, 'select finished_at from chat_runs where run_id = $1', [runId]);
      return Object.assign((await next(h)).find((item) => item.runId === runId)!, { finished: chatRun.finished_at !== null });
    };
    const relayWarnings = () => h.lines.filter((line) => line.includes('The chat relay did not add an outbox item')).length;
    const link = (runId: RunId) => `Open the run in the Zelkova console: ${PUBLIC_URL}/runs/${runId}`;

    // A waiting run with a readable input and a lost question.
    const { alice, runId: waiting } = await startFromChat(h, 'send-report');
    await h.modules.access.scope(() => h.modules.runtime.runs.settle(alice, waiting, POLL_MS));
    const question = await relayLost(waiting, `update run_waits set question_enc = $1 where run_id = $2`);
    expect(question).toMatchObject({ kind: 'question', finished: false });
    expect(question.text).toBe(`The run of send-report waits for an answer, but its question is lost after the loss of its master key.\n${link(waiting)}`);
    // The item keeps its answer form, because a person can still answer the wait (#710).
    expect(question.question).toMatchObject({ consoleUrl: `${PUBLIC_URL}/runs/${waiting}` });

    // A re-login wait with a lost question gets its usual question again, with no answer form.
    await h.db.pg.query(`update run_waits set name = $1 where run_id = $2`, [`${RELOGIN_PREFIX}supplier-portal:1`, waiting]);
    const relogin = await relayLost(waiting, `update run_waits set question_enc = $1 where run_id = $2`);
    expect(relogin.text).toBe(`Log in to supplier-portal again. ${PUBLIC_URL}/connections/supplier-portal/login`);
    expect(relogin).not.toHaveProperty('question');

    // A finished run with a lost result, and a finished run with a lost error message.
    const startIn = async (workflow: string, thread: string): Promise<RunId> => {
      script.replies.push(say({ action: 'propose', workflow, input: {} }));
      await h.send(alice, { adapterId: h.adapterId, thread }, { kind: 'text', text: `run ${workflow}` });
      const started = (await h.send(alice, { adapterId: h.adapterId, thread }, { kind: 'text', text: 'yes' })) as Extract<Reply, { kind: 'started' }>;
      await h.modules.access.scope(() => h.modules.runtime.runs.settle(alice, started.runId, POLL_MS));
      return started.runId;
    };
    const succeeded = await startIn('export-data', 'C1:2');
    const result = await relayLost(succeeded, `update runs set result_enc = $1 where id = $2`);
    expect(result).toMatchObject({ kind: 'result', finished: true });
    expect(result.text).toBe(`The run of export-data succeeded, but its result is lost after the loss of its master key.\n\n${link(succeeded)}`);
    const failed = await startIn('broken-job', 'C1:3');
    const failure = await relayLost(failed, `update runs set error_message_enc = $1 where id = $2`);
    expect(failure).toMatchObject({ kind: 'failed', finished: true });
    expect(failure.text).toBe(
      `The run of broken-job failed with the error non_retryable: The error message is lost after the loss of its master key.\n${link(failed)}`,
    );
    expect(relayWarnings()).toBe(0);
  }, TIMEOUT_MS);

  it('gives no item for a run that a web thread started', async () => {
    const h = await open();
    const web = { adapterId: null, thread: 'box' };
    script.replies.push(say({ action: 'propose', workflow: 'export-data', input: {} }));
    await h.send(h.alice, web, { kind: 'text', text: 'export' });
    const started = (await h.send(h.alice, web, { kind: 'text', text: 'yes' })) as Extract<Reply, { kind: 'started' }>;
    const run = await h.modules.access.scope(() => h.modules.runtime.runs.settle(h.alice, started.runId, POLL_MS));
    expect(run.status).toBe('succeeded');
    await h.modules.chat.sweep();
    expect(await rows(h, 'select seq from chat_outbox')).toEqual([]);
    expect((await rows(h, 'select finished_at from chat_runs'))[0].finished_at).not.toBeNull();
  }, TIMEOUT_MS);

  it('lets the retention job delete a chat run a day after its end, and an outbox item after 7 days', async () => {
    const h = await open();
    await startFromChat(h, 'export-data');
    await next(h);
    const retain = () =>
      runRetention({ db: h.modules.store.db, contributions: [chatContribution], batchSize: 100, maxRuntimeMs: 10_000, clock: h.clock, out: () => {} });
    h.clock.advance(DAY_MS + 1);
    await retain();
    expect(await rows(h, 'select run_id from chat_runs')).toEqual([]);
    expect(await rows(h, 'select seq from chat_outbox')).toHaveLength(1);
    h.clock.advance(6 * DAY_MS);
    await retain();
    expect(await rows(h, 'select seq from chat_outbox')).toEqual([]);
  }, TIMEOUT_MS);
});

describe('the answer flow', () => {
  it('acceptance 9: a text answer shows the parsed value and asks for a yes; only the yes answers the run', async () => {
    const h = await open();
    const { alice, thread, runId } = await startFromChat(h, 'send-report');
    const [question] = await next(h);
    script.replies.push(say({ answer: { approve: true } }));
    const confirm = await h.send(alice, thread, { kind: 'text', text: 'looks good, go ahead' });
    expect(confirm).toMatchObject({ kind: 'confirm', workflow: 'send-report', input: { approve: true } });
    expect(confirm.text).toContain('- approve: true');
    expect(script.requests.at(-1)!.system).toContain('Send the report?');
    expect(await rows(h, 'select status from run_waits')).toEqual([{ status: 'open' }]);

    expect(await h.send(alice, thread, { kind: 'text', text: 'yes' })).toMatchObject({ kind: 'message', text: 'I sent your answer to the run.' });
    const [result] = await next(h, question!.id);
    expect(result).toMatchObject({ runId, kind: 'result' });
    expect(result!.text).toContain('The report is sent.');
    expect(await rows(h, 'select answered_by from run_waits')).toEqual([{ answered_by: h.alice.accountId }]);
  }, TIMEOUT_MS);

  it('sends nothing on "no", and lets a structured answer go straight to the run', async () => {
    const h = await open();
    const { alice, thread, runId } = await startFromChat(h, 'send-report');
    const [question] = await next(h);
    script.replies.push(say({ answer: { approve: true } }));
    await h.send(alice, thread, { kind: 'text', text: 'ok send it' });
    expect((await h.send(alice, thread, { kind: 'text', text: 'no' })).kind).toBe('message');
    expect(await rows(h, 'select status from run_waits')).toEqual([{ status: 'open' }]);
    const reply = await h.send(alice, thread, { kind: 'answer', runId, waitId: question!.question!.waitId, value: { approve: false } });
    expect(reply).toEqual({ kind: 'message', text: 'I sent your answer to the run.' });
    const [result] = await next(h, question!.id);
    expect(result!.text).toContain('The report is not sent.');
  }, TIMEOUT_MS);

  it('acceptance 10: an approver answers a humanOnly wait through the adapter, and the run records the approver', async () => {
    const h = await open();
    const { thread, runId } = await startFromChat(h, 'pay-invoice');
    const [question] = await next(h);
    expect(question).toMatchObject({ kind: 'question', question: { humanOnly: true } });
    expect(question!.text).toContain(`${PUBLIC_URL}/runs/${runId}`);
    const carol = await slackUser(h, await h.person(['approver']), 'U2');
    const reply = await h.send(carol, thread, { kind: 'answer', runId, waitId: question!.question!.waitId, value: { approve: true } });
    expect(reply).toEqual({ kind: 'message', text: 'I sent your answer to the run.' });
    const [result] = await next(h, question!.id);
    expect(result).toMatchObject({ kind: 'result' });
    expect(result!.text).toContain('paid');
    expect(await rows(h, 'select answered_by from run_waits')).toEqual([{ answered_by: carol.accountId }]);
  }, TIMEOUT_MS);

  it('replies that a person who may not answer cannot answer, and the run does not change', async () => {
    const h = await open();
    const { thread, runId } = await startFromChat(h, 'pay-invoice');
    const [question] = await next(h);
    const waitId = question!.question!.waitId;
    // A structured answer from a person without the permission.
    const bob = await slackUser(h, await h.person(['analyst']), 'U3');
    expect(await h.send(bob, thread, { kind: 'answer', runId, waitId, value: { approve: true } })).toEqual({
      kind: 'message',
      text: 'You cannot answer this question.',
    });
    // A text from the same person: the reply says so, with no model call.
    const calls = script.requests.length;
    expect((await h.send(bob, thread, { kind: 'text', text: 'approved' })).text).toContain('You cannot answer the open question of this thread.');
    expect(script.requests).toHaveLength(calls);
    // A text answer from an approver who loses the role before the yes.
    const carol = await slackUser(h, await h.person(['approver']), 'U2');
    script.replies.push(say({ answer: { approve: true } }));
    expect((await h.send(carol, thread, { kind: 'text', text: 'approved' })).kind).toBe('confirm');
    await h.db.pg.query(`delete from role_assignments where account_id = $1`, [carol.accountId]);
    expect(await h.send(carol, thread, { kind: 'text', text: 'yes' })).toEqual({ kind: 'message', text: 'You cannot answer this question.' });
    expect(await rows(h, 'select status, answered_by from run_waits')).toEqual([{ status: 'open', answered_by: null }]);
  }, TIMEOUT_MS);
});

describe('the outbox endpoints', () => {
  const get = (h: ChatHarness, query: string, headers: Record<string, string>) =>
    h.modules.server.fastify.inject({ method: 'GET', url: `/v1/adapter/outbox${query}`, headers });

  it('acceptance 11: an adapter that did not ack gets the same items again, and an ack removes them', async () => {
    const h = await open();
    const { runId } = await startFromChat(h, 'send-report');
    await next(h);
    const auth = { authorization: `Bearer ${h.credential}` };
    const first = await get(h, '?wait=1', auth);
    expect(first.statusCode).toBe(200);
    const body = first.json() as { items: RunOutboxItem[]; cursor: string };
    expect(body.items).toMatchObject([{ runId, kind: 'question' }]);
    expect(body.cursor).toBe(body.items[0]!.id);
    // The adapter crashed before its ack, and polls again.
    expect((await get(h, '', auth)).json()).toEqual(body);
    // A cursor after the item gives nothing new.
    expect((await get(h, `?after=${body.cursor}`, auth)).json()).toEqual({ items: [], cursor: body.cursor });
    const ack = await h.modules.server.fastify.inject({
      method: 'POST',
      url: '/v1/adapter/outbox/ack',
      headers: { ...auth, 'content-type': 'application/json' },
      payload: JSON.stringify({ upTo: body.cursor }),
    });
    expect(ack.statusCode).toBe(204);
    expect((await get(h, '', auth)).json()).toEqual({ items: [], cursor: null });
  }, TIMEOUT_MS);

  it('gives a different adapter an empty list', async () => {
    const h = await open();
    await startFromChat(h, 'send-report');
    await next(h);
    const other = await h.modules.identity.admin.registerAdapter(h.alice, { name: 'teams-main', provider: 'teams' });
    const response = await get(h, '', { authorization: `Bearer ${other.credential}` });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ items: [], cursor: null });
  }, TIMEOUT_MS);

  it('refuses a platform user header and a session with 403, and a request without a credential with 401', async () => {
    const h = await open();
    await slackUser(h, h.alice, 'U1');
    const withUser = await get(h, '', { authorization: `Bearer ${h.credential}`, 'zelkova-platform-user': 'U1' });
    expect(withUser.statusCode).toBe(403);
    expect(withUser.json()).toMatchObject({ error: { code: 'permission_denied', details: { reason: 'adapter_required' } } });
    expect((await get(h, '', { cookie: h.aliceCookie })).statusCode).toBe(403);
    expect((await get(h, '', {})).statusCode).toBe(401);
    expect((await get(h, '', { authorization: 'Bearer zka_unknown' })).statusCode).toBe(401);
    expect((await get(h, '?after=abc', { authorization: `Bearer ${h.credential}` })).statusCode).toBe(400);
  }, TIMEOUT_MS);
});
