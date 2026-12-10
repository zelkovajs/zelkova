import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { startFakeSite } from '@zelkovajs/adapter-browser/testing';
import type { FakeSite } from '@zelkovajs/adapter-browser/testing';

// The fake supplier portal of the example. It is not a real website, and its account is a
// test account. The tests start it on a free port. `pnpm run portal` starts it on the port
// of SUPPLIER_PORTAL in src/supplier.module.ts, for a manual run:
//
//     node test/support/supplier-portal.ts
//
// Node.js runs this file without a build, so it imports only packages.

/** The port of `SUPPLIER_PORTAL` in `src/supplier.module.ts`. */
export const PORTAL_PORT = 4310;

/** The test account of the fake portal. The login asks for the one-time code too. */
export const PORTAL_LOGIN = { username: 'alice', password: 'fake-portal-password', code: '246810' };

/** The supplier report of each month on the fake portal, in CSV. */
export const SUPPLIER_CSV: Readonly<Record<string, string>> = {
  '2026-10': 'product,units,amount\nWidget A,100,3000\nWidget B,30,1500\n',
  '2026-11': 'product,units,amount\nWidget A,120,3600\nWidget B,40,2000\n',
};

// #region fake-portal
/**
 * Starts the fake supplier portal on `127.0.0.1`. It has a login form with a one-time
 * code, the page `/reports` with a link for each month, and the CSV file of each month.
 * Each page gives a new session cookie, so each run saves the session again.
 */
export function startSupplierPortal(port = 0): Promise<FakeSite> {
  const months = Object.keys(SUPPLIER_CSV);
  const links = months.map((month) => `<li><a data-month="${month}" href="/reports/${month}.csv">${month}</a></li>`).join('');
  const files = Object.fromEntries(
    months.map((month) => [`/reports/${month}.csv`, { body: SUPPLIER_CSV[month]!, fileName: `supplier-${month}.csv`, contentType: 'text/csv' }]),
  );
  return startFakeSite({ port, login: PORTAL_LOGIN, refreshCookie: true, pages: { '/reports': `<h1>Reports</h1><ul>${links}</ul>`, ...files } });
}
// #endregion fake-portal

// `import.meta.main` needs Node.js 24.2, and the repository allows each Node.js 24.
if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const site = await startSupplierPortal(PORTAL_PORT);
  console.log(`The fake supplier portal listens on ${site.origin}.`);
  console.log(`Log in with the user name "${PORTAL_LOGIN.username}", the password "${PORTAL_LOGIN.password}" and the code "${PORTAL_LOGIN.code}".`);
  console.log('Press Ctrl+C to stop it.');
  const stop = (): void => void site.close().then(() => process.exit(0));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
