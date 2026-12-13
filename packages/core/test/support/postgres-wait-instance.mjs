// One Zelkova instance with the real DBOS, for `waits-postgres.test.ts`. DBOS is one
// static class in each process, so each instance of that test is a child process.
//
// The script imports the build of `@zelkovajs/core`. So run `pnpm build` before the test.
// The script uses no decorator syntax, because Node.js does not compile decorators.
//
// Arguments: `migrate`, or `start`. The parent gives each value in the environment:
//
// - ZELKOVA_DATABASE_URL and ZELKOVA_MASTER_KEY: the store.
// - ZELKOVA_INSTANCE_ID: the ID of the instance.
// - WORKFLOW_VERSION: the version of the workflow `approve`. The default is 1.
//
// The workflow `bill` asks a scripted model, which calls the action tool `send_invoice`.
// The final text of the model is JSON: the model calls in this process, whether the
// vendor part of turn 1 came back in its place, and the tool result that the model got.
// - UPGRADE=1: with `migrate`, the command reads the workflows of this code, as
//   `zelkova migrate` does. The upgrade hook then cancels the runs of an old version.
//
// With `start`, the script prints `{"ready":true}` on one line of standard output. Then
// it reads one JSON command from each line of standard input, and it prints one line
// `{"reply": <id>, ...}` for each command. The commands are:
//
// - `{"id", "op": "submit", "account", "workflow"}`: starts a run. The reply holds `runId`.
// - `{"id", "op": "get", "account", "runId"}`: the reply holds `view`, from `runs.get`.
// - `{"id", "op": "answer", "account", "runId", "waitId", "value"}`: the reply holds
//   `view`, from `runs.answer`.
//
// A command that throws gives a reply with `error`.
import { createInterface } from 'node:readline';

import { ModelAdapterKind } from '@zelkovajs/adapter-kit/contracts';
import { z } from 'zod';

import { createIdGenerator, systemClock } from '../../dist/exports/contracts.js';
import {
  LlmClient,
  Tool,
  Workflow,
  Zelkova,
  ZelkovaModule,
  loadConfig,
  migrateApplication,
  moduleContributions,
  moduleOptionsOf,
  readRuntimeUpgrade,
  storeAccess,
} from '../../dist/index.js';

const env = process.env;
const config = {
  server: { publicUrl: 'http://localhost:8080', port: 0 },
  // One place, so a waiting run holds the only place of the instance.
  runtime: { maxRunning: 1, heartbeat: '1s', instanceTimeout: '3s', sweepInterval: '1s', shutdownGrace: '1s' },
};

class Approve {
  async run(_input, ctx) {
    const answer = await ctx.waitForInput({ question: 'Send it?', schema: z.object({ ok: z.boolean() }) });
    return ctx.step('send', async () => ({ sent: answer.ok }));
  }
}
Workflow({
  name: 'approve',
  description: 'Waits for an answer, and then sends.',
  input: z.object({}),
  version: Number(env.WORKFLOW_VERSION ?? '1'),
  permissions: ['reports:run'],
})(Approve);

class Quick {
  async run(_input, ctx) {
    return ctx.step('only', async () => 'done');
  }
}
Workflow({ name: 'quick', description: 'Runs one step.', input: z.object({}), version: 1, permissions: ['reports:run'] })(Quick);

const VENDOR = { type: 'vendor', vendor: 'scripted', data: { thinking: 'Send the invoice.', signature: 'sig' } };
let modelCalls = 0;

/** A scripted model. Turn 1 calls `send_invoice`. Turn 2 reports what it received. */
class ScriptedModel {
  capabilities = { tools: true, structuredOutput: false, contextTokens: 100_000 };
  async open() {}
  async close() {}
  async complete(request) {
    modelCalls += 1;
    const usage = { inputTokens: 1, outputTokens: 1 };
    if (request.messages.length === 1) {
      const call = { type: 'tool_call', id: 'call_1', name: 'send_invoice', input: { amount: 120 } };
      return { content: [VENDOR, call], stopReason: 'tool_calls', usage };
    }
    const kept = JSON.stringify(request.messages[1].content[0]) === JSON.stringify(VENDOR);
    const text = JSON.stringify({ modelCalls, kept, result: request.messages[2].content[0] });
    return { content: [{ type: 'text', text }], stopReason: 'end', usage };
  }
}
ModelAdapterKind({ kind: 'scripted' })(ScriptedModel);

