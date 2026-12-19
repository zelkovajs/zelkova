import { readApplicationModule } from '@zelkovajs/core';
import type { Configuration } from '@zelkovajs/core';
import { readApplicationMigrations } from '@zelkovajs/core/internal';

// `zelkova dev` runs this file in a child process for each new revision. The child imports
// the compiled entry, reads the application migrations, sends them to the parent, and ends.
// Node does not unload a module, so the parent process never imports the entry of a new revision.

/** The message from the parent: the URL of the compiled entry, and the `app.*` values of the configuration. */
export interface ReadRequest {
  entry: string;
  app: unknown;
}

process.once('message', (request: ReadRequest) => {
  void (async () => {
    let reply: unknown;
    try {
      const module = await readApplicationModule(() => import(request.entry));
      // A `setting('app.*')` in the configuration of an adapter reads only the `app.*` values.
      const config = { get: (path: string) => readPath({ app: request.app }, path) } as Configuration;
      reply = { migrations: readApplicationMigrations(module, config) };
    } catch (error) {
      reply = { error: (error as Error).message };
    }
    // The exit also stops a timer that the top-level code of a module started.
    process.send!(reply, () => process.exit(0));
  })();
});

function readPath(value: unknown, path: string): unknown {
  let current = value;
  for (const part of path.split('.')) {
    if (typeof current !== 'object' || current === null) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}
