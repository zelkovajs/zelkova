import type { ConnectionOptions } from 'node:tls';

import { z } from 'zod';

import { ZelkovaError, parseDuration } from '@zelkovajs/contracts';
import type { Duration } from '@zelkovajs/contracts/ids';
import { DatabaseAdapter } from '@zelkovajs/data';
import type { AdapterCallContext, AdapterOperation, ConfiguredAdapter, DataAdapter } from '@zelkovajs/data';

import { pgDriver } from './driver.js';
import type { PostgresClient, PostgresDriver, PostgresPool, PostgresSettings } from './driver.js';
import { toPostgresError } from './errors.js';
import { compileSql } from './sql.js';
import type { CompiledSql } from './sql.js';

/** One named, reviewed SQL statement. Parameters are written `:name`, and each name is a key of `input`. */
export interface PostgresOperation {
  sql: string;
  input: z.ZodTypeAny;
  output?: z.ZodTypeAny;
  effect: 'read' | 'write';
}

export type PostgresOperations = Record<string, PostgresOperation>;

/** The configuration of SPECS.md, section "Shipped adapters", part "PostgreSQL". */
export interface PostgresConfig {
  host: string;
  /** Default 5432. */
  port?: number;
  database: string;
  user: string;
  /** Given to `pg` as it is. Default: no TLS. */
  ssl?: boolean | ConnectionOptions;
  /** The name of the stored secret `connection.<credentials>`, which holds the password of `user`. */
  credentials?: string;
  /** Default 5. */
  poolMax?: number;
  /** Default `30s`. */
  statementTimeout?: Duration;
  operations: PostgresOperations;
}

/** Options for tests. An application does not set them. */
export interface PostgresAdapterOptions {
  /** Default `pgDriver`. */
  driver?: PostgresDriver;
}

/** The result of a `write` operation. A `read` operation returns the rows only. */
export interface PostgresWriteResult {
  rowCount: number;
  rows: Record<string, unknown>[];
}

interface CompiledOperation {
  spec: AdapterOperation;
  sql: CompiledSql;
}

/** The extra time after the statement timeout before the adapter stops a call itself. */
const CLIENT_GRACE_MS = 1_000;

const configSchema = z.object({
  host: z.string().min(1),
  port: z.number().int().min(1).max(65_535).optional(),
  database: z.string().min(1),
  user: z.string().min(1),
  ssl: z.union([z.boolean(), z.record(z.string(), z.unknown())]).optional(),
  credentials: z.string().optional(),
  poolMax: z.number().int().min(1).optional(),
  statementTimeout: z.string().optional(),
  operations: z.record(z.string(), z.unknown()),
});

/**
 * A database adapter that runs named, reviewed SQL statements on PostgreSQL.
 *
 * The constructor compiles each `:name` parameter to a numbered parameter. It refuses
 * a name that is not a key of the input schema, so the instance does not start. The
 * adapter always binds values. It never puts a value into the SQL text.
 */
@DatabaseAdapter({ kind: 'postgres' })
export class PostgresAdapter implements DataAdapter {
  /** Added by `@DatabaseAdapter`. Returns the adapter for the `adapters` of the application module. */
  declare static configure: (config: PostgresConfig) => ConfiguredAdapter;

  readonly #config: PostgresConfig;
  readonly #driver: PostgresDriver;
  readonly #statementTimeoutMs: number;
  readonly #compiled: ReadonlyMap<string, CompiledOperation>;
  readonly #operations: Readonly<Record<string, AdapterOperation>>;
  #pool: PostgresPool | null = null;

