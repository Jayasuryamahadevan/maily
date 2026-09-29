import { describe, expect, it } from 'vitest';
import { brandHosts, hostOf, sanitizeBrowserProperties } from './browser-urls.js';

const HOSTS = ['acme.myshopify.com', 'acme.com'];

describe('sanitizeBrowserProperties', () => {
  it('drops links to foreign hosts and keeps the brand storefront', () => {
    const r = sanitizeBrowserProperties({
      recoveryUrl: 'https://evil.example/cart', url: 'https://www.acme.com/products/boot?variant=1',
      checkoutUrl: 'https://acme.myshopify.com/checkouts/cn/abc', title: 'Boot', price: 10,
    }, HOSTS);
    expect(r.properties).toEqual({ url: 'https://www.acme.com/products/boot?variant=1', checkoutUrl: 'https://acme.myshopify.com/checkouts/cn/abc', title: 'Boot', price: 10 });
    expect(r.stripped).toEqual(['recoveryUrl']);
  });

  it('treats lookalike, credentialed, non-http and scheme-relative links as foreign', () => {
    const r = sanitizeBrowserProperties({
      a: 'https://acme.com.evil.example/x', b: 'https://acme.com@evil.example/', c: 'javascript:alert(1)', d: '//evil.example/x',
      e: 'https://user:pw@acme.com/', f: 'data:text/html,hi', g: '/\\evil.example', productUrl: 'evil.example/cart', note: 'Size: M',
    }, HOSTS);
    expect(r.properties).toEqual({ note: 'Size: M' });
    expect(r.stripped.sort()).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'productUrl']);
  });

  it('walks nested items, keeps site-relative paths and Shopify CDN images, and drops reserved $ keys', () => {
    const r = sanitizeBrowserProperties({
      items: [{ productUrl: '/products/boot', imageUrl: 'https://cdn.shopify.com/s/files/boot.jpg' }, { productUrl: 'https://evil.example/p', title: 'X' }],
      $stripped_urls: [], $anonymous_id: 'forged', link: 'https://cdn.shopify.com/phish.html',
    }, HOSTS);
    expect(r.properties).toEqual({ items: [{ productUrl: '/products/boot', imageUrl: 'https://cdn.shopify.com/s/files/boot.jpg' }, { title: 'X' }] });
    expect(r.stripped.sort()).toEqual(['$anonymous_id', '$stripped_urls', 'items[1].productUrl', 'link']);
  });

  it('keeps nothing link-shaped when the brand has no known hosts', () => {
    expect(sanitizeBrowserProperties({ url: 'https://acme.com/' }, []).stripped).toEqual(['url']);
  });
});

describe('brandHosts', () => {
  it('collects shop, storefront, website and verified sending domains, normalized', () => {
    expect(brandHosts({
      shops: ['Acme.myshopify.com'], sendingDomains: ['mail.acme.com'],
      settings: { storefrontHosts: ['shop.acme.co.uk', 'not a host'], review: { website: 'https://www.acme.com/about' } },
    }).sort()).toEqual(['acme.com', 'acme.myshopify.com', 'mail.acme.com', 'shop.acme.co.uk']);
    expect(hostOf('localhost')).toBeNull();
  });
});
