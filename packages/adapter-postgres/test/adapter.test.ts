import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { ZelkovaError } from '@zelkovajs/adapter-kit/contracts';
import { defineAdapters } from '@zelkovajs/core/contracts';
import { databaseAdapterConformance } from '@zelkovajs/core/testing/database';

import { newPglite } from '../../core/src/testing/pglite.js';
import { PostgresAdapter, compileSql, toPostgresError } from '../src/index.js';
import type { PostgresConfig, PostgresMigration, PostgresOperations } from '../src/index.js';
import { pgliteDriver } from './support/pglite-driver.js';
import type { PgliteDriverOptions } from './support/pglite-driver.js';

const operations = {
  customerByEmail: {
    sql: 'select id, name, email from customers where email = :email',
    input: z.object({ email: z.string().email() }),
    effect: 'read',
  },
  customersNamed: {
    sql: "select id from customers where name = :name or name = :name || '::x' order by id",
    input: z.object({ name: z.string() }),
    effect: 'read',
  },
  addCustomer: {
    sql: 'insert into customers (name, email) values (:name, :email) returning id',
    input: z.object({ name: z.string(), email: z.string() }),
    effect: 'write',
  },
  renameAll: {
    sql: 'update customers set name = name where id > :after',
    input: z.object({ after: z.number().int() }),
    effect: 'write',
  },
  sneakyInsert: {
    sql: "insert into customers (name, email) values ('sneaky', 'sneaky@example.com')",
    input: z.object({}),
    effect: 'read',
  },
  missingTable: {
    sql: 'select * from no_such_table',
    input: z.object({}),
    effect: 'read',
  },
  sleep: {
    sql: 'select pg_sleep(:seconds)',
    input: z.object({ seconds: z.number() }),
    effect: 'read',
  },
} satisfies PostgresOperations;

const baseConfig: PostgresConfig = {
  host: 'db.internal',
  database: 'crm',
  user: 'zelkova',
  credentials: 'crm',
  operations,
};

let db: PGlite;

beforeAll(async () => {
  db = await newPglite();
  await db.exec(`
    create table customers (id serial primary key, name text not null, email text not null unique);
    insert into customers (name, email) values ('Ada', 'ada@example.com'), ('Grace', 'grace@example.com');
  `);
});

afterAll(async () => {
  await db.close();
});

const signal = () => new AbortController().signal;
const ctx = () => ({ signal: signal(), idempotencyKey: 'test:call' });

async function openAdapter(config: Partial<PostgresConfig> = {}, driverOptions: PgliteDriverOptions = {}) {
  const { driver, log } = pgliteDriver(db, driverOptions);
  const adapter = new PostgresAdapter({ ...baseConfig, ...config }, { driver });
  await adapter.open('secret');
  return { adapter, log };
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(ZelkovaError);
  return (error as ZelkovaError).code;
}

databaseAdapterConformance(
  async () => new PostgresAdapter(baseConfig, { driver: pgliteDriver(db, { password: 'secret' }).driver }),
  {
    read: ['customerByEmail', { email: 'ada@example.com' }],
    missing: ['customerByPhone', { phone: '555-0100' }],
    credential: 'secret',
    rejectedCredential: 'wrong',
    slow: ['sleep', { seconds: 20 }],
    errors: [
      { call: ['addCustomer', { name: 'Ada', email: 'ada@example.com' }], code: 'conflict' },
      { call: ['missingTable', {}], code: 'internal' },
      { call: ['sneakyInsert', {}], code: 'internal' },
    ],
  },
);

