import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

import { ZelkovaError, writeLine } from '../contracts/index.js';
import type { OutputLine } from '../contracts/index.js';

import type { Crypto, EncContext } from './types.js';

/** The format version in byte 0 of each blob. */
export const BLOB_VERSION = 0x01;
export const NONCE_LENGTH = 12;
export const TAG_LENGTH = 16;
const KEY_LENGTH = 32;

/** The parts of an encrypted blob. */
export interface BlobParts {
  keyId: string;
  nonce: Buffer;
  ciphertext: Buffer;
  tag: Buffer;
}

/**
 * Writes the blob layout of SPECS.md: the version, the length of the key ID, the
 * key ID in ASCII, the nonce, the ciphertext and the GCM tag.
 */
export function encodeBlob(parts: BlobParts): Buffer {
  const keyId = Buffer.from(parts.keyId, 'ascii');
  if (keyId.length === 0 || keyId.length > 255 || !/^[\x20-\x7e]+$/.test(parts.keyId)) {
    throw new ZelkovaError('internal', 'A data key ID must be 1 to 255 printable ASCII characters.');
  }
  if (parts.nonce.length !== NONCE_LENGTH || parts.tag.length !== TAG_LENGTH) {
    throw new ZelkovaError('internal', 'A blob needs a nonce of 12 bytes and a tag of 16 bytes.');
  }
  return Buffer.concat([Buffer.from([BLOB_VERSION, keyId.length]), keyId, parts.nonce, parts.ciphertext, parts.tag]);
}

/**
 * Reads the parts of a blob. Returns null if the bytes do not have the blob layout.
 * The function does not check the tag. Decryption checks it.
 */
export function decodeBlob(blob: Uint8Array): BlobParts | null {
  const bytes = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
  if (bytes.length < 2 || bytes[0] !== BLOB_VERSION) return null;
  const n = bytes[1] as number;
  if (n === 0 || bytes.length < 2 + n + NONCE_LENGTH + TAG_LENGTH) return null;
  return {
    keyId: bytes.subarray(2, 2 + n).toString('ascii'),
    nonce: bytes.subarray(2 + n, 2 + n + NONCE_LENGTH),
    ciphertext: bytes.subarray(2 + n + NONCE_LENGTH, bytes.length - TAG_LENGTH),
    tag: bytes.subarray(bytes.length - TAG_LENGTH),
  };
}

/**
 * The additional authenticated data: `table|column|rowId` in UTF-8. The table and
 * the column cannot hold `|`, so two different contexts never give the same bytes.
 */
export function additionalData(ctx: EncContext): Buffer {
  if (ctx.table === '' || ctx.column === '' || ctx.table.includes('|') || ctx.column.includes('|')) {
    throw new ZelkovaError('internal', 'An EncContext needs a table and a column without "|".');
  }
  return Buffer.from(`${ctx.table}|${ctx.column}|${ctx.rowId}`, 'utf8');
}

/** The unwrapped data keys in memory. The store never writes them to disk or to a log. */
export interface DataKeyring {
  /** The ID and the key of the data key for a new write. It can start a check of the active key in the background. */
  activeKey(): { id: string; key: Buffer };
  /**
   * The data key with the ID. A key that is not in memory comes from the database.
   * Returns null if no data key has the ID, and `'lost'` if `zelkova keys reset` marked
   * the data key lost.
   * @throws {ZelkovaError} `source_unavailable` if the key service cannot unwrap the key.
   */
  key(id: string): Promise<Buffer | null | 'lost'>;
  /** Stops the checks. A check that runs ends without a warning. */
  close(): void;
}

