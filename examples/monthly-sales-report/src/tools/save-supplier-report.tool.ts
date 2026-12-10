import { Context, Tool, ZelkovaError } from '@zelkovajs/core';
import type { FileInfo } from '@zelkovajs/core';
import { z } from 'zod';

import { SupplierContext } from '../contexts/supplier.context.js';
import { Month } from '../queries/crm.js';

/** One row of the supplier report: a product, the units and the amount of the month. */
export interface SupplierRow {
  product: string;
  units: number;
  amount: number;
}

/** The result of `save_supplier_report`: the path of the saved file and its rows. */
export interface SupplierReport {
  path: string;
  rows: SupplierRow[];
}

/** The `put` operation of the `reports` file context. */
interface ReportFiles {
  put(input: { path: string; body: string | Uint8Array; contentType?: string }): Promise<FileInfo>;
}

/**
 * The rows of a supplier report in CSV: a header line, then `product,units,amount` on
 * each line. A row that is not valid stops the run with `non_retryable`, because a
 * second download gives the same file.
 */
export function parseSupplierCsv(text: string): SupplierRow[] {
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '');
  return lines.slice(1).map((line, index) => {
    const [product, units, amount, ...rest] = line.split(',').map((cell) => cell.trim());
    const row = { product: product ?? '', units: Number(units), amount: Number(amount) };
    // Number('') is 0, so an empty cell needs its own check.
    const empty = [product, units, amount].some((cell) => cell === undefined || cell === '');
    if (rest.length > 0 || empty || !Number.isFinite(row.units) || !Number.isFinite(row.amount)) {
      throw new ZelkovaError('non_retryable', `Line ${index + 2} of the supplier report is not a valid row.`, { line: index + 2 });
    }
    return row;
  });
}

// #region save-tool
/**
 * Downloads the supplier report of a month, and saves the file in the `reports` context
 * as `supplier/<month>.csv`. A data context does not call a different context, so this
 * tool gives the bytes of the browser operation to the file context.
 */
@Tool({
  name: 'save_supplier_report',
  description: 'Download the supplier report of a month from the supplier portal, and save it in the reports location',
  input: z.object({ month: Month }),
  permissions: ['supplier:read', 'reports:write'],
  effect: 'action',
  // A second call downloads the same file and replaces the saved file. So the tool is
  // safe to repeat, and keeps the default `repeatSafe: true`.
})
export class SaveSupplierReport {
  constructor(
    @Context('supplier') private readonly supplier: SupplierContext,
    @Context('reports') private readonly reports: ReportFiles,
  ) {}

  async handle({ month }: { month: string }): Promise<SupplierReport> {
    const file = await this.supplier.monthlyReport({ month });
    const rows = parseSupplierCsv(new TextDecoder().decode(file.body));
    const path = `supplier/${month}.csv`;
    await this.reports.put({ path, body: file.body, contentType: 'text/csv' });
    return { path, rows };
  }
}
// #endregion save-tool
