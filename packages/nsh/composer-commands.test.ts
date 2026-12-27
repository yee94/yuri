import { expect, test, vi } from 'vitest';
import { nativeCommandRows, shouldSubmitCommandOnSelection } from './composer-commands-model';
import { rankCommandsForQuery } from '../ui/src/lib/composer-autocomplete/slash-rank';
import { buildSlashCommandRows } from '../ui/src/lib/composer-autocomplete/rows';
import { androidChatComposerSurface, compactComposerPressGlowStyle, compactComposerPressStyle, nativeAutocompleteSurface, nativeComposerSurface } from './composer-surface';
import { androidFlatSurface, androidFloatingSurface, androidGlass } from './glass-surface';

const { appearance } = vi.hoisted(() => ({ appearance: { scheme: 'dark', reduced: false, platform: { os: 'android' } } }));
const colors: Record<string, string> = { background: '#141414', foreground: '#dedede', card: '#232323', border: '#434343' };

vi.mock('nsh', () => ({
  host: { params: {} },
  colorScheme: () => appearance.scheme,
  nativeComponent: () => () => null,
  platform: appearance.platform,
  reduceMotion: () => appearance.reduced,
  token: (name: string) => colors[name],
  signal: <T,>(initial: T) => { let value = initial; return Object.assign(() => value, { set: (next: T) => { value = next; } }); },
}));

const scope = { host: 'host', draft: 'draft', directory: '/workspace' };
const t = (key: string) => key;
test('300 Host commands retain Web fuzzy ordering, rows, labels and icons without truncation', () => {
  const catalog = Array.from({ length: 300 }, (_, index) => ({ name: `task-${index}`, description: `Describe ${index}`, scope: 'project' }));
  const all = nativeCommandRows(catalog, '', scope, t);
  expect(all).toHaveLength(316);
  for (const query of ['', 'tsk2', 'Describe 29', 'model', 'no-match-ever']) {
    const actual = nativeCommandRows(catalog, query, scope, t);
    const ranked = rankCommandsForQuery(all.map(row => row.command), query);
    expect(actual.map(row => row.command)).toEqual(ranked);
    expect(actual.map(row => row.presentation)).toEqual(buildSlashCommandRows(ranked, { skill: t('chat.commandAutocomplete.badge.skill'), command: t('chat.commandAutocomplete.badge.command'), system: t('chat.commandAutocomplete.badge.system') }));
    expect(actual.every(row => row.scope !== scope && row.scope.host === scope.host)).toBe(true);
  }
});
test('skills are not slash commands, local names win, and unknown Host reserved names never auto-run', () => {
  const rows = nativeCommandRows([{ name: 'skill-only', source: 'skill' }, { name: 'model' }, { name: 'compact', isBuiltIn: true }, { name: 'btw' }], '', scope, t);
  expect(rows.some(row => row.command.name === 'skill-only')).toBe(false);
  expect(rows.filter(row => row.command.name === 'model')).toHaveLength(1);
  for (const row of rows) {
    expect(shouldSubmitCommandOnSelection(row.command, false)).toBe(false);
    expect(shouldSubmitCommandOnSelection(row.command, true)).toBe(row.command.id === 'yuri:model');
  }
});
test('mobile local catalog follows session, message and unsent-draft context without relabeling Host commands', () => {
  const host = ['init', 'new', 'undo', 'redo', 'fork', 'timeline', 'compact', 'btw', 'model', 'summary', 'workspace-review', 'craft-goal', 'catch-up', 'debug', 'weigh', 'explore'].map(name => ({ name: name.toUpperCase(), isBuiltIn: true }));
  const names = (context: Parameters<typeof nativeCommandRows>[4]) => nativeCommandRows([...host, { name: 'goal' }], '', scope, t, context);
  const draft = names({ hasSession: false, hasMessages: false, hasNewDraft: true });
  expect(draft.filter(row => row.command.source === 'yuri').map(row => row.command.name).sort()).toEqual(['delegate', 'new', 'model', 'compact', 'workspace-review', 'craft-goal', 'catch-up', 'debug', 'weigh', 'explore'].sort());
  expect(draft.some(row => row.command.name === 'summary' || row.command.name === 'init')).toBe(false);
  const empty = names({ hasSession: true, hasMessages: false, hasNewDraft: false });
  expect(empty.filter(row => row.command.source === 'yuri')).toHaveLength(17);
  expect(empty.find(row => row.command.name === 'init')?.command.id).toBe('yuri:init');
  const session = names({ hasSession: true, hasMessages: true, hasNewDraft: false });
  expect(session.some(row => row.command.name === 'init')).toBe(false);
  expect(session.find(row => row.command.name === 'goal')?.command.source).toBe('opencode');
  expect(session.some(row => row.command.name === 'reload')).toBe(false);
  const allActions = ['new', 'undo', 'redo', 'fork', 'timeline', 'compact', 'btw', 'model'] as const;
  for (const row of session) {
    expect(shouldSubmitCommandOnSelection(row.command, false, allActions)).toBe(false);
    expect(shouldSubmitCommandOnSelection({ ...row.command, id: `opencode:${row.command.name}`, source: 'opencode' }, true, allActions)).toBe(false);
    expect(shouldSubmitCommandOnSelection(row.command, true, allActions)).toBe(['new', 'undo', 'redo', 'fork', 'compact', 'btw', 'model'].includes(row.command.name));
  }
});
test('each surface owns native Liquid Glass with transparent content contract', () => {
  for (const surface of [nativeComposerSurface, nativeAutocompleteSurface]) {
    expect(surface.glassEffect).toBe('regular'); expect(surface.backgroundColor).toBe('transparent');
  }
});

