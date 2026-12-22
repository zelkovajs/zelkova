import { describe, expect, it } from 'vitest';

import { moduleContributions } from '../../src/index.js';
import type { Migration, StoreContribution } from '../../src/store/index.js';
import { withStoreContribution } from '../../src/store/migrations.js';

// A migration stays compatible with the previous
// release, because old and new instances run side by side during a rolling restart.
// This test allows only the compatible statement shapes. It matches patterns in the
// text and does not parse SQL.

/**
 * Each refused migration that is safe, with the reason. The second release of a rename
 * or a removal goes here. A false refusal of the patterns goes here too.
 */
const ALLOWED: Readonly<Record<string, string>> = {
  '202612090330_identity_link-block-names':
    'The foreign key is on a new column that allows null. An older instance does not write the column, and no code deletes an account.',
  '202612100600_chat_outbox-notices':
    'The unique index covers only rows with no run_id. An older instance always writes a run_id, so the index does not refuse its rows.',
  '202612100700_scheduler_managed-by':
    'The check is on a new column that allows null and has no default. An older instance does not write the column, and the check allows null.',
  '202612170100_browser_session-login-by':
    'The foreign key is on a new column that allows null. An older instance does not write the column, and no code deletes an account. The login view gives a session only while session_login_version equals session_version, and each session write of an older instance makes them differ.',
  '202612220000_store_drop-secret-refs-kind':
    'The second release of the removal of the secret kind (#883). No code of v0.13.0, the release before, reads or writes secret_refs.kind.',
};

const NAME = String.raw`(?:"[^"]+"|[a-z_][a-z0-9_$]*)`;
const TABLE = String.raw`(${NAME}(?:\.${NAME})?)`;
const CREATE_TABLE = new RegExp(String.raw`^create table (?:if not exists )?${TABLE} ?\(`);
const CREATE_INDEX = new RegExp(
  String.raw`^create (unique )?index (?:concurrently )?(?:(?:if not exists )?${NAME} )?on (?:only )?${TABLE} (?:using [a-z_]+ )?\(`,
);
const ALTER_TABLE = new RegExp(String.raw`^alter table (?:if exists )?(?:only )?${TABLE} (.+)$`);
const ADD_COLUMN = new RegExp(String.raw`^add column (?:if not exists )?${NAME} (.+)$`);
const DROP_NOT_NULL = new RegExp(String.raw`^alter column ${NAME} drop not null$`);
const DATA = /^(?:insert|update|delete) /;
const CONSTRAINT = /\b(?:references|check|unique|primary key|constraint|exclude)\b/;

interface Refusal {
  migration: string;
  statement: string;
}

/** Removes each SQL comment outside a quoted text. */
function withoutComments(text: string): string {
  let out = '';
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (quote === null && text.startsWith('--', i)) {
      const end = text.indexOf('\n', i);
      i = end === -1 ? text.length : end;
      out += ' ';
    } else if (quote === null && text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 1;
      out += ' ';
    } else {
      if (quote === null && (c === "'" || c === '"')) quote = c;
      else if (c === quote) quote = null;
      out += c;
    }
  }
  return out;
}

/** Splits the text at each separator outside a quoted text and outside parentheses. */
function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote !== null) {
      if (c === quote) quote = null;
    } else if (c === "'" || c === '"') quote = c;
    else if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === separator && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.trim()).filter((part) => part !== '');
}

const unquote = (name: string): string => name.replaceAll('"', '');

/** One action of `alter table`: an added column with no constraint, or a dropped `not null`. */
function compatibleAction(action: string): boolean {
  if (DROP_NOT_NULL.test(action)) return true;
  const column = ADD_COLUMN.exec(action)?.[1];
  if (column === undefined || CONSTRAINT.test(column)) return false;
  return !/\bnot null\b/.test(column) || /\bdefault\b/.test(column);
}

