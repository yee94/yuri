import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  locale: 'en-CN',
  preferredLanguages: ['zh-Hans-CN'] as string[],
  desktop: true,
}));

vi.mock('nsh', () => ({
  locale: () => state.locale,
  localeSettings: () => ({ languages: state.preferredLanguages }),
  platform: {
    get desktop() {
      return state.desktop;
    },
    os: 'macos',
  },
  signal: <T,>(initial: T) => {
    let value = initial;
    const read = () => value;
    return Object.assign(read, {
      set(next: T) {
        value = next;
      },
    });
  },
}));

import { language, preloadAllLocales, resolveSystemLocale, t } from './i18n';

describe('NSH desktop i18n locale resolution & parity', () => {
  beforeAll(async () => {
    await preloadAllLocales();
  });
  it('prefers OS preferredLanguages over region locale() when language is system', () => {
    language.set('system');
    state.locale = 'en-CN';
    state.preferredLanguages = ['zh-Hans-CN', 'en-US'];
    state.desktop = true;
    expect(t('chat.history.loadOlder')).toBe('加载更早的消息');
    expect(t('sessions.sidebar.header.actions.newSession')).toBe('新建对话');
  });

  it('resolves all supported language families and traditional Chinese scripts', () => {
    expect(resolveSystemLocale(['zh-Hans-CN'], 'en-US')).toBe('zh-CN');
    expect(resolveSystemLocale(['zh-Hant-TW'], 'en-US')).toBe('zh-TW');
    expect(resolveSystemLocale(['zh-HK'], 'en-US')).toBe('zh-TW');
    expect(resolveSystemLocale(['ja-JP'], 'en-US')).toBe('ja');
    expect(resolveSystemLocale(['pt-PT'], 'en-US')).toBe('pt-BR');
    expect(resolveSystemLocale(['ua'], 'en-US')).toBe('uk');
    expect(resolveSystemLocale(['de-DE', 'fr-FR'], 'en-US')).toBe('fr');
    expect(resolveSystemLocale([], 'zh_CN')).toBe('zh-CN');
  });

  it('skips mobile-only truncated overrides on desktop while preserving them on mobile', () => {
    language.set('zh-CN');
    state.desktop = true;
    const desktopLoadingMore = t('chat.history.loadingMore');
    state.desktop = false;
    const mobileLoadingMore = t('chat.history.loadingMore');
    expect(mobileLoadingMore).toBe('加载更多…');
    expect(desktopLoadingMore).not.toBe('加载更多…');
    language.set('system');
  });

  it('declares CFBundleLocalizations in macOS Info.plist template so macOS never forces YuriNative.app to English', () => {
    const script = readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), 'scripts', 'build-desktop.mjs'),
      'utf8',
    );
    expect(script).toContain('<key>CFBundleLocalizations</key>');
    expect(script).toContain('<string>zh-Hans</string>');
    expect(script).toContain('<string>zh-Hant</string>');
    expect(script).toContain('<string>ja</string>');
  });
});
