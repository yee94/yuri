import { expect, test } from 'vitest';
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

test('the collection-owned import error exists and is translated in all ten dictionaries', () => {
  const key = 'settings.nsh.collections.importInvalid';
  expect(en[key]).toContain('{reason}');
  for (const dict of [zhCN, zhTW, ja, ko, fr, es, pl, ptBR, uk]) {
    expect(dict[key]).toContain('{reason}');
    expect(dict[key]).not.toBe(en[key]);
  }
});