  constructor(config: PostgresConfig, options: PostgresAdapterOptions = {}) {
    const problems: string[] = [];
    const parsed = configSchema.safeParse(config);
    if (!parsed.success) {
      problems.push(...parsed.error.issues.map((issue) => `The setting "${issue.path.join('.')}" is not valid: ${issue.message}`));
    }
    let statementTimeoutMs = 30_000;
    if (config?.statementTimeout !== undefined) {
      try {
        statementTimeoutMs = parseDuration(config.statementTimeout);
      } catch (error) {
        problems.push((error as Error).message);
      }
    }

    const compiled = new Map<string, CompiledOperation>();
    for (const [name, operation] of Object.entries(config?.operations ?? {})) {
      const result = compileOperation(name, operation);
      if ('problems' in result) problems.push(...result.problems);
      else compiled.set(name, result);
    }

    if (problems.length > 0) {
      throw new ZelkovaError('invalid_input', `The PostgreSQL adapter has problems:\n- ${problems.join('\n- ')}`, { problems });
    }
    this.#config = config;
    this.#driver = options.driver ?? pgDriver;
    this.#statementTimeoutMs = statementTimeoutMs;
    this.#compiled = compiled;
    this.#operations = Object.freeze(Object.fromEntries([...compiled].map(([name, op]) => [name, op.spec])));
  }

  operations(): Readonly<Record<string, AdapterOperation>> {
    return this.#operations;
  }

  /**
   * Makes the pool and tries one connection.
   * @throws {ZelkovaError} with the code `source_unavailable` if the server rejects the
   *   credential or the connection settings. If the server is not reachable, `open`
   *   does not throw. Each call then fails with `source_unavailable` until the server returns.
   */
  async open(credential: string | null): Promise<void> {
    await this.close();
    const settings: PostgresSettings = {
      host: this.#config.host,
      port: this.#config.port ?? 5432,
      database: this.#config.database,
      user: this.#config.user,
      password: credential,
      ssl: this.#config.ssl,
      poolMax: this.#config.poolMax ?? 5,
      statementTimeoutMs: this.#statementTimeoutMs,
    };
    const pool = this.#driver(settings);
    try {
      const client = await pool.connect();
      client.release(false);
    } catch (cause) {
      const error = toPostgresError(cause, null);
      const reason = error.details?.reason;
      if (reason !== 'unreachable' && reason !== 'connect_timeout') {
        await pool.end().catch(() => {});
        if (error.code === 'source_unavailable') throw error;
        throw new ZelkovaError('source_unavailable', 'The PostgreSQL database refused the connection settings.', { reason: 'open_failed' }, {
          cause,
        });
      }
    }
    this.#pool = pool;
  }

  async close(): Promise<void> {
    const pool = this.#pool;
    this.#pool = null;
    if (pool !== null) await pool.end();
  }

  /**
   * Runs one listed operation. A `read` operation runs in a read-only transaction and
   * returns its rows. A `write` operation returns `{ rowCount, rows }`.
   * @throws {ZelkovaError} with the code `internal` for an operation that the adapter
   *   does not list. The adapter then sends no query.
   */
  async execute(operation: string, input: unknown, ctx: AdapterCallContext): Promise<unknown> {
    const compiled = this.#compiled.get(operation);
    if (compiled === undefined) {
      throw new ZelkovaError('internal', `The PostgreSQL adapter does not list the operation "${operation}".`, { operation });
    }
    const parsed = compiled.spec.input.safeParse(input);
    if (!parsed.success) {
      throw new ZelkovaError('invalid_input', `The input of the PostgreSQL operation "${operation}" is not valid:\n${z.prettifyError(parsed.error)}`, {
        operation,
      });
    }
    const pool = this.#pool;
    if (pool === null) {
      throw new ZelkovaError('internal', 'The PostgreSQL adapter is not open.', { operation });
    }
    if (ctx.signal.aborted) throw cancelledError(operation);

    const data = (parsed.data ?? {}) as Record<string, unknown>;
    const values = compiled.sql.names.map((name) => data[name] ?? null);
    const result = await this.#run(pool, operation, compiled, values, ctx.signal);
    if (compiled.spec.effect === 'read') return result.rows;
    const write: PostgresWriteResult = { rowCount: result.rowCount ?? 0, rows: result.rows };
    return write;
  }

