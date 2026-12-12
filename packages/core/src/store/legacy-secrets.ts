// `zelkova secrets export` and `zelkova secrets purge`: a move of the values of the table
// `secrets` to a different store, from v0.8.0 or from the `database` store (#712).
// SPECS.md, section "System store", parts "Upgrade from v0.8.0" and "A move to a
// different store", state the steps.

import { open } from 'node:fs/promises';

import { sql } from 'kysely';
import type { Kysely } from 'kysely';

import { MIGRATE_ACTOR, ZelkovaError } from '../contracts/index.js';

import { unlessLost, LOST } from './crypto.js';
import { secretValueContext } from './database-secret-store.js';

import type { Database } from './database.js';
import { SECRETS_CHANNEL } from './secrets.js';
import type { AdminLogWriter } from './secrets.js';
import type { Crypto } from './types.js';

/** The kinds of the user credentials in the table `secrets`. The kind `internal` stays. */
const USER_KINDS = ['connection', 'model', 'adapter'] as const;

/**
 * Decrypts each user credential of the table `secrets`, and writes one JSON object for
 * each row to a new file: `{ "name", "kind", "value" }`, one object on each line. The
 * file gets the mode `0600`. The function refuses a path that exists. It skips each value
 * of a lost data key. It writes one `secrets.export` admin entry with the exported names,
 * joined with commas, and the count. It never holds a value.
 * @returns the names of the exported secrets, and the names of the skipped lost values.
 */
export async function exportLegacySecrets(options: {
  db: Kysely<Database>;
  crypto: Crypto;
  logger: AdminLogWriter;
  file: string;
}): Promise<{ names: string[]; skipped: string[] }> {
  const { db, crypto, logger, file } = options;
  const rows = await db
    .selectFrom('secrets')
    .select(['name', 'kind', 'value_enc'])
    .where('kind', 'in', USER_KINDS)
    .orderBy('name')
    .execute();
  const lines: string[] = [];
  const names: string[] = [];
  const skipped: string[] = [];
  for (const row of rows) {
    // A lost value cannot come back, so the skip does not stop the copy of the other values.
    const value = await unlessLost(crypto.decrypt<string>(Buffer.from(row.value_enc), secretValueContext(row.name)));
    if (value === LOST) {
      skipped.push(row.name);
      continue;
    }
    names.push(row.name);
    lines.push(JSON.stringify({ name: row.name, kind: row.kind, value }));
  }
  let handle;
  try {
    // `wx` refuses a path that exists. The mode applies when the file is new.
    handle = await open(file, 'wx', 0o600);
  } catch (error) {
    const exists = (error as NodeJS.ErrnoException).code === 'EEXIST';
    throw new ZelkovaError(
      'invalid_input',
      exists ? `The file ${file} exists. Give the path of a new file.` : `The command cannot create the file ${file}.`,
      { file },
      { cause: error },
    );
  }
  try {
    await handle.chmod(0o600);
    await handle.writeFile(lines.map((line) => `${line}\n`).join(''), 'utf8');
  } finally {
    await handle.close();
  }
  await db.transaction().execute(async (tx) => {
    await logger.writeInTx(tx, {
      kind: 'admin',
      accountId: MIGRATE_ACTOR,
      outcome: 'ok',
      meta: { action: 'secrets.export', secrets: names.join(','), count: names.length },
    });
  });
  return { names, skipped };
}

/**
 * Deletes each user credential from the table `secrets`, and writes one `secrets.purge`
 * admin entry with the names in the same transaction. The rows of the kind `internal`
 * stay. The function refuses before `zelkova migrate` adds `secret_refs`. Without
 * `force`, it also refuses while a credential has no reference in `secret_refs`, or while
 * its reference is its name, the reference of the `database` store. Such a credential
 * has no copy in a different store yet, or the `database` store uses it.
 * @returns the names of the deleted secrets.
 */
export async function purgeLegacySecrets(options: { db: Kysely<Database>; logger: AdminLogWriter; force?: boolean }): Promise<string[]> {
  const { db, logger } = options;
  const { rows: exists } = await sql<{ exists: boolean }>`select to_regclass('secret_refs') is not null as exists`.execute(db);
  if (exists[0]?.exists !== true) {
    throw new ZelkovaError('conflict', 'The database has no table secret_refs. Run zelkova migrate first.', { reason: 'pending_migrations' });
  }
  return db.transaction().execute(async (tx) => {
    const rows = await tx.selectFrom('secrets').select('name').where('kind', 'in', USER_KINDS).orderBy('name').execute();
    const names = rows.map((row) => row.name);
    if (options.force !== true && names.length > 0) {
      const refs = new Map(
        (await tx.selectFrom('secret_refs').select(['name', 'ref']).where('name', 'in', names).execute()).map((row) => [row.name, row.ref]),
      );
      const missing = names.filter((name) => !refs.has(name));
      if (missing.length > 0) {
        throw new ZelkovaError(
          'conflict',
          `These secrets have no reference in the secret store yet: ${missing.join(', ')}. ` +
            'Set the reference of each one, or copy each value with zelkova secrets export. ' +
            'Then run the command again. To delete them without a reference, give --force.',
          { reason: 'no_reference', secrets: missing },
        );
      }
      const used = names.filter((name) => refs.get(name) === name);
      if (used.length > 0) {
        throw new ZelkovaError(
          'conflict',
          `The database secret store uses these values: ${used.join(', ')}. ` +
            'Set a reference of a different store for each one, then run the command again. To delete the values, give --force.',
          { reason: 'database_store', secrets: used },
        );
      }
    }
    if (names.length === 0) return names;
    await tx.deleteFrom('secrets').where('kind', 'in', USER_KINDS).execute();
    await logger.writeInTx(tx, {
      kind: 'admin',
      accountId: MIGRATE_ACTOR,
      outcome: 'ok',
      meta: { action: 'secrets.purge', secrets: names.join(','), count: names.length },
    });
    return names;
  });
}

/**
 * A part of the upgrade hook of the system store (#712). It adds a row to `secret_refs`
 * for each user credential of `secrets` that has none. The reference is the name, the
 * reference of the `database` store. The hook does not know the store of the instances,
 * so it writes this reference for each store. It reads no value. In the same
 * transaction, it sends `NOTIFY zelkova_secrets` with each name that it adds.
 * @returns the added names.
 */
export async function referenceStoredSecrets(db: Kysely<Database>): Promise<string[]> {
  return db.transaction().execute(async (tx) => {
    const added = await tx
      .insertInto('secret_refs')
      .columns(['name', 'kind', 'ref', 'updated_at', 'updated_by'])
      .expression(
        tx
          .selectFrom('secrets')
          .select(['name', 'kind', 'name as ref', 'updated_at', 'updated_by'])
          .where('kind', 'in', USER_KINDS)
          .where('name', 'not in', tx.selectFrom('secret_refs').select('name')),
      )
      .onConflict((oc) => oc.column('name').doNothing())
      .returning('name')
      .execute();
    for (const { name } of added) await sql`select pg_notify(${SECRETS_CHANNEL}, ${name})`.execute(tx);
    return added.map((row) => row.name).sort();
  });
}
