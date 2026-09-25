import { describe, expect, it } from 'vitest';
import { decodeEntities, instrumentHtml } from './tracking.js';

const click = (i: number, u: string) => `https://t.example.com/c/${i}?u=${encodeURIComponent(u)}&z=1`;

describe('instrumentHtml', () => {
  const html = `<html><body class="b">
    <a href="https://shop.example.com/p?a=1&amp;b=2">Product</a>
    <a class="btn" href='http://shop.example.com/x'>X</a>
    <a href=https://bare.example.com/y>Y</a>
    <a href="mailto:hi@example.com">Mail</a>
    <a href="tel:+15551234">Call</a>
    <a href="#top">Top</a>
    <a href="https://t.example.com/u/TOKEN">Unsubscribe</a>
    <a data-relay-notrack href="https://app.example.com/deep">Deep</a>
    <a name="anchor">no href</a>
    <abbr title="x">abbr</abbr>
  </body></html>`;

  const r = instrumentHtml(html, {
    clickUrl: click,
    openPixelUrl: 'https://t.example.com/o/abc.gif',
    honeypotUrl: 'https://t.example.com/c/hp?h=1&x=2',
    skip: (u) => u.startsWith('https://t.example.com/u/'),
  });

  it('rewrites http(s) links in order and decodes entities for the original URL', () => {
    expect(r.links).toEqual([
      { index: 0, url: 'https://shop.example.com/p?a=1&b=2' },
      { index: 1, url: 'http://shop.example.com/x' },
      { index: 2, url: 'https://bare.example.com/y' },
    ]);
    // Re-encoded when inserted into the attribute.
    expect(r.html).toContain(`href="https://t.example.com/c/0?u=${encodeURIComponent('https://shop.example.com/p?a=1&b=2')}&amp;z=1"`);
    expect(r.html).toContain('class="btn" href="https://t.example.com/c/1?');
    expect(r.html).not.toContain('https://shop.example.com/p?a=1&amp;b=2"');
  });

  it('leaves mailto, tel, anchors, skipped (unsubscribe) and notrack links alone', () => {
    expect(r.html).toContain('href="mailto:hi@example.com"');
    expect(r.html).toContain('href="tel:+15551234"');
    expect(r.html).toContain('href="#top"');
    expect(r.html).toContain('href="https://t.example.com/u/TOKEN"');
    expect(r.html).toContain('href="https://app.example.com/deep"');
    expect(r.html).toContain('<a name="anchor">');
  });

  it('adds the open pixel before </body> and an invisible honeypot after <body>', () => {
    expect(r.html).toMatch(/<img src="https:\/\/t\.example\.com\/o\/abc\.gif" width="1" height="1" alt=""[^>]*\/><\/body>/);
    expect(r.html).toMatch(/<body class="b"><a href="https:\/\/t\.example\.com\/c\/hp\?h=1&amp;x=2" style="display:none[^"]*" aria-hidden="true" tabindex="-1"><\/a>/);
    // The honeypot is not a tracked content link.
    expect(r.links.map((l) => l.url)).not.toContain('https://t.example.com/c/hp?h=1&x=2');
  });

  it('works on fragments without <body>', () => {
    const f = instrumentHtml('<a href="https://a.com">a</a>', { clickUrl: click, openPixelUrl: 'https://p/o.gif', honeypotUrl: 'https://h' });
    expect(f.html.startsWith('<a href="https://h"')).toBe(true);
    expect(f.html.endsWith('/>')).toBe(true);
    expect(f.links).toHaveLength(1);
  });
});

describe('decodeEntities', () => {
  it('handles named, decimal and hex entities', () => {
    expect(decodeEntities('a&amp;b&#38;c&#x26;d&quot;&unknown;')).toBe('a&b&c&d"&unknown;');
  });
});
