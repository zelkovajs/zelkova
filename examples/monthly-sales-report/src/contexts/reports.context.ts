import { fileContext } from '@zelkovajs/core';

// #region reports
/**
 * The report files. Each path below `monthly/` and `supplier/` routes to the storage
 * adapter `reports-store`. `supplier/` holds the files of the supplier portal. The
 * application module chooses that adapter: the file system in `AppModule`, Google Drive
 * in `GoogleDriveAppModule`.
 */
export const ReportsContext = fileContext('reports', {
  routes: { 'monthly/': 'reports-store', 'supplier/': 'reports-store' },
  writeTo: 'reports-store',
  permissions: { read: 'reports:read', write: 'reports:write' },
});
// #endregion reports
