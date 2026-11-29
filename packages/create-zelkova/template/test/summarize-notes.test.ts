import { afterEach, describe, expect, it } from 'vitest';

import { createTestingModule, fakeContext, scriptedLlm } from '@zelkovajs/core/testing';
import type { TestingModule } from '@zelkovajs/core/testing';

import { NotesContext } from '../src/contexts/notes.context.js';
import { roles } from '../src/roles.js';
import { tools } from '../src/tools/index.js';
import { SUMMARY_INSTRUCTIONS, SummarizeNotes } from '../src/workflows/summarize-notes.workflow.js';

const ANALYST = { permissions: roles.analyst, name: 'analyst' };

let t: TestingModule | undefined;

afterEach(async () => {
  await t?.close();
  t = undefined;
});

describe('SummarizeNotes, with a fake context and a scripted model', () => {
  it('loads the notes in a step, and returns the summary of the model', async () => {
    t = await createTestingModule({
      workflows: [SummarizeNotes],
      tools,
      roles,
      contexts: {
        notes: fakeContext(NotesContext, {
          recentNotes: async () => [{ title: 'Kickoff', body: 'The team agreed on the scope.' }],
        }),
      },
      llm: scriptedLlm([{ text: '# Summary\nThe team agreed on the scope.' }]),
      caller: ANALYST,
    });

    const run = await t.start('summarize-notes', { limit: 10 });

    expect(run.status).toBe('succeeded');
    expect(run.result).toEqual({ notes: 1, summary: '# Summary\nThe team agreed on the scope.' });
    expect(t.stepCalls(run)).toEqual([{ step: 'load-notes', calls: 1 }]);
    const calls = t.modelCalls(run);
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(calls[0]?.request)).toContain(SUMMARY_INSTRUCTIONS);
  });

  it('refuses a caller without notes:read, and the model gets no call', async () => {
    t = await createTestingModule({
      workflows: [SummarizeNotes],
      tools,
      roles,
      contexts: { notes: fakeContext(NotesContext, { recentNotes: async () => [] }) },
      llm: scriptedLlm([{ text: 'unused' }]),
    });

    const run = await t.start('summarize-notes', { limit: 10 }, { as: { permissions: ['notes:summarize', 'model:default'] } });

    expect(run.status).toBe('failed');
    expect(run.error?.code).toBe('permission_denied');
    expect(t.modelCalls(run)).toEqual([]);
  });
});
