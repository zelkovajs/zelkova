// `zelkova secrets export` and `zelkova secrets purge`: the upgrade from the database
// secret store of v0.8.0. SPECS.md, section "System store", part "Upgrade from v0.8.0",
// states the steps. The release after milestone 7 removes both commands and the table
// `secrets`.

import { open } from 'node:fs/promises';

import { sql } from 'kysely';
import type { Kysely } from 'kysely';

import { MIGRATE_ACTOR, ZelkovaError } from '../contracts/index.js';

import type { Database } from './database.js';
import type { AdminLogWriter } from './secrets.js';
import type { Crypto } from './types.js';

/** The kinds of the user credentials in the table `secrets`. The kind `internal` stays. */
const USER_KINDS = ['connection', 'model', 'adapter'] as const;

/**
 * Decrypts each user credential of the table `secrets`, and writes one JSON object for
 * each row to a new file: `{ "name", "kind", "value" }`, one object on each line. The
 * file gets the mode `0600`. The function refuses a path that exists. It writes one
 * `secrets.export` admin entry with the names, joined with commas, and the count. It never holds a value.
 * @returns the names of the exported secrets.
 */
export async function exportLegacySecrets(options: {
  db: Kysely<Database>;
  crypto: Crypto;
  logger: AdminLogWriter;
  file: string;
}): Promise<string[]> {
  const { db, crypto, logger, file } = options;
  const rows = await db
    .selectFrom('secrets')
    .select(['name', 'kind', 'value_enc'])
    .where('kind', 'in', USER_KINDS)
    .orderBy('name')
    .execute();
  const lines: string[] = [];
  for (const row of rows) {
    const value = await crypto.decrypt<string>(Buffer.from(row.value_enc), { table: 'secrets', column: 'value_enc', rowId: row.name });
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
  const names = rows.map((row) => row.name);
  await db.transaction().execute(async (tx) => {
    await logger.writeInTx(tx, {
      kind: 'admin',
      accountId: MIGRATE_ACTOR,
      outcome: 'ok',
      meta: { action: 'secrets.export', secrets: names.join(','), count: names.length },
    });
  });
  return names;
}

/**
 * Deletes each user credential from the table `secrets`, and writes one `secrets.purge`
 * admin entry with the names in the same transaction. The rows of the kind `internal`
 * stay. The function refuses before `zelkova migrate` adds `secret_refs`. Without
 * `force`, it also refuses while a credential has no reference in `secret_refs`. Such a
 * credential possibly has no copy in the secret store yet.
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
      const referenced = new Set(
        (await tx.selectFrom('secret_refs').select('name').where('name', 'in', names).execute()).map((row) => row.name),
      );
      const missing = names.filter((name) => !referenced.has(name));
      if (missing.length > 0) {
        throw new ZelkovaError(
          'conflict',
          `These secrets have no reference in the secret store yet: ${missing.join(', ')}. ` +
            'Set the reference of each one, or copy each value with zelkova secrets export. ' +
            'Then run the command again. To delete them without a reference, give --force.',
          { reason: 'no_reference', secrets: missing },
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
