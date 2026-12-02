import { ZelkovaModule } from '@zelkovajs/core';

import { roles } from './roles.js';
import { ExpenseApproval } from './workflows/expense-approval.workflow.js';

/** The application module. One instance serves each workflow of this list through the HTTP API. */
@ZelkovaModule({
  workflows: [ExpenseApproval],
  roles,
})
export class AppModule {}
