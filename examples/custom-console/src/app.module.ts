import { ZelkovaModule } from '@zelkovajs/core';

import { roles } from './roles.js';
import { Greeting } from './workflows/greeting.workflow.js';

/** The application module. `zelkova.config.ts` names the directory of the custom console. */
@ZelkovaModule({
  workflows: [Greeting],
  roles,
})
export class AppModule {}
