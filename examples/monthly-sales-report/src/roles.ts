import { defineRoles } from '@zelkovajs/core';

/**
 * The application roles of the milestone 2 scenario. A sales analyst starts the report
 * and reads the saved files. A report approver approves the report before the run
 * saves it. The run saves the report with the permissions of the analyst who started it.
 */
export const roles = defineRoles({
  'sales-analyst': ['reports:run', 'crm:read', 'reports:read', 'reports:write', 'model:default'],
  'report-approver': ['reports:approve', 'reports:read'],
});
