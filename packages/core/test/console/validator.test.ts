import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { formValidator, propertyOf, validationErrors } from '../../console/src/app/validator.js';

const schema = z.toJSONSchema(
  z.object({ month: z.string().regex(/^\d{4}-\d{2}$/), items: z.array(z.object({ 'first-name': z.string() })).optional() }),
  { io: 'input' },
) as Record<string, unknown>;

describe('the form validator', () => {
  it('accepts valid data', () => {
    expect(formValidator.validateFormData({ month: '2026-10' }, schema).errors).toEqual([]);
    expect(formValidator.isValid(schema, { month: '2026-10' }, schema)).toBe(true);
  });

  it('reports a missing property on the field of that property', () => {
    const { errors, errorSchema } = formValidator.validateFormData({}, schema);
    expect(errors.map((error) => [error.name, error.property])).toEqual([['required', '.month']]);
    expect(errorSchema).toMatchObject({ month: { __errors: ['must have a value'] } });
  });

  it('reports a pattern error on its field, without the error of the wrapper keyword', () => {
    const errors = validationErrors(schema, { month: 'October', items: [{ 'first-name': 3 }] });
    expect(errors.map((error) => [error.name, error.property])).toEqual([
      ['pattern', '.month'],
      ['type', '.items.0["first-name"]'],
    ]);
  });

  it('turns a JSON pointer into an rjsf property', () => {
    expect(propertyOf('#')).toBe('');
    expect(propertyOf('#/a/0/b~1c')).toBe('.a.0["b/c"]');
  });

  it('builds no code at run time, so the policy script-src self allows it', () => {
    const original = globalThis.Function;
    const refused = new Proxy(original, {
      construct() {
        throw new Error('new Function is refused');
      },
      apply() {
        throw new Error('Function() is refused');
      },
    });
    globalThis.Function = refused;
    try {
      expect(formValidator.validateFormData({ month: 'x' }, schema).errors).toHaveLength(1);
    } finally {
      globalThis.Function = original;
    }
  });
});
