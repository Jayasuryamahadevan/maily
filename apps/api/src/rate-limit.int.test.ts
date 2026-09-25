import { randomInt } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './main.js';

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

beforeAll(async () => { ({ app } = await buildApp()); });
afterAll(async () => {
  await app.close();
  // The API uses the worker/system pool for these public auth records.
  const { Db } = await import('@relay/db');
  const sys = new Db(process.env.DATABASE_URL_WORKER!, 1);
  try {
    await sys.query(`DELETE FROM login_tokens WHERE email = $1`, [email]);
    await sys.query(`DELETE FROM jobs WHERE kind = 'platform.email' AND payload->>'to' = $1`, [email]);
    await sys.query(`DELETE FROM api_rate_limit_buckets WHERE subject = $1`, [`http:POST:/v1/auth/login:ip:${ip}`]);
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
});
