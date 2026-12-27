import { describe, expect, it } from 'vitest';

import type { RunId, RunView, WaitId } from '../../src/contracts/index.js';
import { unfinishedResultOf } from '../../src/mcp/index.js';

const URL = 'https://zelkova.example';
const RUN: RunView = {
  id: 'run_1' as RunId,
  workflow: 'monthly-report',
  workflowVersion: 1,
  status: 'running',
  trigger: 'mcp',
  createdAt: '2026-12-01T00:00:00.000Z',
  startedAt: null,
  finishedAt: null,
  restrictedModels: null,
  restrictedContexts: null,
};
const WAIT = { id: 'wait_1' as WaitId, name: 'approve', question: 'Send it?', answerSchema: { type: 'boolean' }, timeoutAt: null, mayAnswer: true };

describe('unfinishedResultOf', () => {
  it.each(['queued', 'running'] as const)('tells the client not to repeat the call of a %s run', (status) => {
    const result = unfinishedResultOf({ ...RUN, status }, URL);
    expect(result.isError).toBe(false);
    expect(result.content[0]!.text).toContain('is still in progress');
    expect(result.content[0]!.text).toContain(`${URL}/runs/run_1`);
    expect(result.content[0]!.text).toContain('Do not call this tool again');
  });

  it.each([true, false])('gives the question of a wait and the console link (mayAnswer: %s)', (mayAnswer) => {
    const { content, isError } = unfinishedResultOf({ ...RUN, status: 'waiting', wait: { ...WAIT, mayAnswer } }, URL);
    expect(isError).toBe(false);
    expect(content[0]!.text).toContain('The question: Send it? A person must answer it in the Zelkova console');
    expect(content[0]!.text).toContain(`${URL}/runs/run_1`);
    expect(content[0]!.text).toContain('Do not call this tool again');
  });

  it('gives no question for a waiting run without a visible wait', () => {
    const text = unfinishedResultOf({ ...RUN, status: 'waiting' }, URL).content[0]!.text;
    expect(text).toContain('waits for an answer. A person must answer it');
  });

  it('gives a tool error for a cancelled run', () => {
    const result = unfinishedResultOf({ ...RUN, status: 'cancelled' }, URL);
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('was cancelled');
  });
});
