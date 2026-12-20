import { sql } from 'kysely';

import { ZelkovaError } from '../contracts/index.js';
import type { AccountId } from '../contracts/index.js';
import type { RunningModules } from '../index.js';
import { filterStorageState } from '@zelkovajs/adapter-kit/contracts';
import type { StorageState } from '@zelkovajs/adapter-kit/contracts';

/** Milestone 7 (#418): the sessions of the browser connections, for a test. */
export interface TestBrowserConnections {
  /**
   * Sets the owner and the session with no check on the worker. The status becomes
   * `active`. The owner must be an active person. Without `owner`, the owner does not
   * change. A new owner also becomes the account of the scheduled session check. The
   * seed answers no re-login wait.
   */
  seed(name: string, options: { owner?: AccountId; state: StorageState }): Promise<void>;
  /** Replaces the session with an empty state, so the next session check fails. The status does not change. */
  expireSession(name: string): Promise<void>;
  /**
   * Saves the state, or the last seeded state, with no check on the worker, as a login of
   * the owner does. The status
   * becomes `active`, and each open re-login wait of the connection gets its answer.
   * `as` names the person of the login. The default is the owner.
   */
  completeLogin(name: string, options?: { state?: StorageState; as?: AccountId }): Promise<void>;
}

/** The empty state of `expireSession`. A session check on it fails. */
const EMPTY_STATE: StorageState = { cookies: [], origins: [] };

/** The sessions of the browser connections of a started test instance. */
export function testBrowserConnections(modules: RunningModules): TestBrowserConnections {
  const { store, browser } = modules;
  const seeded = new Map<string, StorageState>();

  const rowOf = async (name: string): Promise<{ origins: string[]; owner_id: string | null }> => {
    const row = await store.db.selectFrom('browser_connections').select(['origins', 'owner_id']).where('name', '=', name).executeTakeFirst();
    if (row === undefined) throw new ZelkovaError('not_found', 'The browser connection does not exist.', { connection: name });
    return row;
  };

  /**
   * Writes the state with no check, and adds 1 to the version, as each write of a session
   * does. A new owner also changes the check record in the same transaction.
   */
  const writeState = async (name: string, state: StorageState, changes: { status?: 'active'; owner?: AccountId }): Promise<void> => {
    const row = await rowOf(name);
    const now = new Date();
    const session = await store.crypto.encrypt(filterStorageState(state, row.origins), {
      table: 'browser_connections',
      column: 'session_enc',
      rowId: name,
    });
    await store.transaction(async (tx) => {
      await tx
        .updateTable('browser_connections')
        .set({
          session_enc: session,
          session_version: sql<number>`session_version + 1` as unknown as number,
          session_updated_at: now,
          session_updated_by: changes.owner ?? null,
          session_login_by: changes.owner ?? null,
          session_login_version: changes.owner !== undefined ? (sql<number>`session_version + 1` as unknown as number) : null,
          updated_at: now,
          ...(changes.status !== undefined ? { status: changes.status, expired_at: null } : {}),
          ...(changes.owner !== undefined ? { owner_id: changes.owner } : {}),
        })
        .where('name', '=', name)
        .execute();
      if (changes.owner !== undefined) await browser.syncCheck(name, tx);
    });
  };

  return {
    async seed(name, { owner, state }) {
      if (owner !== undefined) {
        const account = await store.db.selectFrom('accounts').select(['kind', 'status']).where('id', '=', owner).executeTakeFirst();
        if (account?.kind !== 'person' || account.status !== 'active') {
          throw new ZelkovaError('invalid_input', 'The owner of a browser connection must be an active person.', { field: 'owner' });
        }
      }
      await writeState(name, state, { status: 'active', ...(owner !== undefined ? { owner } : {}) });
      seeded.set(name, state);
    },

    async expireSession(name) {
      await writeState(name, EMPTY_STATE, {});
    },

    async completeLogin(name, options = {}) {
      const row = await rowOf(name);
      const actor = options.as ?? (row.owner_id as AccountId | null);
      if (actor === null) {
        throw new ZelkovaError('invalid_input', `The browser connection "${name}" has no owner. Give the person of the login in "as".`, { field: 'as' });
      }
      const state = options.state ?? seeded.get(name);
      if (state === undefined) {
        throw new ZelkovaError('invalid_input', `The browser connection "${name}" has no seeded session. Give the session in "state".`, { field: 'state' });
      }
      await browser.saveSession(name, state, actor);
    },
  };
}
