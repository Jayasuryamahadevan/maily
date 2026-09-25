/**
 * Signed, compact, URL-safe tokens for unsubscribe, click, open and form links.
 * Format: base64url(JSON payload) + "." + base64url(HMAC-SHA256)[0..22].
 * RFC 8058 one-click POSTs carry no cookies, so the token itself is the authorization.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export function signToken(payload: Record<string, unknown>, key: string, purpose: string): string {
  const body = b64u(JSON.stringify(payload));
  const mac = createHmac('sha256', key).update(`${purpose}.${body}`).digest().subarray(0, 16);
  return `${body}.${b64u(mac)}`;
}

export function verifyToken<T = Record<string, unknown>>(token: string, key: string, purpose: string): T | null {
  const parts = token.split('.');
  const [body, mac] = parts;
  if (parts.length !== 2 || !body || !mac) return null;
  // Compare the canonical encoding, not decoded bytes: base64url decoding is lenient (ignores stray
  // characters and unused trailing bits), which would let many strings verify as the same token.
  const expected = Buffer.from(b64u(createHmac('sha256', key).update(`${purpose}.${body}`).digest().subarray(0, 16)));
  const given = Buffer.from(mac);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as T & { exp?: number };
    if (p.exp !== undefined && Date.now() / 1000 > p.exp) return null;
    return p;
  } catch {
    return null;
  }
}

export interface UnsubscribePayload { b: string; p: string; m: string }
export interface ClickPayload { b: string; m: string; p: string; u: string; i: number; h?: 1 }
export interface OpenPayload { b: string; m: string; p: string }