  /** Runs the statement in its own transaction. An abort or the client deadline stops the call at once. */
  #run(
    pool: PostgresPool,
    operation: string,
    compiled: CompiledOperation,
    values: readonly unknown[],
    signal: AbortSignal,
  ): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }> {
    let stopped = false;
    let client: PostgresClient | null = null;

    const work = async () => {
      const held = await pool.connect();
      if (stopped) {
        held.release(false);
        throw cancelledError(operation);
      }
      client = held;
      let broken = false;
      // After a stop, the adapter sends no further statement.
      const send = (text: string, parameters: readonly unknown[]) => {
        if (stopped) throw cancelledError(operation);
        return held.query(text, parameters);
      };
      try {
        await send(compiled.spec.effect === 'read' ? 'BEGIN READ ONLY' : 'BEGIN', []);
        await send(`SET LOCAL statement_timeout = ${this.#statementTimeoutMs}`, []);
        const result = await send(compiled.sql.text, values);
        await send('COMMIT', []);
        return result;
      } catch (error) {
        if (!stopped) await held.query('ROLLBACK', []).catch(() => (broken = true));
        throw error;
      } finally {
        // After a stop, the server can still run the statement. The pool closes the connection, so no other call gets it.
        held.release(stopped || broken);
      }
    };

    return new Promise((resolve, reject) => {
      let done = false;
      const finish = (): boolean => {
        if (done) return false;
        done = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        return true;
      };
      const stop = (error: ZelkovaError): void => {
        if (!finish()) return;
        stopped = true;
        const held = client as PostgresClient | null;
        if (held !== null) void held.cancel();
        reject(error);
      };
      const onAbort = (): void => stop(cancelledError(operation));
      const timer = setTimeout(
        () => stop(new ZelkovaError('timeout', `The PostgreSQL operation "${operation}" stopped at the statement timeout.`, { operation })),
        this.#statementTimeoutMs + CLIENT_GRACE_MS,
      );
      signal.addEventListener('abort', onAbort, { once: true });
      work().then(
        (result) => {
          if (finish()) resolve(result);
        },
        (error: unknown) => {
          if (finish()) reject(toPostgresError(error, operation));
        },
      );
    });
  }
}

function cancelledError(operation: string): ZelkovaError {
  return new ZelkovaError('cancelled', `The PostgreSQL operation "${operation}" stopped because its signal aborted.`, { operation });
}

function compileOperation(name: string, operation: unknown): CompiledOperation | { problems: string[] } {
  const op = operation as Partial<PostgresOperation> | null;
  const problems: string[] = [];
  if (typeof op?.sql !== 'string' || op.sql.trim() === '') problems.push(`The operation "${name}" has no SQL.`);
  if (!isZodSchema(op?.input)) problems.push(`The operation "${name}" has no input schema.`);
  if (op?.output !== undefined && !isZodSchema(op.output)) problems.push(`The operation "${name}" has an output that is not a schema.`);
  if (op?.effect !== 'read' && op?.effect !== 'write') problems.push(`The operation "${name}" has no effect: use 'read' or 'write'.`);
  if (problems.length > 0) return { problems };

  const spec = op as PostgresOperation;
  const shape = objectShape(spec.input);
  const result = compileSql(spec.sql, new Set(shape === null ? [] : Object.keys(shape)));
  if (!result.ok) return { problems: result.problems.map((problem) => `The operation "${name}": ${problem}`) };
  if (result.sql.names.length > 0 && shape === null) {
    return { problems: [`The operation "${name}" has parameters, and its input schema is not a z.object.`] };
  }
  return {
    spec: { input: spec.input, ...(spec.output === undefined ? {} : { output: spec.output }), effect: spec.effect },
    sql: result.sql,
  };
}

function isZodSchema(value: unknown): value is z.ZodTypeAny {
  return typeof value === 'object' && value !== null && '_zod' in value && typeof (value as z.ZodTypeAny).safeParse === 'function';
}

/** The keys of a `z.object` schema, or `null` for each other schema. */
function objectShape(schema: z.ZodTypeAny): Record<string, unknown> | null {
  const def = (schema as { _zod?: { def?: { type?: unknown } } })._zod?.def;
  if (def?.type !== 'object') return null;
  return (schema as unknown as z.ZodObject).shape;
}
