import { LlmClient, Workflow } from '@zelkovajs/core';
import type { WorkflowContext } from '@zelkovajs/core';

import { NotesQuery } from '../queries/notes.js';
import type { Note } from '../queries/notes.js';

/** The result of a run: the summary of the model. */
export interface SummarizeNotesResult {
  notes: number;
  summary: string;
}

export const SUMMARY_INSTRUCTIONS = 'Write a short summary of these notes. Use Markdown. List each open question.';

/** Loads the most recent notes, and lets a model write a summary. */
@Workflow({
  name: 'summarize-notes',
  description: 'Summarize the most recent notes',
  input: NotesQuery,
  version: 1,
  permissions: ['notes:summarize'],
  timeout: '10m',
})
export class SummarizeNotes {
  constructor(private readonly llm: LlmClient) {}

  async run(input: NotesQuery, ctx: WorkflowContext): Promise<SummarizeNotesResult> {
    const notes = (await ctx.step('load-notes', () => ctx.tools.call('recent_notes', { limit: input.limit }))) as Note[];

    // The LLM provider saves the model turn as a step, so this call is not inside ctx.step.
    const summary = await this.llm.generate('summarize', {
      instructions: SUMMARY_INSTRUCTIONS,
      input: { notes },
    });

    return { notes: notes.length, summary: summary.text };
  }
}
