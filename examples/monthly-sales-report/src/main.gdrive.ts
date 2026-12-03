import { Zelkova } from '@zelkovajs/core';

import { GoogleDriveAppModule } from './gdrive.module.js';

// The entry file for the reports on Google Drive: `zelkova dev --entry src/main.gdrive.ts`.
const app = await Zelkova.create(GoogleDriveAppModule);
await app.start();
