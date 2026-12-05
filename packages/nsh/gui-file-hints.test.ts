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

test('answers are tri-state per Host, flip when the registry changes its answer, and persist', async () => {
  const hints = await import('./gui-file-hints');
  expect(hints.guiFileHint('host-a', '/w/kf.eficy')).toBeUndefined();
  hints.recordGuiFile('host-a', '/w/kf.eficy', true);
  hints.recordGuiFile('host-a', '/w/i18n.ts', false);
  expect(hints.guiFileHint('host-a', '/w/other.eficy')).toBe('gui');
  expect(hints.guiFileHint('host-a', '/w/app.ts')).toBe('source');
  expect(hints.guiFileHint('host-b', '/w/other.eficy')).toBeUndefined();
  // A newly installed plugin claiming .ts flips the remembered answer.
  hints.recordGuiFile('host-a', '/w/app.ts', true);
  expect(hints.guiFileHint('host-a', '/w/i18n.ts')).toBe('gui');
  await flush();
  expect(JSON.parse(stored.get('gui-file-hints-v2:host-a')!)).toEqual({ eficy: 'gui', ts: 'gui' });
});

test('a persisted answer loads for a cold start without overriding a newer in-run answer', async () => {
  stored.set('gui-file-hints-v2:host-c', JSON.stringify({ 'report.json': 'gui', ts: 'source', bad: 'x' }));
  const hints = await import('./gui-file-hints');
  hints.recordGuiFile('host-c', '/w/a.ts', true);
  hints.primeGuiFileHints('host-c'); await flush();
  expect(hints.guiFileHint('host-c', '/w/x.report.json')).toBe('gui');
  expect(hints.guiFileHint('host-c', '/w/a.ts')).toBe('gui');
  expect(hints.guiFileHint('host-c', '/w/x.bad')).toBeUndefined();
  await flush();
  expect(JSON.parse(stored.get('gui-file-hints-v2:host-c')!)).toEqual({ 'report.json': 'gui', ts: 'gui' });
});
