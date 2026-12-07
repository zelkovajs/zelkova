import { z } from 'zod';

import { createIdGenerator, systemClock } from '../../../src/contracts/index.js';
import type { AccountId, AdapterRegistrationId, Caller, IncomingMessage, Reply, ThreadRef } from '../../../src/contracts/index.js';
import { NonRetryableError, Workflow, Zelkova, ZelkovaModule, defineRoles } from '../../../src/index.js';
import { ModelAdapterKind } from '@zelkovajs/adapter-kit/contracts';
import type { RunningModules, StartedApplication, WorkflowContext } from '../../../src/index.js';
import type { ModelRequest, ModelResponse } from '@zelkovajs/adapter-kit/contracts';
import { RUNS_CHANNEL } from '../../../src/runtime/index.js';
import type { StoreConnection } from '../../../src/store/index.js';
import { stepClock } from '../../identity/support/harness.js';
import type { StepClock } from '../../identity/support/harness.js';
import { configFile, migrated, newDatabase, newProject, testOptions } from '../../support/app.js';
import type { Database, Project } from '../../support/app.js';

// A full application with a scripted model, for the tests of the chat session manager.

export const PUBLIC_URL = 'https://zelkova.test';
export const PASSWORD = 'correct horse battery';

@Workflow({
  name: 'monthly-sales-report',
  description: 'Drafts the sales report of one month and one region.',
  input: z.object({ month: z.string().regex(/^\d{4}-\d{2}$/), region: z.enum(['kr', 'us', 'jp']) }),
  version: 1,
  permissions: ['reports:run'],
})
export class MonthlySalesReport {
  async run(): Promise<unknown> {
    return { message: 'done' };
  }
}

@Workflow({ name: 'weekly-digest', description: 'Writes the weekly digest.', input: z.object({}), version: 1, permissions: ['reports:run'] })
export class WeeklyDigest {
  async run(): Promise<unknown> {
    return null;
  }
}

@Workflow({
  name: 'yearly-report',
  description: 'Drafts the report of one past year.',
  // The JSON Schema of the input does not hold the refinement, so only the router checks it.
  input: z.object({ year: z.number().int().refine((year) => year <= 2026, 'The year must not be in the future.') }),
  version: 1,
  permissions: ['reports:run'],
})
export class YearlyReport {
  async run(): Promise<unknown> {
    return null;
  }
}

const APPROVE = z.object({ approve: z.boolean() });

@Workflow({ name: 'send-report', description: 'Sends the report after the starter approves it.', input: z.object({}), version: 1, permissions: ['reports:run'] })
export class SendReport {
  async run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
    const { approve } = await ctx.waitForInput({ name: 'approve', question: 'Send the report?', schema: APPROVE });
    return { message: approve ? 'The report is sent.' : 'The report is not sent.' };
  }
}

@Workflow({
  name: 'pay-invoice',
  description: 'Pays an invoice after an approver approves it.',
  input: z.object({}),
  version: 1,
  permissions: ['reports:run'],
  answerPermissions: ['approvals:give'],
})
export class PayInvoice {
  async run(_input: unknown, ctx: WorkflowContext): Promise<unknown> {
    const { approve } = await ctx.waitForInput({
      name: 'approve',
      question: 'Pay the invoice?',
      schema: APPROVE,
      from: { permission: 'approvals:give' },
      humanOnly: true,
    });
    return approve ? 'paid' : 'not paid';
  }
}

@Workflow({ name: 'export-data', description: 'Exports data.', input: z.object({}), version: 1, permissions: ['reports:run'] })
export class ExportData {
  async run(): Promise<unknown> {
    return { rows: 'x'.repeat(50) };
  }
}

@Workflow({ name: 'broken-job', description: 'Always fails.', input: z.object({}), version: 1, permissions: ['reports:run'] })
export class BrokenJob {
  async run(): Promise<unknown> {
    throw new NonRetryableError('The source is gone.');
  }
}

@Workflow({ name: 'payroll', description: 'Runs the payroll.', input: z.object({}), version: 1, permissions: ['finance:run'] })
export class Payroll {
  async run(): Promise<unknown> {
    return null;
  }
}

/** The replies of the scripted model, in order, and each request that it received. */
export const script: { replies: string[]; requests: ModelRequest[] } = { replies: [], requests: [] };

/** A model adapter that returns the replies of `script` in order. A call after the last reply fails. */
@ModelAdapterKind({ kind: 'chat-scripted' })
class ScriptedChatModel {
  readonly capabilities = { tools: false, structuredOutput: false, contextTokens: 100_000 };
  constructor(readonly config: object) {}
  async open(): Promise<void> {}
  async close(): Promise<void> {}
  async complete(request: ModelRequest): Promise<ModelResponse> {
    script.requests.push(structuredClone(request));
    const text = script.replies.shift();
    if (text === undefined) throw new Error('The script has no more replies.');
    return { content: [{ type: 'text', text }], stopReason: 'end', usage: { inputTokens: 0, outputTokens: 0 } };
  }
}

/** The text of a model turn. The model gives the input of a proposal as JSON text, so a non-string input becomes JSON text. */
export const say = (action: Record<string, unknown>): string =>
  JSON.stringify(action['input'] === undefined || typeof action['input'] === 'string' ? action : { ...action, input: JSON.stringify(action['input']) });

