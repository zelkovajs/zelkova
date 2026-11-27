import { describe, expect, it } from 'vitest';

import type { RunStatus, RunView } from '../src/app/api.js';
import { ERROR_PAUSE_MS, FOLLOW_WAIT_SECONDS, QUEUED_WAIT_SECONDS, QUICK_ANSWER_PAUSE_MS, followRun } from '../src/app/follow.js';

function run(status: RunStatus): RunView {
  return {
    id: 'run_1',
    workflow: 'w',
    workflowVersion: 1,
    status,
    trigger: 'api',
    createdAt: '2026-11-26T00:00:00.000Z',
    startedAt: null,
    finishedAt: null,
  };
}

/** Runs `followRun` with answers in order. Each answer takes `ms` of fake time. */
async function follow(initial: RunStatus, answers: { result: RunStatus | Error; ms: number }[]) {
  let time = 0;
  const waits: number[] = [];
  const seen: RunStatus[] = [];
  const slept: number[] = [];
  const errors: unknown[] = [];
  const stop = new AbortController();
  await followRun({
    initial: run(initial),
    read: async (wait) => {
      waits.push(wait);
      const answer = answers.shift();
      if (answer === undefined) {
        stop.abort();
        throw new Error('No more answers.');
      }
      time += answer.ms;
      if (answer.result instanceof Error) throw answer.result;
      return run(answer.result);
    },
    onRun: (view) => seen.push(view.status),
    onError: (error) => {
      errors.push(error);
      return error instanceof Error && error.message === 'stop' ? 'stop' : 'retry';
    },
    signal: stop.signal,
    sleep: async (ms) => {
      slept.push(ms);
      time += ms;
    },
    now: () => time,
  });
  return { waits, seen, slept, errors };
}

describe('followRun', () => {
  it('long-polls with wait=30 until the run finishes', async () => {
    const result = await follow('running', [
      { result: 'running', ms: 30_000 },
      { result: 'running', ms: 30_000 },
      { result: 'succeeded', ms: 1_200 },
    ]);
    expect(result.waits).toEqual([FOLLOW_WAIT_SECONDS, FOLLOW_WAIT_SECONDS, FOLLOW_WAIT_SECONDS]);
    expect(result.seen).toEqual(['running', 'running', 'succeeded']);
    expect(result.slept).toEqual([]);
  });

  it('polls with wait=1 while the run is queued, because settle does not answer when a run starts', async () => {
    const result = await follow('queued', [
      { result: 'queued', ms: 1_000 },
      { result: 'queued', ms: 1_000 },
      { result: 'running', ms: 1_000 },
      { result: 'succeeded', ms: 3_000 },
    ]);
    expect(result.waits).toEqual([QUEUED_WAIT_SECONDS, QUEUED_WAIT_SECONDS, QUEUED_WAIT_SECONDS, FOLLOW_WAIT_SECONDS]);
    expect(result.seen).toEqual(['queued', 'queued', 'running', 'succeeded']);
    expect(result.slept).toEqual([]);
  });

  it('does nothing for a finished run', async () => {
    expect((await follow('failed', [{ result: 'failed', ms: 1 }])).waits).toEqual([]);
  });

  it('pauses after a quick answer without a change, so that a waiting run does not loop at once', async () => {
    const result = await follow('waiting', [
      { result: 'waiting', ms: 10 },
      { result: 'cancelled', ms: 10 },
    ]);
    expect(result.slept).toEqual([QUICK_ANSWER_PAUSE_MS]);
    expect(result.seen).toEqual(['waiting', 'cancelled']);
  });

  it('pauses after a failure and tries again, and stops when onError says stop', async () => {
    const retry = await follow('running', [
      { result: new Error('offline'), ms: 5 },
      { result: 'succeeded', ms: 5 },
    ]);
    expect(retry.slept).toEqual([ERROR_PAUSE_MS]);
    expect(retry.seen).toEqual(['succeeded']);

    const stopped = await follow('running', [{ result: new Error('stop'), ms: 5 }, { result: 'succeeded', ms: 5 }]);
    expect(stopped.seen).toEqual([]);
    expect(stopped.waits).toHaveLength(1);
  });
});
