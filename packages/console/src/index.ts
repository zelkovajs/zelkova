import { fileURLToPath } from 'node:url';

/**
 * The directory of the built console files. Give it to `createServer` of
 * `@zelkovajs/server` as `consoleRoot`. `vite build` writes the files there.
 *
 * The path goes up to the package directory and then into `dist/app`. So it is the
 * same from `dist/index.js` and from `src/index.ts`, which the tests read.
 */
export const CONSOLE_ROOT: string = fileURLToPath(new URL('../dist/app/', import.meta.url));
