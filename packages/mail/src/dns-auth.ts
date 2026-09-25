/**
 * Sender-authentication checks (SPF, DKIM, DMARC) that the preflight gate requires before a
 * brand may send: Gmail, Yahoo and Microsoft reject bulk mail lacking them.
 */
import dns from 'node:dns/promises';

export interface Check { pass: boolean; found?: string; expected?: string; detail: string }

export interface DomainAuthResult {
  verified: boolean;
  dmarcPresent: boolean;
  checks: {
    spf: Check;
    dkim: Check;
    dmarc: Check & { policy?: string };
    returnPath?: Check;
    mx?: Check;
  };
}

export interface DnsResolver {
  resolveTxt(name: string): Promise<string[][]>;
  resolveCname?(name: string): Promise<string[]>;
  resolveMx?(name: string): Promise<{ exchange: string; priority: number }[]>;
}

export interface DomainAuthInput {
  domain: string;
  dkimSelector: string;
  dkimPublicKeyDns: string;
  returnPathDomain?: string | null;
  /** e.g. "amazonses.com" — SPF must contain include:<this>. */
  spfInclude?: string;
}

/** RFC 7208 §4.6.4: more than 10 DNS-querying terms is a permerror, i.e. SPF fails. */
export const SPF_LOOKUP_LIMIT = 10;

const MISSING = new Set(['ENOTFOUND', 'ENODATA', 'NXDOMAIN', 'ENONAME']);

type Lookup<T> = { ok: true; value: T } | { ok: false; missing: boolean; detail: string };

async function lookup<T>(name: string, fn: () => Promise<T>): Promise<Lookup<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (e) {
    const code = (e as { code?: string }).code ?? 'ERROR';
    return MISSING.has(code)
      ? { ok: false, missing: true, detail: `No record found at ${name}` }
      : { ok: false, missing: false, detail: `DNS lookup for ${name} failed (${code})` };
  }
}

/** TXT records arrive as 255-byte chunks; they concatenate without separators (RFC 7208 §3.3). */
const joinTxt = (records: string[][]) => records.map((chunks) => chunks.join(''));

