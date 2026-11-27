/**
 * `@rjsf/core` exports a test helper that imports `@rjsf/validator-ajv8`. The console
 * does not use that helper, and Ajv needs `new Function`, which the policy of the
 * console refuses. So the build replaces that import with this empty module.
 */
const noValidator = undefined;
export default noValidator;
