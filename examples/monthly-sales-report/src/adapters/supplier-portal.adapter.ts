import { BrowserAdapter, BrowserOperation } from '@zelkovajs/adapter-browser';
import type { BrowserAdapterConfig, BrowserOperationContext } from '@zelkovajs/adapter-browser';
import { ZelkovaError } from '@zelkovajs/core';
import type { ConfiguredAdapter } from '@zelkovajs/core';
import type { Page } from 'playwright-core';
import { z } from 'zod';

import { Month } from '../queries/crm.js';

/** The input of `downloadSupplierReport`. */
export const SupplierReportQuery = z.object({ month: Month });
export type SupplierReportQuery = z.infer<typeof SupplierReportQuery>;

/** The file that `downloadSupplierReport` gives. */
export interface SupplierFile {
  body: Uint8Array;
  contentType: string | null;
  fileName: string;
}

// #region browser-adapter
/**
 * The browser adapter of the supplier portal at `origin`. The portal has no API. The
 * scripts open its pages in a browser on the browser worker, with the session of the
 * browser connection already loaded.
 */
export function supplierPortalAdapter(origin: string) {
  @BrowserAdapter({ kind: 'supplier-portal' })
  class SupplierPortalAdapter {
    // The decorator adds this method. TypeScript does not see it, so declare it here.
    declare static configure: (config: BrowserAdapterConfig) => ConfiguredAdapter;

    // The session check. It runs before each operation, so it opens only one page.
    async isLoggedIn(page: Page): Promise<boolean> {
      await page.goto(`${origin}/`);
      return (await page.locator('#logout').count()) > 0;
    }

    // One operation. The method name is the operation name.
    @BrowserOperation({ input: SupplierReportQuery, effect: 'read' })
    async downloadSupplierReport(page: Page, { month }: SupplierReportQuery, ctx: BrowserOperationContext): Promise<SupplierFile> {
      await page.goto(`${origin}/reports`);
      const link = page.locator(`a[data-month="${month}"]`);
      if ((await link.count()) === 0) {
        throw new ZelkovaError('not_found', `The supplier portal has no report for ${month}.`, { month });
      }
      // The worker keeps no copy of the file. The bytes come back to the instance.
      return ctx.download(() => link.click({ timeout: 5_000 }));
    }
  }
  return SupplierPortalAdapter;
}
// #endregion browser-adapter
