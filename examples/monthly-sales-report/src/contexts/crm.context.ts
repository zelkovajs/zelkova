import { DataContext, DataSource, Operation } from '@zelkovajs/core';
import type { DataAdapterClient } from '@zelkovajs/core';

import { SalesQuery } from '../queries/crm.js';
import type { CustomerTotal } from '../queries/crm.js';

/** The CRM data. The context reaches the database only through the `crm-db` adapter. */
@DataContext('crm')
export class CrmContext {
  constructor(@DataSource('crm-db') private readonly db: DataAdapterClient) {}

  /** The total of each customer in one region and month, largest first. */
  @Operation({ input: SalesQuery, permissions: ['crm:read'] })
  salesByMonth(input: SalesQuery): Promise<CustomerTotal[]> {
    return this.db.execute<CustomerTotal[]>('salesByMonth', input);
  }
}
