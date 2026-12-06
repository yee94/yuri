import { expect, test, vi } from 'vitest';

const stored = new Map<string, string>();
vi.mock('nsh', () => {
  let value = 0;
  const revision = Object.assign(() => value, { set: (next: number) => { value = next; } });
  return {
    signal: () => revision,
    Storage: {
      getItem: async (key: string) => stored.get(key) ?? null,
      setItem: async (key: string, item: string) => { stored.set(key, item); },
    },
  };
});

const flush = async () => { for (let index = 0; index < 8; index++) await Promise.resolve(); };

test('suffix keeps the compound extension', async () => {
  const { guiFileSuffix } = await import('./gui-file-hints');
  expect(guiFileSuffix('/w/i18n.ts')).toBe('ts');
  expect(guiFileSuffix('/w/a.report.json')).toBe('report.json');
  expect(guiFileSuffix('/w/.env')).toBeUndefined();
  expect(guiFileSuffix('/w/Makefile')).toBeUndefined();
});

test('whitelist defaults to false when unloaded, matches only whitelisted extensions per Host, and supports removal', async () => {
  const hints = await import('./gui-file-hints');
  // Unloaded Host: every file goes directly to Yuri native preview.
  expect(hints.guiFileWhitelisted('host-a', '/w/main.swift')).toBe(false);
  expect(hints.guiFileWhitelisted('host-a', '/w/kf.eficy')).toBe(false);

  hints.setGuiFileWhitelist('host-a', ['.Eficy', 'report.json', '../bad']);
  expect(hints.guiFileWhitelisted('host-a', '/w/kf.eficy')).toBe(true);
  expect(hints.guiFileWhitelisted('host-a', '/w/nested.card.EFICY')).toBe(true);
  expect(hints.guiFileWhitelisted('host-a', '/w/a.report.json')).toBe(true);
  expect(hints.guiFileWhitelisted('host-a', '/w/main.swift')).toBe(false);
  expect(hints.guiFileWhitelisted('host-a', '/w/.eficy')).toBe(false);
  expect(hints.guiFileWhitelisted('host-b', '/w/kf.eficy')).toBe(false);
  await flush();
  expect(JSON.parse(stored.get('gui-file-whitelist-v1:host-a')!)).toEqual(['eficy', 'report.json']);

  // An authoritative registry miss removes the stale extension from the Host whitelist.
  hints.removeGuiFileFromWhitelist('host-a', '/w/kf.eficy');
  expect(hints.guiFileWhitelisted('host-a', '/w/other.eficy')).toBe(false);
  expect(hints.guiFileWhitelisted('host-a', '/w/a.report.json')).toBe(true);
  await flush();
  expect(JSON.parse(stored.get('gui-file-whitelist-v1:host-a')!)).toEqual(['report.json']);
});

test('persisted whitelist loads on cold start without overriding a newer authoritative preload', async () => {
  stored.set('gui-file-whitelist-v1:host-c', JSON.stringify(['eficy', 'bad/ext']));
  stored.set('gui-file-whitelist-v1:host-d', JSON.stringify(['eficy']));
  const hints = await import('./gui-file-hints');

  hints.primeGuiFileWhitelist('host-c');
  await flush();
  expect(hints.guiFileWhitelisted('host-c', '/w/a.eficy')).toBe(true);
  expect(hints.guiFileWhitelisted('host-c', '/w/main.swift')).toBe(false);

  // Authoritative preload during this run beats stale persisted storage and seed calls.
  hints.setGuiFileWhitelist('host-d', []);
  hints.seedGuiFileWhitelist('host-d', ['eficy']);
  hints.primeGuiFileWhitelist('host-d');
  await flush();
  expect(hints.guiFileWhitelisted('host-d', '/w/a.eficy')).toBe(false);
});
