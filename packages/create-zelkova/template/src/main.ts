import { Zelkova } from '@zelkovajs/core';

import { AppModule } from './app.module.js';

// The entry file of `zelkova dev` and `zelkova start`.
const app = await Zelkova.create(AppModule);
await app.start();
