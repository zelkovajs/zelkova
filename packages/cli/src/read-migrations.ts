import { loadConfig, readApplicationModule } from '@zelkovajs/core';
import { readApplicationMigrations } from '@zelkovajs/core/internal';

// `zelkova dev` runs this file in a child process for each new revision. The child imports
// the compiled entry, reads the application migrations, sends them to the parent, and ends.
// Node does not unload a module, so the parent process never imports the entry of a new revision.

/** The message from the parent: the URL of the compiled entry. */
export interface ReadRequest {
  entry: string;
}

process.once('message', (request: ReadRequest) => {
  void (async () => {
    let reply: unknown;
    try {
      const module = await readApplicationModule(() => import(request.entry));
      // The parent gives this process its directory and its environment, so the configuration is the same.
      reply = { migrations: readApplicationMigrations(module, await loadConfig()) };
    } catch (error) {
      reply = { error: (error as Error).message };
    }
    // The exit also stops a timer that the top-level code of a module started.
    process.send!(reply, () => process.exit(0));
  })();
});
