import { FileSystemAdapter, ZelkovaModule, setting } from '@zelkovajs/core';
import type { ZelkovaModuleOptions } from '@zelkovajs/core';

import { supplierPortalAdapter } from './adapters/supplier-portal.adapter.js';
import { appModuleOptions } from './app.module.js';
import { SupplierContext } from './contexts/supplier.context.js';
import { supplierRoles } from './roles.js';
import { SaveSupplierReport } from './tools/save-supplier-report.tool.js';

/**
 * The origin of the supplier portal. The example uses the fake supplier portal of
 * `test/support/supplier-portal.ts`: `pnpm run portal` starts it on this origin. For a
 * real portal, put its origin here. The code declares the allowed origins, so a change
 * goes through a review and a deploy.
 */
export const SUPPLIER_PORTAL = 'http://127.0.0.1:4310';

// #region connection
/**
 * Adds the supplier portal of milestone 7 to the parts of an application module: the
 * browser connection `supplier-portal`, the `supplier` context, the tool
 * `save_supplier_report` and the role `supplier-reader`.
 */
export function withSupplierPortal(options: ZelkovaModuleOptions, origin: string): ZelkovaModuleOptions {
  return {
    ...options,
    tools: [...(options.tools ?? []), SaveSupplierReport],
    contexts: [...(options.contexts ?? []), SupplierContext],
    roles: { ...options.roles, ...supplierRoles },
    adapters: {
      ...options.adapters,
      // The adapter names the browser connection, not a secret. A person logs in, and
      // the instance keeps the session of the connection.
      'supplier-portal': supplierPortalAdapter(origin).configure({
        connection: 'supplier-portal',
        origins: [origin],
        loginUrl: `${origin}/login`,
      }),
    },
  };
}
// #endregion connection

/**
 * The application module of `src/main.supplier.ts`: `AppModule` with the supplier
 * portal. It needs a browser worker that reaches `SUPPLIER_PORTAL`. A worker container
 * reaches `127.0.0.1` of the host only on the host network: `docker run --network host`.
 */
@ZelkovaModule(withSupplierPortal(appModuleOptions(FileSystemAdapter.configure({ mount: setting('app.reports.mount') })), SUPPLIER_PORTAL))
export class SupplierAppModule {}