test('Android glass requests a single native plate with opaque fallback and leaves project cards opaque', () => {
  androidGlass.set(true);
  try {
    for (const scheme of ['dark', 'light']) {
      appearance.scheme = scheme;
      const surface = androidChatComposerSurface();
      expect(surface).toMatchObject({ glassEffect: 'regular', backgroundColor: '#232323' });
      expect(androidChatComposerSurface(true).backgroundColor).toBe('transparent');
      expect(androidChatComposerSurface(true).glassEffect).toBeUndefined();
      expect(surface.borderColor).not.toBe('transparent');
      expect(surface.backdropFilter).toBe('none');
      expect(androidFloatingSurface().glassEffect).toBe('regular');
      expect(androidFlatSurface().glassEffect).toBe('none');
      expect(androidFloatingSurface('#dedede').backgroundColor).toBe('#dedede');
      expect(androidFlatSurface().backgroundColor).toBe('#232323');
    }
  } finally { androidGlass.set(false); appearance.scheme = 'dark'; }
});

test('Android composer stays flat with the mobile Web solid background in both themes', () => {
  expect(androidChatComposerSurface()).toMatchObject({
    borderRadius: nativeComposerSurface.borderRadius,
    backgroundColor: 'color-mix(in srgb, #141414, #dedede 8%)',
    borderWidth: 0.5,
    borderColor: 'transparent',
    glassEffect: 'none',
    backdropFilter: 'none',
  });
  expect(androidChatComposerSurface().backgroundImage).toBeUndefined();
  appearance.scheme = 'light';
  expect(androidChatComposerSurface()).toMatchObject({ backgroundColor: '#141414', borderColor: 'color-mix(in srgb, #434343 50%, transparent)', backdropFilter: 'none' });
  appearance.scheme = 'dark';
});

test('flat Android surfaces keep only the theme hairline, with no raised edge', () => {
  expect(androidFlatSurface()).toMatchObject({
    backgroundColor: '#232323',
    borderWidth: 0.5,
    borderColor: 'color-mix(in srgb, #434343 50%, transparent)',
    backdropFilter: 'none',
    glassEffect: 'none',
  });
  expect(androidFlatSurface().borderTopColor).toBeUndefined();
  expect(androidFlatSurface().backgroundImage).toBeUndefined();
  expect(androidFlatSurface('#dedede')).toMatchObject({ backgroundColor: '#dedede' });
});

