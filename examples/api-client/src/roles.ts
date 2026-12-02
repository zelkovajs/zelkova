import { defineRoles } from '@zelkovajs/core';

/**
 * The application roles. A `requester` can start the `expense-approval` workflow. An
 * `approver` can answer the wait of a run.
 */
export const roles = defineRoles({
  requester: ['expenses:submit'],
  approver: ['expenses:approve'],
});
