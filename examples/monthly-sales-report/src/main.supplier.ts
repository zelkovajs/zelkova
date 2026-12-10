import { Zelkova } from '@zelkovajs/core';

import { SupplierAppModule } from './supplier.module.js';

// The entry file with the supplier portal of milestone 7: `zelkova dev --entry src/main.supplier.ts`.
const app = await Zelkova.create(SupplierAppModule);
await app.start();
