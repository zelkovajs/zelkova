import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { CONSOLE_ROOT } from '../../src/console.js';

describe('CONSOLE_ROOT', () => {
  it('is the dist/console directory of the core package, where vite build writes the console', () => {
    const packageDir = fileURLToPath(new URL('../../', import.meta.url));
    expect(CONSOLE_ROOT).toBe(`${join(packageDir, 'dist', 'console')}/`);
  });
});
