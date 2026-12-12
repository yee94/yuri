import { describe, expect, test } from 'vitest';
import {
  isLoopbackHttpUrl,
  mapBrowserProxyUrlToDisplay,
  mapDisplayUrlToProxyUrl,
  normalizeDesktopBrowserUrl,
  parseLoopbackHttpUrl,
} from './desktop-browser-url';

describe('desktop-browser-url', () => {
  test('identifies and normalizes loopback http(s) URLs', () => {
    expect(parseLoopbackHttpUrl('http://127.0.0.1:4173/')).toEqual({
      scheme: 'http',
      host: '127.0.0.1',
      port: 4173,
      authority: '127.0.0.1:4173',
      origin: 'http://127.0.0.1:4173',
      suffix: '/',
      href: 'http://127.0.0.1:4173/',
    });
    expect(parseLoopbackHttpUrl('http://127.0.0.1:4173/en/?q=1#hero')).toMatchObject({
      origin: 'http://127.0.0.1:4173',
      suffix: '/en/?q=1#hero',
      href: 'http://127.0.0.1:4173/en/?q=1#hero',
    });
    expect(parseLoopbackHttpUrl('http://0.0.0.0:3000')).toMatchObject({
      host: '127.0.0.1',
      origin: 'http://127.0.0.1:3000',
      href: 'http://127.0.0.1:3000/',
    });
    expect(parseLoopbackHttpUrl('http://[::1]:5173/docs/')).toMatchObject({
      host: '[::1]',
      port: 5173,
      origin: 'http://[::1]:5173',
      href: 'http://[::1]:5173/docs/',
    });
    expect(parseLoopbackHttpUrl('localhost:3000/app')).toMatchObject({
      scheme: 'http',
      host: 'localhost',
      port: 3000,
      href: 'http://localhost:3000/app',
    });
    expect(isLoopbackHttpUrl('https://localhost:8443/')).toBe(true);
  });

  test('rejects non-loopback, credentialed, and invalid URLs', () => {
    for (const value of [
      '',
      'https://example.com/',
      'http://192.168.1.10:4173/',
      'http://user:pass@127.0.0.1:4173/',
      'http://127.0.0.1:99999/',
      'http://127.0.0.1:0/',
      'javascript:alert(1)',
      'file:///tmp/index.html',
      'http://127.0.0.1:4173/path with space',
    ]) {
      expect(isLoopbackHttpUrl(value), value).toBe(false);
    }
  });

  test('normalizes browser address bar inputs consistently', () => {
    expect(normalizeDesktopBrowserUrl('')).toBe('');
    expect(normalizeDesktopBrowserUrl('http://127.0.0.1:4173')).toBe('http://127.0.0.1:4173/');
    expect(normalizeDesktopBrowserUrl('localhost:4173/docs')).toBe('http://localhost:4173/docs');
    expect(normalizeDesktopBrowserUrl('example.com/docs')).toBe('https://example.com/docs');
    expect(normalizeDesktopBrowserUrl('https://example.com/docs')).toBe('https://example.com/docs');
  });

  test('maps proxy URLs to display URLs and reuses same-origin proxy for path changes', () => {
    const proxyOrigin = 'http://127.0.0.1:54321';
    const targetOrigin = 'http://127.0.0.1:4173';

    expect(mapBrowserProxyUrlToDisplay('http://127.0.0.1:54321/en/', proxyOrigin, targetOrigin)).toBe(
      'http://127.0.0.1:4173/en/',
    );
    expect(mapBrowserProxyUrlToDisplay('http://127.0.0.1:54321?q=1', proxyOrigin, targetOrigin)).toBe(
      'http://127.0.0.1:4173/?q=1',
    );
    expect(mapBrowserProxyUrlToDisplay('https://example.com/', proxyOrigin, targetOrigin)).toBeNull();
    expect(mapBrowserProxyUrlToDisplay('http://127.0.0.1:543210/', proxyOrigin, targetOrigin)).toBeNull();

    expect(mapDisplayUrlToProxyUrl('http://127.0.0.1:4173/docs/', proxyOrigin, targetOrigin)).toBe(
      'http://127.0.0.1:54321/docs/',
    );
    expect(mapDisplayUrlToProxyUrl('http://127.0.0.1:3000/docs/', proxyOrigin, targetOrigin)).toBeNull();
    expect(mapDisplayUrlToProxyUrl('http://localhost:4173/docs/', proxyOrigin, targetOrigin)).toBeNull();
  });
});
