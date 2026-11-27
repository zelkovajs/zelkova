import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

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
  test: {
    include: ['test/**/*.test.ts'],
    // The first test of a file starts an embedded database, which takes several seconds.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
