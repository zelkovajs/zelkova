import { z } from 'zod';

import type { PostgresOperations } from '@zelkovajs/adapter-postgres';

/** The input of the `recentNotes` operation, of the `recent_notes` tool and of the workflow. */
export const NotesQuery = z.object({ limit: z.number().int().min(1).max(50) });
export type NotesQuery = z.infer<typeof NotesQuery>;

/** One row of `recentNotes`. */
export interface Note {
  title: string;
  body: string;
}

/**
 * The named, reviewed SQL statements of the `app-db` adapter. The adapter runs only
 * these statements, so a workflow or a model cannot send SQL of its own.
 */
export const noteQueries = {
  recentNotes: {
    sql: `select title, body
            from notes
           order by created_on desc, id desc
           limit :limit`,
    input: NotesQuery,
    effect: 'read',
  },
} satisfies PostgresOperations;
