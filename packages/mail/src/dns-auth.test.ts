import { describe, expect, it } from 'vitest';
import { checkDomainAuth, countSpfLookups, dnsRecordsFor, type DnsResolver } from './dns-auth.js';

const KEY = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAabc123';
const KEY_DNS = `v=DKIM1; k=rsa; p=${KEY}`;

function fake(txt: Record<string, string[][] | Error>, mx: Record<string, { exchange: string; priority: number }[]> = {}): DnsResolver {
  const notFound = () => Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
  return {
    resolveTxt: async (n) => { const v = txt[n]; if (v instanceof Error) throw v; if (!v) throw notFound(); return v; },
    resolveMx: async (n) => { const v = mx[n]; if (!v) throw Object.assign(new Error('ENODATA'), { code: 'ENODATA' }); return v; },
  };
}

const input = { domain: 'acme.test', dkimSelector: 'relay202609', dkimPublicKeyDns: KEY_DNS, returnPathDomain: 'mail.acme.test', spfInclude: 'amazonses.com' };

describe('checkDomainAuth', () => {
  it('passes a correctly configured domain (chunked TXT, quotes/whitespace)', async () => {
    const r = await checkDomainAuth(input, fake({
      'mail.acme.test': [['v=spf1 include:amazonses.com ~all']],
      'relay202609._domainkey.acme.test': [['v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAA', 'OCAQ8AMIIBCgKCAQEAabc 123']],
      '_dmarc.acme.test': [['v=DMARC1; p=none; rua=mailto:dmarc@acme.test']],
    }, { 'mail.acme.test': [{ exchange: 'feedback-smtp.us-east-1.amazonses.com', priority: 10 }] }));
    expect(r.verified).toBe(true);
    expect(r.dmarcPresent).toBe(true);
    expect(r.checks.dmarc.policy).toBe('none');
    expect(r.checks.returnPath?.pass).toBe(true);
    expect(r.checks.mx?.pass).toBe(true);
  });

  it('fails on wrong DKIM key, missing include, and missing DMARC', async () => {
    const r = await checkDomainAuth(input, fake({
      'mail.acme.test': [['v=spf1 include:_spf.google.com ~all']],
      'relay202609._domainkey.acme.test': [['v=DKIM1; k=rsa; p=OTHERKEY']],
    }));
    expect(r.verified).toBe(false);
    expect(r.checks.spf.detail).toMatch(/does not include amazonses.com/);
    expect(r.checks.dkim.detail).toMatch(/does not match/);
    expect(r.dmarcPresent).toBe(false);
    expect(r.checks.mx?.pass).toBe(false);
  });

  it('handles missing records and lookup errors gracefully', async () => {
    const r = await checkDomainAuth({ ...input, returnPathDomain: null }, fake({
      'acme.test': Object.assign(new Error('SERVFAIL'), { code: 'ESERVFAIL' }),
    }));
    expect(r.checks.spf).toMatchObject({ pass: false });
    expect(r.checks.spf.detail).toMatch(/failed \(ESERVFAIL\)/);
    expect(r.checks.dkim.detail).toMatch(/No record found/);
    expect(r.checks.returnPath).toBeUndefined();
  });

  it('fails SPF with too many DNS-lookup terms or duplicate records', async () => {
    const many = 'v=spf1 ' + Array.from({ length: 10 }, (_, i) => `include:s${i}.test`).join(' ') + ' include:amazonses.com mx -all';
    expect(countSpfLookups(many)).toBe(12);
    const r = await checkDomainAuth(input, fake({ 'mail.acme.test': [[many]] }));
    expect(r.checks.spf.detail).toMatch(/12 DNS-lookup terms/);
    const d = await checkDomainAuth(input, fake({ 'mail.acme.test': [['v=spf1 include:amazonses.com ~all'], ['v=spf1 -all']] }));
    expect(d.checks.spf.detail).toMatch(/Multiple SPF/);
  });

  it('detects a revoked DKIM key', async () => {
    const r = await checkDomainAuth(input, fake({ 'relay202609._domainkey.acme.test': [['v=DKIM1; p=']] }));
    expect(r.checks.dkim.detail).toMatch(/revoked/);
  });

  it('falls back to the organizational domain for DMARC and flags misaligned return paths', async () => {
    const r = await checkDomainAuth({ ...input, domain: 'news.acme.test', returnPathDomain: 'bounce.other.test' }, fake({
      '_dmarc.acme.test': [['v=DMARC1; p=reject']],
    }));
    expect(r.dmarcPresent).toBe(true);
    expect(r.checks.dmarc.policy).toBe('reject');
    expect(r.checks.dmarc.detail).toMatch(/organizational domain acme.test/);
    expect(r.checks.returnPath?.pass).toBe(false);
  });
});

describe('dnsRecordsFor', () => {
  it('lists the records a brand must publish', () => {
    const recs = dnsRecordsFor('acme.test', 'relay202609', KEY_DNS, 'mail.acme.test', 'amazonses.com', 'feedback-smtp.eu-west-1.amazonses.com');
    expect(recs).toEqual([
      expect.objectContaining({ type: 'TXT', host: 'relay202609._domainkey.acme.test', value: KEY_DNS }),
      expect.objectContaining({ type: 'TXT', host: 'mail.acme.test', value: 'v=spf1 include:amazonses.com ~all' }),
      expect.objectContaining({ type: 'TXT', host: '_dmarc.acme.test', value: 'v=DMARC1; p=none; rua=mailto:dmarc@acme.test' }),
      expect.objectContaining({ type: 'MX', host: 'mail.acme.test', value: '10 feedback-smtp.eu-west-1.amazonses.com' }),
    ]);
    expect(dnsRecordsFor('acme.test', 's', KEY_DNS, null).map((r) => r.type)).toEqual(['TXT', 'TXT', 'TXT']);
  });
});
