// One Zelkova instance with the real DBOS, for `scheduler-postgres.test.ts`. Each
// instance of that test is a child process, because DBOS is one static class in each process.
//
// The script imports the build of `@zelkovajs/core`. So run `pnpm build` before the test.
// The script uses no decorator syntax, because Node.js does not compile decorators.
//
// Arguments: `migrate`, or `start`. The parent gives each value in the environment:
//
// - ZELKOVA_DATABASE_URL and ZELKOVA_MASTER_KEY: the store.
// - ZELKOVA_INSTANCE_ID: the ID of the instance.
// - CREATE_AS and RUN_AS: with `start`, the instance creates one schedule that fires each
//   minute. CREATE_AS is an administrator, and RUN_AS is the account of the runs. The
//   instance prints `{"scheduleId": "..."}` on one line of standard output.
import { z } from 'zod';

import { Workflow, Zelkova, ZelkovaModule, loadConfig, migrateApplication, moduleContributions, storeAccess } from '../../dist/index.js';

const env = process.env;
const config = {
  server: { publicUrl: 'http://localhost:8080', port: 0 },
  runtime: { shutdownGrace: '1s' },
  scheduler: { tick: '1s' },
};

class QuickReport {
  async run() {
    return 'done';
  }
}
Workflow({ name: 'quick-report', description: 'Ends at once.', input: z.object({}), version: 1, permissions: ['reports:run'] })(QuickReport);

class ScheduleModule {}
ZelkovaModule({ workflows: [QuickReport], roles: { analyst: ['reports:run'] } })(ScheduleModule);

const silent = () => {};

if (process.argv[2] === 'migrate') {
  const loaded = await loadConfig({ cwd: process.cwd(), env, values: config });
  await migrateApplication({
    config: loaded,
    access: await storeAccess(loaded, env),
    contributions: moduleContributions({ databaseUrl: env.ZELKOVA_DATABASE_URL }),
    env,
    out: silent,
  });
  process.exit(0);
}

// The application handles SIGTERM: it stops, and the process exits.
const app = await Zelkova.create(ScheduleModule, { env, config, consoleRoot: null, host: '127.0.0.1', out: silent });
await app.start();
if (env.CREATE_AS !== undefined) {
  const modules = app.modules();
  const actor = { accountId: env.CREATE_AS, accountKind: 'person', via: { kind: 'session' } };
  const schedule = await modules.access.scope(() =>
    modules.scheduler.admin.create(actor, { name: 'each-minute', workflow: 'quick-report', input: {}, when: { cron: '* * * * *' }, runAs: env.RUN_AS }),
  );
  process.stdout.write(`${JSON.stringify({ scheduleId: schedule.id })}\n`);
}
