import {
  DESKTOP_SHORTCUT_ACTIONS,
  desktopShortcutCombosConflict,
  getDesktopShortcutOverride,
  getEffectiveDesktopShortcutCombos,
  isDesktopMac,
  isDesktopUnassignedShortcut,
  isValidDesktopShortcutCombo,
  normalizeDesktopCombo,
  shortcutComboToNshKeystroke,
  type DesktopShortcutCombo,
} from './desktop-shortcut-registry';
import type { GuiCommandShortcutWire } from './gui-plugin-preview';

/** Shell-owned combos a plugin `Command.bind` can never take (quit protection, classic help fallback). */
const RESERVED_COMBOS: ReadonlySet<string> = new Set(['mod+q', 'mod+shift+/']);
const FOCUS_BYPASS_MODIFIERS: readonly string[] = ['mod', 'ctrl', 'alt'];

export interface DesktopGuiCommandBinding {
  command: GuiCommandShortcutWire;
  combo: DesktopShortcutCombo;
  keystroke: string;
  /** Bare keys (no mod/ctrl/alt) yield to text inputs unless the command opts in with `editable`. */
  requiresModifier: boolean;
}

export interface DesktopGuiCommandResolution {
  bindings: readonly DesktopGuiCommandBinding[];
  /** Built-in combos taken over by a plugin command that outranks them (user override or higher priority). */
  shadowedBuiltinCombos: ReadonlySet<DesktopShortcutCombo>;
}

/**
 * Effective combos of a plugin command, mirroring `getEffectiveShortcutCombos` on web:
 * a saved override (keyed by `gui-plugin:[pluginId,commandId]`) wins, `__unassigned__` unbinds, otherwise `Command.bind`.
 */
export function getEffectiveGuiCommandCombos(
  command: Pick<GuiCommandShortcutWire, 'id' | 'defaultCombo'>,
  overrides: Readonly<Record<string, DesktopShortcutCombo>>,
): DesktopShortcutCombo[] {
  const override = overrides[command.id];
  if (typeof override === 'string') {
    if (isDesktopUnassignedShortcut(override)) return [];
    const combos = [
      ...new Set(
        override.split(/\s+/).filter(Boolean).map(normalizeDesktopCombo).filter(isValidDesktopShortcutCombo),
      ),
    ];
    if (combos.length > 0) return combos;
  }
  const fallback = command.defaultCombo.trim();
  if (!fallback) return [];
  const normalized = normalizeDesktopCombo(fallback);
  return isValidDesktopShortcutCombo(normalized) && !isDesktopUnassignedShortcut(normalized) ? [normalized] : [];
}

type Candidate = {
  kind: 'builtin' | 'plugin';
  id: string;
  combo: DesktopShortcutCombo;
  customized: boolean;
  priority: number;
  command?: GuiCommandShortcutWire;
};

/** Same ordering as web `compileShortcutBindings`: user-saved, priority, built-in before plugin, stable id. */
function compareCandidates(a: Candidate, b: Candidate): number {
  return (
    Number(b.customized) - Number(a.customized) ||
    b.priority - a.priority ||
    Number(a.kind === 'plugin') - Number(b.kind === 'plugin') ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/**
 * Decides which plugin `Command.bind` shortcuts the NSH desktop shell binds and which built-in combos they shadow.
 * Commands with an `scope` focus selector are DOM-only and are never bound natively.
 */
export function resolveDesktopGuiCommandBindings(
  commands: readonly GuiCommandShortcutWire[],
  overrides: Readonly<Record<string, DesktopShortcutCombo>>,
  mac = isDesktopMac(),
): DesktopGuiCommandResolution {
  const builtins: Candidate[] = [];
  for (const action of DESKTOP_SHORTCUT_ACTIONS) {
    if (action.context === 'terminal') continue;
    const customized = getDesktopShortcutOverride(action.id, overrides) !== undefined;
    for (const combo of getEffectiveDesktopShortcutCombos(action, overrides)) {
      builtins.push({ kind: 'builtin', id: action.id, combo, customized, priority: 0 });
    }
  }

  const plugins: Candidate[] = [];
  for (const command of commands) {
    if (command.scope) continue;
    const customized = typeof overrides[command.id] === 'string' && !isDesktopUnassignedShortcut(overrides[command.id]!);
    for (const combo of getEffectiveGuiCommandCombos(command, overrides)) {
      if (RESERVED_COMBOS.has(combo)) continue;
      plugins.push({ kind: 'plugin', id: command.id, combo, customized, priority: command.priority, command });
    }
  }

  const bindings: DesktopGuiCommandBinding[] = [];
  const shadowed = new Set<DesktopShortcutCombo>();
  for (const candidate of plugins) {
    const conflicts = [...builtins, ...plugins].filter(
      other => other !== candidate && desktopShortcutCombosConflict(other.combo, candidate.combo, mac),
    );
    if (conflicts.some(other => compareCandidates(other, candidate) < 0)) continue;
    const keystroke = shortcutComboToNshKeystroke(candidate.combo);
    if (!keystroke) continue;
    for (const other of conflicts) if (other.kind === 'builtin') shadowed.add(other.combo);
    bindings.push({
      command: candidate.command!,
      combo: candidate.combo,
      keystroke,
      requiresModifier: candidate.combo.split('+').slice(0, -1).some(part => FOCUS_BYPASS_MODIFIERS.includes(part)),
    });
  }
  return { bindings, shadowedBuiltinCombos: shadowed };
}
