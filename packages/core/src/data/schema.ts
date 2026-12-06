import { z } from 'zod';

export { isZodSchema } from '@zelkovajs/adapter-kit/contracts';

/** The issues of a failed parse as readable text. The text can hold input values, so it goes only in an error message. */
export function issuesOf(error: z.ZodError): string {
  return z.prettifyError(error);
}
