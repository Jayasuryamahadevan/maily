import { describe, expect, it } from 'vitest';
import { lintEmail, renderSubject, renderTemplate, GMAIL_CLIP_BYTES } from './render.js';

const MJML = `<mjml>
  <mj-head><mj-raw><meta name="color-scheme" content="light dark"></mj-raw></mj-head>
  <mj-body>
    <mj-section><mj-column><mj-text>Hi {{ profile.first_name | default: "there" }}</mj-text></mj-column></mj-section>
    {% for p in event.items %}
    <mj-section><mj-column><mj-text>{{ p.title }} — {{ p.price | prepend: "$" }}</mj-text></mj-column></mj-section>
    {% endfor %}
    <mj-section><mj-column><mj-text><a href="{{ unsubscribe_url }}">Unsubscribe</a> · {{ brand.postal_address }}</mj-text></mj-column></mj-section>
  </mj-body>
</mjml>`;

const ctx = {
  profile: { first_name: 'Ada' },
  event: { items: [{ title: 'Kettle', price: '40' }, { title: 'Mug', price: '12' }] },
  unsubscribe_url: 'https://t.example.com/u/abc.def',
  brand: { postal_address: '1 Main St, Springfield' },
};

describe('renderTemplate', () => {
  it('runs Liquid before MJML so Liquid can generate MJML sections', async () => {
    const r = await renderTemplate({ format: 'mjml', source: MJML }, ctx);
    expect(r.html).toContain('<!doctype html>');
    expect(r.html).toContain('Hi Ada');
    expect(r.html).toContain('Kettle — $40');
    expect(r.html).toContain('Mug — $12');
    expect(r.html).not.toContain('<mj-');
    expect(r.text).toContain('Hi Ada');
    expect(r.text).toContain('Kettle');
    expect(r.warnings).toEqual([]);
  });

  it('collects MJML validation errors as warnings (soft)', async () => {
    const r = await renderTemplate({ format: 'mjml', source: '<mjml><mj-body><mj-section><mj-column><mj-text bogus="1">x</mj-text></mj-column></mj-section></mj-body></mjml>' }, {});
    expect(r.html).toContain('x');
    expect(r.warnings.some((w) => /bogus/.test(w))).toBe(true);
  });

  it('uses textSource when given, without HTML escaping', async () => {
    const r = await renderTemplate({ format: 'html', source: '<p>{{ n }}</p>', textSource: 'Hello {{ n }}' }, { n: 'A & B' });
    expect(r.html).toBe('<p>A &amp; B</p>');
    expect(r.text).toBe('Hello A & B');
  });

  it('escapes profile data in HTML unless | raw is used', async () => {
    const r = await renderTemplate({ format: 'html', source: '{{ x }}|{{ x | raw }}' }, { x: '<b>' });
    expect(r.html).toBe('&lt;b&gt;|<b>');
  });

  it('refuses includes / file access', async () => {
    await expect(renderTemplate({ format: 'html', source: "{% include '/etc/passwd' %}" }, {})).rejects.toThrow();
    await expect(renderTemplate({ format: 'html', source: "{% render 'x' %}" }, {})).rejects.toThrow();
  });

  it('ignores mj-include (no filesystem reads)', async () => {
    const r = await renderTemplate({ format: 'mjml', source: '<mjml><mj-body><mj-include path="/etc/passwd" /></mj-body></mjml>' }, {});
    expect(r.html).not.toContain('root:');
  });

  it('rejects unknown filters and does not walk prototypes', async () => {
    await expect(renderTemplate({ format: 'html', source: '{{ x | nope }}' }, { x: 1 })).rejects.toThrow();
    class P { get secret() { return 'leak'; } }
    const r = await renderTemplate({ format: 'html', source: '[{{ o.secret }}][{{ o.constructor }}]' }, { o: new P() });
    expect(r.html).toBe('[][]');
  });

  it('strict mode rejects undefined variables', async () => {
    await expect(renderTemplate({ format: 'html', source: '{{ missing }}' }, {}, { strict: true })).rejects.toThrow();
    await expect(renderTemplate({ format: 'html', source: '{{ missing }}' }, {})).resolves.toMatchObject({ html: '' });
  });

  it('bounds runaway loops', async () => {
    const src = '{% for a in (1..100000) %}{% for b in (1..100000) %}{{ a }}{% endfor %}{% endfor %}';
    await expect(renderTemplate({ format: 'html', source: src }, {})).rejects.toThrow();
  }, 10_000);
});

describe('renderSubject', () => {
  it('renders Liquid and strips newlines', async () => {
    expect(await renderSubject('Hi {{ n }}\r\nBcc: evil@x.com', { n: 'Ada' })).toBe('Hi Ada Bcc: evil@x.com');
    expect(await renderSubject('Tom & Jerry {{ n }}', { n: '<3' })).toBe('Tom & Jerry <3');
  });
});

describe('lintEmail', () => {
  const good = `<html><head><meta name="color-scheme" content="light dark"></head><body>
    <p>${'Plenty of real text content here. '.repeat(5)}</p><img src="https://x/a.png" alt="A">
    <a href="https://t.example.com/u/abc?x=1&amp;y=2">Unsubscribe</a><p>1 Main St, Springfield</p></body></html>`;

  it('passes a well-formed marketing email', () => {
    expect(lintEmail(good, { requireUnsubscribe: true, postalAddress: '1 Main St, Springfield', unsubscribeUrl: 'https://t.example.com/u/abc?x=1&y=2' })).toEqual([]);
  });

  it('flags missing unsubscribe and postal address', () => {
    const w = lintEmail('<html><head><meta name="color-scheme" content="light"></head><body><p>Hello there friend</p></body></html>', { requireUnsubscribe: true, postalAddress: '1 Main St' });
    expect(w.some((x) => /unsubscribe/.test(x))).toBe(true);
    expect(w.some((x) => /postal address/.test(x))).toBe(true);
    expect(lintEmail(good, { requireUnsubscribe: true, postalAddress: null }).some((x) => /no postal address configured/.test(x))).toBe(true);
    expect(lintEmail(good, { requireUnsubscribe: true, postalAddress: 'x', unsubscribeUrl: 'https://other/u/zzz' }).some((x) => /unsubscribe/.test(x))).toBe(true);
  });

  it('does not require unsubscribe for transactional mail', () => {
    const w = lintEmail('<meta name="color-scheme" content="light"><p>Your receipt, thanks for your order today friend</p>', { requireUnsubscribe: false });
    expect(w).toEqual([]);
  });

  it('flags size, image-only, missing alt, color-scheme, unsafe links', () => {
    const big = `<p>${'x'.repeat(GMAIL_CLIP_BYTES + 10)}</p>`;
    expect(lintEmail(big, { requireUnsubscribe: false }).some((x) => /Gmail clips/.test(x))).toBe(true);
    const imgOnly = '<img src="a.png"><img src="b.png"><img src="c.png" alt="c">';
    const w = lintEmail(imgOnly, { requireUnsubscribe: false });
    expect(w.some((x) => /image-heavy/.test(x))).toBe(true);
    expect(w.some((x) => /2 image\(s\) missing alt/.test(x))).toBe(true);
    expect(w.some((x) => /color-scheme/.test(x))).toBe(true);
    const bad = lintEmail('<a href="javascript:alert(1)">a</a><a href="javascript&#58;alert(1)">b</a><a href=\'data:text/html,x\'>c</a><img alt="" src="data:image/png;base64,AA">', { requireUnsubscribe: false });
    expect(bad.filter((x) => x.startsWith('error: unsafe'))).toHaveLength(3);
  });
});
