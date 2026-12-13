import { DataContext, DataSource, Operation } from '@zelkovajs/core';
import type { DataAdapterClient } from '@zelkovajs/core';

import { SupplierReportQuery } from '../adapters/supplier-portal.adapter.js';
import type { SupplierFile } from '../adapters/supplier-portal.adapter.js';

// #region context
/**
 * The supplier portal. The context reaches the portal only through the browser adapter
 * `supplier-portal`. Each call also needs the permission `connections:supplier-portal`
 * of the browser connection.
 */
@DataContext('supplier')
export class SupplierContext {
  constructor(@DataSource('supplier-portal') private readonly portal: DataAdapterClient) {}

  /** The supplier report of one month, as a file. */
  @Operation({ input: SupplierReportQuery, permissions: ['supplier:read'] })
  monthlyReport(input: SupplierReportQuery): Promise<SupplierFile> {
    return this.portal.execute<SupplierFile>('downloadSupplierReport', input);
  }
}
// #endregion context
