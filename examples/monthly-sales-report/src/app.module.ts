import { PostgresAdapter } from '@zelkovajs/adapter-postgres';
import { ZelkovaModule, setting } from '@zelkovajs/core';
import { AnthropicModel } from '@zelkovajs/model-anthropic';

import { CrmContext } from './contexts/crm.context.js';
import { crmQueries } from './queries/crm.js';
import { roles } from './roles.js';
import { tools } from './tools/index.js';
import { MonthlySalesReport } from './workflows/monthly-sales-report.workflow.js';

/**
 * The application module. The values that change between environments come from
 * `zelkova.config.ts` through `setting('app.*')`. The passwords and the API key are
 * stored secrets: `connection.crm-db` and `model.anthropic`.
 */
@ZelkovaModule({
  workflows: [MonthlySalesReport],
  tools,
  roles,
  contexts: [CrmContext],
  // #region connections
  adapters: {
    'crm-db': PostgresAdapter.configure({
      host: setting('app.crm.host'),
      port: setting<number>('app.crm.port'),
      database: setting('app.crm.database'),
      user: setting('app.crm.user'),
      credentials: 'crm-db',
      operations: crmQueries,
    }),
  },
  // #endregion connections
  // #region models
  models: {
    default: AnthropicModel.configure({ model: setting('app.model'), credentials: 'anthropic' }),
  },
  // #endregion models
})
export class AppModule {}