describe('PostgresAdapter', () => {
  it('execute with an operation that it does not list fails with internal, and sends no query', async () => {
    const { adapter, log } = await openAdapter();
    const before = { connects: log.connects, queries: log.queries.length };
    const error = await adapter.execute('dropEverything', {}, ctx()).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ZelkovaError);
    expect((error as ZelkovaError).code).toBe('internal');
    expect(log.connects).toBe(before.connects);
    expect(log.queries.length).toBe(before.queries);
    await adapter.close();
  });

  it('returns the rows of a read operation and binds each value', async () => {
    const { adapter, log } = await openAdapter();
    await expect(adapter.execute('customerByEmail', { email: 'grace@example.com' }, ctx())).resolves.toEqual([
      { id: 2, name: 'Grace', email: 'grace@example.com' },
    ]);
    const injection = "x' or '1'='1";
    await expect(adapter.execute('customersNamed', { name: injection }, ctx())).resolves.toEqual([]);
    expect(log.queries).toContain("select id from customers where name = $1 or name = $1 || '::x' order by id");
    await adapter.close();
  });

  it('runs a read operation in a read-only transaction with the statement timeout', async () => {
    const { adapter, log } = await openAdapter({ statementTimeout: '5s' });
    await adapter.execute('customerByEmail', { email: 'ada@example.com' }, ctx());
    expect(log.queries.slice(-4)).toEqual([
      'BEGIN READ ONLY',
      'SET LOCAL statement_timeout = 5000',
      'select id, name, email from customers where email = $1',
      'COMMIT',
    ]);
    expect(await codeOf(adapter.execute('sneakyInsert', {}, ctx()))).toBe('internal');
    const rows = await db.query("select 1 from customers where name = 'sneaky'");
    expect(rows.rows).toEqual([]);
    await adapter.close();
  });

  it('returns rowCount and rows for a write operation', async () => {
    const { adapter, log } = await openAdapter();
    const result = (await adapter.execute('addCustomer', { name: 'Linus', email: 'linus@example.com' }, ctx())) as {
      rowCount: number;
      rows: Array<{ id: number }>;
    };
    expect(result.rowCount).toBe(1);
    expect(result.rows).toHaveLength(1);
    expect(log.queries.at(-4)).toBe('BEGIN');
    const update = await adapter.execute('renameAll', { after: 0 }, ctx());
    expect(update).toEqual({ rowCount: 3, rows: [] });
    await db.query('delete from customers where email = $1', ['linus@example.com']);
    await adapter.close();
  });

  it('maps a constraint violation to conflict and rolls back', async () => {
    const { adapter, log } = await openAdapter();
    expect(await codeOf(adapter.execute('addCustomer', { name: 'Ada', email: 'ada@example.com' }, ctx()))).toBe('conflict');
    expect(log.queries.at(-1)).toBe('ROLLBACK');
    await adapter.close();
  });

  it('stops a statement at the statement timeout, with timeout', async () => {
    const { adapter } = await openAdapter({ statementTimeout: '200ms' });
    const started = Date.now();
    expect(await codeOf(adapter.execute('sleep', { seconds: 20 }, ctx()))).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(2_000);
    await adapter.close();
  });

  it('asks the server to cancel the statement and closes the connection when the signal aborts', async () => {
    const { adapter, log } = await openAdapter();
    const controller = new AbortController();
    const call = adapter.execute('sleep', { seconds: 20 }, { signal: controller.signal, idempotencyKey: 'k' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort();
    expect(await codeOf(call)).toBe('cancelled');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(log.cancels).toBe(1);
    expect(log.destroyed).toBe(1);
    expect(log.queries.at(-1)).toBe('select pg_sleep($1)');
    await adapter.close();
  });

  it('validates the input itself, with invalid_input', async () => {
    const { adapter, log } = await openAdapter();
    const before = log.queries.length;
    expect(await codeOf(adapter.execute('customerByEmail', { email: 'not an email' }, ctx()))).toBe('invalid_input');
    expect(log.queries.length).toBe(before);
    await adapter.close();
  });

  it('fails open with a rejected password, with credential_rejected', async () => {
    const { driver } = pgliteDriver(db, { password: 'secret' });
    const adapter = new PostgresAdapter(baseConfig, { driver });
    const error = await adapter.open('wrong').catch((reason: unknown) => reason);
    expect(error).toMatchObject({ code: 'source_unavailable', details: { reason: 'credential_rejected' } });
    expect(String((error as Error).message)).not.toContain('wrong');
  });

  it('opens when the server is not reachable, and each call fails with source_unavailable', async () => {
    const { adapter } = await openAdapter({}, { unreachable: true });
    expect(await codeOf(adapter.execute('customerByEmail', { email: 'ada@example.com' }, ctx()))).toBe('source_unavailable');
    await adapter.close();
  });

  it('gives the configuration and the credential to the driver, with the defaults', async () => {
    const { log } = await openAdapter();
    expect(log.settings.at(-1)).toEqual({
      host: 'db.internal',
      port: 5432,
      database: 'crm',
      user: 'zelkova',
      password: 'secret',
      ssl: undefined,
      poolMax: 5,
      statementTimeoutMs: 30_000,
    });
  });

  it('refuses to start on an unknown parameter name and on other problems, and lists each one', () => {
    const create = () =>
      new PostgresAdapter({
        ...baseConfig,
        port: 0,
        statementTimeout: 'soon' as never,
        operations: {
          unknown: { sql: 'select * from customers where email = :mail', input: z.object({ email: z.string() }), effect: 'read' },
          numbered: { sql: 'select $1', input: z.object({}), effect: 'read' },
          two: { sql: 'select 1; delete from customers', input: z.object({}), effect: 'read' },
          noEffect: { sql: 'select 1', input: z.object({}) } as never,
          notObject: { sql: 'select :x', input: z.string(), effect: 'read' },
        },
      });
    expect(create).toThrow(ZelkovaError);
    try {
      create();
    } catch (error) {
      const problems = ((error as ZelkovaError).details as { problems: string[] }).problems;
      expect(problems).toHaveLength(7);
      expect(problems.join('\n')).toContain('":mail"');
    }
  });

  it('becomes a binding of kind postgres with the secret connection.<credentials>', () => {
    const registry = defineAdapters({ crm: PostgresAdapter.configure(baseConfig) });
    expect(registry.get('crm')).toEqual({ name: 'crm', kind: 'database', system: 'postgres', secret: 'connection.crm' });
  });
});

describe('compileSql', () => {
  const keys = new Set(['a', 'b']);

  it('skips literals, quoted identifiers, comments, dollar quotes and casts', () => {
    const sql = `select :a::int, ':b', "x:b", E'\\':b', $$ :b $$, $t$ :b $t$ -- :b
      /* :b /* :b */ */ from t where c = :b and d = :a;`;
    const result = compileSql(sql, keys);
    expect(result).toEqual({
      ok: true,
      sql: {
        text: `select $1::int, ':b', "x:b", E'\\':b', $$ :b $$, $t$ :b $t$ -- :b
      /* :b /* :b */ */ from t where c = $2 and d = $1`,
        names: ['a', 'b'],
      },
    });
  });

  it('allows comments after the statement terminator', () => {
    expect(compileSql('select :a; -- why\n/* more */  ', keys)).toEqual({ ok: true, sql: { text: 'select $1', names: ['a'] } });
  });

  it('refuses a second statement after a comment', () => {
    expect(compileSql('select :a; -- why\nselect :b', keys)).toEqual({
      ok: false,
      problems: ['The SQL holds more than one statement. Write one statement for each operation.'],
    });
  });

  it('refuses a literal with no end', () => {
    expect(compileSql("select ':a", keys)).toEqual({ ok: false, problems: ['The SQL has a string literal with no end.'] });
  });
});

describe('toPostgresError', () => {
  const cases: Array<[unknown, string, string | undefined]> = [
    [Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }), 'source_unavailable', 'unreachable'],
    [Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }), 'timeout', 'connect_timeout'],
    [new Error('timeout exceeded when trying to connect'), 'timeout', 'connect_timeout'],
    [new Error('Connection terminated unexpectedly'), 'source_unavailable', 'unreachable'],
    [Object.assign(new Error('password authentication failed'), { code: '28P01' }), 'source_unavailable', 'credential_rejected'],
    [Object.assign(new Error('the database system is shutting down'), { code: '57P03' }), 'source_unavailable', 'unreachable'],
    [Object.assign(new Error('too many connections'), { code: '53300' }), 'source_unavailable', 'unreachable'],
    [Object.assign(new Error('connection failure'), { code: '08006' }), 'source_unavailable', 'unreachable'],
    [Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }), 'timeout', undefined],
    [Object.assign(new Error('duplicate key value'), { code: '23505' }), 'conflict', undefined],
    [Object.assign(new Error('syntax error'), { code: '42601' }), 'internal', undefined],
    [new Error('something else'), 'internal', undefined],
  ];

  it.each(cases)('maps %s', (input, code, reason) => {
    const error = toPostgresError(input, 'op');
    expect(error.code).toBe(code);
    expect(error.details?.reason).toBe(reason);
    expect(error.cause).toBe(input);
  });
});

