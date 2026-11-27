import { fromOperation } from '@zelkovajs/core';

/** The tool registry. A workflow reaches data only through the tools in this list. */
export const tools = [
  fromOperation('notes.recentNotes', {
    name: 'recent_notes',
    description: 'The most recent notes',
  }),
];
