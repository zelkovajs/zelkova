import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { SESSION_TICKET_KEY_ERROR, createSessionFileKeys, encodeSessionTicket, readSessionTicket } from '@zelkovajs/adapter-kit/contracts';
import type { SessionTicket } from '@zelkovajs/adapter-kit/contracts';

// The ticket of `zelkova-browser login --ticket` (#913).

const NOW = new Date('2026-12-23T10:00:00.000Z');
const values = (changes: Partial<SessionTicket> = {}): SessionTicket => ({
  connection: 'portal',
  url: 'https://zelkova.example.test',
  publicKey: createSessionFileKeys().publicKey,
  loginUrl: 'https://portal.example.test/login',
  origins: ['https://portal.example.test', 'https://sso.example.test'],
  expiresAt: '2026-12-23T10:30:00.000Z',
  ...changes,
});
const again = 'Copy the command from the console again.';

describe('the session ticket', () => {
  it('gives back each value, and holds only characters that are safe in a shell', () => {
    const ticket = values();
    const text = encodeSessionTicket(ticket);
    expect(text).toMatch(/^zks1_[\w-]+\.[\w-]+$/);
    expect(readSessionTicket(text, NOW)).toEqual(ticket);
  });

  it('refuses a text with a wrong prefix', () => {
    const text = encodeSessionTicket(values());
    for (const wrong of [text.replace('zks1_', 'zks2_'), text.slice(5), '', 'MCowBQYDK2VuAyEA']) {
      expect(() => readSessionTicket(wrong, NOW)).toThrow(`The ticket must start with zks1_. ${again}`);
    }
  });

  it('refuses a cut copy and a changed copy by the checksum', () => {
    const text = encodeSessionTicket(values());
    const [body, checksum] = text.split('.') as [string, string];
    const changed = `${body.slice(0, 20)}${body[20] === 'A' ? 'B' : 'A'}${body.slice(21)}.${checksum}`;
    for (const wrong of [text.slice(0, -1), text.slice(0, 40), body, `${body}.`, `${text}.x`, changed, `${body.slice(0, -4)}.${checksum}`]) {
      expect(() => readSessionTicket(wrong, NOW)).toThrow(`The ticket is not complete, or it changed. ${again}`);
    }
  });

  it('refuses a valid checksum over a body that is not the values of a ticket', () => {
    // The checksum is not a signature, so the test can compute it for each body.
    const forged = (json: string): string => {
      const body = Buffer.from(json).toString('base64url');
      return `zks1_${body}.${createHash('sha256').update(body).digest().subarray(0, 4).toString('base64url')}`;
    };
    for (const json of ['{}', '[1,2,3,4,5,6]', '["portal","u","k","l","o","2026-12-23T10:30:00Z"]', '["portal","u","k","l",[],"not a time"]', 'not json']) {
      expect(() => readSessionTicket(forged(json), NOW)).toThrow(`The ticket does not hold the values of a session file. ${again}`);
    }
  });

  it('refuses a bad public key with the expected form of the key', () => {
    expect(SESSION_TICKET_KEY_ERROR).toContain('59 base64url characters of an X25519 SPKI key');
    expect(createSessionFileKeys().publicKey).toMatch(/^[\w-]{59}$/);
    for (const publicKey of ['not-a-key', createSessionFileKeys().publicKey.slice(0, -2), '']) {
      expect(() => readSessionTicket(encodeSessionTicket(values({ publicKey })), NOW)).toThrow(SESSION_TICKET_KEY_ERROR);
    }
  });

  it('refuses an expired ticket', () => {
    const text = encodeSessionTicket(values());
    expect(() => readSessionTicket(text, new Date('2026-12-23T10:30:00.000Z'))).toThrow(
      'The ticket expired at 2026-12-23T10:30:00.000Z. For a new command, click "Log in on your computer" in the console again.',
    );
    expect(readSessionTicket(text, new Date('2026-12-23T10:29:59.999Z')).connection).toBe('portal');
  });
});
