import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { emailHash, LocalKeyProvider, randomToken, seal, sha256, unseal } from './crypto.js';

const key = () => randomBytes(32).toString('base64');

describe('seal / unseal', () => {
  it('roundtrips, including unicode and empty strings', async () => {
    const kp = new LocalKeyProvider(key());
    for (const s of ['-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----', 'ünïcødé 🔑', '']) {
      const sealed = await seal(kp, s);
      expect(sealed.startsWith('v1:')).toBe(true);
      expect(sealed).not.toContain(s || '\u0000');
      expect(await unseal(kp, sealed)).toBe(s);
    }
  });

  it('uses a fresh data key and IV every time', async () => {
    const kp = new LocalKeyProvider(key());
    const a = await seal(kp, 'same'), b = await seal(kp, 'same');
    expect(a).not.toBe(b);
    expect(a.split(':')[1]).not.toBe(b.split(':')[1]);
  });

  it('fails with the wrong master key', async () => {
    const sealed = await seal(new LocalKeyProvider(key()), 'secret');
    await expect(unseal(new LocalKeyProvider(key()), sealed)).rejects.toThrow();
  });

  it('fails when the ciphertext or wrapped key is tampered with', async () => {
    const kp = new LocalKeyProvider(key());
    const [v, w, ct] = (await seal(kp, 'secret value')).split(':') as [string, string, string];
    const flip = (b64: string) => {
      const b = Buffer.from(b64, 'base64');
      b[b.length - 1]! ^= 1;
      return b.toString('base64');
    };
    await expect(unseal(kp, `${v}:${w}:${flip(ct)}`)).rejects.toThrow();
    await expect(unseal(kp, `${v}:${flip(w)}:${ct}`)).rejects.toThrow();
  });

  it('rejects unknown formats', async () => {
    const kp = new LocalKeyProvider(key());
    await expect(unseal(kp, 'v2:a:b')).rejects.toThrow(/Unrecognized/);
    await expect(unseal(kp, 'garbage')).rejects.toThrow(/Unrecognized/);
  });

  it('requires a 32-byte master key', () => {
    expect(() => new LocalKeyProvider(randomBytes(16).toString('base64'))).toThrow(/32 bytes/);
    expect(() => new LocalKeyProvider('')).toThrow(/32 bytes/);
  });
});

describe('hash helpers', () => {
  it('sha256 and emailHash normalize', () => {
    expect(sha256('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(emailHash('  Jane@Example.COM ')).toBe(emailHash('jane@example.com'));
  });
  it('randomToken is url-safe with the requested entropy', () => {
    expect(randomToken()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomToken(16)).toHaveLength(22);
    expect(randomToken()).not.toBe(randomToken());
  });
});
