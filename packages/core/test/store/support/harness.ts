import { randomBytes } from 'node:crypto';

import type { PGlite } from '@electric-sql/pglite';
import { fakeSecretStore } from '@zelkovajs/adapter-kit/testing';
import type { FakeSecretStore } from '@zelkovajs/adapter-kit/testing';
import { sql } from 'kysely';

import type { LogEntry } from '../../../src/contracts/index.js';

import { envMasterKeyProvider, migrate, openSystemStore } from '../../../src/store/index.js';
import type { AdminLogWriter, Crypto, OpenSystemStore, StoreContribution, StoreOptions, Transaction } from '../../../src/store/index.js';
// The testing module owns the PGlite connection. The tests import its source file
// by a relative path.
import { newPglite, pgliteConnection } from '../../../src/testing/pglite.js';

/** A `Crypto` for a logger that only migrates, so that it never encrypts. */
export const noCrypto: Crypto = {
  encrypt: () => Promise.reject(new Error('The migrate logger has no encryption.')),
  decrypt: () => Promise.reject(new Error('The migrate logger has no encryption.')),
};

/** A table for the fake logger, so that its entries commit or roll back with the change. */
export const fakeLoggerContribution: StoreContribution = {
  module: 'fakelog',
  migrations: [
    {
      id: '202611260100_fakelog_init',
      sql: ['create table fake_logs (seq serial primary key, entry jsonb not null)'],
    },
  ],
};

/** A logger port that inserts each entry in the caller's transaction. */
export const fakeLogger: AdminLogWriter = {
  async writeInTx(tx: Transaction, entry) {
    await sql`insert into fake_logs (entry) values (${JSON.stringify(entry)}::jsonb)`.execute(tx);
  },
};

export async function readFakeLogs(store: OpenSystemStore): Promise<Omit<LogEntry, 'id' | 'at'>[]> {
  const { rows } = await sql<{ entry: Omit<LogEntry, 'id' | 'at'> }>`select entry from fake_logs order by seq`.execute(store.db);
  return rows.map((row) => row.entry);
}

export interface Harness {
  pg: PGlite;
  lines: string[];
  /** The secret store of `options`. A test puts each value in it. */
  secretStore: FakeSecretStore;
  options: StoreOptions;
}

/** A new embedded database and the store options for it. The tests capture each output line. */
export async function newHarness(contributions: StoreContribution[] = [fakeLoggerContribution]): Promise<Harness> {
  const pg = await newPglite();
  const lines: string[] = [];
  const secretStore = fakeSecretStore();
  return {
    pg,
    lines,
    secretStore,
    options: {
      connection: pgliteConnection(pg),
      masterKeyProvider: envMasterKeyProvider(randomBytes(32)),
      secretStore,
      contributions,
      nodeEnv: 'test',
      out: (line) => lines.push(line),
    },
  };
}

/** Migrates the database, opens the store and attaches the fake logger. */
export async function openMigrated(harness: Harness): Promise<OpenSystemStore> {
  await migrate(harness.options);
  const store = await openSystemStore(harness.options);
  store.attachLogger(fakeLogger);
  return store;
}
