import { fileURLToPath } from 'node:url';

/**
 * The directory of the built console files. Give it to `createServer` of the server
 * module as `consoleRoot`. `vite build` writes the files there.
 *
 * The path goes up to the package directory and then into `dist/console`. So it is
 * the same from `dist/console.js` and from `src/console.ts`, which the tests read.
 */
export const CONSOLE_ROOT: string = fileURLToPath(new URL('../dist/console/', import.meta.url));
