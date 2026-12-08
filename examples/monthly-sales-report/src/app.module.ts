import { PostgresAdapter } from '@zelkovajs/adapter-postgres';
import { FileSystemAdapter, ZelkovaModule, setting } from '@zelkovajs/core';
import type { ConfiguredAdapter, ZelkovaModuleOptions } from '@zelkovajs/core';
import { AnthropicModel } from '@zelkovajs/model-anthropic';
import { OpenAIModel } from '@zelkovajs/model-openai';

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
 *
 * The model `default` is a hosted model. The model `private` runs on a computer of the
 * organization, for example in Ollama, and needs no key. The `crm` context approves only
 * `private`, so the CRM data does not leave the organization.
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
      private: OpenAIModel.configure({
        model: setting('app.privateModel.model'),
        baseUrl: setting('app.privateModel.baseUrl'),
        // Set the same context size in the runtime, for example OLLAMA_CONTEXT_LENGTH=32768.
        contextTokens: 32_768,
        // An internal price in USD for each million tokens. The organization chooses it, so
        // the model budgets also apply to the self-hosted model.
        price: { inputPerMTok: 0.5, outputPerMTok: 2 },
      }),
    },
    // #endregion models
  };
}

// #region file-system
/** The application module of `src/main.ts`. The reports go to a local directory. */
@ZelkovaModule(appModuleOptions(FileSystemAdapter.configure({ mount: setting('app.reports.mount') })))
export class AppModule {}
// #endregion file-system
