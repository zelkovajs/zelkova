// Trial 0008: check 8 of issue #407. A step fails with `credential_rejected`, the run
// opens a re-login wait, a person answers it, and the same work runs again.
//
// `stepWithRelogin` is a copy of the attempt loop of `ctx.step` in the core
// (packages/core/src/runtime/execution.ts), cut down to the rules of this check. It
// runs on the `Durable` contract of the core: `step`, `sleep` and `recv`. The script
// runs it on two engines:
//
// - DBOS 5.7.0 on PGlite, with `DBOS.runStep`, `DBOS.sleep` and `DBOS.recv`, as
//   `dbos-executor.ts` does. A restart of DBOS during the wait checks the replay.
// - A small in-memory engine with the same rules as `memory-executor.ts`: a saved value
//   for each step name, and messages for each topic. A second execution on the same
//   memory checks the replay.
//
// Run: node relogin.mjs
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { DBOS } from '@dbos-inc/dbos-sdk';

import { check, info, result } from './lib.mjs';

/** The error of a failed session check, as #410 states it. */
class SourceError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}
const RETRYABLE = new Set(['source_unavailable', 'rate_limited', 'timeout']);

/** True for the error that opens a re-login wait. */
function needsLogin(error) {
  return error.code === 'source_unavailable' && error.details?.reason === 'credential_rejected' && typeof error.details?.connection === 'string';
}

/**
 * The attempt loop with the re-login wait. Each attempt is one engine step with the
 * name `<step>#<n>`, as in the core. A re-login wait does not count as a try: the
 * retry limit compares `n - relogins` with `attempts`.
 */
async function stepWithRelogin(durable, name, fn, { attempts, waits }) {
  // The re-login waits of this step. The wait name uses a counter of the run.
  let relogins = 0;
  for (let n = 1; ; n += 1) {
    const outcome = await durable.step(`${name}#${n}`, async () => {
      try {
        return { ok: await fn(n) };
      } catch (error) {
        return { error: { code: error.code ?? 'internal', message: error.message, details: error.details } };
      }
    });
    if ('ok' in outcome) return outcome.ok;
    const failure = outcome.error;
    if (needsLogin(failure)) {
      relogins += 1;
      await waits.relogin(durable, failure.details.connection);
      continue;
    }
    const tries = n - relogins;
    if (!RETRYABLE.has(failure.code) || tries >= attempts) throw new SourceError(failure.code, failure.message, failure.details);
    await durable.sleep(10);
  }
}

/**
 * A wait as the core opens it: `$wait:<name>#open`, `#read-<n>` steps, and `recv` on its
 * topic. The name is `relogin:<connection>:<k>`. `k` counts the re-login waits of the
 * run, and each execution starts it again at 0, as the core does with `unnamedWaits`.
 * So a replay gives each wait the same name, and two steps never share a name.
 */
function waitStore(state) {
  let count = 0;
  return {
    async relogin(durable, connection) {
      const name = `relogin:${connection}:${++count}`;
      await durable.step(`$wait:${name}#open`, async () => {
        state.open.set(name, 'open');
        return name;
      });
      for (let n = 1; ; n += 1) {
        const read = await durable.step(`$wait:${name}#read-${n}`, async () => state.open.get(name));
        if (read !== 'open') break;
        await durable.recv(`wait:${name}`, 60_000);
      }
      await durable.step(`$wait:${name}#close`, async () => 'answered');
    },
  };
}

/** The work of the step: a browser operation that fails while the session is expired. */
function operation(state, label) {
  return async (n) => {
    state.calls.push(`${label}#${n}`);
    const next = state.script.shift() ?? 'ok';
    if (next === 'expired') throw new SourceError('source_unavailable', 'The session of portal expired.', { reason: 'credential_rejected', connection: 'portal' });
    if (next === 'down') throw new SourceError('source_unavailable', 'The worker is down.', { reason: 'connection_failed' });
    return `report from attempt ${n}`;
  };
}

// ---- The in-memory engine.
function memoryEngine() {
  const steps = new Map();
  const messages = new Map();
  const wakes = new Set();
  const wakeAll = () => {
    for (const wake of [...wakes]) wake();
  };
  let generation = 0;
  return {
    steps,
    names: () => [...steps.keys()],
    send(topic) {
      messages.set(topic, (messages.get(topic) ?? 0) + 1);
      wakeAll();
    },
    /** A new execution. The engine abandons the old one, as the core engine does at a restart. */
    durable() {
      const mine = ++generation;
      wakeAll();
      const halt = () => {
        if (generation !== mine) throw new Error('The engine abandoned this execution.');
      };
      let recvs = 0;
      let sleeps = 0;
      return {
        async step(name, fn) {
          halt();
          if (steps.has(name)) return JSON.parse(steps.get(name));
          const value = await fn();
          steps.set(name, JSON.stringify(value));
          return value;
        },
        async sleep(ms) {
          const name = `$sleep#${++sleeps}`;
          if (!steps.has(name)) steps.set(name, 'null');
          await new Promise((resolve) => setTimeout(resolve, ms));
        },
        async recv(topic) {
          const name = `$recv#${++recvs}`;
          halt();
          if (steps.has(name)) return;
          while ((messages.get(topic) ?? 0) === 0) {
            await new Promise((resolve) => {
              const wake = () => {
                wakes.delete(wake);
                resolve();
              };
              wakes.add(wake);
            });
            halt();
          }
          messages.set(topic, messages.get(topic) - 1);
          steps.set(name, 'null');
        },
      };
    },
  };
}

const waitFor = async (predicate, ms = 30_000) => {
  const until = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > until) throw new Error('The condition did not become true.');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

