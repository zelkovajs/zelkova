import { PostgresAdapter } from '@zelkovajs/adapter-postgres';
import { ZelkovaModule, setting } from '@zelkovajs/core';
import { AnthropicModel } from '@zelkovajs/model-anthropic';

import { NotesContext } from './contexts/notes.context.js';
import { noteQueries } from './queries/notes.js';
import { roles } from './roles.js';
import { tools } from './tools/index.js';
import { SummarizeNotes } from './workflows/summarize-notes.workflow.js';

/**
 * The application module. The values that change between environments come from
 * `zelkova.config.ts` through `setting('app.*')`. The password and the API key are
 * secrets in the secret store: `connection.app-db` and `model.anthropic`.
 */
@ZelkovaModule({
  workflows: [SummarizeNotes],
  tools,
  roles,
  contexts: [NotesContext],
  adapters: {
    'app-db': PostgresAdapter.configure({
      host: setting('app.db.host'),
      port: setting<number>('app.db.port'),
      database: setting('app.db.database'),
      user: setting('app.db.user'),
      credentials: 'app-db',
      operations: noteQueries,
    }),
  },
  models: {
    default: AnthropicModel.configure({ model: setting('app.model'), credentials: 'anthropic' }),
  },
})
export class AppModule {}
