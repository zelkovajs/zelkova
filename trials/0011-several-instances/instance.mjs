// The entry file of one instance of the trial. `zelkova start --entry instance.mjs`
// runs it, and `zelkova migrate --entry instance.mjs` reads its module. The file uses
// the built packages of this repository, so run `pnpm build` at the root first.
//
// The environment selects the code version:
// - TRIAL_VERSION: the version of the workflow `trial-wait`. The default is 1.
// - TRIAL_STEP_MS: the time of the step `work` of `trial-slow`. The default is 8000.
//   The input `ms` of a run sets the time of that run's step. It is the same on each
//   instance that runs the step.
// - TRIAL_CONTROL_PORT: the port of the control server on 127.0.0.1. Without it, no
//   control server starts.
// - TRIAL_ACCOUNT_ID: the account that starts each run and answers each wait.
//
// The application uses no model, no adapter and no secret.

import { createServer } from 'node:http';

import { createIdGenerator, systemClock } from '../../packages/core/dist/exports/contracts.js';
import { Workflow, Zelkova, ZelkovaModule } from '../../packages/core/dist/index.js';
// The same file that the core loads, so the schemas come from the same copy of zod.
import { z } from '../../packages/core/node_modules/zod/index.js';

const version = Number(process.env.TRIAL_VERSION ?? '1');
const stepMs = Number(process.env.TRIAL_STEP_MS ?? '8000');
const instance = process.env.ZELKOVA_INSTANCE_ID ?? 'unknown';

/** Writes one line that the trial script reads from the log of the instance. */
function mark(event, fields) {
  process.stdout.write(`TRIAL ${JSON.stringify({ event, instance, version, at: Date.now(), ...fields })}\n`);
}

/** A run with a step before and after a wait for an approval. */
class TrialWait {
  async run(input, ctx) {
    await ctx.step('before', async () => {
      mark('step', { runId: ctx.runId, step: 'before' });
      return instance;
    });
    const approved = await ctx.waitForInput({ name: 'approval', question: `Approve ${input.label}?`, schema: z.boolean(), timeout: '1h' });
    const by = await ctx.step('after', async () => {
      mark('step', { runId: ctx.runId, step: 'after' });
      return instance;
    });
    return { approved, finishedOn: by, version };
  }
}
Workflow({
  name: 'trial-wait',
  description: 'A step, a wait for an approval, and a step',
  input: z.object({ label: z.string() }),
  version,
  permissions: [],
})(TrialWait);

/** A run with one long step. The trial kills the instance during that step. */
class TrialSlow {
  async run(input, ctx) {
    const by = await ctx.step('work', async () => {
      mark('step-start', { runId: ctx.runId, step: 'work' });
      await new Promise((resolve) => setTimeout(resolve, input.ms ?? stepMs));
      mark('step', { runId: ctx.runId, step: 'work' });
      return instance;
    });
    return { finishedOn: by, label: input.label };
  }
}
Workflow({
  name: 'trial-slow',
  description: 'One long step',
  input: z.object({ label: z.string(), ms: z.number().int().positive().optional() }),
  version: 1,
  permissions: [],
})(TrialSlow);

class TrialModule {}
ZelkovaModule({ workflows: [TrialWait, TrialSlow] })(TrialModule);

// `zelkova migrate` stops here: it reads the module and starts nothing.
const app = await Zelkova.create(TrialModule);
await app.start();

const port = Number(process.env.TRIAL_CONTROL_PORT ?? '0');
if (port > 0) {
  const ids = createIdGenerator(systemClock);
  const caller = { accountId: process.env.TRIAL_ACCOUNT_ID, accountKind: 'person', via: { kind: 'session' } };
  const modules = () => {
    const running = app.modules();
    if (running === null) throw new Error('The instance does not run.');
    return running;
  };
  // The control server takes the place of the HTTP API, so the trial needs no credential.
  const control = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', async () => {
      try {
        const input = body === '' ? {} : JSON.parse(body);
        const m = modules();
        let result;
        if (req.url === '/start') {
          const { run } = await m.access.scope(() =>
            m.runtime.router.submit({
              requestId: ids('req'),
              receivedAt: new Date().toISOString(),
              trigger: 'api',
              caller,
              workflow: input.workflow,
              input: input.input,
            }),
          );
          result = { runId: run.id, version: run.version ?? null };
        } else if (req.url === '/answer') {
          const view = await m.access.scope(() => m.runtime.runs.get(caller, input.runId));
          if (view.wait === undefined) throw new Error(`The run ${input.runId} has no open wait. Its status is ${view.status}.`);
          const after = await m.access.scope(() => m.runtime.runs.answer(caller, input.runId, { waitId: view.wait.id, value: input.value }));
          result = { status: after.status };
        } else {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: error.message, code: error.code }));
      }
    });
  });
  control.listen(port, '127.0.0.1', () => mark('ready', { port }));
  // The control server must not keep the process alive after the application stops.
  control.unref();
}