// Case A: one expired session, `attempts: 1`. Case B: an expired session, then a worker
// that is down once, `attempts: 2`.
const CASES = [
  { label: 'A', script: ['expired', 'ok'], attempts: 1, expectCalls: ['#1', '#2'] },
  { label: 'B', script: ['expired', 'down', 'ok'], attempts: 2, expectCalls: ['#1', '#2', '#3'] },
];

// ---- The in-memory engine.
for (const c of CASES) {
  const engine = memoryEngine();
  const state = { open: new Map(), calls: [], script: [...c.script] };
  const run = () => stepWithRelogin(engine.durable(), 'fetch-report', operation(state, 'fetch-report'), { attempts: c.attempts, waits: waitStore(state) });
  const first = run();
  first.catch(() => {});
  await waitFor(() => state.open.get('relogin:portal:1') === 'open');
  // A restart: a second execution on the same memory replays the saved steps and waits.
  const replay = run();
  await new Promise((resolve) => setTimeout(resolve, 100));
  const callsBeforeAnswer = [...state.calls];
  state.open.set('relogin:portal:1', 'answered');
  engine.send('wait:relogin:portal:1');
  const value = await replay;
  check(`check 8 [memory, case ${c.label}]: the step result is the result of the attempt after the login`, value === `report from attempt ${c.expectCalls.length}`, value);
  check(`check 8 [memory, case ${c.label}]: the replay during the wait runs no attempt again`, callsBeforeAnswer.length === 1, callsBeforeAnswer);
  check(`check 8 [memory, case ${c.label}]: the run calls the operation once for each attempt`, state.calls.length === c.expectCalls.length, state.calls);
  const attemptNames = engine.names().filter((name) => name.startsWith('fetch-report'));
  check(`check 8 [memory, case ${c.label}]: the attempts after the wait continue the numbers, with attempts: ${c.attempts}`, JSON.stringify(attemptNames) === JSON.stringify(c.expectCalls.map((s) => `fetch-report${s}`)), engine.names());
}

// ---- DBOS 5.7.0 on PGlite.
const db = await PGlite.create();
const server = new PGLiteSocketServer({ db, port: 0, host: '127.0.0.1', maxConnections: 100 });
await server.start();
// Not a supported setup. Decision 0001 states the reason for this patch. The tests of
// the core on PGlite use it too (packages/core/test/dbos-cancel-resume.test.ts).
const { SystemDatabase } = await import('@dbos-inc/dbos-sdk/internal/system_database');
SystemDatabase.prototype.backgroundJobLock = async (_job, callback) => callback(undefined);
const states = new Map();
const dbosDurable = {
  step: (name, fn) => DBOS.runStep(fn, { name, retriesAllowed: false }),
  sleep: (ms) => DBOS.sleep(ms),
  recv: async (topic, timeoutMs) => {
    await DBOS.recv(topic, Math.max(1, Math.ceil(timeoutMs / 1000)));
  },
};
const workflow = DBOS.registerWorkflow(
  async (label, attempts) => {
    const state = states.get(label);
    return stepWithRelogin(dbosDurable, 'fetch-report', operation(state, 'fetch-report'), { attempts, waits: waitStore(state) });
  },
  { name: 'reloginTrial' },
);
DBOS.setConfig({
  name: 'trial-0008-relogin',
  systemDatabaseUrl: `postgresql://postgres:postgres@${server.getServerConn()}/postgres?sslmode=disable`,
  applicationVersion: 'trial-v1',
  logLevel: 'warn',
  // The settings of the core on PGlite (decision 0001): one connection, no LISTEN/NOTIFY.
  systemDatabasePoolSize: 1,
  useListenNotify: false,
});
await DBOS.launch();
try {
  for (const c of CASES) {
    const state = { open: new Map(), calls: [], script: [...c.script] };
    states.set(c.label, state);
    const id = `relogin-${c.label}`;
    await DBOS.startWorkflow(workflow, { workflowID: id })(c.label, c.attempts);
    await waitFor(() => state.open.get('relogin:portal:1') === 'open');
    // A restart of DBOS while the run waits. The launch recovers the pending workflow.
    await DBOS.shutdown();
    await DBOS.launch();
    await new Promise((resolve) => setTimeout(resolve, 500));
    const callsBeforeAnswer = [...state.calls];
    state.open.set('relogin:portal:1', 'answered');
    await DBOS.send(id, 'answered', 'wait:relogin:portal:1');
    const value = await DBOS.retrieveWorkflow(id).getResult();
    check(`check 8 [DBOS, case ${c.label}]: the step result is the result of the attempt after the login`, value === `report from attempt ${c.expectCalls.length}`, value);
    check(`check 8 [DBOS, case ${c.label}]: the restart during the wait runs no attempt again`, callsBeforeAnswer.length === 1, callsBeforeAnswer);
    check(`check 8 [DBOS, case ${c.label}]: the run calls the operation once for each attempt`, state.calls.length === c.expectCalls.length, state.calls);
    const names = (await DBOS.listWorkflowSteps(id)).map((s) => s.name);
    const attemptNames = names.filter((name) => name.startsWith('fetch-report'));
    check(`check 8 [DBOS, case ${c.label}]: the attempts after the wait continue the numbers, with attempts: ${c.attempts}`, JSON.stringify(attemptNames) === JSON.stringify(c.expectCalls.map((s) => `fetch-report${s}`)), names);
    if (c.label === 'A') info('check 8 [DBOS]: the step names of the workflow in case A', names);
  }
} finally {
  await DBOS.shutdown();
  await server.stop();
  await db.close();
}
process.exit(result());
