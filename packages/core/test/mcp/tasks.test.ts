import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { NonRetryableError, Workflow, ZelkovaModule } from '../../src/index.js';
import type { AccountId, Caller, RequestId, RunId, RunView, WaitId } from '../../src/contracts/index.js';
import type { WorkflowContext } from '../../src/index.js';
import { RUN_FAILED_CODE, inputRequestsOf, statusMessageOf, successResultOf, taskErrorOf, taskResultOf } from '../../src/mcp/index.js';
import { startTestInstance } from '../../src/testing/index.js';
import type { TestInstance } from '../../src/testing/index.js';

import { PASSWORD, acceptInvite, mcpRpc } from './support.js';

// SPECS.md, section "Entry points": the methods tasks/get, tasks/update and tasks/cancel
// of the MCP Tasks extension. The tests send raw JSON-RPC over HTTP, as Claude Code does.

@Workflow({ name: 'ask-month', description: 'Asks for a month.', input: z.object({}), version: 1, permissions: [] })
class AskMonth {
  async run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
    const month = await ctx.waitForInput({ name: 'month', question: 'Which month?', schema: z.string() });
    return { month };
  }
}

@Workflow({ name: 'ask-period', description: 'Asks for a period.', input: z.object({}), version: 1, permissions: [] })
class AskPeriod {
  async run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
    const period = await ctx.waitForInput({ question: 'Which period?', schema: z.object({ from: z.string(), to: z.string() }) });
    return period;
  }
}

@Workflow({ name: 'send-reminder', description: 'Sends a reminder after a person approves it.', input: z.object({}), version: 1, permissions: [] })
class SendReminder {
  async run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
    const approved = await ctx.waitForInput({ name: 'approval', question: 'Send the reminder to ACME?', schema: z.boolean(), humanOnly: true });
    return { sent: approved };
  }
}

@Workflow({ name: 'broken', description: 'Fails after an answer.', input: z.object({}), version: 1, permissions: [] })
class Broken {
  async run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
    await ctx.waitForInput({ question: 'Go?', schema: z.boolean() });
    return ctx.step('fail', async () => {
      throw new NonRetryableError('The source is gone.');
    });
  }
}

@ZelkovaModule({ workflows: [AskMonth, AskPeriod, SendReminder, Broken] })
class TasksModule {}

let dir: string;
let instance: TestInstance;
let adaId: AccountId;
let adaToken: string;
let bobToken: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'zelkova-test-mcp-tasks-'));
  instance = await startTestInstance(TasksModule, { cwd: dir, consoleRoot: null, env: { ZELKOVA__MCP__QUICK_RUN_WAIT: '1s', ZELKOVA__IDENTITY__REQUIRE_MFA_FOR_ADMINS: 'false' } });
  // `createOwner` works only while no owner is active. So both invitations come first.
  const identity = instance.app.modules()!.identity;
  const ada = await identity.createOwner({ email: 'ada@example.com', displayName: 'Ada' });
  const bob = await identity.createOwner({ email: 'bob@example.com', displayName: 'Bob' });
  adaId = ada.account.id;
  await acceptInvite(instance.url, ada.inviteUrl);
  await acceptInvite(instance.url, bob.inviteUrl);
  adaToken = (await instance.accessToken({ email: 'ada@example.com', password: PASSWORD, resource: 'mcp' })).accessToken;
  bobToken = (await instance.accessToken({ email: 'bob@example.com', password: PASSWORD, resource: 'mcp' })).accessToken;
}, 60_000);

afterAll(async () => {
  await instance?.close();
  await rm(dir, { recursive: true, force: true });
});

/** Sends one JSON-RPC request to /mcp, and returns its JSON-RPC body. */
async function rpc(method: string, params: Record<string, unknown>, token = adaToken) {
  return (await mcpRpc(instance.url, method, params, { token })).body;
}

/** Calls a tool and returns the ID of its task. */
async function startTask(name: string): Promise<string> {
  const result = (await rpc('tools/call', { name, arguments: {} }))['result'];
  expect(result.resultType).toBe('task');
  return result.taskId as string;
}

