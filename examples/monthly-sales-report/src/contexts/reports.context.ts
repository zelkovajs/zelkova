import { fileContext } from '@zelkovajs/core';

// #region reports
/**
 * The report files. Each path below `monthly/` routes to the storage adapter
 * `reports-store`. The application module chooses that adapter: the file system in
 * `AppModule`, Google Drive in `GoogleDriveAppModule`.
 */
export const ReportsContext = fileContext('reports', {
  routes: { 'monthly/': 'reports-store' },
  writeTo: 'reports-store',
  permissions: { read: 'reports:read', write: 'reports:write' },
});
// #endregion reports
