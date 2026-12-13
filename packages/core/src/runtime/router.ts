import { createHmac, timingSafeEqual } from 'node:crypto';

import { sql } from 'kysely';

import { ZelkovaError, toZelkovaError, writeLine } from '../contracts/index.js';
import type { AccountId, Clock, IdGenerator, InternalRequest, OutputLine, RunId } from '../contracts/index.js';
import type { AccessManagement } from '../access/index.js';
import type { Logger } from '../logger/index.js';
import type { SystemStore } from '../store/index.js';

import type { Executor } from './executor.js';
import { IDEMPOTENCY_SECRET } from './migrations.js';
import { RUNS_CHANNEL, encContext, storedCaller } from './records.js';
import type { RunRecords, RunRow } from './records.js';
import type { WorkflowRegistry } from './registry.js';
import { viewOf } from './runs.js';
import type { RuntimeSettings } from './settings.js';
import type { Router } from './types.js';

/** The window of `router.startRate`. */
export const START_RATE_WINDOW_MS = 60_000;

export interface RouterOptions {
  store: Pick<SystemStore, 'db' | 'transaction' | 'crypto' | 'internalKeys'>;
  records: RunRecords;
  workflows: WorkflowRegistry;
  access: Pick<AccessManagement, 'require' | 'effectivePermissions'>;
  logger: Pick<Logger, 'write'>;
  /** Returns the executor. The runtime makes the executor after the router, so the router reads it late. */
  executor: () => Executor;
  settings: RuntimeSettings;
  clock: Clock;
  ids: IdGenerator;
  out: OutputLine;
}

/**
 * Writes the value as JSON with the keys of each object in sorted order. Two inputs
 * with the same keys and values then give the same text.
 */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item ?? null)).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * The router of SPECS.md, section "Router and runs". `submit` runs the checks 1 to 5
 * of "Admitting a request".
 */
