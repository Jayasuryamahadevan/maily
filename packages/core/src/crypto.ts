/**
 * Envelope encryption for secrets at rest (DKIM private keys, OAuth tokens).
 * Each value gets its own random data key (DEK); the DEK is wrapped by a KeyProvider.
 * Local dev wraps with RELAY_MASTER_KEY; production wraps with AWS KMS (same interface).
 */
import { createCipheriv, createDecipheriv, randomBytes, createHash } from 'node:crypto';

export interface KeyProvider {
  wrap(dek: Buffer): Promise<string>;
  unwrap(wrapped: string): Promise<Buffer>;
}

function aesEncrypt(key: Buffer, plain: Buffer) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}
function aesDecrypt(key: Buffer, blob: string) {
  const b = Buffer.from(blob, 'base64');
  const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]);
}

export class LocalKeyProvider implements KeyProvider {
  private key: Buffer;
  constructor(masterKeyBase64: string) {
    const k = Buffer.from(masterKeyBase64, 'base64');
    if (k.length !== 32) throw new Error('RELAY_MASTER_KEY must be 32 bytes, base64-encoded');
    this.key = k;
  }
  async wrap(dek: Buffer) { return aesEncrypt(this.key, dek); }
  async unwrap(w: string) { return aesDecrypt(this.key, w); }
}

/** Serialized as "v1:<wrappedDek>:<ciphertext>". */
export async function seal(kp: KeyProvider, plaintext: string): Promise<string> {
  const dek = randomBytes(32);
  return `v1:${await kp.wrap(dek)}:${aesEncrypt(dek, Buffer.from(plaintext, 'utf8'))}`;
}

export async function unseal(kp: KeyProvider, sealed: string): Promise<string> {
  const [v, wrapped, ct] = sealed.split(':');
  if (v !== 'v1' || !wrapped || !ct) throw new Error('Unrecognized sealed secret format');
  return aesDecrypt(await kp.unwrap(wrapped), ct).toString('utf8');
}

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
/** Stable hash of a normalized email, used for platform-wide invalid-address list without storing PII. */
export const emailHash = (email: string) => sha256(email.trim().toLowerCase());
export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');