/** Makes the `Crypto` of the store. */
export function createCrypto(keyring: DataKeyring, out: OutputLine): Crypto {
  // The values that this instance warned about. A list view reads a lost value at each refresh,
  // so the store warns once for each value (#683).
  const warned = new Set<string>();
  return {
    async encrypt(value, ctx) {
      const aad = additionalData(ctx);
      let json: string | undefined;
      try {
        json = JSON.stringify(value);
      } catch (error) {
        throw new ZelkovaError('internal', 'The value cannot be serialized to JSON.', undefined, { cause: error });
      }
      if (json === undefined) {
        throw new ZelkovaError('internal', 'The value cannot be serialized to JSON.');
      }
      const { id, key } = keyring.activeKey();
      if (key.length !== KEY_LENGTH) {
        throw new ZelkovaError('internal', 'The active data key is not 32 bytes.');
      }
      const nonce = randomBytes(NONCE_LENGTH);
      const cipher = createCipheriv('aes-256-gcm', key, nonce);
      cipher.setAAD(aad);
      const ciphertext = Buffer.concat([cipher.update(json, 'utf8'), cipher.final()]);
      return encodeBlob({ keyId: id, nonce, ciphertext, tag: cipher.getAuthTag() });
    },

    async decrypt<T = unknown>(blob: Buffer, ctx: EncContext): Promise<T> {
      const aad = additionalData(ctx);
      const parts = decodeBlob(blob);
      const key = parts === null ? null : await keyring.key(parts.keyId);
      if (key === 'lost') throw lostValue(out, ctx, (parts as BlobParts).keyId, warned);
      if (parts === null || key === null) {
        throw decryptFailure(out, ctx, parts === null ? 'bad layout' : 'unknown data key');
      }
      let json: string;
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, parts.nonce);
        decipher.setAAD(aad);
        decipher.setAuthTag(parts.tag);
        json = Buffer.concat([decipher.update(parts.ciphertext), decipher.final()]).toString('utf8');
      } catch {
        throw decryptFailure(out, ctx, 'authentication failed');
      }
      return JSON.parse(json) as T;
    },
  };
}

/** The mark of a value that a lost data key encrypted. `unlessLost` gives it. */
export const LOST: unique symbol = Symbol('lost');

/**
 * Waits for the read of an encrypted value. Gives `LOST` if a lost data key encrypted
 * the value, so that a view can name the field in `lost` (SPECS.md, section System
 * store, part "A lost master key"). Each other error goes to the caller.
 */
export async function unlessLost<T>(read: Promise<T>): Promise<T | typeof LOST> {
  try {
    return await read;
  } catch (error) {
    if (error instanceof ZelkovaError && error.code === 'non_retryable' && error.details?.['reason'] === 'data_key_lost') return LOST;
    throw error;
  }
}

/**
 * The error of a value whose data key `zelkova keys reset` marked lost. Nobody can read
 * the value again, so the code is `non_retryable`, and a step does not retry it.
 */
function lostValue(out: OutputLine, ctx: EncContext, dataKey: string, warned: Set<string>): ZelkovaError {
  const value = `${ctx.table}|${ctx.column}|${ctx.rowId}`;
  if (!warned.has(value)) {
    warned.add(value);
    writeLine(out, 'store', 'warn', 'A value is lost, because its data key is lost.', {
      table: ctx.table,
      column: ctx.column,
      rowId: ctx.rowId,
      dataKey,
    });
  }
  return new ZelkovaError(
    'non_retryable',
    `The value in ${ctx.table}.${ctx.column} for row ${ctx.rowId} is lost. Its data key ${dataKey} was lost with its master key, ` +
      'and zelkova keys reset marked the data key lost.',
    { table: ctx.table, column: ctx.column, rowId: ctx.rowId, dataKey, reason: 'data_key_lost' },
  );
}

/** Writes the error line that names the table, the column and the row, never the content. */
function decryptFailure(out: OutputLine, ctx: EncContext, reason: string): ZelkovaError {
  writeLine(out, 'store', 'error', 'A blob failed to decrypt.', {
    table: ctx.table,
    column: ctx.column,
    rowId: ctx.rowId,
    reason,
  });
  return new ZelkovaError('internal', `A blob in ${ctx.table}.${ctx.column} for row ${ctx.rowId} failed to decrypt.`, {
    table: ctx.table,
    column: ctx.column,
    rowId: ctx.rowId,
  });
}