export function createRouter(options: RouterOptions): Router {
  const { store, records, workflows, access, logger, settings, clock, ids, out } = options;

  /** The start times of each account in the last minute, kept in memory on this instance. */
  const starts = new Map<AccountId, number[]>();

  /**
   * Takes a place in the start rate of the account. Returns the function that gives the
   * place back, for a request that fails after the check.
   * @throws {ZelkovaError} `rate_limited` if the account started `router.startRate` runs in the last minute.
   */
  const takeStart = (accountId: AccountId): (() => void) => {
    const now = clock.now().getTime();
    const recent = (starts.get(accountId) ?? []).filter((at) => at > now - START_RATE_WINDOW_MS);
    if (recent.length >= settings.startRate) {
      starts.set(accountId, recent);
      const oldest = recent[0] ?? now;
      const seconds = Math.max(1, Math.ceil((oldest + START_RATE_WINDOW_MS - now) / 1000));
      throw new ZelkovaError('rate_limited', 'The caller started too many runs in the last minute.', {
        retryAfter: `${seconds}s`,
      });
    }
    recent.push(now);
    starts.set(accountId, recent);
    return () => {
      // A later call can replace the list of the account, so read the current list.
      const current = starts.get(accountId) ?? [];
      const index = current.indexOf(now);
      if (index >= 0) current.splice(index, 1);
    };
  };

  const admit = async (request: InternalRequest) => {
    const { caller } = request;

    // Check 1: the workflow exists in the code of this instance. A built-in workflow
    // exists only for a request of the scheduler with the module of its record.
    const workflow = workflows.get(request.workflow);
    if (workflow === undefined || workflow.managedBy !== request.managedBy) {
      throw new ZelkovaError('not_found', 'The workflow does not exist.', { workflow: request.workflow });
    }
    // Check 2: the caller holds the permissions of the workflow.
    await access.require(caller, workflow.permissions, { attempt: `workflow:${workflow.name}` });

    // Check 3: the size of the input, then its schema.
    let json: string | undefined;
    try {
      json = JSON.stringify(request.input);
    } catch {
      json = undefined;
    }
    if (json === undefined) throw new ZelkovaError('invalid_input', 'The input is not JSON.', { field: 'input' });
    const bytes = Buffer.byteLength(json, 'utf8');
    if (bytes > settings.maxInputBytes) {
      throw new ZelkovaError('invalid_input', `The input has ${bytes} bytes. The limit is ${settings.maxInputBytes} bytes.`, {
        field: 'input',
        reason: 'too_large',
        maxBytes: settings.maxInputBytes,
      });
    }
    const parsed = workflow.input.safeParse(request.input);
    if (!parsed.success) {
      throw new ZelkovaError('invalid_input', 'The input does not match the input schema of the workflow.', {
        issues: parsed.error.issues.map((issue) => ({ code: issue.code, path: issue.path.map(String), message: issue.message })),
      });
    }

    // Check 4: the start rate of the caller on this instance.
    const giveBack = takeStart(caller.accountId);

    const id = ids('run') as RunId;
    const createdAt = clock.now();
    const key = request.idempotencyKey;
    try {
      // The record keeps the parsed input. The schema drops each key that it does not know.
      const inputEnc = await store.crypto.encrypt(parsed.data, encContext('input_enc', id));
      // Check 5: the HMAC of the workflow and the parsed input shows a reused key with different input.
      const hash = key === undefined ? null : await idempotencyHash(workflow.name, parsed.data);
      const result = await store.transaction(async (tx): Promise<{ row: RunRow; created: boolean }> => {
        const inserted = await tx
          .insertInto('runs')
          .values({
            id,
            workflow: workflow.name,
            workflow_version: workflow.version,
            status: 'queued',
            trigger: request.trigger,
            caller_account_id: caller.accountId,
            caller: storedCaller(caller),
            idempotency_key: key ?? null,
            idempotency_hash: hash,
            thread: request.thread === undefined ? null : JSON.stringify(request.thread),
            input_enc: inputEnc,
            created_at: createdAt,
          })
          .onConflict((conflict) =>
            conflict
              .columns(['caller_account_id', 'idempotency_key'])
              .where('idempotency_key', 'is not', null)
              .doNothing(),
          )
          .returningAll()
          .executeTakeFirst();
        if (inserted !== undefined) {
          await sql`select pg_notify(${RUNS_CHANNEL}, ${`${id}:queued`})`.execute(tx);
          return { row: inserted, created: true };
        }
        // Only a request with a key can meet the conflict, because the index skips a null key.
        if (key === undefined || hash === null) throw new ZelkovaError('internal', 'A run without a key met a conflict.');
        const existing = await tx
          .selectFrom('runs')
          .selectAll()
          .where('caller_account_id', '=', caller.accountId)
          .where('idempotency_key', '=', key)
          .executeTakeFirstOrThrow();
        const stored = existing.idempotency_hash;
        if (stored === null || stored.length !== hash.length || !timingSafeEqual(stored, hash)) {
          throw new ZelkovaError('conflict', 'A run already holds this idempotency key, with a different workflow or input.', {
            field: 'idempotencyKey',
          });
        }
        return { row: existing, created: false };
      });
      // A repeated key starts no run, so it gives back its place in the start rate.
      if (!result.created) giveBack();
      return { workflow, ...result };
    } catch (error) {
      giveBack();
      // Each error that leaves a module is a ZelkovaError. A database error here is a bug, so it becomes internal.
      throw toZelkovaError(error);
    }
  };

  /** The HMAC-SHA256 of the workflow name and the input, with the key `runtime.idempotency-key`. */
  const idempotencyHash = async (workflow: string, input: unknown): Promise<Buffer> => {
    let value: string;
    try {
      value = await store.internalKeys.use(IDEMPOTENCY_SECRET);
    } catch (error) {
      // The upgrade hook of `zelkova migrate` creates the key. Without it, the deployment is not migrated.
      if (error instanceof ZelkovaError && error.code === 'not_found') {
        throw new ZelkovaError('internal', `The internal key ${IDEMPOTENCY_SECRET} does not exist. Run zelkova migrate.`);
      }
      throw error;
    }
    const text = canonicalJson(input) ?? 'null';
    return createHmac('sha256', Buffer.from(value, 'base64')).update(workflow).update('\0').update(text).digest();
  };

  return {
    async submit(request) {
      const base = {
        requestId: request.requestId,
        accountId: request.caller.accountId,
        name: request.workflow,
        meta: {
          trigger: request.trigger,
          via: request.caller.via.kind,
          // The log entry of a scheduled run names its schedule.
          ...(request.caller.via.kind === 'schedule' ? { scheduleId: request.caller.via.scheduleId } : {}),
        },
      };
      let admitted: Awaited<ReturnType<typeof admit>>;
      try {
        admitted = await admit(request);
      } catch (error) {
        const code = toZelkovaError(error).code;
        logger.write({ kind: 'request', ...base, outcome: 'error', errorCode: code });
        throw error;
      }
      const { workflow, row, created } = admitted;
      const runId = row.id as RunId;
      logger.write({ kind: 'request', ...base, runId, workflow: workflow.name, outcome: 'ok' });
      // A repeated key returns the run that holds the key. That run has its own state and its own place in the engine.
      if (!created) return { run: await viewOf(records, row, true), created: false };
      logger.write({
        kind: 'run.state',
        requestId: request.requestId,
        runId,
        workflow: workflow.name,
        accountId: request.caller.accountId,
        name: workflow.name,
        outcome: 'ok',
        meta: { to: 'queued' },
      });

      try {
        await options.executor().enqueue({ runId, workflow: workflow.name, version: workflow.version });
      } catch (error) {
        // The run stays queued. After 30 seconds, sweeper task 2 gives it to the executor again.
        writeLine(out, 'runtime', 'error', 'The executor did not take a queued run.', {
          runId,
          errorCode: toZelkovaError(error).code,
        });
      }
      return { run: await viewOf(records, row, true), created: true };
    },

    async startable(caller) {
      const held = await access.effectivePermissions(caller);
      return workflows
        .all()
        .filter((workflow) => workflow.managedBy === undefined && workflow.permissions.every((permission) => held.has(permission)))
        .map((workflow) => ({
          name: workflow.name,
          description: workflow.description,
          version: workflow.version,
          inputSchema: workflow.inputSchema,
        }))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    },
  };
}
