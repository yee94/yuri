import { describe, expect, it, vi } from 'vitest';

vi.mock('nsh', () => {
  const signal = <T>(initial: T) => {
    let value = initial;
    const fn = (() => value) as (() => T) & { set(next: T): void };
    fn.set = next => {
      value = next;
    };
    return fn;
  };
  return {
    keymap: { bind: () => () => {} },
    platform: { os: 'macos' },
    signal,
    Storage: { getItem: async () => null, setItem: async () => {} },
    untracked: <T>(fn: () => T) => fn(),
  };
});
vi.mock('./state', () => ({ captureHostRequest: () => async () => ({}) }));

import { getEffectiveGuiCommandCombos, resolveDesktopGuiCommandBindings } from './desktop-gui-command-shortcuts';
import { readGuiCommandShortcuts, readGuiPluginDocumentIntent, type GuiCommandShortcutWire } from './gui-plugin-preview';

const id = (pluginId: string, commandId: string) => `gui-plugin:${JSON.stringify([pluginId, commandId])}`;
const command = (pluginId: string, commandId: string, over: Partial<GuiCommandShortcutWire> = {}): GuiCommandShortcutWire => ({
  id: id(pluginId, commandId),
  pluginId,
  commandId,
  label: commandId,
  defaultCombo: '',
  priority: 0,
  ...over,
});

describe('getEffectiveGuiCommandCombos', () => {
  it('uses Command.bind by default and normalizes it', () => {
    expect(getEffectiveGuiCommandCombos(command('p', 'c', { defaultCombo: 'Cmd+M' }), {})).toEqual(['mod+m']);
    expect(getEffectiveGuiCommandCombos(command('p', 'c'), {})).toEqual([]);
  });

  it('prefers saved overrides, supports unassign and ignores unusable overrides', () => {
    const c = command('p', 'c', { defaultCombo: 'mod+m' });
    expect(getEffectiveGuiCommandCombos(c, { [c.id]: 'mod+shift+k mod+alt+k' })).toEqual(['mod+shift+k', 'mod+alt+k']);
    expect(getEffectiveGuiCommandCombos(c, { [c.id]: '__unassigned__' })).toEqual([]);
    expect(getEffectiveGuiCommandCombos(c, { [c.id]: '+' })).toEqual(['mod+m']);
    expect(getEffectiveGuiCommandCombos(command('p', 'free'), { [id('p', 'free')]: 'mod+shift+u' })).toEqual(['mod+shift+u']);
  });
});

describe('resolveDesktopGuiCommandBindings', () => {
  it('binds a free Command.bind combo to an NSH keystroke', () => {
    const { bindings, shadowedBuiltinCombos } = resolveDesktopGuiCommandBindings([command('memo', 'open', { defaultCombo: 'mod+m' })], {}, true);
    expect(bindings.map(b => [b.command.commandId, b.combo, b.keystroke, b.requiresModifier])).toEqual([['open', 'mod+m', 'mod+m', true]]);
    expect(shadowedBuiltinCombos.size).toBe(0);
  });

  it('lets built-in defaults win ties and equal priority', () => {
    const { bindings } = resolveDesktopGuiCommandBindings([command('memo', 'palette', { defaultCombo: 'mod+p' })], {}, true);
    expect(bindings).toEqual([]);
  });

  it('lets a higher priority command shadow the built-in default', () => {
    const { bindings, shadowedBuiltinCombos } = resolveDesktopGuiCommandBindings([command('memo', 'palette', { defaultCombo: 'mod+p', priority: 1 })], {}, true);
    expect(bindings.map(b => b.command.commandId)).toEqual(['palette']);
    expect([...shadowedBuiltinCombos]).toEqual(['mod+p']);
  });

  it('lets a user-saved built-in override beat plugin priority and a saved plugin override beat built-ins', () => {
    const high = command('memo', 'x', { defaultCombo: 'mod+shift+k', priority: 100 });
    expect(resolveDesktopGuiCommandBindings([high], { open_command_palette: 'mod+shift+k' }, true).bindings).toEqual([]);
    const plain = command('memo', 'y');
    const out = resolveDesktopGuiCommandBindings([plain], { [plain.id]: 'mod+p' }, true);
    expect(out.bindings.map(b => b.combo)).toEqual(['mod+p']);
    expect([...out.shadowedBuiltinCombos]).toEqual(['mod+p']);
  });

  it('resolves plugin-vs-plugin conflicts by priority then stable id', () => {
    const a = command('a', 'run', { defaultCombo: 'mod+k' });
    const b = command('b', 'run', { defaultCombo: 'mod+k' });
    expect(resolveDesktopGuiCommandBindings([b, a], {}, true).bindings.map(x => x.command.pluginId)).toEqual(['a']);
    const b2 = command('b', 'run', { defaultCombo: 'mod+k', priority: 5 });
    expect(resolveDesktopGuiCommandBindings([a, b2], {}, true).bindings.map(x => x.command.pluginId)).toEqual(['b']);
  });

  it('skips scoped commands, reserved shell combos and unassigned commands', () => {
    const out = resolveDesktopGuiCommandBindings(
      [
        command('p', 'scoped', { defaultCombo: 'mod+k', scope: '.editor' }),
        command('p', 'quit', { defaultCombo: 'mod+q', priority: 10 }),
        command('p', 'off', { defaultCombo: 'mod+u' }),
      ],
      { [id('p', 'off')]: '__unassigned__' },
      true,
    );
    expect(out.bindings).toEqual([]);
  });

  it('marks bare keys as editable-yielding unless they use mod/ctrl/alt', () => {
    const out = resolveDesktopGuiCommandBindings(
      [command('p', 'bare', { defaultCombo: 'g' }), command('p', 'shifted', { defaultCombo: 'shift+g' }), command('p', 'mod', { defaultCombo: 'mod+g' })],
      {},
      true,
    );
    expect(Object.fromEntries(out.bindings.map(b => [b.command.commandId, b.requiresModifier]))).toEqual({ bare: false, shifted: false, mod: true });
  });
});

describe('wire validation', () => {
  it('reads command intent and drops forged shortcut rows', () => {
    expect(readGuiPluginDocumentIntent({ kind: 'command', pluginId: 'memo', commandId: 'open' })).toEqual({ kind: 'command', pluginId: 'memo', commandId: 'open' });
    expect(() => readGuiPluginDocumentIntent({ kind: 'command', pluginId: 'memo' })).toThrow('GUI_PLUGIN_INVALID_INPUT');
    expect(() => readGuiPluginDocumentIntent({ kind: 'command', pluginId: 'memo', commandId: 'open', extra: 1 })).toThrow('GUI_PLUGIN_INVALID_INPUT');
    const good = command('memo', 'open', { defaultCombo: 'mod+m', editable: true });
    expect(readGuiCommandShortcuts([good, { ...good, id: 'gui-plugin:forged' }, null, { ...good, defaultCombo: 5 }])).toEqual([good]);
    expect(readGuiCommandShortcuts('nope')).toEqual([]);
  });
});
