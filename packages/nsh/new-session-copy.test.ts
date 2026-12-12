import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dict as en } from '../ui/src/lib/i18n/messages/en';
import { dict as zhCN } from '../ui/src/lib/i18n/messages/zh-CN';
import { dict as zhTW } from '../ui/src/lib/i18n/messages/zh-TW';
import { dict as ja } from '../ui/src/lib/i18n/messages/ja';
import { dict as ko } from '../ui/src/lib/i18n/messages/ko';
import { dict as fr } from '../ui/src/lib/i18n/messages/fr';
import { dict as es } from '../ui/src/lib/i18n/messages/es';
import { dict as pl } from '../ui/src/lib/i18n/messages/pl';
import { dict as ptBR } from '../ui/src/lib/i18n/messages/pt-BR';
import { dict as uk } from '../ui/src/lib/i18n/messages/uk';

const system = vi.hoisted(() => ({ locale: 'en' }));
vi.mock('nsh', () => ({
  locale: () => system.locale,
  signal: <T>(initial: T) => {
    let value = initial;
    return Object.assign(() => value, { set: (next: T) => { value = next; } });
  },
}));

import { language, preloadAllLocales, t } from './i18n';
import { newSessionText, type NewSessionMessage } from './new-session-copy';

const dictionaries = { en, 'zh-CN': zhCN, 'zh-TW': zhTW, ja, ko, fr, es, pl, 'pt-BR': ptBR, uk };
const messages = ['operationFailed', 'handedOff'] as const satisfies readonly NewSessionMessage[];

describe('new-session copy from the shared ten-language dictionaries', () => {
  beforeAll(async () => {
    await preloadAllLocales();
  });
  beforeEach(() => {
    language.set('system');
    system.locale = 'en';
  });

  it.each(Object.entries(dictionaries))('%s contains the translated messages', (locale, dictionary) => {
    const keys = Object.keys(dictionary).filter(key => key.startsWith('chat.newSessionDraft.')).sort();
    expect(keys).toEqual(messages.map(key => `chat.newSessionDraft.${key}`).sort());

    for (const message of messages) {
      const key = `chat.newSessionDraft.${message}` as const;
      const value = dictionary[key];
      expect(value.trim(), key).not.toBe('');
      if (locale !== 'en') expect(value, key).not.toBe(en[key]);
    }
  });

  it.each(Object.entries(dictionaries))('%s resolves every message through NSH i18n', (locale, dictionary) => {
    language.set(locale);
    for (const message of messages) {
      const key = `chat.newSessionDraft.${message}` as const;
      expect(newSessionText(message)).toBe(dictionary[key]);
      expect(newSessionText(message)).toBe(t(key));
    }
    expect(language()).toBe(locale);
  });

  it.each([
    ['en-US', 'en'], ['zh-CN', 'zh-CN'], ['zh-Hans-SG', 'zh-CN'],
    ['zh-Hant-TW', 'zh-TW'], ['zh-HK', 'zh-TW'], ['zh-MO', 'zh-TW'], ['ZH_hant_mo', 'zh-TW'],
    ['ja-JP', 'ja'], ['ko-KR', 'ko'], ['KO_kr', 'ko'], ['fr-FR', 'fr'], ['es-ES', 'es'], ['pl-PL', 'pl'],
    ['pt-PT', 'pt-BR'], ['PT_br', 'pt-BR'], ['uk-UA', 'uk'], ['ua-UA', 'uk'], ['de-DE', 'en'],
  ] as const)('uses NSH system-locale normalization and fallback for %s', (locale, expected) => {
    system.locale = locale;
    expect(newSessionText('operationFailed')).toBe(dictionaries[expected]['chat.newSessionDraft.operationFailed']);
    expect(language()).toBe('system');
    expect(system.locale).toBe(locale);
  });

  it('follows locale changes without changing the selected language or system locale', () => {
    system.locale = 'zh-Hant-TW';
    expect(newSessionText('operationFailed')).toBe(zhTW['chat.newSessionDraft.operationFailed']);
    language.set('pt-BR');
    expect(newSessionText('operationFailed')).toBe(ptBR['chat.newSessionDraft.operationFailed']);
    system.locale = 'ja-JP';
    expect(newSessionText('operationFailed')).toBe(ptBR['chat.newSessionDraft.operationFailed']);
    expect(language()).toBe('pt-BR');
    language.set('system');
    expect(newSessionText('operationFailed')).toBe(ja['chat.newSessionDraft.operationFailed']);
    expect(system.locale).toBe('ja-JP');
  });
});
