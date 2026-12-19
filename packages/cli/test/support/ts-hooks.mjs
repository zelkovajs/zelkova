// Module hooks for a child process of a test. The tests run before the build, so a child
// process reads each workspace package from its `src` files, as `vitest.config.ts` states.
// The hooks compile each TypeScript file with SWC. Load them with `--import`.
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { transformSync } from '@swc/core';

const packagesDir = fileURLToPath(new URL('../../../', import.meta.url));

// The same aliases as `vitest.config.ts`, in the same order.
const ALIASES = [
  [/^@zelkovajs\/core\/(contracts|internal)$/, `${packagesDir}core/src/exports/$1.ts`],
  [/^@zelkovajs\/core\/testing$/, `${packagesDir}core/src/testing/index.ts`],
  [/^@zelkovajs\/core\/testing\/([a-z-]+)$/, `${packagesDir}core/src/testing/$1.ts`],
  [/^@zelkovajs\/adapter-kit\/(testing|contracts)$/, `${packagesDir}adapter-kit/src/$1.ts`],
  [/^@zelkovajs\/adapter-browser\/testing$/, `${packagesDir}adapter-browser/src/testing.ts`],
  [/^@zelkovajs\/([a-z-]+)$/, `${packagesDir}$1/src/index.ts`],
];

registerHooks({
  resolve(specifier, context, nextResolve) {
    for (const [pattern, replacement] of ALIASES) {
      if (pattern.test(specifier)) return { url: pathToFileURL(specifier.replace(pattern, replacement)).href, shortCircuit: true };
    }
    // A source file imports `./x.js`, and the file is `./x.ts`.
    if (/^\.\.?\//.test(specifier) && specifier.endsWith('.js') && context.parentURL?.startsWith('file:')) {
      const url = new URL(specifier, context.parentURL);
      const ts = new URL(url.href.replace(/\.js$/, '.ts'));
      if (!existsSync(url) && existsSync(ts)) return { url: ts.href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (!url.startsWith('file:') || !/\.m?ts$/.test(url)) return nextLoad(url, context);
    const { code } = transformSync(readFileSync(fileURLToPath(url), 'utf8'), {
      filename: fileURLToPath(url),
      swcrc: false,
      configFile: false,
      sourceMaps: 'inline',
      jsc: {
        parser: { syntax: 'typescript', decorators: true },
        transform: { legacyDecorator: true, decoratorMetadata: true },
        target: 'es2023',
        keepClassNames: true,
      },
      module: { type: 'es6' },
    });
    return { format: 'module', source: code, shortCircuit: true };
  },
});
