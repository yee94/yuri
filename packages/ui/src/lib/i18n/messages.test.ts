import { describe, expect, test } from 'vitest';

import { dict as enDict } from './messages/en';
import { dict as esDict } from './messages/es';
import { dict as frDict } from './messages/fr';
import { dict as jaDict } from './messages/ja';
import { dict as koDict } from './messages/ko';
import { dict as plDict } from './messages/pl';
import { dict as ptBrDict } from './messages/pt-BR';
import { dict as ukDict } from './messages/uk';
import { dict as zhCnDict } from './messages/zh-CN';
import { dict as zhTwDict } from './messages/zh-TW';
import { AVATAR_SHAPES, AVATAR_COLORS } from '../assistant-avatar/recipe';

const localeDictionaries = {
  en: enDict,
  fr: frDict,
  es: esDict,
  ja: jaDict,
  'pt-BR': ptBrDict,
  uk: ukDict,
  ko: koDict,
  pl: plDict,
  'zh-CN': zhCnDict,
  'zh-TW': zhTwDict,
} as const;

describe('i18n dictionaries', () => {
  test('all locales stay in key parity with english', () => {
    const englishKeys = Object.keys(enDict).sort();

    for (const dictionary of Object.values(localeDictionaries)) {
      expect(Object.keys(dictionary).sort()).toEqual(englishKeys);
    }
  });

  test('all locales expose language label keys', () => {
    for (const [, dictionary] of Object.entries(localeDictionaries)) {
      expect(dictionary['common.language.french']).toBeTruthy();
      expect(dictionary['common.language.japanese']).toBeTruthy();
    }
  });

  test('file preview empty state invites selecting a file to view', () => {
    expect(zhCnDict['contextPanel.empty.selectFile']).toBe('请选择文件进行查看');
    expect(zhTwDict['contextPanel.empty.selectFile']).toBe('請選擇檔案進行檢視');
    expect(enDict['contextPanel.empty.selectFile']).toBe('Select a file to view');
  });

  test('distinguishes the shared task settled label from session archive without renaming Chinese copy', () => {
    expect(enDict['sessions.sidebar.task.shelf.settled']).toBe('Settled');
    expect(enDict['sessions.sidebar.grouping.archived']).toBe('Archived');
    expect(zhCnDict['sessions.sidebar.task.shelf.settled']).toBe('已归档');
  });

  test('every selectable avatar silhouette has a translated accessible name in every locale', () => {
    for (const dictionary of Object.values(localeDictionaries)) {
      for (const shape of AVATAR_SHAPES) {
        expect(dictionary[`assistants.avatar.shape.${shape}`]).toBeTruthy();
      }
    }
  });

  test('every avatar pigment has an accessible name in every locale', () => {
    for (const dictionary of Object.values(localeDictionaries)) {
      for (const color of AVATAR_COLORS) {
        expect(dictionary[`assistants.avatar.color.${color}`]).toBeTruthy();
      }
    }
  });

  test('uses the organized display label in Chinese settings', () => {
    const key = 'settings.yuri.visual.option.chatRenderMode.sorted.label';
    expect(zhCnDict[key]).toBe('整理后显示');
    expect(zhTwDict[key]).toBe('整理後顯示');
  });

  test('names the contact feature Bots in English without renaming other locales or chat roles', () => {
    for (const key of ['assistants.title', 'settings.page.assistants.title', 'assistants.settings.listTitle', 'mobile.tabs.assistant'] as const) {
      expect(enDict[key]).toBe('Bots');
    }
    expect(enDict['assistants.settings.save']).toBe('Save bot');
    expect(enDict['assistants.settings.create']).toBe('New bot');
    expect(enDict['assistants.contact.card.assistant.aria']).toBe('Bot {name}');
    for (const [key, value] of Object.entries(enDict)) {
      if (key.startsWith('assistants.') || key === 'settings.page.assistants.title'
        || key.startsWith('settings.notifications.page.events.assistants')) {
        expect(value, key).not.toMatch(/\bassistan(?:ts?|ce)\b/i);
      }
    }
    expect(zhCnDict['assistants.title']).toBe('助理');
    expect(enDict['contextSidebar.stats.assistant']).toBe('Assistant');
    expect(enDict['commandPalette.message.assistant']).toBe('Assistant');
  });

  test('names all scheduled tabs and headers Automation across every locale', () => {
    expect(enDict['mobile.tabs.scheduled']).toBe('Automation');
    expect(zhCnDict['mobile.tabs.scheduled']).toBe('自动化');
    expect(zhTwDict['mobile.tabs.scheduled']).toBe('自動化');
    for (const dictionary of Object.values(localeDictionaries)) {
      const expected = dictionary['assistants.settings.automation.title'];
      expect(expected).toBeTruthy();
      expect(dictionary['mobile.tabs.scheduled']).toBe(expected);
      expect(dictionary['sessions.sidebar.header.actions.scheduledTasks']).toBe(expected);
      expect(dictionary['sessions.scheduledTasks.dialog.title']).toBe(expected);
    }
  });
});