/** `created` holds the tables that the earlier statements of the same migration create. */
function compatibleStatement(statement: string, created: Set<string>): boolean {
  const table = CREATE_TABLE.exec(statement);
  if (table !== null) {
    created.add(unquote(table[1] as string));
    return true;
  }
  const index = CREATE_INDEX.exec(statement);
  if (index !== null) return index[1] === undefined || created.has(unquote(index[2] as string));
  const alter = ALTER_TABLE.exec(statement);
  if (alter !== null) return splitTopLevel(alter[2] as string, ',').every(compatibleAction);
  return DATA.test(statement);
}

/** Each statement that the rule refuses, in each migration that the allow-list does not name. */
function refusals(contributions: readonly StoreContribution[], allowed: Readonly<Record<string, string>>): Refusal[] {
  const found: Refusal[] = [];
  for (const migration of contributions.flatMap((c) => c.migrations)) {
    if (Object.hasOwn(allowed, migration.id)) continue;
    if (!('sql' in migration)) {
      found.push({ migration: migration.id, statement: 'a CodeMigration: the test cannot read its code' });
      continue;
    }
    const created = new Set<string>();
    const statements = migration.sql.flatMap((s) => splitTopLevel(withoutComments(s).replace(/\s+/g, ' ').toLowerCase(), ';'));
    for (const statement of statements) {
      if (!compatibleStatement(statement, created)) found.push({ migration: migration.id, statement });
    }
  }
  return found;
}

const NOTE = '202612110000_demo_note';
const demo = (migration: Migration): StoreContribution[] => [{ module: 'demo', migrations: [migration] }];

describe('migration compatibility', () => {
  it('passes each migration of each module, or the allow-list names it', () => {
    const contributions = withStoreContribution(moduleContributions({ databaseUrl: null }));
    expect(contributions.flatMap((c) => c.migrations).length).toBeGreaterThan(30);
    expect(refusals(contributions, ALLOWED)).toEqual([]);
  });

  it.each([
    'alter table runs drop column note',
    'alter table runs alter column note type text',
    'alter table runs alter column note set not null',
    'alter table runs rename column note to notes',
    'alter table runs add constraint note_len check (length(note) < 100)',
    'drop table runs',
    'alter table runs rename to old_runs',
    'create trigger note_trim before insert on runs for each row execute function trim_note()',
    'create unique index runs_note on runs (note)',
    'alter table runs add column note text not null',
    'alter table runs add column note text references accounts(id)',
    'alter table runs add column note text, drop column status',
    'alter table runs add column note text; drop table logs',
    "insert into runs (id) values ('--'); drop table logs",
  ])('refuses "%s" and names the migration, unless the allow-list names it', (statement) => {
    const contributions = demo({ id: NOTE, sql: [statement] });
    const found = refusals(contributions, {});
    expect(found.length).toBeGreaterThan(0);
    expect(found.every((r) => r.migration === NOTE)).toBe(true);
    expect(refusals(contributions, { [NOTE]: 'The test gives a reason.' })).toEqual([]);
  });

  it('refuses each CodeMigration, unless the allow-list names it', () => {
    const contributions = demo({ id: NOTE, version: '1', up: () => Promise.resolve() });
    expect(refusals(contributions, {})).toEqual([{ migration: NOTE, statement: 'a CodeMigration: the test cannot read its code' }]);
    expect(refusals(contributions, { [NOTE]: 'The test gives a reason.' })).toEqual([]);
  });

  it('allows each compatible statement shape, and ignores the SQL comments', () => {
    const migration: Migration = {
      id: NOTE,
      sql: [
        `create table "notes" (id text primary key, body text not null unique, run_id text references runs(id))`,
        'create unique index notes_body on notes (body)',
        'create index runs_by_note on runs using btree (note) where note is not null',
        "alter table runs add column note text, add column kind text not null default 'a'",
        'alter table runs alter column note drop not null',
        "insert into notes (id, body) values ('a', 'b; drop table runs')",
        "update runs set note = 'x' where note is null",
        "delete from notes where id = 'a'",
        '-- drop table runs\ncreate index notes_by_run on notes (run_id) /* rename */',
      ],
    };
    expect(refusals(demo(migration), {})).toEqual([]);
  });
});