/** Calls `tasks/get` until the status of the task is not `status`, for up to 10 seconds. */
async function taskAfter(taskId: string, status: string) {
  const end = Date.now() + 10_000;
  for (;;) {
    const result = (await rpc('tasks/get', { taskId }))['result'];
    if (result.status !== status || Date.now() > end) return result;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Ada in a console session: the only caller who may answer a `humanOnly` wait. */
function adaInConsole(): Caller {
  return { accountId: adaId, accountKind: 'person', via: { kind: 'session' } };
}

describe('the MCP Tasks methods', () => {
  it('shows a wait as input_required with a form, and an answer through tasks/update continues the run', async () => {
    const taskId = await startTask('ask-month');
    const waiting = (await rpc('tasks/get', { taskId }))['result'];
    expect(waiting.resultType).toBe('complete');
    expect(waiting.status).toBe('input_required');
    expect(waiting.ttlMs).toBeNull();
    const keys = Object.keys(waiting.inputRequests);
    expect(keys).toHaveLength(1);
    const waitId = keys[0]!;
    expect(waitId).toMatch(/^wait_/);
    expect(waiting.inputRequests[waitId]).toEqual({
      method: 'elicitation/create',
      params: {
        mode: 'form',
        message: 'Which month?',
        requestedSchema: { type: 'object', properties: { answer: expect.objectContaining({ type: 'string' }) }, required: ['answer'] },
      },
    });

    const update = await rpc('tasks/update', { taskId, inputResponses: { [waitId]: { action: 'accept', content: { answer: 'November' } } } });
    expect(update['result']).toMatchObject({ resultType: 'complete' });

    const done = await taskAfter(taskId, 'input_required').then((task) => (task.status === 'working' ? taskAfter(taskId, 'working') : task));
    expect(done.status).toBe('completed');
    expect(done.result.resultType).toBe('complete');
    expect(done.result.isError).toBe(false);
    expect(done.result.content[0].text).toBe(`The run ${taskId} of the workflow ask-month succeeded.`);
    expect(JSON.parse(done.result.content[1].text)).toEqual({ month: 'November' });
    expect(done.result.structuredContent).toEqual({ month: 'November' });
    expect(done.inputRequests).toBeUndefined();
  });

  it('uses an object answer schema as the form, and gives the content as the answer', async () => {
    const taskId = await startTask('ask-period');
    const waiting = (await rpc('tasks/get', { taskId }))['result'];
    const [waitId, request] = Object.entries(waiting.inputRequests)[0] as [string, { params: { requestedSchema: unknown } }];
    expect(request.params.requestedSchema).toMatchObject({ type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } } });
    await rpc('tasks/update', { taskId, inputResponses: { [waitId]: { action: 'accept', content: { from: '2026-11-01', to: '2026-11-30' } } } });
    let done = await taskAfter(taskId, 'input_required');
    if (done.status === 'working') done = await taskAfter(taskId, 'working');
    expect(done.result.structuredContent).toEqual({ from: '2026-11-01', to: '2026-11-30' });
  });

  it('keeps the wait open after a decline, and refuses an answer that does not fit the schema', async () => {
    const taskId = await startTask('ask-month');
    const waitId = Object.keys((await rpc('tasks/get', { taskId }))['result'].inputRequests)[0]!;
    const declined = await rpc('tasks/update', { taskId, inputResponses: { [waitId]: { action: 'decline' } } });
    expect(declined['result']).toMatchObject({ resultType: 'complete' });
    expect((await rpc('tasks/get', { taskId }))['result'].status).toBe('input_required');

    const wrong = await rpc('tasks/update', { taskId, inputResponses: { [waitId]: { action: 'accept', content: { answer: 7 } } } });
    expect(wrong['error'].code).toBe(-32602);
    expect(wrong['error'].data.error.code).toBe('invalid_input');
    expect((await rpc('tasks/get', { taskId }))['result'].status).toBe('input_required');
    await rpc('tasks/cancel', { taskId });
  });

  it('shows a humanOnly wait with the console link and no form', async () => {
    const taskId = await startTask('send-reminder');
    const waiting = (await rpc('tasks/get', { taskId }))['result'];
    expect(waiting.status).toBe('input_required');
    const link = `${instance.url}/runs/${taskId}`;
    expect(waiting.statusMessage).toContain('Send the reminder to ACME?');
    expect(waiting.statusMessage).toContain('A person must answer it in the Zelkova console');
    expect(waiting.statusMessage).toContain(link);
    const [waitId, request] = Object.entries(waiting.inputRequests)[0] as [string, { params: Record<string, unknown> }];
    expect(request.params).toEqual({
      mode: 'url',
      message: 'A person must answer this question in the Zelkova console: Send the reminder to ACME?',
      url: link,
      elicitationId: waitId,
    });
    expect(request.params['requestedSchema']).toBeUndefined();
    await rpc('tasks/cancel', { taskId });
  });

  it('never counts the response to the URL elicitation as an approval, as Claude Code sends it', async () => {
    const taskId = await startTask('send-reminder');
    const waitId = Object.keys((await rpc('tasks/get', { taskId }))['result'].inputRequests)[0]!;

    // Claude Code answers a URL elicitation with tasks/update. The response only states that the person opened the link.
    const opened = await rpc('tasks/update', { taskId, inputResponses: { [waitId]: { action: 'accept' } } });
    expect(opened['result']).toMatchObject({ resultType: 'complete' });
    const still = (await rpc('tasks/get', { taskId }))['result'];
    expect(still.status).toBe('input_required');
    expect(Object.keys(still.inputRequests)).toEqual([waitId]);

    // A response with values for the wait is refused, and the run still waits.
    const forged = await rpc('tasks/update', { taskId, inputResponses: { [waitId]: { action: 'accept', content: { answer: true } } } });
    expect(forged['error'].code).toBe(-32602);
    expect(forged['error'].data.error.code).toBe('permission_denied');
    expect(forged['error'].message).toContain(`${instance.url}/runs/${taskId}`);
    const declined = await rpc('tasks/update', { taskId, inputResponses: { [waitId]: { action: 'decline', content: { answer: true } } } });
    expect(declined['error'].data.error.code).toBe('permission_denied');
    expect((await rpc('tasks/get', { taskId }))['result'].status).toBe('input_required');

    // The person approves in the console. The task then completes.
    const { access, runtime } = instance.app.modules()!;
    await access.scope(() => runtime.runs.answer(adaInConsole(), taskId as RunId, { waitId: waitId as WaitId, value: true }));
    let done = await taskAfter(taskId, 'input_required');
    if (done.status === 'working') done = await taskAfter(taskId, 'working');
    expect(done.status).toBe('completed');
    expect(done.result.content[0].text).toBe(`The run ${taskId} of the workflow send-reminder succeeded.`);
    expect(done.result.structuredContent).toEqual({ sent: true });

    // A late response to the closed wait changes nothing.
    const late = await rpc('tasks/update', { taskId, inputResponses: { [waitId]: { action: 'accept' } } });
    expect(late['result']).toMatchObject({ resultType: 'complete' });
  });

  it('gives a failed task the error with a message that names the run, the step and the error', async () => {
    const taskId = await startTask('broken');
    const waitId = Object.keys((await rpc('tasks/get', { taskId }))['result'].inputRequests)[0]!;
    await rpc('tasks/update', { taskId, inputResponses: { [waitId]: { action: 'accept', content: { answer: true } } } });
    let done = await taskAfter(taskId, 'input_required');
    if (done.status === 'working') done = await taskAfter(taskId, 'working');
    expect(done.status).toBe('failed');
    expect(done.error).toEqual({
      code: RUN_FAILED_CODE,
      message: `The run ${taskId} of the workflow broken failed in the step fail with the error non_retryable: The source is gone.`,
      data: { error: expect.objectContaining({ code: 'non_retryable', message: 'The source is gone.', runId: taskId, details: { step: 'fail' } }) },
    });
    expect(done.result).toBeUndefined();
  });

  it('cancels the run with tasks/cancel, and tasks/get then shows cancelled', async () => {
    const taskId = await startTask('ask-month');
    const cancel = await rpc('tasks/cancel', { taskId });
    expect(cancel['result']).toMatchObject({ resultType: 'complete' });
    const task = (await rpc('tasks/get', { taskId }))['result'];
    expect(task.status).toBe('cancelled');
    expect(task.inputRequests).toBeUndefined();
    // A second cancel of a finished run is acknowledged too.
    expect((await rpc('tasks/cancel', { taskId }))['result']).toMatchObject({ resultType: 'complete' });
  });

  it('does not let a different caller read, update or cancel the task', async () => {
    const taskId = await startTask('ask-month');
    const waitId = Object.keys((await rpc('tasks/get', { taskId }))['result'].inputRequests)[0]!;
    const unknown = await rpc('tasks/get', { taskId: 'run_01JZZZZZZZZZZZZZZZZZZZZZZZ' });
    expect(unknown['error'].code).toBe(-32602);
    expect(unknown['error'].data.error.code).toBe('not_found');

    for (const [method, params] of [
      ['tasks/get', { taskId }],
      ['tasks/update', { taskId, inputResponses: { [waitId]: { action: 'accept', content: { answer: 'May' } } } }],
      ['tasks/cancel', { taskId }],
    ] as const) {
      const response = await rpc(method, params, bobToken);
      expect(response['error'].code).toBe(-32602);
      // The same error as for a task that does not exist.
      expect(response['error'].data.error.code).toBe('not_found');
      expect(response['error'].message).toBe(unknown['error'].message);
    }
    const task = (await rpc('tasks/get', { taskId }))['result'];
    expect(task.status).toBe('input_required');
    await rpc('tasks/cancel', { taskId });
  });

  it('refuses tasks/update without a task ID with -32602', async () => {
    const response = await rpc('tasks/update', { inputResponses: {} });
    expect(response['error'].code).toBe(-32602);
  });

  it('states a result that a lost data key encrypted as a tool error, not as a run with no result (#683)', () => {
    const run: RunView = {
      id: 'run_lost' as RunId,
      workflow: 'monthly-sales-report',
      workflowVersion: 1,
      status: 'succeeded',
      trigger: 'mcp',
      createdAt: '2026-12-01T00:00:00.000Z',
      startedAt: null,
      finishedAt: null,
      lost: ['result'],
      restrictedModels: null,
      restrictedContexts: null,
    };
    for (const result of [taskResultOf(run), successResultOf(run)]) {
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([{ type: 'text', text: expect.stringContaining('succeeded, but its result is lost') }]);
    }
    const failed: RunView = { ...run, status: 'failed', error: { code: 'non_retryable', step: 'fetch', message: '' }, lost: ['error.message'] };
    const error = taskErrorOf(failed, 'req_1' as RequestId);
    expect(error.message).toMatch(/with the error non_retryable: The error message is lost/);
    expect(error.data?.error.message).toBe('The error message is lost after the loss of its master key.');
  });

  it('states a wait question that a lost data key encrypted, not an empty question (#710)', () => {
    const lostText = 'The question is lost after the loss of its master key.';
    const wait = { id: 'wait_lost' as WaitId, name: 'approve', question: '', answerSchema: { type: 'boolean' }, timeoutAt: null, mayAnswer: true };
    const run: RunView = {
      id: 'run_lost' as RunId,
      workflow: 'monthly-sales-report',
      workflowVersion: 1,
      status: 'waiting',
      trigger: 'mcp',
      createdAt: '2026-12-01T00:00:00.000Z',
      startedAt: null,
      finishedAt: null,
      lost: ['wait.question'],
      restrictedModels: null,
      restrictedContexts: null,
      wait,
    };
    expect(statusMessageOf(run, 'https://zelkova.example')).toContain(`The question: ${lostText}`);
    expect(inputRequestsOf(run, 'https://zelkova.example')['wait_lost']?.params.message).toBe(lostText);
    const other = { ...run, wait: { ...wait, mayAnswer: false } };
    expect(inputRequestsOf(other, 'https://zelkova.example')['wait_lost']?.params.message).toContain(lostText);
  });
});