/** Extracts and normalizes the p= tag of a DKIM key record. */
export function dkimKeyOf(record: string): string | null {
  const m = /(?:^|;)\s*p\s*=([^;]*)/i.exec(record.replace(/["']/g, ''));
  return m ? m[1]!.replace(/\s+/g, '') : null;
}

export function countSpfLookups(spf: string): number {
  return spf.split(/\s+/).filter((t) => /^[+\-~?]?(include:|a$|a[:/]|mx$|mx[:/]|ptr$|ptr:|exists:|redirect=)/i.test(t)).length;
}

/**
 * Organizational domain approximation: the last two labels. Wrong for multi-part public
 * suffixes (example.co.uk -> co.uk); a Public Suffix List would fix that.
 */
export function orgDomain(domain: string): string {
  return domain.split('.').slice(-2).join('.');
}

function checkSpf(name: string, look: Lookup<string[][]>, spfInclude?: string): Check {
  const expected = spfInclude ? `v=spf1 include:${spfInclude} ~all` : 'v=spf1 ... ~all';
  if (!look.ok) return { pass: false, expected, detail: look.detail };
  const spfs = joinTxt(look.value).filter((r) => /^v=spf1(\s|$)/i.test(r.trim()));
  if (spfs.length === 0) return { pass: false, expected, detail: `No SPF (v=spf1) record at ${name}` };
  if (spfs.length > 1) return { pass: false, found: spfs.join(' | '), expected, detail: `Multiple SPF records at ${name} (permerror); merge them into one` };
  const found = spfs[0]!.trim();
  if (spfInclude && !found.toLowerCase().split(/\s+/).some((t) => t.replace(/^[+~?]/, '') === `include:${spfInclude.toLowerCase()}`)) {
    return { pass: false, found, expected, detail: `SPF at ${name} does not include ${spfInclude}` };
  }
  const n = countSpfLookups(found);
  if (n > SPF_LOOKUP_LIMIT) {
    return { pass: false, found, expected, detail: `SPF has ${n} DNS-lookup terms (limit ${SPF_LOOKUP_LIMIT}); receivers treat it as permerror` };
  }
  // Nested includes also count toward the limit; we only see the top level.
  return { pass: true, found, expected, detail: `SPF OK (${n} top-level lookup terms; nested includes not counted)` };
}

async function checkDmarc(domain: string, r: DnsResolver): Promise<Check & { policy?: string }> {
  const expected = `v=DMARC1; p=none; rua=mailto:dmarc@${domain}`;
  const candidates = [domain];
  const org = orgDomain(domain);
  if (org !== domain) candidates.push(org);
  let lastDetail = '';
  for (const d of candidates) {
    const name = `_dmarc.${d}`;
    const look = await lookup(name, () => r.resolveTxt(name));
    if (!look.ok) { lastDetail = look.detail; if (look.missing) continue; return { pass: false, expected, detail: look.detail }; }
    const recs = joinTxt(look.value).filter((x) => /^v=DMARC1\s*(;|$)/i.test(x.trim()));
    if (recs.length === 0) { lastDetail = `No v=DMARC1 record at ${name}`; continue; }
    if (recs.length > 1) return { pass: false, found: recs.join(' | '), expected, detail: `Multiple DMARC records at ${name}; receivers ignore all of them` };
    const found = recs[0]!.trim();
    const policy = /(?:^|;)\s*p\s*=\s*([a-z]+)/i.exec(found)?.[1]?.toLowerCase();
    if (!policy) return { pass: false, found, expected, detail: `DMARC record at ${name} has no p= tag` };
    // p=none satisfies the 2024 Gmail/Yahoo/Microsoft bulk-sender rules; they only require presence.
    const via = d === domain ? '' : ` (inherited from organizational domain ${d})`;
    return { pass: true, found, expected, policy, detail: `DMARC p=${policy}${via}` };
  }
  return { pass: false, expected, detail: lastDetail || `No DMARC record for ${domain}` };
}

export async function checkDomainAuth(input: DomainAuthInput, resolver: DnsResolver = dns): Promise<DomainAuthResult> {
  const domain = input.domain.toLowerCase().replace(/\.$/, '');
  const rp = input.returnPathDomain?.toLowerCase().replace(/\.$/, '') || null;
  const spfName = rp ?? domain;
  const dkimName = `${input.dkimSelector}._domainkey.${domain}`;

  const [spfLook, dkimLook] = await Promise.all([
    lookup(spfName, () => resolver.resolveTxt(spfName)),
    lookup(dkimName, () => resolver.resolveTxt(dkimName)),
  ]);
  const spf = checkSpf(spfName, spfLook, input.spfInclude);

  const expectedKey = dkimKeyOf(input.dkimPublicKeyDns) ?? input.dkimPublicKeyDns.replace(/\s+/g, '');
  let dkim: Check;
  if (!dkimLook.ok) {
    dkim = { pass: false, expected: input.dkimPublicKeyDns, detail: dkimLook.detail };
  } else {
    const recs = joinTxt(dkimLook.value);
    const keys = recs.map(dkimKeyOf);
    const found = recs.join(' | ');
    if (keys.some((k) => k === expectedKey)) dkim = { pass: true, found, expected: input.dkimPublicKeyDns, detail: 'DKIM key matches' };
    else if (keys.some((k) => k === '')) dkim = { pass: false, found, expected: input.dkimPublicKeyDns, detail: 'DKIM key is revoked (empty p=)' };
    else if (keys.every((k) => k === null)) dkim = { pass: false, found, expected: input.dkimPublicKeyDns, detail: `TXT at ${dkimName} is not a DKIM key record` };
    else dkim = { pass: false, found, expected: input.dkimPublicKeyDns, detail: `DKIM key at ${dkimName} does not match the key Relay signs with` };
  }

  const dmarc = await checkDmarc(domain, resolver);
  const checks: DomainAuthResult['checks'] = { spf, dkim, dmarc };

  if (rp) {
    // DMARC relaxed SPF alignment: the envelope domain must share the From's organizational domain.
    const aligned = orgDomain(rp) === orgDomain(domain);
    checks.returnPath = {
      pass: aligned,
      found: rp,
      expected: `a subdomain of ${orgDomain(domain)}`,
      detail: aligned ? 'Return-path domain is aligned with the From domain' : 'Return-path domain is not aligned; SPF will not count toward DMARC',
    };
    if (resolver.resolveMx) {
      const mxLook = await lookup(rp, () => resolver.resolveMx!(rp));
      checks.mx = mxLook.ok && mxLook.value.length > 0
        ? { pass: true, found: mxLook.value.map((m) => `${m.priority} ${m.exchange}`).join(', '), detail: 'Bounce MX present on return-path domain' }
        : { pass: false, detail: mxLook.ok ? `No MX at ${rp}` : mxLook.detail };
    }
  }

  return { verified: spf.pass && dkim.pass, dmarcPresent: dmarc.pass, checks };
}

export interface DnsRecord { type: 'TXT' | 'CNAME' | 'MX'; host: string; value: string; purpose: string }

/**
 * The DNS records a brand must publish. `bounceMx` defaults to a SES placeholder; pass
 * e.g. `feedback-smtp.eu-west-1.amazonses.com` for the configured region.
 */
export function dnsRecordsFor(
  domain: string,
  selector: string,
  publicKeyDns: string,
  returnPathDomain?: string | null,
  spfInclude = 'amazonses.com',
  bounceMx = 'feedback-smtp.us-east-1.amazonses.com',
): DnsRecord[] {
  const spfHost = returnPathDomain || domain;
  const records: DnsRecord[] = [
    { type: 'TXT', host: `${selector}._domainkey.${domain}`, value: publicKeyDns, purpose: 'DKIM public key: lets receivers verify Relay\'s signature for your domain' },
    { type: 'TXT', host: spfHost, value: `v=spf1 include:${spfInclude} ~all`, purpose: `SPF: authorizes the sending provider for ${spfHost} (merge with any existing v=spf1 record)` },
    { type: 'TXT', host: `_dmarc.${domain}`, value: `v=DMARC1; p=none; rua=mailto:dmarc@${domain}`, purpose: 'DMARC: required by Gmail/Yahoo/Microsoft for bulk senders; p=none starts in monitor mode' },
  ];
  if (returnPathDomain) {
    records.push({ type: 'MX', host: returnPathDomain, value: `10 ${bounceMx}`, purpose: 'Bounce handling for the custom MAIL FROM (return-path) domain' });
  }
  return records;
}
