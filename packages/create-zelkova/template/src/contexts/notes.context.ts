import { DataContext, DataSource, Operation } from '@zelkovajs/core';
import type { DataAdapterClient } from '@zelkovajs/core';

import { NotesQuery } from '../queries/notes.js';
import type { Note } from '../queries/notes.js';

/** The notes data. The context reaches the database only through the `app-db` adapter. */
@DataContext('notes')
export class NotesContext {
  constructor(@DataSource('app-db') private readonly db: DataAdapterClient) {}

  /** The most recent notes, newest first. */
  @Operation({ input: NotesQuery, permissions: ['notes:read'] })
  recentNotes(input: NotesQuery): Promise<Note[]> {
    return this.db.execute<Note[]>('recentNotes', input);
  }
}
