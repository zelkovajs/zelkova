// The entry file of one instance of `instances-postgres.test.ts` (#618). The test runs it
// with the built command line: `zelkova start --entry <this file>` starts an instance, and
// `zelkova migrate --entry <this file>` reads its workflows and starts nothing.
//
// The script imports the build of `@zelkovajs/core`. So run `pnpm build` before the test.
// The script uses no decorator syntax, because Node.js does not compile decorators.
//
// The application has two workflows in the form of the monthly report: two steps, a wait
// for an approval, and a step that saves the report.
//
// - `report` has version 1 in each code version. Its code does not change in the upgrade.
// - `summary` has the code version as its version. The upgrade changes its code.
//
// It also has two workflows with one short step: `quick`, and, with M6_SINGLE=1, `single`
// with `concurrency: 1`. DBOS refuses a `concurrency` below `runtime.maxRunning` (#678).
//
// The parent gives each value in the environment:
//
// - M6_VERSION: the code version, 1 or 2. The default is 1.
// - CALLS_FILE: the file that gets one line `<step> <instance ID> <run ID>` for each call
//   of a step body. A line `save-report-start` comes at the start of `save-report`.
// - M6_CONTROL_PORT: the port of the control server on 127.0.0.1.
// - M6_ACCOUNT: the account that starts each run and answers each wait.
// - M6_SINGLE: `1` adds the workflow `single`.
//
// The control server takes the place of the HTTP API, so the test needs no sign-in.
// `POST /start` with `{ workflow, input }` starts a run and answers `{ runId }`.
// `POST /answer` with `{ runId, value }` answers the open wait of the run. The script
// prints `{"ready": <port>}` when the control server listens.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';

import { z } from 'zod';

import { createIdGenerator, systemClock } from '../../dist/exports/contracts.js';
import { Workflow, Zelkova, ZelkovaModule } from '../../dist/index.js';

const env = process.env;
const version = Number(env.M6_VERSION ?? '1');
const instance = env.ZELKOVA_INSTANCE_ID ?? 'unknown';

const call = (step, runId) => appendFileSync(env.CALLS_FILE, `${step} ${instance} ${runId}\n`);

/** True when an earlier execution of the run already started `save-report`. */
const savedBefore = (runId) =>
  existsSync(env.CALLS_FILE) &&
  readFileSync(env.CALLS_FILE, 'utf8')
    .split('\n')
    .some((line) => line.startsWith('save-report-start ') && line.endsWith(` ${runId}`));

/**
 * The body of both workflows. With `approval: false`, the run does not wait. With
 * `holdSave: true`, the first execution of `save-report` never ends, as if its process
 * stopped in the step. A later execution of the step ends at once.
 */
async function report(input, ctx) {
  await ctx.step('load-sales', async () => {
    call('load-sales', ctx.runId);
    return [{ customer: 'Acme', total: 160000 }];
  });
  await ctx.step('draft', async () => {
    call('draft', ctx.runId);
    return `# Sales summary for ${input.label}`;
  });
  if (input.approval !== false) {
    const { approve } = await ctx.waitForInput({ name: 'approve', question: `Publish ${input.label}?`, schema: z.object({ approve: z.boolean() }), timeout: '1h' });
    if (!approve) return { status: 'rejected' };
  }
  const by = await ctx.step('save-report', async () => {
    const again = savedBefore(ctx.runId);
    call('save-report-start', ctx.runId);
    if (input.holdSave === true && !again) await new Promise(() => {});
    call('save-report', ctx.runId);
    return instance;
  });
  return { status: 'published', savedOn: by, version };
}

const Input = z.object({ label: z.string(), approval: z.boolean().optional(), holdSave: z.boolean().optional() });

class Report {
  run(input, ctx) {
    return report(input, ctx);
  }
}
Workflow({ name: 'report', description: 'Drafts a report and saves it after an approval', input: Input, version: 1, permissions: [] })(Report);

class Summary {
  run(input, ctx) {
    return report(input, ctx);
  }
}
Workflow({ name: 'summary', description: 'Drafts a summary and saves it after an approval', input: Input, version, permissions: [] })(Summary);

/** A workflow with one step of half a second. The step writes `work-start` at its start and `work` at its end. */
function quickWorkflow(name, concurrency) {
  class Quick {
    run(_input, ctx) {
      return ctx.step('work', async () => {
        call('work-start', ctx.runId);
        await new Promise((resolve) => setTimeout(resolve, 500));
        call('work', ctx.runId);
        return instance;
      });
    }
  }
  Workflow({ name, description: 'One step of half a second', input: z.object({}), version: 1, permissions: [], concurrency })(Quick);
  return Quick;
}

class ReportModule {}
const workflows = [Report, Summary, quickWorkflow('quick', undefined)];
if (env.M6_SINGLE === '1') workflows.push(quickWorkflow('single', 1));
ZelkovaModule({ workflows })(ReportModule);

// `zelkova migrate` stops here: it reads the module and starts nothing.
const app = await Zelkova.create(ReportModule, { host: '127.0.0.1', consoleRoot: null });
await app.start();

const ids = createIdGenerator(systemClock);
const caller = { accountId: env.M6_ACCOUNT, accountKind: 'person', via: { kind: 'session' } };
const modules = () => {
  const running = app.modules();
  if (running === null) throw new Error('The instance does not run.');
  return running;
};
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
        result = { runId: run.id };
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
control.listen(Number(env.M6_CONTROL_PORT), '127.0.0.1', () => process.stdout.write(`${JSON.stringify({ ready: Number(env.M6_CONTROL_PORT) })}\n`));
// The control server must not keep the process alive after the application stops.
control.unref();