@ZelkovaModule({
  workflows: [MonthlySalesReport, WeeklyDigest, YearlyReport, SendReport, PayInvoice, ExportData, BrokenJob, Payroll],
  roles: defineRoles({
    analyst: ['reports:run', 'model:default'],
    approver: ['approvals:give', 'model:default'],
    payroll: ['finance:run', 'model:default'],
    'no-model': ['reports:run'],
  }),
  // The price makes the budgets apply. The scripted model reports zero tokens, so each call costs 0.
  models: { default: { target: ScriptedChatModel, config: { price: { inputPerMTok: 1, outputPerMTok: 2 } } } },
})
class ChatModule {}

export interface ChatHarness {
  db: Database;
  app: StartedApplication;
  modules: RunningModules;
  clock: StepClock;
  /** Each standard output line of the application. */
  lines: string[];
  /** The owner Alice, with the role `analyst`, in a session. */
  alice: Caller;
  /** The session cookie of Alice. */
  aliceCookie: string;
  /** A chat service adapter of Slack, and its credential. */
  adapterId: AdapterRegistrationId;
  credential: string;
  /** Sends a message to the chat session manager. */
  send(caller: Caller, thread: ThreadRef, message: IncomingMessage): Promise<Reply>;
  /** A new active person with the roles, in a session. */
  person(roles: string[]): Promise<Caller>;
  /** Links the platform user to the account of the person, through the link flow. */
  link(person: Caller, platformUserId: string): Promise<void>;
  /** While true, the instance drops each notification of a run change, as a lost listener does. */
  muteRuns(muted: boolean): void;
  close(): Promise<void>;
}

const ids = createIdGenerator(systemClock);

export async function newChatHarness(config: Record<string, unknown> = {}): Promise<ChatHarness> {
  script.replies.length = 0;
  script.requests.length = 0;
  const db = await newDatabase();
  const project: Project = await newProject({
    // The owner Alice signs in with a password only.
    'zelkova.config.ts': configFile({
      server: { publicUrl: PUBLIC_URL, port: 0 },
      logs: { stdout: false },
      identity: { requireMfaForAdmins: false },
      ...config,
    }),
  });
  await migrated(db, project.dir);
  const clock = stepClock();
  const lines: string[] = [];
  let runsMuted = false;
  const connection: StoreConnection = {
    createDialect: () => db.connection.createDialect(),
    listen: (channel, handlers) =>
      db.connection.listen(channel, {
        ...handlers,
        onNotify: (payload) => {
          if (!(runsMuted && channel === RUNS_CHANNEL)) handlers.onNotify(payload);
        },
      }),
  };
  const app = await Zelkova.create(ChatModule, {
    ...testOptions(db, project.dir),
    connection,
    clock,
    allowNewModels: true,
    out: (line) => lines.push(line),
  });
  await app.start();
  const modules = app.modules()!;

  const { account, inviteUrl } = await modules.identity.createOwner({ email: 'alice@example.com', displayName: 'Alice' });
  const response = await modules.server.fastify.inject({
    method: 'POST',
    url: `/auth/invite/${inviteUrl.slice(inviteUrl.lastIndexOf('/') + 1)}`,
    headers: { origin: PUBLIC_URL, 'content-type': 'application/json' },
    payload: JSON.stringify({ password: PASSWORD }),
  });
  if (response.statusCode !== 200) throw new Error(`The invitation failed: ${response.statusCode} ${response.body}`);
  const setCookie = response.headers['set-cookie'];
  const aliceCookie = (Array.isArray(setCookie) ? setCookie : [String(setCookie)]).map((c) => c.split(';')[0]).join('; ');
  await db.pg.query(`insert into role_assignments (account_id, role, assigned_by) values ($1, 'analyst', $1)`, [account.id]);
  const alice: Caller = { accountId: account.id, accountKind: 'person', via: { kind: 'session' } };
  const { registration, credential } = await modules.identity.admin.registerAdapter(alice, { name: 'slack-main', provider: 'slack', tenant: 'T1' });

  return {
    db,
    app,
    modules,
    clock,
    lines,
    alice,
    aliceCookie,
    adapterId: registration.id,
    credential,
    send: (caller, thread, message) => modules.access.scope(() => modules.chat.handle(caller, thread, message)),
    async person(roles) {
      const id = ids('acc') as AccountId;
      await db.pg.query(
        `insert into accounts (id, kind, display_name, email, status, system_role) values ($1, 'person', $2, $3, 'active', 'member')`,
        [id, id, `${id.toLowerCase()}@example.com`],
      );
      for (const role of roles) {
        await db.pg.query(`insert into role_assignments (account_id, role, assigned_by) values ($1, $2, $3)`, [id, role, account.id]);
      }
      return { accountId: id, accountKind: 'person', via: { kind: 'session' } };
    },
    async link(person, platformUserId) {
      const { url } = await modules.identity.links.startFromChannel(registration.id, platformUserId);
      const { code } = await modules.identity.links.confirmOnWeb(person, url.slice(url.lastIndexOf('/') + 1));
      await modules.identity.links.confirmFromChannel(registration.id, platformUserId, code);
    },
    muteRuns(muted) {
      runsMuted = muted;
    },
    async close() {
      await app.stop();
      await project.remove();
      await db.close();
    },
  };
}
