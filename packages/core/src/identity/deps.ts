import type { Clock, IdGenerator } from '../contracts/index.js';
import type { Logger } from '../logger/index.js';
import type { SystemStore } from '../store/index.js';

import type { IdentitySettings } from './settings.js';

/** What each part of identity needs. `createIdentity` builds it once. */
export interface IdentityDeps {
  store: Pick<SystemStore, 'db' | 'transaction'>;
  logger: Pick<Logger, 'writeInTx'>;
  clock: Clock;
  ids: IdGenerator;
  settings: IdentitySettings;
}
