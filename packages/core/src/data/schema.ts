import { z } from 'zod';

/** Returns true if the value is a zod schema. */
export function isZodSchema(value: unknown): value is z.ZodType {
  return typeof value === 'object' && value !== null && '_zod' in value && typeof (value as z.ZodType).safeParse === 'function';
}

/** The issues of a failed parse as readable text. The text can hold input values, so it goes only in an error message. */
export function issuesOf(error: z.ZodError): string {
  return z.prettifyError(error);
}
