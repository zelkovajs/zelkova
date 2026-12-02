import { GoogleDriveAdapter } from '@zelkovajs/adapter-gdrive';
import { ZelkovaModule } from '@zelkovajs/core';

import { appModuleOptions } from './app.module.js';

// #region google-drive
/**
 * The application module of `src/main.gdrive.ts`. The reports go to the folder
 * `zelkova/reports` in the My Drive of a person. The secret `connection.gdrive` holds the
 * `authorized_user` JSON of the login command of `@zelkovajs/adapter-gdrive`.
 *
 * For a shared drive, replace `myDrive: true` with `sharedDrive: '<name of the drive>'`.
 * The secret then holds the JSON key of a service account.
 */
@ZelkovaModule(
  appModuleOptions(GoogleDriveAdapter.configure({ myDrive: true, rootFolder: 'zelkova/reports', credentials: 'gdrive' })),
)
export class GoogleDriveAppModule {}
// #endregion google-drive
