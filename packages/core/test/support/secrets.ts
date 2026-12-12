import type { FakeSecretStore } from '@zelkovajs/adapter-kit/testing';

import type { AccountId } from '../../src/contracts/index.js';
import type { SecretKind, SecretStore } from '../../src/store/index.js';

/**
 * Puts the value in the fake secret store under the reference `vault/<name>`, and
 * stores that reference in the system store, as an administrator does.
 */
export async function putSecret(
  target: { store: { secrets: Pick<SecretStore, 'put'> }; secretStore: FakeSecretStore },
  name: string,
  kind: SecretKind,
  value: string,
  actor: AccountId,
): Promise<void> {
  target.secretStore.set(`vault/${name}`, value);
  await target.store.secrets.put(name, kind, { ref: `vault/${name}` }, actor);
}
