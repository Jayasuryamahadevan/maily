import { randomInt } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sha256 } from '@relay/core';
import { buildApp } from './main.js';
import { LOGIN_LINKS_PER_15_MIN } from './routes/auth.js';

const HOST = process.env.RELAY_TEST_PG ?? '127.0.0.1:5433';
process.env.DATABASE_URL_APP = `postgres://relay_app:relay_app@${HOST}/relay`;
process.env.DATABASE_URL_WORKER = `postgres://relay_worker:relay_worker@${HOST}/relay`;
process.env.RELAY_MASTER_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
process.env.RELAY_SIGNING_KEY = 'integration-signing-key';
process.env.SESSION_COOKIE_SECRET = 'integration-cookie-secret';
process.env.WEB_PUBLIC_URL = 'http://localhost:3000';
process.env.API_PUBLIC_URL = 'http://localhost:4000';
process.env.TRACKING_PUBLIC_URL = 'http://localhost:4000';

let app: Awaited<ReturnType<typeof buildApp>>['app'];
const octet = randomInt(1, 255);
const ip = `198.51.100.${octet}`;
const email = `rate-limit-${Date.now()}-${octet}@example.test`;
const bombed = `mail-bomb-${Date.now()}-${octet}@example.test`;
const bombIps = Array.from({ length: LOGIN_LINKS_PER_15_MIN + 3 }, (_, i) => `192.0.2.${(octet + i) % 250 + 1}`);

beforeAll(async () => { ({ app } = await buildApp()); });
afterAll(async () => {
  await app.close();
  // The API uses the worker/system pool for these public auth records.
  const { Db } = await import('@relay/db');
  const sys = new Db(process.env.DATABASE_URL_WORKER!, 1);
  try {
    await sys.query(`DELETE FROM login_tokens WHERE email = ANY($1)`, [[email, bombed]]);
    await sys.query(`DELETE FROM jobs WHERE kind = 'platform.email' AND payload->>'to' = ANY($1)`, [[email, bombed]]);
    await sys.query(`DELETE FROM api_rate_limit_buckets WHERE subject = ANY($1) OR subject LIKE ANY($2)`, [
      [`http:POST:/v1/auth/login:ip:${ip}`, ...bombIps.map((i) => `http:POST:/v1/auth/login:ip:${i}`)],
      [`login-email:${sha256(email)}:%`, `login-email:${sha256(bombed)}:%`]]);
  } finally { await sys.end(); }
});

describe('distributed HTTP rate limit', () => {
  it('honours the stricter login rule across requests and sends Retry-After', async () => {
    const requests = Array.from({ length: 11 }, () => app.inject({
      method: 'POST', url: '/v1/auth/login', remoteAddress: ip, payload: { email },
    }));
    const responses = await Promise.all(requests);
    expect(responses.filter((r) => r.statusCode === 202)).toHaveLength(10);
    const denied = responses.find((r) => r.statusCode === 429);
    expect(denied?.headers['retry-after']).toMatch(/^\d+$/);
    expect(denied?.json()).toEqual({ error: { code: 'rate_limited', message: 'Too many requests. Please retry later.' } });
  });

  it('throttles magic links per address across IPs while answering every request identically', async () => {
    const responses = [];
    for (const from of bombIps) {
      responses.push(await app.inject({ method: 'POST', url: '/v1/auth/login', remoteAddress: from, payload: { email: bombed } }));
    }
    for (const r of responses) {
      expect(r.statusCode).toBe(202);
      expect(r.json()).toEqual({ sent: true });
    }
    const { Db, one } = await import('@relay/db');
    const sys = new Db(process.env.DATABASE_URL_WORKER!, 1);
    try {
      expect((await one(sys.pool, `SELECT count(*)::int AS n FROM login_tokens WHERE email = $1`, [bombed]))!.n).toBe(LOGIN_LINKS_PER_15_MIN);
      expect((await one(sys.pool, `SELECT count(*)::int AS n FROM jobs WHERE kind = 'platform.email' AND payload->>'to' = $1`, [bombed]))!.n).toBe(LOGIN_LINKS_PER_15_MIN);
    } finally { await sys.end(); }
  });
});
