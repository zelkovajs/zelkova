import { Validator } from '@cfworker/json-schema';
import type { OutputUnit, Schema } from '@cfworker/json-schema';
import { createErrorHandler, toErrorSchema, unwrapErrorHandler, validationDataMerge } from '@rjsf/utils';
import type { CustomValidator, ErrorTransformer, RJSFSchema, RJSFValidationError, UiSchema, ValidationData, ValidatorType } from '@rjsf/utils';

/**
 * The JSON Schema validator of the workflow forms.
 *
 * The usual validator of react-jsonschema-form is Ajv. Ajv compiles each schema with
 * `new Function`, and the Content-Security-Policy `script-src 'self'` of the console
 * refuses that. `@cfworker/json-schema` reads the schema without code generation.
 * The server checks the input again, so this check only gives quick feedback.
 */

/** Keywords whose error only states that a sub-schema failed. The sub-schema reports its own error. */
const WRAPPER_KEYWORDS: ReadonlySet<string> = new Set([
  'properties',
  'items',
  'prefixItems',
  'additionalItems',
  'allOf',
  '$ref',
  '$dynamicRef',
  'dependentSchemas',
  'unevaluatedProperties',
  'unevaluatedItems',
  'if',
  'then',
  'else',
]);

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const INDEX = /^\d+$/;

/** Turns a JSON pointer such as `#/items/0/name` into the property form of rjsf: `.items.0.name`. */
export function propertyOf(pointer: string): string {
  const parts = pointer.replace(/^#/, '').split('/').slice(1);
  return parts
    .map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'))
    .map((part) => (IDENTIFIER.test(part) || INDEX.test(part) ? `.${part}` : `[${JSON.stringify(part)}]`))
    .join('');
}

const REQUIRED = /required property "([^"]*)"/;

function toRjsfError(unit: OutputUnit): RJSFValidationError {
  let property = propertyOf(unit.instanceLocation);
  let message = unit.error;
  if (unit.keyword === 'required') {
    const name = REQUIRED.exec(unit.error)?.[1];
    if (name !== undefined) {
      property += propertyOf(`#/${name.replace(/~/g, '~0').replace(/\//g, '~1')}`);
      message = 'must have a value';
    }
  }
  return {
    name: unit.keyword,
    message,
    property,
    schemaPath: unit.keywordLocation,
    stack: property === '' ? message : `${property} ${message}`,
    params: {},
  };
}

/** Adds the definitions of the root schema, so that a `$ref` in a sub-schema resolves. */
function withDefinitions(schema: RJSFSchema, root: RJSFSchema | undefined): RJSFSchema {
  if (root === undefined || root === schema) return schema;
  const extra: RJSFSchema = {};
  if (root.$defs !== undefined) extra.$defs = root.$defs;
  if (root.definitions !== undefined) extra.definitions = root.definitions;
  return { ...extra, ...schema };
}

function validate(schema: RJSFSchema, data: unknown): OutputUnit[] {
  // zod writes the input schemas in the 2020-12 dialect of JSON Schema.
  const result = new Validator(schema as Schema, '2020-12', false).validate(data);
  return result.valid ? [] : result.errors;
}

/** Each validation error of the data, without the errors of wrapper keywords. */
export function validationErrors(schema: RJSFSchema, data: unknown): RJSFValidationError[] {
  return validate(schema, data)
    .filter((unit) => !WRAPPER_KEYWORDS.has(unit.keyword))
    .map(toRjsfError);
}

export const formValidator: ValidatorType = {
  validateFormData(
    formData: unknown,
    schema: RJSFSchema,
    customValidate?: CustomValidator,
    transformErrors?: ErrorTransformer,
    uiSchema?: UiSchema,
  ): ValidationData<unknown> {
    let errors = validationErrors(schema, formData ?? {});
    if (transformErrors !== undefined) errors = transformErrors(errors, uiSchema);
    const data: ValidationData<unknown> = { errors, errorSchema: toErrorSchema(errors) };
    if (customValidate === undefined) return data;
    const handler = customValidate(formData, createErrorHandler(formData), uiSchema, data.errorSchema);
    return validationDataMerge(data, unwrapErrorHandler(handler));
  },

  isValid(schema: RJSFSchema, formData: unknown, rootSchema: RJSFSchema): boolean {
    try {
      return validate(withDefinitions(schema, rootSchema), formData).length === 0;
    } catch {
      return false;
    }
  },

  rawValidation<Result = unknown>(schema: RJSFSchema, formData?: unknown): { errors?: Result[]; validationError?: Error } {
    try {
      return { errors: validate(schema, formData) as Result[] };
    } catch (error) {
      return { validationError: error instanceof Error ? error : new Error(String(error)) };
    }
  },
};
