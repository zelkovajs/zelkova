// One Zelkova instance with the real DBOS, for `sweeper-postgres.test.ts` and
// `migrate-postgres.test.ts`. DBOS is one static class in each process, so each instance
// of those tests is a child process.
//
// The script imports the build of `@zelkovajs/core`. So run `pnpm build` before the test.
// The script uses no decorator syntax, because Node.js does not compile decorators.
//
// Arguments: `migrate`, or `start`. With `migrate`, the script prints `{"lockWait": true}`
// when it waits for the lock `zelkova.migrate`, and `{"applied": <count>}` at the end.
// The parent gives each value in the environment:
//
// - ZELKOVA_DATABASE_URL and ZELKOVA_MASTER_KEY: the store.
// - ZELKOVA_INSTANCE_ID: the ID of the instance.
// - CALLS_FILE: the file that gets one line for each call of a step body.
// - BLOCK_STEP_B=1: the first call of step `b` never returns.
// - RUN_ACCOUNT: with `start`, the instance starts one run for this account. It prints
//   `{"runId": "..."}` on one line of standard output.
// - NO_ENQUEUE=1: each enqueue of the instance fails, as if the instance stopped after it
//   recorded the run.
import { appendFileSync } from 'node:fs';

import { z } from 'zod';

import { createIdGenerator, systemClock } from '../../dist/exports/contracts.js';
import {
  Workflow,
  Zelkova,
  ZelkovaModule,
  loadConfig,
  migrateApplication,
  moduleContributions,
  storeAccess,
} from '../../dist/index.js';
import { dbosExecutor } from '../../dist/runtime/index.js';

const env = process.env;
const config = {
  server: { publicUrl: 'http://localhost:8080', port: 0 },
  runtime: { heartbeat: '1s', instanceTimeout: '3s', sweepInterval: '1s', shutdownGrace: '1s' },
};

const call = (name) => appendFileSync(env.CALLS_FILE, `${name} ${env.ZELKOVA_INSTANCE_ID}\n`);

class SlowReport {
  async run(_input, ctx) {
    await ctx.step('a', async () => {
      call('a');
      return 1;
    });
    await ctx.step('b', async () => {
      call('b');
      if (env.BLOCK_STEP_B === '1') await new Promise(() => {});
      return 2;
    });
    return ctx.step('c', async () => {
      call('c');
      return 'done';
    });
  }
}
Workflow({ name: 'slow-report', description: 'Runs three steps.', input: z.object({}), version: 1, permissions: ['reports:run'] })(SlowReport);

class SlowModule {}
ZelkovaModule({ workflows: [SlowReport], roles: { analyst: ['reports:run'] } })(SlowModule);

const silent = () => {};

if (process.argv[2] === 'migrate') {
  const loaded = await loadConfig({ cwd: process.cwd(), env, values: config });
  const { applied } = await migrateApplication({
    config: loaded,
    access: await storeAccess(loaded, env),
    contributions: moduleContributions({ databaseUrl: env.ZELKOVA_DATABASE_URL }),
    env,
    out: silent,
    onLockWait: () => process.stdout.write(`${JSON.stringify({ lockWait: true })}\n`),
  });
  process.stdout.write(`${JSON.stringify({ applied: applied.length })}\n`);
  process.exit(0);
}

// The application handles SIGTERM: it stops, and the process exits.
const noEnqueue = (deps) => async (host) => {
  const executor = await dbosExecutor({ ...deps, out: silent })(host);
  return {
    ...executor,
    enqueue: async () => {
      throw new Error('The instance stopped.');
    },
  };
};
const app = await Zelkova.create(SlowModule, {
  env,
  config,
  consoleRoot: null,
  host: '127.0.0.1',
  ...(env.NO_ENQUEUE === '1' ? { executor: noEnqueue } : {}),
});
await app.start();
if (env.RUN_ACCOUNT !== undefined) {
  const modules = app.modules();
  const caller = { accountId: env.RUN_ACCOUNT, accountKind: 'person', via: { kind: 'session' } };
  const { run } = await modules.access.scope(() =>
    modules.runtime.router.submit({
      requestId: createIdGenerator(systemClock)('req'),
      receivedAt: new Date().toISOString(),
      trigger: 'api',
      caller,
      workflow: 'slow-report',
      input: {},
    }),
  );
  process.stdout.write(`${JSON.stringify({ runId: run.id })}\n`);
}
