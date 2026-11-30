import { defineRoles } from '@zelkovajs/core';

/** The application roles. A person with the role `greeter` can start the `greeting` workflow. */
export const roles = defineRoles({
  greeter: ['greetings:run'],
});
