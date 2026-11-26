import type { Clock, IdGenerator } from '@zelkovajs/contracts';
import type { Logger } from '@zelkovajs/logger';
import type { SystemStore } from '@zelkovajs/store';

import type { IdentitySettings } from './settings.js';

/** What each part of identity needs. `createIdentity` builds it once. */
export interface IdentityDeps {
  store: Pick<SystemStore, 'db' | 'transaction'>;
  logger: Pick<Logger, 'writeInTx'>;
  clock: Clock;
  ids: IdGenerator;
  settings: IdentitySettings;
}
