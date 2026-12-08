import { defineRoles } from '@zelkovajs/core';

/**
 * The application roles of the milestone 2 to 5 scenarios. A sales analyst starts the
 * report, reads the saved files and uses the models `private` and `default`. The analyst
 * also holds `crm:remind`, so the model can ask for an invoice reminder in a run of the
 * analyst.
 * A report approver approves the report before the run saves it. The run saves the
 * report with the permissions of the analyst who started it.
 *
 * Both roles hold `model:default`, because the chat session manager calls the model
 * `default` for each chat message of the person.
 */
export const roles = defineRoles({
  'sales-analyst': ['reports:run', 'crm:read', 'reports:read', 'reports:write', 'crm:remind', 'model:private', 'model:default'],
  'report-approver': ['reports:approve', 'reports:read', 'model:default'],
});
