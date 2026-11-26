import { fileURLToPath } from 'node:url';

import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

const packagesDir = fileURLToPath(new URL('./packages/', import.meta.url));

// Vitest transforms TypeScript with esbuild by default, and esbuild drops the
// decorator metadata that dependency injection reads. SWC keeps it.
export default defineConfig({
  plugins: [
    swc.vite({
      jsc: {
        parser: { syntax: 'typescript', decorators: true },
        transform: { legacyDecorator: true, decoratorMetadata: true },
        target: 'es2023',
      },
    }),
  ],
  oxc: false,
  resolve: {
    // A package exports its `dist` files, and the tests run before the build.
    // So the tests read each workspace package from its `src` files.
    alias: [
      { find: /^@zelkovajs\/([a-z-]+)$/, replacement: `${packagesDir}$1/src/index.ts` },
      { find: /^@zelkovajs\/([a-z-]+)\/([a-z-]+)$/, replacement: `${packagesDir}$1/src/$2.ts` },
    ],
  },
  test: {
    include: ['test/**/*.test.ts', 'packages/*/test/**/*.test.ts'],
    passWithNoTests: false,
    // The first test of a file starts an embedded database. On a busy machine, that
    // takes longer than the default limit of 5 seconds.
    testTimeout: 30_000,
  },
});