// The guide "Migrate an application database" shows this region.
// #region migrations
const migrations: PostgresMigration[] = [
  { id: '202701010000_crm_notes', sql: ['create table notes (id serial primary key, body text not null)'] },
  {
    id: '202701020000_crm_tags',
    sql: ['create table tags (id serial primary key, name text not null)', 'create index tags_name on tags (name)'],
  },
];
// #endregion migrations

describe('migrations (#800)', () => {
  let own: PGlite;

  beforeAll(async () => {
    own = await newPglite();
  });

  afterAll(async () => {
    await own.close();
  });

  const reasonOf = async (promise: Promise<unknown>): Promise<unknown> =>
    promise.then(
      () => null,
      (error: unknown) => (error as ZelkovaError).details,
    );

  it('refuses to open while the database lacks a migration, and opens after the migrations', async () => {
    const adapter = new PostgresAdapter({ ...baseConfig, operations: {}, migrations }, { driver: pgliteDriver(own).driver });
    // No `schema_migrations` table: each migration is pending.
    expect(await reasonOf(adapter.open('secret'))).toEqual({ reason: 'pending_migrations', missing: migrations.map((m) => m.id) });

    await own.exec(`create table schema_migrations (id text primary key, module text not null, checksum text not null, applied_at timestamptz not null default now());
      insert into schema_migrations (id, module, checksum) values ('202701010000_crm_notes', 'app', 'x'), ('202612010000_crm_old', 'app', 'x')`);
    expect(await reasonOf(adapter.open('secret'))).toEqual({ reason: 'pending_migrations', missing: ['202701020000_crm_tags'] });

    // A migration in the database that the configuration lacks is allowed.
    await own.exec(`insert into schema_migrations (id, module, checksum) values ('202701020000_crm_tags', 'app', 'x')`);
    await adapter.open('secret');
    await adapter.close();
  });

  it('checks the migrations at the first call when the server was not reachable at the open', async () => {
    const options = { unreachable: true };
    const adapter = new PostgresAdapter(
      { ...baseConfig, operations: { one: { sql: 'select 1 as one', input: z.object({}), effect: 'read' } }, migrations: [...migrations, { id: '202702010000_crm_later', sql: ['select 1'] }] },
      { driver: pgliteDriver(own, options).driver },
    );
    await adapter.open('secret');
    expect(adapter.pendingMigrations()).toEqual([]);
    options.unreachable = false;
    const error = await adapter.execute('one', {}, ctx()).catch((reason: unknown) => reason);
    expect((error as ZelkovaError).code).toBe('conflict');
    expect((error as ZelkovaError).details?.reason).toBe('pending_migrations');
    expect(adapter.pendingMigrations()).toEqual(['202702010000_crm_later']);
    await own.exec(`insert into schema_migrations (id, module, checksum) values ('202702010000_crm_later', 'app', 'x')`);
    expect(await adapter.execute('one', {}, ctx())).toEqual([{ one: 1 }]);
    expect(adapter.pendingMigrations()).toEqual([]);
    await adapter.close();
  });

  it('refuses a migration with a bad ID, an empty statement or a repeated ID', () => {
    const make = (list: unknown) => () => new PostgresAdapter({ ...baseConfig, operations: {}, migrations: list as PostgresConfig['migrations'] });
    expect(make([{ id: 'notes', sql: ['select 1'] }])).toThrow(/migrations\.0\.id/);
    expect(make([{ id: '202701010000_crm_notes', sql: [' '] }])).toThrow(/migrations\.0\.sql/);
    expect(make([migrations[0], migrations[0]])).toThrow(/same ID/);
  });
});

