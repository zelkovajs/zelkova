import { afterEach, describe, expect, it } from 'vitest';

import { ZelkovaError } from '@zelkovajs/core';
import { createTestingModule, fakeContext, fakeFileContext, scriptedLlm } from '@zelkovajs/core/testing';
import type { TestCaller, TestingModule } from '@zelkovajs/core/testing';

import { CrmContext } from '../src/contexts/crm.context.js';
import { SupplierContext } from '../src/contexts/supplier.context.js';
import { roles, supplierRoles } from '../src/roles.js';
import { SUPPLIER_PORTAL } from '../src/supplier.module.js';
import { tools } from '../src/tools/index.js';
import { SaveSupplierReport, parseSupplierCsv } from '../src/tools/save-supplier-report.tool.js';
import { MonthlySalesReport, ReportInput } from '../src/workflows/monthly-sales-report.workflow.js';
import { expectDiagramPath } from './support/diagram.js';
import { PORTAL_PORT, SUPPLIER_CSV } from './support/supplier-portal.js';

// The step `supplier-report` of milestone 7, with fake contexts and a scripted model. The
// test needs no browser and no browser worker. test/supplier-portal.test.ts runs the
// real browser adapter against the fake supplier portal.

const DRAFT = '# Sales summary\nAcme led November.';
const ALICE: TestCaller = { name: 'alice', permissions: [...roles['sales-analyst'], ...supplierRoles['supplier-reader']] };
const BOB: TestCaller = { name: 'bob', permissions: roles['report-approver'] };

let t: TestingModule | undefined;
/** The months that the fake supplier context received. */
let downloads: string[] = [];

afterEach(async () => {
  await t?.close();
  t = undefined;
  downloads = [];
});

describe('MonthlySalesReport with the supplier report', () => {
  it('downloads the supplier report in a step, saves the file and adds the numbers to the report', async () => {
    // #region fake-context-test
    const reports = fakeFileContext({ permissions: { read: 'reports:read', write: 'reports:write' } });
    t = await createTestingModule({
      workflows: [MonthlySalesReport],
      tools: [...tools, SaveSupplierReport],
      contexts: {
        crm: fakeContext(CrmContext, { salesByMonth: async () => [{ customer: 'Acme', total: 120_000, email: null }] }),
        reports,
        // The fake replaces the browser adapter, so the test needs no browser.
        supplier: fakeContext(SupplierContext, {
          monthlyReport: async ({ month }) => {
            downloads.push(month);
            return { body: new TextEncoder().encode(SUPPLIER_CSV[month]!), contentType: 'text/csv', fileName: `supplier-${month}.csv` };
          },
        }),
      },
      llm: { private: scriptedLlm([{ text: DRAFT }]) },
      caller: ALICE,
    });

    const run = await t.start('monthly-sales-report', { month: '2026-11', region: 'kr', supplier: true });
    expect(downloads).toEqual(['2026-11']);
    expect(await reports.read('supplier/2026-11.csv')).toBe(SUPPLIER_CSV['2026-11']);
    expect(run.wait?.question).toContain('| Widget A | 120 | 3600 |');
    expect(run.sections.map(({ name }) => name)).toEqual(['Load sales', 'Supplier report', 'Draft report', 'Approve']);

    await run.answer({ approve: true }, { as: BOB });
    const report = await reports.read('monthly/kr/2026-11.md');
    expect(report).toContain(DRAFT);
    expect(report).toContain('## Supplier report for 2026-11');
    expect(report).toContain('Total amount: 5600');
    // #endregion fake-context-test
    expectDiagramPath(run);
    expect(t.stepCalls(run)).toEqual([
      { step: 'load-sales', calls: 1 },
      { step: 'supplier-report', calls: 1 },
      { step: 'save-report', calls: 1 },
    ]);
    expect(t.toolCalls(run).map((call) => call.tool)).toEqual(['sales_by_month', 'save_supplier_report', 'save_report']);
  });

  it('reads no supplier report without supplier: true, so an instance without the portal runs as before', async () => {
    const reports = fakeFileContext({ permissions: { read: 'reports:read', write: 'reports:write' } });
    t = await createTestingModule({
      workflows: [MonthlySalesReport],
      tools,
      contexts: { crm: fakeContext(CrmContext, { salesByMonth: async () => [] }), reports },
      llm: { private: scriptedLlm([{ text: DRAFT }]) },
      caller: { name: 'alice', permissions: roles['sales-analyst'] },
    });
    const run = await t.start('monthly-sales-report', { month: '2026-11', region: 'kr' });
    await run.answer({ approve: true }, { as: BOB });
    expect(await reports.read('monthly/kr/2026-11.md')).toBe(DRAFT);
    expect(ReportInput.parse({ region: 'kr' }).supplier).toBe(false);
  });
});

describe('parseSupplierCsv', () => {
  it('reads the rows after the header line', () => {
    expect(parseSupplierCsv('product,units,amount\r\nWidget A,120,3600\n\n')).toEqual([{ product: 'Widget A', units: 120, amount: 3600 }]);
  });

  it('refuses a row that is not valid with non_retryable, and names the line', () => {
    for (const row of ['Widget A,many,3600', 'Widget A,1', ',1,2', 'Widget A,,3600', 'Widget A,1,', 'Widget A,1,2,3']) {
      let error: unknown;
      try {
        parseSupplierCsv(`product,units,amount\n${row}\n`);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(ZelkovaError);
      expect(error).toMatchObject({ code: 'non_retryable', details: { line: 2 } });
    }
  });
});

describe('the fake supplier portal', () => {
  it('listens on the origin that the code declares', () => {
    expect(SUPPLIER_PORTAL).toBe(`http://127.0.0.1:${PORTAL_PORT}`);
  });
});
