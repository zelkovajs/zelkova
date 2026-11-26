import { defineRoles } from '@zelkovajs/core';

/**
 * The application roles. Milestone 1 has one signed-in person, so it needs one role.
 * The approver role and the report files arrive in milestone 2.
 */
export const roles = defineRoles({
  'sales-analyst': ['reports:run', 'crm:read', 'model:default'],
});
