import { defineRoles } from '@zelkovajs/core';

/**
 * The application roles of the milestone 2 and 3 scenarios. A sales analyst starts the
 * report, reads the saved files and uses the model `default`. The analyst also holds
 * `crm:remind`, so the model can ask for an invoice reminder in a run of the analyst.
 * A report approver approves the report before the run saves it. The run saves the
 * report with the permissions of the analyst who started it.
 */
export const roles = defineRoles({
  'sales-analyst': ['reports:run', 'crm:read', 'reports:read', 'reports:write', 'crm:remind', 'model:default'],
  'report-approver': ['reports:approve', 'reports:read'],
});
