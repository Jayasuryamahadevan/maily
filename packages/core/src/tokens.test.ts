import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { signToken, verifyToken } from './tokens.js';

const KEY = 'test-key-0123456789';
const payload = { b: 'brand-1', p: 'profile-1', m: 'msg-1' };

afterEach(() => vi.useRealTimers());

describe('signToken / verifyToken', () => {
  it('roundtrips and is URL-safe', () => {
    const t = signToken(payload, KEY, 'unsub');
    expect(t).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{22}$/);
    expect(verifyToken(t, KEY, 'unsub')).toEqual(payload);
  });

  it('is deterministic for the same input', () => {
    expect(signToken(payload, KEY, 'unsub')).toBe(signToken(payload, KEY, 'unsub'));
  });

  it('rejects a tampered payload', () => {
    const t = signToken(payload, KEY, 'unsub');
    const [, mac] = t.split('.');
    const forged = Buffer.from(JSON.stringify({ ...payload, p: 'profile-2' })).toString('base64url');
    expect(verifyToken(`${forged}.${mac}`, KEY, 'unsub')).toBeNull();
  });

  it('rejects a tampered or truncated MAC', () => {
    const t = signToken(payload, KEY, 'unsub');
    const last = t.at(-1)!;
    const flipped = t.slice(0, -2) + (t.at(-2) === 'A' ? 'B' : 'A') + last;
    expect(verifyToken(flipped, KEY, 'unsub')).toBeNull();
    expect(verifyToken(t.slice(0, -1), KEY, 'unsub')).toBeNull();
    expect(verifyToken(t + 'A', KEY, 'unsub')).toBeNull();
  });

  it('accepts exactly one encoding of the MAC (no malleability)', () => {
    const t = signToken(payload, KEY, 'unsub');
    const [body, mac] = t.split('.') as [string, string];
    // The last base64url char of a 16-byte MAC carries 4 unused bits; other chars decode to the same bytes.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const alternatives = [...alphabet].filter((c) => c !== mac.at(-1)).map((c) => `${body}.${mac.slice(0, -1)}${c}`);
    for (const alt of alternatives) expect(verifyToken(alt, KEY, 'unsub')).toBeNull();
    expect(verifyToken(`${body}.${mac}!`, KEY, 'unsub')).toBeNull();
    expect(verifyToken(`${t}.extra`, KEY, 'unsub')).toBeNull();
  });

  it('rejects the wrong key and the wrong purpose', () => {
    const t = signToken(payload, KEY, 'unsub');
    expect(verifyToken(t, 'other-key', 'unsub')).toBeNull();
    expect(verifyToken(t, KEY, 'click')).toBeNull();
    expect(verifyToken(signToken(payload, KEY, 'click'), KEY, 'unsub')).toBeNull();
  });

  it('rejects malformed tokens', () => {
    for (const t of ['', '.', 'abc', 'abc.', '.abc', 'not.base64!!', '%%%.%%%']) expect(verifyToken(t, KEY, 'unsub')).toBeNull();
  });

  it('rejects a validly signed body that is not JSON', () => {
    // Build a token whose body is signed correctly but does not parse.
    const body = Buffer.from('{not json').toString('base64url');
    const mac = createHmac('sha256', KEY).update(`unsub.${body}`).digest().subarray(0, 16).toString('base64url');
    expect(verifyToken(`${body}.${mac}`, KEY, 'unsub')).toBeNull();
  });

  it('honours exp (seconds since epoch)', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-25T12:00:00Z'));
    const now = Date.now() / 1000;
    const t = signToken({ ...payload, exp: now + 60 }, KEY, 'login');
    expect(verifyToken(t, KEY, 'login')).toMatchObject({ exp: now + 60 });
    vi.setSystemTime(new Date('2026-09-25T12:01:00Z'));
    expect(verifyToken(t, KEY, 'login')).not.toBeNull(); // exactly at exp is still valid
    vi.setSystemTime(new Date('2026-09-25T12:01:01Z'));
    expect(verifyToken(t, KEY, 'login')).toBeNull();
    expect(verifyToken(signToken({ exp: now - 1 }, KEY, 'login'), KEY, 'login')).toBeNull();
  });
});
