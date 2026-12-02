import { ZelkovaModule } from '@zelkovajs/core';

import { roles } from './roles.js';
import { ExpenseApproval } from './workflows/expense-approval.workflow.js';
import { ExpensePolicyWorkflow } from './workflows/expense-policy.workflow.js';

/** The application module. One instance serves each workflow of this list through the HTTP API. */
@ZelkovaModule({
  workflows: [ExpenseApproval, ExpensePolicyWorkflow],
  roles,
})
export class AppModule {}