class SendInvoice {
  async handle(input) {
    return { sent: true, amount: input.amount };
  }
}
Tool({
  name: 'send_invoice',
  description: 'Send an invoice.',
  input: z.object({ amount: z.number() }),
  permissions: ['reports:run'],
  effect: 'action',
})(SendInvoice);

class Bill {
  constructor(llm) {
    this.llm = llm;
  }

  run() {
    return this.llm.generate('bill', { instructions: 'Bill the customer.', input: 'acme', tools: ['send_invoice'] });
  }
}
// Node.js does not compile decorators, so the script gives the constructor type itself.
Reflect.defineMetadata('design:paramtypes', [LlmClient], Bill);
Workflow({ name: 'bill', description: 'Asks a model to send an invoice.', input: z.object({}), version: 1, permissions: ['reports:run'] })(Bill);

class WaitModule {}
ZelkovaModule({
  workflows: [Approve, Quick, Bill],
  tools: [SendInvoice],
  models: { default: { target: ScriptedModel, config: {} } },
  roles: { analyst: ['reports:run', 'model:default'] },
})(WaitModule);

const silent = () => {};

if (process.argv[2] === 'migrate') {
  const loaded = await loadConfig({ cwd: process.cwd(), env, values: config });
  // `readRuntimeUpgrade` reads the configuration from the project, as `zelkova migrate`
  // does. The project has no configuration file, so the variable gives the required setting.
  const upgradeEnv = { ...env, ZELKOVA__SERVER__PUBLIC_URL: config.server.publicUrl };
  const upgrade =
    env.UPGRADE === '1' ? await readRuntimeUpgrade(moduleOptionsOf(WaitModule), { cwd: process.cwd(), env: upgradeEnv, out: silent }) : undefined;
  await migrateApplication({
    config: loaded,
    access: await storeAccess(loaded, env),
    contributions: moduleContributions({ databaseUrl: env.ZELKOVA_DATABASE_URL, ...(upgrade !== undefined ? { upgrade } : {}), out: silent }),
    env,
    out: silent,
  });
  process.exit(0);
}

// The application handles SIGTERM: it stops, and the process exits.
const app = await Zelkova.create(WaitModule, { env, config, consoleRoot: null, host: '127.0.0.1', allowNewModels: true });
await app.start();
const modules = app.modules();
const ids = createIdGenerator(systemClock);
const callerOf = (accountId) => ({ accountId, accountKind: 'person', via: { kind: 'session' } });

const commands = {
  async submit(command) {
    const { run } = await modules.runtime.router.submit({
      requestId: ids('req'),
      receivedAt: new Date().toISOString(),
      trigger: 'api',
      caller: callerOf(command.account),
      workflow: command.workflow,
      input: {},
    });
    return { runId: run.id };
  },
  async get(command) {
    return { view: await modules.runtime.runs.get(callerOf(command.account), command.runId) };
  },
  async answer(command) {
    const view = await modules.runtime.runs.answer(callerOf(command.account), command.runId, {
      waitId: command.waitId,
      value: command.value,
    });
    return { view };
  },
};

const reply = (line) => process.stdout.write(`${JSON.stringify(line)}\n`);
createInterface({ input: process.stdin }).on('line', (line) => {
  const command = JSON.parse(line);
  modules.access
    .scope(() => commands[command.op](command))
    .then(
      (result) => reply({ reply: command.id, ...result }),
      (error) => reply({ reply: command.id, error: { code: error.code, message: error.message } }),
    );
});
reply({ ready: true });
