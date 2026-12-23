import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from 'node:crypto';
import type { KeyObject } from 'node:crypto';

import type { StorageState } from './browser.js';

// The encrypted session file of `zelkova-browser login --session-file` (#887). The
// command encrypts the session to a one-time public key of the instance, and the
// instance decrypts it at the upload. docs/decisions/0012-session-file.md states the
// design: X25519, HKDF-SHA256 and AES-256-GCM of `node:crypto`.

/** The `format` field of a session file. */
export const SESSION_FILE_FORMAT = 'zelkova-session-file';
/** The label of the key derivation and the start of the associated data. */
const LABEL = 'zelkova-session-file/1';

/** The JSON of a session file. Each binary field is base64url. */
export interface SessionFile {
  format: typeof SESSION_FILE_FORMAT;
  version: 1;
  connection: string;
  /** The public key of the instance, SPKI DER. */
  publicKey: string;
  /** The public key of the command for this file, SPKI DER. */
  ephemeralKey: string;
  iv: string;
  ciphertext: string;
  tag: string;
}

/** A new X25519 key pair of the instance: the public key as SPKI DER, the private key as PKCS #8 DER, each as base64url. */
export function createSessionFileKeys(): { publicKey: string; privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url'),
  };
}

/** The X25519 public key of a base64url SPKI DER text. @throws {Error} for another key or text. */
export function sessionFilePublicKey(text: string): KeyObject {
  const key = createPublicKey({ key: Buffer.from(text, 'base64url'), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'x25519') throw new Error('The key is not an X25519 public key.');
  return key;
}

/** The start of a session ticket (#913). */
export const SESSION_TICKET_PREFIX = 'zks1_';

/**
 * The values of the command `zelkova-browser login --ticket` (#913). The console gives them
 * in one ticket. No value is a secret: the public key only encrypts the session file.
 */
export interface SessionTicket {
  connection: string;
  /** The public URL of the instance. */
  url: string;
  /** The one-time public key of the instance, SPKI DER as base64url. */
  publicKey: string;
  loginUrl: string;
  origins: string[];
  /** The expiry of the key, as an ISO 8601 time. */
  expiresAt: string;
}

/** The first 4 bytes of the SHA-256 of the body. A cut or changed copy of the ticket then fails. */
function ticketChecksum(body: string): string {
  return createHash('sha256').update(body).digest().subarray(0, 4).toString('base64url');
}

/** The text of a ticket: the prefix, the base64url JSON of the values, a dot and the checksum. Each character is safe in a shell. */
export function encodeSessionTicket(ticket: SessionTicket): string {
  const values = [ticket.connection, ticket.url, ticket.publicKey, ticket.loginUrl, ticket.origins, ticket.expiresAt];
  const body = Buffer.from(JSON.stringify(values), 'utf8').toString('base64url');
  return `${SESSION_TICKET_PREFIX}${body}.${ticketChecksum(body)}`;
}

/** The message for a public key that is not valid. It states the expected form. */
export const SESSION_TICKET_KEY_ERROR = 'The public key in the ticket is not valid. The key must be 59 base64url characters of an X25519 SPKI key.';

/**
 * The values of a ticket. The message of each error is for the person, and it holds no
 * part of the ticket.
 * @throws {Error} for a text that is not a ticket, a cut or changed copy, a bad public key or an expired ticket.
 */
export function readSessionTicket(text: string, now: Date = new Date()): SessionTicket {
  const again = 'Copy the command from the console again.';
  if (!text.startsWith(SESSION_TICKET_PREFIX)) throw new Error(`The ticket must start with ${SESSION_TICKET_PREFIX}. ${again}`);
  const parts = text.slice(SESSION_TICKET_PREFIX.length).split('.');
  if (parts.length !== 2 || ticketChecksum(parts[0]!) !== parts[1]) throw new Error(`The ticket is not complete, or it changed. ${again}`);
  let values: unknown;
  try {
    values = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8'));
  } catch {
    values = null;
  }
  const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string');
  const valid = Array.isArray(values) && values.length === 6 && strings([...values.slice(0, 4), values[5]]) && strings(values[4]) && !Number.isNaN(Date.parse(values[5] as string));
  if (!valid) {
    throw new Error(`The ticket does not hold the values of a session file. ${again}`);
  }
  const [connection, url, publicKey, loginUrl, origins, expiresAt] = values as [string, string, string, string, string[], string];
  try {
    sessionFilePublicKey(publicKey);
  } catch {
    throw new Error(SESSION_TICKET_KEY_ERROR);
  }
  if (Date.parse(expiresAt) <= now.getTime()) {
    throw new Error(`The ticket expired at ${new Date(expiresAt).toISOString()}. For a new command, click "Log in on your computer" in the console again.`);
  }
  return { connection, url, publicKey, loginUrl, origins, expiresAt };
}

function rawOf(key: KeyObject): Buffer {
  // The last 32 bytes of an X25519 SPKI DER are the raw key (RFC 8410).
  return key.export({ type: 'spki', format: 'der' }).subarray(-32);
}

function keyOf(privateKey: KeyObject, publicKey: KeyObject, ephemeral: KeyObject, recipient: KeyObject): Buffer {
  const shared = diffieHellman({ privateKey, publicKey });
  if (shared.every((byte) => byte === 0)) throw new Error('The key agreement gave a shared secret of zero bytes.');
  return Buffer.from(hkdfSync('sha256', shared, Buffer.concat([rawOf(ephemeral), rawOf(recipient)]), LABEL, 32));
}

function aadOf(connection: string): Buffer {
  return Buffer.concat([Buffer.from(LABEL, 'utf8'), Buffer.from([0]), Buffer.from(connection, 'utf8')]);
}

/** Encrypts the state to the public key of the instance, for one connection. */
export function sealSessionFile(state: StorageState, publicKey: string, connection: string): SessionFile {
  const recipient = sessionFilePublicKey(publicKey);
  const ephemeral = generateKeyPairSync('x25519');
  const key = keyOf(ephemeral.privateKey, recipient, ephemeral.publicKey, recipient);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aadOf(connection));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(state), 'utf8'), cipher.final()]);
  return {
    format: SESSION_FILE_FORMAT,
    version: 1,
    connection,
    publicKey: recipient.export({ type: 'spki', format: 'der' }).toString('base64url'),
    ephemeralKey: ephemeral.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    iv: iv.toString('base64url'),
    ciphertext: ciphertext.toString('base64url'),
    tag: cipher.getAuthTag().toString('base64url'),
  };
}

/**
 * Decrypts a session file with the private key of the instance, for one connection.
 * The error never holds a part of the file.
 * @throws {Error} for a file of a different key or connection, or a changed file.
 */
export function openSessionFile(file: SessionFile, privateKey: string, connection: string): unknown {
  try {
    const own = createPrivateKey({ key: Buffer.from(privateKey, 'base64url'), format: 'der', type: 'pkcs8' });
    const recipient = createPublicKey(own);
    const ephemeral = sessionFilePublicKey(file.ephemeralKey);
    const key = keyOf(own, ephemeral, ephemeral, recipient);
    const tag = Buffer.from(file.tag, 'base64url');
    if (tag.length !== 16) throw new Error();
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(file.iv, 'base64url'), { authTagLength: 16 });
    decipher.setAAD(aadOf(connection));
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(Buffer.from(file.ciphertext, 'base64url')), decipher.final()]);
    return JSON.parse(plain.toString('utf8')) as unknown;
  } catch {
    throw new Error('The session file does not decrypt with the key of this connection.');
  }
}
