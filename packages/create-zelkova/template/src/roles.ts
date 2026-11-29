import { defineRoles } from '@zelkovajs/core';

/** The application roles. Each role grants a list of permissions. */
export const roles = defineRoles({
  analyst: ['notes:summarize', 'notes:read', 'model:default'],
});