describe('the description and the grants for the page of the data source (#949)', () => {
  let own: PGlite;

  beforeAll(async () => {
    own = await newPglite();
    await own.exec(`
      create table accounts (id int primary key, name text, salary int);
      create table invoices (id int primary key);
      create table notes (id int primary key);
      create table hidden (id int primary key);
      create view totals as select count(*) as n from invoices;
      create schema private;
      create table private.keys (id int primary key);
      alter table notes enable row level security;
      create role limited;
      grant select (id, name), insert on accounts to limited;
      grant select, insert, update, delete, truncate on invoices to limited;
      grant select on notes, totals to limited;
      grant select on private.keys to limited;
    `);
  });

  afterAll(async () => {
    await own.close();
  });

  it('describes the source and the SQL of each operation before the open, with no credential', () => {
    const one = { sql: '\n  select 1 where :a = 1\n', input: z.object({ a: z.number() }), effect: 'read' } as const;
    const adapter = new PostgresAdapter({ ...baseConfig, ssl: { rejectUnauthorized: true, key: 'private-key' }, operations: { one } });
    expect(adapter.describe()).toEqual({
      source: [
        { name: 'Host', value: 'db.internal' },
        { name: 'Port', value: '5432' },
        { name: 'Database', value: 'crm' },
        { name: 'User', value: 'zelkova' },
        { name: 'TLS', value: 'On' },
      ],
      statements: { one: 'select 1 where :a = 1' },
    });
    expect(new PostgresAdapter({ ...baseConfig, port: 6543, ssl: false }).describe().source).toEqual(
      expect.arrayContaining([{ name: 'Port', value: '6543' }, { name: 'TLS', value: 'Off' }]),
    );
  });

  it('reads only the tables and the views that the user can access', async () => {
    const { driver, log } = pgliteDriver(own);
    const adapter = new PostgresAdapter({ ...baseConfig, operations: {} }, { driver });
    await adapter.open(null);
    await own.exec('set role limited');
    try {
      expect(await adapter.grants({ signal: signal() })).toEqual([
        { name: 'public.accounts', rights: ['select (some columns)', 'insert'] },
        { name: 'public.invoices', rights: ['select', 'insert', 'update', 'delete', 'truncate'] },
        { name: 'public.notes', rights: ['select'], note: 'Row-level security limits the rows.' },
        { name: 'public.totals', rights: ['select'] },
      ]);
    } finally {
      await own.exec('reset role');
    }
    expect(log.queries).toContain('BEGIN READ ONLY');
    await adapter.close();
  });

  it('refuses the read of the grants before the open and after an abort', async () => {
    const adapter = new PostgresAdapter({ ...baseConfig, operations: {} }, { driver: pgliteDriver(own).driver });
    expect(await codeOf(adapter.grants({ signal: signal() }))).toBe('internal');
    await adapter.open(null);
    expect(await codeOf(adapter.grants({ signal: AbortSignal.abort() }))).toBe('cancelled');
    await adapter.close();
  });
});