test('floating controls keep a solid theme fill and read as raised through a quiet static edge on Android', () => {
  expect(androidFloatingSurface()).toMatchObject({
    backgroundColor: '#232323',
    borderWidth: 0.5,
    borderColor: 'color-mix(in srgb, #dedede 12%, transparent)',
    borderTopColor: 'color-mix(in srgb, #dedede 20%, transparent)',
    backdropFilter: 'none',
    glassEffect: 'none',
  });
  // The sheen is paint, not a blur: no filter of any kind reaches the Android renderer.
  expect(androidFloatingSurface().backgroundImage).toMatch(/^linear-gradient\(to bottom, color-mix\(in srgb, #dedede 4%, transparent\), transparent 24px\)$/);
  expect(androidFloatingSurface().filter).toBeUndefined();
  expect(androidFloatingSurface('#dedede')).toMatchObject({ backgroundColor: '#dedede', backdropFilter: 'none' });
  appearance.scheme = 'light';
  // Light fills sit on a near-white page: no white edge or sheen may erase the outline.
  expect(androidFloatingSurface()).toMatchObject({
    borderColor: 'color-mix(in srgb, #dedede 16%, transparent)',
    borderBottomColor: 'color-mix(in srgb, #dedede 24%, transparent)',
  });
  expect(androidFloatingSurface().borderTopColor).toBeUndefined();
  expect(androidFloatingSurface().backgroundImage).toBeUndefined();
  appearance.scheme = 'dark';
  appearance.platform.os = 'ios';
  expect(androidFloatingSurface()).toEqual({});
  expect(androidFlatSurface()).toEqual({});
  appearance.platform.os = 'android';
});

test('Android autocomplete panels replace the shared glass with a solid fill', () => {
  expect({ ...nativeAutocompleteSurface, ...androidFloatingSurface() }).toMatchObject({ backgroundColor: '#232323', borderWidth: 0.5, backdropFilter: 'none', glassEffect: 'none' });
});

test('compact composer press adds spring swell and luminous highlight while keeping Android free of blurred shadows', () => {
  appearance.scheme = 'dark';
  appearance.reduced = false;
  appearance.platform.os = 'ios';
  const iosResting = compactComposerPressStyle(false);
  expect(iosResting).toMatchObject({ transform: [{ scaleX: 1 }, { scaleY: 1 }], transitionProperty: 'transform' });
  const iosPressed = compactComposerPressStyle(true);
  expect(iosPressed).toMatchObject({ transform: [{ scaleX: 1.028 }, { scaleY: 1.055 }], glassTintColor: 'rgba(255, 255, 255, 0.16)' });
  expect(typeof iosPressed.boxShadow).toBe('string');

  const glow = compactComposerPressGlowStyle(true, 32);
  expect(glow).toMatchObject({ opacity: 1, pointerEvents: 'none', transform: [{ scale: 1 }] });
  expect(glow.backgroundImage).toContain('at 32% 36%');
  expect(compactComposerPressGlowStyle(false, 95)).toMatchObject({ opacity: 0, transform: [{ scale: 0.9 }] });
  expect(compactComposerPressGlowStyle(false, 95).backgroundImage).toContain('at 86% 36%');

  appearance.platform.os = 'android';
  const androidPressed = compactComposerPressStyle(true);
  expect(androidPressed).toMatchObject({
    transform: [{ scaleX: 1.028 }, { scaleY: 1.055 }],
    backgroundColor: 'color-mix(in srgb, #141414, #dedede 14%)',
    borderColor: 'rgba(255, 255, 255, 0.28)',
  });
  expect(androidPressed.boxShadow).toBeUndefined();
  expect(androidPressed.glassTintColor).toBeUndefined();

  const shellGlow = compactComposerPressGlowStyle(true, 50, { shellMode: true });
  expect(shellGlow.backgroundImage).toContain('rgba(251, 191, 36, 0.30)');

  appearance.reduced = true;
  expect(compactComposerPressStyle(true).transform).toBeUndefined();
  expect(compactComposerPressGlowStyle(true, 50).transform).toBeUndefined();
  appearance.reduced = false;
});
