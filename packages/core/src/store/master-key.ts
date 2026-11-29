import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

import { ZelkovaError } from '../contracts/index.js';

import { NONCE_LENGTH, TAG_LENGTH } from './crypto.js';
import type { MasterKeyProvider } from './types.js';

const WRAP_AAD = Buffer.from('zelkova|data_keys|wrapped_key', 'utf8');

/**
 * The `env` master key provider. It wraps each data key with AES-256-GCM and the
 * master key from `ZELKOVA_MASTER_KEY`. Use it for development, tests and trials only.
 *
 * `keyRef` holds a short SHA-256 fingerprint of the master key, not the key. A data
 * key that a different master key wrapped then gets a clear error at startup.
 */
export function envMasterKeyProvider(masterKey: Buffer): MasterKeyProvider {
  if (masterKey.length !== 32) {
    throw new ZelkovaError('invalid_input', 'The master key must be 32 bytes.', { setting: 'ZELKOVA_MASTER_KEY' });
  }
  const key = Buffer.from(masterKey);
  const fingerprint = createHash('sha256').update(key).digest('hex').slice(0, 16);
  return {
    id: 'env',
    keyRef: `sha256:${fingerprint}`,
    async wrap(dataKey) {
      const nonce = randomBytes(NONCE_LENGTH);
      const cipher = createCipheriv('aes-256-gcm', key, nonce);
      cipher.setAAD(WRAP_AAD);
      const body = Buffer.concat([cipher.update(dataKey), cipher.final()]);
      return Buffer.concat([nonce, body, cipher.getAuthTag()]);
    },
    async unwrap(wrapped) {
      if (wrapped.length < NONCE_LENGTH + TAG_LENGTH) {
        throw new ZelkovaError('internal', 'A wrapped data key is too short.');
      }
      const nonce = wrapped.subarray(0, NONCE_LENGTH);
      const tag = wrapped.subarray(wrapped.length - TAG_LENGTH);
      const body = wrapped.subarray(NONCE_LENGTH, wrapped.length - TAG_LENGTH);
      const decipher = createDecipheriv('aes-256-gcm', key, nonce);
      decipher.setAAD(WRAP_AAD);
      decipher.setAuthTag(tag);
      try {
        return Buffer.concat([decipher.update(body), decipher.final()]);
      } catch (error) {
        throw new ZelkovaError('internal', 'The master key cannot unwrap a data key.', undefined, { cause: error });
      }
    },
  };
}
