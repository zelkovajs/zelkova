import { PostgresAdapter } from '@zelkovajs/adapter-postgres';
import { FileSystemAdapter, ZelkovaModule, setting } from '@zelkovajs/core';
import type { ConfiguredAdapter, ZelkovaModuleOptions } from '@zelkovajs/core';
import { AnthropicModel } from '@zelkovajs/model-anthropic';

import { CrmContext } from './contexts/crm.context.js';
import { ReportsContext } from './contexts/reports.context.js';
import { crmQueries } from './queries/crm.js';
import { roles } from './roles.js';
import { tools } from './tools/index.js';
import { MonthlySalesReport } from './workflows/monthly-sales-report.workflow.js';
import { ReadReport } from './workflows/read-report.workflow.js';

/**
 * The parts of the application module. Only the storage adapter of the reports differs
 * between `AppModule` and `GoogleDriveAppModule`.
 *
 * The values that change between environments come from `zelkova.config.ts` through
 * `setting('app.*')`. The passwords and the API key are stored secrets:
 * `connection.crm-db` and `model.anthropic`.
 */
export function appModuleOptions(reportsStore: ConfiguredAdapter): ZelkovaModuleOptions {
  return {
    workflows: [MonthlySalesReport, ReadReport],
    tools,
    roles,
    contexts: [CrmContext, ReportsContext],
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
      // The storage of the `reports` file context.
      'reports-store': reportsStore,
    },
    // #endregion connections
    // #region models
    models: {
      default: AnthropicModel.configure({ model: setting('app.model'), credentials: 'anthropic' }),
    },
    // #endregion models
  };
}

// #region file-system
/** The application module of `src/main.ts`. The reports go to a local directory. */
@ZelkovaModule(appModuleOptions(FileSystemAdapter.configure({ mount: setting('app.reports.mount') })))
export class AppModule {}
// #endregion file-system
