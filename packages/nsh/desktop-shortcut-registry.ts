import { keymap, platform, signal, Storage, untracked, type KeyBindingOptions, type KeyEvent } from 'nsh';
import type { GuiPluginCommandShortcut } from './gui-plugin-preview';
import { resolveActiveHostRuntime, type ActiveHostRuntime, type CapturedHostOperation } from './state';

export type DesktopShortcutModifier = 'mod' | 'shift' | 'alt' | 'option' | 'ctrl';
export type DesktopShortcutCombo = string;

export const DESKTOP_UNASSIGNED_SHORTCUT: DesktopShortcutCombo = '__unassigned__';
export const DESKTOP_SHORTCUT_COMBO_SEPARATOR = ' ';

const SHORTCUT_OVERRIDES_STORAGE_KEY = 'yuri.nsh.desktop.shortcutOverrides.v1';

export interface DesktopShortcutAction {
  id: string;
  defaultCombo: DesktopShortcutCombo;
  defaultAliases?: readonly DesktopShortcutCombo[];
  label: string;
  description?: string;
  pluginId?: string;
  customizable?: boolean;
  context?: 'terminal';
}

export function guiPluginShortcutToDesktopAction(
  shortcut: GuiPluginCommandShortcut,
): DesktopShortcutAction {
  return {
    id: shortcut.id,
    defaultCombo: shortcut.defaultCombo,
    label: shortcut.label,
    ...(shortcut.description ? { description: shortcut.description } : {}),
    pluginId: shortcut.pluginId,
    customizable: true,
  };
}

const MODIFIER_KEY_MAP: Readonly<Record<string, DesktopShortcutModifier>> = {
  mod: 'mod',
  shift: 'shift',
  alt: 'alt',
  option: 'alt',
  opt: 'alt',
  ctrl: 'ctrl',
  control: 'ctrl',
  meta: 'mod',
  cmd: 'mod',
  command: 'mod',
};

const MODIFIER_PRIORITY: readonly DesktopShortcutModifier[] = ['mod', 'ctrl', 'shift', 'alt'];

const KEY_LABEL_MAP: Readonly<Record<string, string>> = {
  comma: ',',
  period: '.',
  enter: 'Enter',
  escape: 'Esc',
  tab: 'Tab',
  space: 'Space',
  backspace: '⌫',
  delete: '⌦',
  arrowup: '↑',
  arrowdown: '↓',
  arrowleft: '←',
  arrowright: '→',
  up: '↑',
  down: '↓',
  left: '←',
  right: '→',
  home: 'Home',
  end: 'End',
  pageup: 'Page Up',
  pagedown: 'Page Down',
  backtick: '`',
  grave: '`',
  '=': '=',
  equal: '=',
  plus: '+',
  minus: '-',
  '-': '-',
};

const NSH_KEY_MAP: Readonly<Record<string, string>> = {
  comma: ',',
  period: '.',
  backtick: '`',
  grave: '`',
  arrowup: 'up',
  arrowdown: 'down',
  arrowleft: 'left',
  arrowright: 'right',
  equal: 'plus',
  '=': 'plus',
  '+': 'plus',
  minus: 'minus',
  '-': 'minus',
  enter: 'enter',
  escape: 'escape',
  tab: 'tab',
  space: 'space',
  backspace: 'backspace',
  delete: 'delete',
  home: 'home',
  end: 'end',
  pageup: 'pageup',
  pagedown: 'pagedown',
};

const SHIFTED_KEY_BASE_MAP: Readonly<Record<string, string>> = {
  '{': '[',
  '}': ']',
  ':': ';',
  '"': "'",
  '<': ',',
  '>': '.',
  '?': '/',
  '|': '\\',
  '~': '`',
  '!': '1',
  '@': '2',
  '#': '3',
  '$': '4',
  '%': '5',
  '^': '6',
  '&': '7',
  '*': '8',
  '(': '9',
  ')': '0',
};

const MODIFIER_ONLY_KEYS = new Set([
  'shift',
  'control',
  'ctrl',
  'alt',
  'option',
  'meta',
  'command',
  'super',
  'os',
]);

/** Actions folded into another one; saved overrides for legacy ids still apply. */
const LEGACY_SHORTCUT_IDS: Readonly<Record<string, readonly string[]>> = {
  toggle_terminal: ['toggle_bottom_panel'],
};

/**
 * Canonical desktop shortcut catalog aligned with `packages/ui/src/lib/shortcuts.ts`.
 * IDs, default combos, aliases, and legacy IDs share the exact wire format stored in
 * `/api/config/settings` (`shortcutOverrides`).
 */
export const DESKTOP_SHORTCUT_ACTIONS: readonly DesktopShortcutAction[] = [
  {
    id: 'open_command_palette',
    defaultCombo: 'mod+p',
    label: 'Open command palette',
    customizable: true,
  },
  {
    id: 'find_in_conversation',
    defaultCombo: 'mod+f',
    label: 'Search loaded conversation',
    customizable: true,
  },
  {
    id: 'focus_input',
    defaultCombo: 'mod+i',
    label: 'Focus input',
    customizable: true,
  },
  {
    id: 'open_settings',
    defaultCombo: 'mod+comma',
    label: 'Open settings',
    customizable: true,
  },
  {
    id: 'toggle_terminal',
    defaultCombo: 'ctrl+backtick',
    defaultAliases: ['mod+j'],
    label: 'Toggle terminal',
    customizable: true,
  },
  {
    id: 'toggle_terminal_expanded',
    defaultCombo: 'mod+shift+j',
    label: 'Toggle terminal expanded',
    customizable: true,
  },
  {
    id: 'new_terminal_tab',
    defaultCombo: 'mod+t',
    label: 'New terminal tab',
    customizable: true,
    context: 'terminal',
  },
  {
    id: 'open_new_terminal',
    defaultCombo: 'mod+shift+backtick',
    label: 'Open new terminal',
    customizable: true,
  },
  {
    id: 'previous_terminal_tab',
    defaultCombo: 'mod+shift+[',
    label: 'Previous terminal tab',
    customizable: true,
    context: 'terminal',
  },
  {
    id: 'next_terminal_tab',
    defaultCombo: 'mod+shift+]',
    label: 'Next terminal tab',
    customizable: true,
    context: 'terminal',
  },
  {
    id: 'toggle_sidebar',
    defaultCombo: 'mod+b',
    label: 'Toggle sidebar',
    customizable: true,
  },
  {
    id: 'toggle_prompt_navigator',
    defaultCombo: 'mod+alt+p',
    label: 'Toggle prompt navigator',
    customizable: true,
  },
  {
    id: 'toggle_right_sidebar',
    defaultCombo: 'mod+alt+b',
    defaultAliases: ['mod+\\'],
    label: 'Toggle review panel',
    customizable: true,
  },
  {
    id: 'open_right_sidebar_git',
    defaultCombo: 'mod+shift+g',
    label: 'Open right sidebar Git tab',
    customizable: true,
  },
  {
    id: 'open_right_sidebar_files',
    defaultCombo: 'mod+shift+f',
    label: 'Open right sidebar Files tab',
    customizable: true,
  },
  {
    id: 'open_browser_panel',
    defaultCombo: 'mod+l',
    label: 'Open browser panel',
    customizable: true,
  },
  {
    id: 'cycle_right_sidebar_tab',
    defaultCombo: 'mod+alt+shift+r',
    label: 'Cycle right sidebar tab',
    customizable: true,
  },
  {
    id: 'close_context_panel_tab',
    defaultCombo: 'mod+w',
    label: 'Close context panel tab',
    customizable: true,
  },
  {
    id: 'previous_session',
    defaultCombo: 'mod+shift+[',
    defaultAliases: ['mod+arrowup'],
    label: 'Previous session',
    customizable: true,
  },
  {
    id: 'next_session',
    defaultCombo: 'mod+shift+]',
    defaultAliases: ['mod+arrowdown'],
    label: 'Next session',
    customizable: true,
  },
  {
    id: 'move_session_up',
    defaultCombo: 'mod+shift+arrowup',
    label: 'Move session up',
    customizable: true,
  },
  {
    id: 'move_session_down',
    defaultCombo: 'mod+shift+arrowdown',
    label: 'Move session down',
    customizable: true,
  },
  {
    id: 'archive_session',
    defaultCombo: 'mod+shift+backspace',
    label: 'Archive session',
    customizable: true,
  },
  {
    id: 'new_window',
    defaultCombo: 'mod+shift+n',
    label: 'New window',
    customizable: true,
  },
  {
    id: 'new_chat',
    defaultCombo: 'mod+n',
    label: 'New session',
    customizable: true,
  },
  {
    id: 'new_chat_worktree',
    defaultCombo: 'mod+shift+alt+n',
    label: 'New worktree draft',
    customizable: true,
  },
  {
    id: 'new_mini_chat',
    defaultCombo: 'mod+alt+n',
    label: 'New Mini Chat window',
    customizable: true,
  },
  {
    id: 'open_help',
    defaultCombo: 'mod+.',
    label: 'Open keyboard shortcuts',
    customizable: true,
  },
  {
    id: 'toggle_services_menu',
    defaultCombo: 'mod+shift+s',
    label: 'Toggle services menu',
    customizable: true,
  },
  {
    id: 'open_usage',
    defaultCombo: 'mod+shift+c',
    label: 'Open usage',
    customizable: true,
  },
  {
    id: 'cycle_services_tab',
    defaultCombo: 'mod+alt+shift+s',
    label: 'Cycle services tab',
    customizable: true,
  },
  {
    id: 'cycle_theme',
    defaultCombo: 'mod+/',
    label: 'Cycle theme',
    customizable: true,
  },
  {
    id: 'zoom_in',
    defaultCombo: 'mod+=',
    label: 'Zoom in',
    customizable: true,
  },
  {
    id: 'zoom_out',
    defaultCombo: 'mod+-',
    label: 'Zoom out',
    customizable: true,
  },
  {
    id: 'zoom_reset',
    defaultCombo: 'mod+0',
    label: 'Reset zoom',
    customizable: true,
  },
  {
    id: 'leader_key',
    defaultCombo: 'ctrl+x',
    label: 'Leader key',
    customizable: true,
  },
  {
    id: 'open_model_selector',
    defaultCombo: 'mod+shift+m',
    label: 'Open model selector',
    customizable: true,
  },
  {
    id: 'cycle_thinking_variant',
    defaultCombo: 'mod+t',
    label: 'Cycle thinking variant',
    customizable: true,
  },
  {
    id: 'cycle_agent',
    defaultCombo: 'tab',
    label: 'Cycle agent',
    customizable: true,
  },
  {
    id: 'toggle_sidebar_view',
    defaultCombo: 'mod+e',
    label: 'Toggle sidebar view',
    customizable: true,
  },
  {
    id: 'toggle_dictation',
    defaultCombo: 'mod+shift+d',
    label: 'Toggle voice dictation',
    customizable: true,
  },
  {
    id: 'abort_run',
    defaultCombo: 'escape',
    label: 'Abort active run',
  },
  {
    id: 'switch_tab_1',
    defaultCombo: 'mod+1',
    label: 'Switch to visible session 1',
  },
  {
    id: 'switch_tab_2',
    defaultCombo: 'mod+2',
    label: 'Switch to visible session 2',
  },
  {
    id: 'switch_tab_3',
    defaultCombo: 'mod+3',
    label: 'Switch to visible session 3',
  },
  {
    id: 'switch_tab_4',
    defaultCombo: 'mod+4',
    label: 'Switch to visible session 4',
  },
  {
    id: 'switch_tab_5',
    defaultCombo: 'mod+5',
    label: 'Switch to visible session 5',
  },
  {
    id: 'switch_tab_6',
    defaultCombo: 'mod+6',
    label: 'Switch to visible session 6',
  },
  {
    id: 'switch_tab_7',
    defaultCombo: 'mod+7',
    label: 'Switch to visible session 7',
  },
  {
    id: 'switch_tab_8',
    defaultCombo: 'mod+8',
    label: 'Switch to visible session 8',
  },
  {
    id: 'switch_tab_9',
    defaultCombo: 'mod+9',
    label: 'Switch to visible session 9',
  },
  {
    id: 'switch_assistant_1',
    defaultCombo: 'mod+shift+1',
    label: 'Switch to assistant 1',
    customizable: true,
  },
  {
    id: 'switch_assistant_2',
    defaultCombo: 'mod+shift+2',
    label: 'Switch to assistant 2',
    customizable: true,
  },
  {
    id: 'switch_assistant_3',
    defaultCombo: 'mod+shift+3',
    label: 'Switch to assistant 3',
    customizable: true,
  },
  {
    id: 'switch_assistant_4',
    defaultCombo: 'mod+shift+4',
    label: 'Switch to assistant 4',
    customizable: true,
  },
] as const;

const ACTIONS_BY_ID = new Map(DESKTOP_SHORTCUT_ACTIONS.map(action => [action.id, action]));

export function isDesktopMac(): boolean {
  return platform?.os === 'macos';
}

export function isDesktopUnassignedShortcut(combo: DesktopShortcutCombo): boolean {
  return combo.trim().toLowerCase() === DESKTOP_UNASSIGNED_SHORTCUT;
}

export function keyToDesktopShortcutToken(key: string): string {
  const lowered = key.toLowerCase();
  if (lowered === ',') return 'comma';
  if (lowered === '.') return 'period';
  if (lowered === ' ') return 'space';
  if (lowered === 'esc') return 'escape';
  if (lowered === '+') return 'plus';
  if (lowered === '-' || lowered === '_') return 'minus';
  if (lowered === 'arrowup' || lowered === 'up') return 'arrowup';
  if (lowered === 'arrowdown' || lowered === 'down') return 'arrowdown';
  if (lowered === 'arrowleft' || lowered === 'left') return 'arrowleft';
  if (lowered === 'arrowright' || lowered === 'right') return 'arrowright';
  if (lowered === '`') return 'backtick';
  return SHIFTED_KEY_BASE_MAP[lowered] ?? lowered;
}

export function normalizeDesktopCombo(combo: DesktopShortcutCombo): DesktopShortcutCombo {
  if (isDesktopUnassignedShortcut(combo)) {
    return DESKTOP_UNASSIGNED_SHORTCUT;
  }

  const rawParts = combo
    .toLowerCase()
    .trim()
    .split('+')
    .map(part => part.trim())
    .filter(Boolean);

  const modifiers = new Set<DesktopShortcutModifier>();
  let key = '';

  for (const rawPart of rawParts) {
    const part =
      rawPart === ','
        ? 'comma'
        : rawPart === '.'
          ? 'period'
          : rawPart === '`'
            ? 'backtick'
            : rawPart === 'up'
              ? 'arrowup'
              : rawPart === 'down'
                ? 'arrowdown'
                : rawPart === 'left'
                  ? 'arrowleft'
                  : rawPart === 'right'
                    ? 'arrowright'
                    : rawPart;
    const modifier = MODIFIER_KEY_MAP[part];
    if (modifier) {
      modifiers.add(modifier);
      continue;
    }
    key = part;
  }

  const orderedModifiers = MODIFIER_PRIORITY.filter(mod => modifiers.has(mod));
  return [...orderedModifiers, key].filter(Boolean).join('+');
}

function parseDesktopShortcut(combo: DesktopShortcutCombo): {
  modifiers: Set<DesktopShortcutModifier>;
  key: string;
} {
  if (isDesktopUnassignedShortcut(combo)) {
    return { modifiers: new Set(), key: DESKTOP_UNASSIGNED_SHORTCUT };
  }
  const normalized = normalizeDesktopCombo(combo);
  const parts = normalized.split('+').filter(Boolean);
  const modifiers = new Set<DesktopShortcutModifier>();
  let key = '';
  for (const part of parts) {
    const mod = MODIFIER_KEY_MAP[part];
    if (mod) modifiers.add(mod);
    else key = part;
  }
  return { modifiers, key };
}

export function isValidDesktopShortcutCombo(combo: DesktopShortcutCombo): boolean {
  if (isDesktopUnassignedShortcut(combo)) return true;
  const parsed = parseDesktopShortcut(combo);
  if (parsed.modifiers.has('alt') && /^[^\x00-\x7f]$/.test(parsed.key)) {
    return false;
  }
  return parsed.key.trim().length > 0;
}

export function getDesktopShortcutAction(id: string): DesktopShortcutAction | undefined {
  return ACTIONS_BY_ID.get(id);
}

export function getCustomizableDesktopShortcutActions(): readonly DesktopShortcutAction[] {
  return DESKTOP_SHORTCUT_ACTIONS.filter(action => action.customizable === true);
}

export function getDesktopLegacyShortcutIds(actionId: string): readonly string[] {
  return LEGACY_SHORTCUT_IDS[actionId] ?? [];
}

export function getDesktopShortcutOverride(
  actionId: string,
  overrides?: Readonly<Record<string, DesktopShortcutCombo>>,
): DesktopShortcutCombo | undefined {
  if (!overrides) return undefined;
  for (const id of [actionId, ...getDesktopLegacyShortcutIds(actionId)]) {
    const value = overrides[id];
    if (typeof value === 'string') return value;
  }
  return undefined;
}

export function getDefaultDesktopShortcutCombos(action: DesktopShortcutAction): DesktopShortcutCombo[] {
  return [action.defaultCombo, ...(action.defaultAliases ?? [])].filter(Boolean);
}

export function getEffectiveDesktopShortcutCombos(
  actionId: string | DesktopShortcutAction,
  overrides: Readonly<Record<string, DesktopShortcutCombo>> = desktopShortcutOverrides(),
): readonly DesktopShortcutCombo[] {
  const action = typeof actionId === 'string' ? getDesktopShortcutAction(actionId) : actionId;
  if (!action) return [];

  const override = getDesktopShortcutOverride(action.id, overrides);
  if (typeof override === 'string') {
    if (isDesktopUnassignedShortcut(override)) return [];
    const combos = [
      ...new Set(
        override
          .split(/\s+/)
          .filter(Boolean)
          .map(normalizeDesktopCombo)
          .filter(isValidDesktopShortcutCombo),
      ),
    ];
    if (combos.length > 0) return combos;
  }

  return getDefaultDesktopShortcutCombos(action).map(normalizeDesktopCombo);
}

export function getEffectiveDesktopShortcutCombo(
  actionId: string | DesktopShortcutAction,
  overrides: Readonly<Record<string, DesktopShortcutCombo>> = desktopShortcutOverrides(),
): DesktopShortcutCombo {
  return getEffectiveDesktopShortcutCombos(actionId, overrides)[0] ?? '';
}

export function isDesktopShortcutCustomized(
  action: DesktopShortcutAction,
  overrides: Readonly<Record<string, DesktopShortcutCombo>> = desktopShortcutOverrides(),
): boolean {
  if (getDesktopShortcutOverride(action.id, overrides) === undefined) return false;
  const effective = getEffectiveDesktopShortcutCombos(action, overrides);
  const defaults = getDefaultDesktopShortcutCombos(action).map(normalizeDesktopCombo);
  return (
    effective.length !== defaults.length ||
    effective.some((combo, index) => combo !== defaults[index])
  );
}

export function formatDesktopShortcutDisplay(
  combo: DesktopShortcutCombo,
  mac = isDesktopMac(),
): string {
  if (isDesktopUnassignedShortcut(combo)) return '';
  const parsed = parseDesktopShortcut(combo);
  if (!parsed.key && parsed.modifiers.size === 0) return '';

  const modDisplay: Record<DesktopShortcutModifier, string> = {
    mod: mac ? '⌘' : 'Ctrl',
    shift: '⇧',
    alt: mac ? '⌥' : 'Alt',
    option: mac ? '⌥' : 'Alt',
    ctrl: mac ? '⌃' : 'Ctrl',
  };

  const parts: string[] = [];
  for (const mod of MODIFIER_PRIORITY) {
    if (parsed.modifiers.has(mod)) {
      parts.push(modDisplay[mod]);
    }
  }

  if (parsed.key) {
    const keyLabel = KEY_LABEL_MAP[parsed.key.toLowerCase()] || parsed.key.toUpperCase();
    parts.push(keyLabel);
  }

  return parts.join(' + ');
}

export function desktopShortcutDisplayCombos(
  actionId: string | DesktopShortcutAction,
  overrides: Readonly<Record<string, DesktopShortcutCombo>> = desktopShortcutOverrides(),
  mac = isDesktopMac(),
): string[] {
  return getEffectiveDesktopShortcutCombos(actionId, overrides)
    .map(combo => formatDesktopShortcutDisplay(combo, mac))
    .filter(Boolean);
}

/** Converts a normalized Yuri shortcut combo (e.g. `mod+arrowup`, `ctrl+backtick`) to an NSH `keymap` keystroke. */
export function shortcutComboToNshKeystroke(combo: DesktopShortcutCombo): string | null {
  if (!combo || isDesktopUnassignedShortcut(combo)) return null;
  const parsed = parseDesktopShortcut(combo);
  if (!parsed.key) return null;

  const mods: string[] = [];
  for (const mod of MODIFIER_PRIORITY) {
    if (parsed.modifiers.has(mod)) {
      mods.push(mod === 'option' ? 'alt' : mod);
    }
  }
  const key = NSH_KEY_MAP[parsed.key.toLowerCase()] ?? parsed.key.toLowerCase();
  if (!key) return null;
  return [...mods, key].join('+');
}

/**
 * Returns whether a normalized shortcut combo is reserved by the OS/NSH runtime
 * (mirrors `nsh_core::keymap::Keystroke::reserved`) and therefore cannot be bound.
 */
export function isDesktopReservedShortcutCombo(
  combo: DesktopShortcutCombo,
  mac = isDesktopMac(),
): boolean {
  if (!combo || isDesktopUnassignedShortcut(combo)) return false;
  const parsed = parseDesktopShortcut(combo);
  const key = parsed.key.toLowerCase();
  if (!key) return false;
  const mod = parsed.modifiers.has('mod');
  const ctrl = parsed.modifiers.has('ctrl');
  const alt = parsed.modifiers.has('alt') || parsed.modifiers.has('option');
  const shift = parsed.modifiers.has('shift');

  if (mac) {
    if (shift) return false;
    if (key === 'q') return mod && !ctrl && !alt;
    if (key === 'h') return mod && !ctrl;
    if (key === 'm') return mod && !ctrl && !alt;
    if (key === 'f') return mod && ctrl && !alt;
    return false;
  }

  if (shift) return false;
  if (key === 'q') return (ctrl || mod) && !alt;
  if (key === 'f4') return alt && !ctrl && !mod;
  if (key === 'f11') return !ctrl && !mod && !alt;
  return false;
}

const warnedKeymapBindFailures = new Set<string>();

/** Safely binds a keystroke with NSH `keymap.bind`, ignoring platform-reserved or unsupported combos. */
export function safeBindDesktopKeymap(
  keystroke: string | null,
  handler: () => void,
  options?: KeyBindingOptions,
): () => void {
  if (!keystroke) return () => {};
  try {
    return keymap.bind(keystroke, handler, options);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const dedupeKey = `${keystroke}\0${reason}`;
    if (!warnedKeymapBindFailures.has(dedupeKey)) {
      if (warnedKeymapBindFailures.size >= 128) warnedKeymapBindFailures.clear();
      warnedKeymapBindFailures.add(dedupeKey);
      if (typeof console !== 'undefined' && typeof console.warn === 'function') {
        console.warn(`[desktop-shortcuts] failed to bind "${keystroke}": ${reason}`);
      }
    }
    return () => {};
  }
}

/** Converts an NSH `onKeyDown` event into a normalized Yuri shortcut combo for key capture / recording. */
export function nshKeyEventToShortcutCombo(
  event: Pick<KeyEvent, 'key' | 'code' | 'modifiers'>,
  mac = isDesktopMac(),
): DesktopShortcutCombo | null {
  const lowered = (event.key || '').toLowerCase();
  if (!lowered || lowered === 'unidentified' || MODIFIER_ONLY_KEYS.has(lowered)) {
    return null;
  }

  let rawKey = event.key;
  if (event.modifiers.alt && event.code) {
    if (/^Key[A-Z]$/.test(event.code)) rawKey = event.code.slice(3);
    else if (/^Digit\d$/.test(event.code)) rawKey = event.code.slice(5);
  }
  if ((!rawKey || rawKey === 'Dead') && event.code === 'Backquote') {
    rawKey = '`';
  }

  const parts: string[] = [];
  if (mac) {
    if (event.modifiers.platform) parts.push('mod');
    if (event.modifiers.control) parts.push('ctrl');
  } else if (event.modifiers.control || event.modifiers.platform) {
    parts.push('mod');
  }
  if (event.modifiers.shift) parts.push('shift');
  if (event.modifiers.alt) parts.push('alt');

  const keyToken = keyToDesktopShortcutToken(rawKey);
  if (!keyToken || MODIFIER_ONLY_KEYS.has(keyToken)) return null;
  parts.push(keyToken);

  const normalized = normalizeDesktopCombo(parts.join('+'));
  return isValidDesktopShortcutCombo(normalized) ? normalized : null;
}

export function desktopShortcutCombosConflict(
  left: DesktopShortcutCombo,
  right: DesktopShortcutCombo,
  mac = isDesktopMac(),
): boolean {
  if (!left || !right) return false;
  const a = normalizeDesktopCombo(left);
  const b = normalizeDesktopCombo(right);
  if (a === DESKTOP_UNASSIGNED_SHORTCUT || b === DESKTOP_UNASSIGNED_SHORTCUT) return false;
  if (a === b) return true;
  if (!mac) {
    const collapseCtrl = (combo: string) =>
      normalizeDesktopCombo(combo.replace(/\bctrl\b/g, 'mod'));
    return collapseCtrl(a) === collapseCtrl(b);
  }
  return false;
}

export function findDesktopShortcutConflicts(
  target: Pick<DesktopShortcutAction, 'id' | 'context'>,
  combo: DesktopShortcutCombo,
  overrides: Readonly<Record<string, DesktopShortcutCombo>> = desktopShortcutOverrides(),
  mac = isDesktopMac(),
  extraActions: readonly DesktopShortcutAction[] = [],
): DesktopShortcutAction[] {
  if (!combo || isDesktopUnassignedShortcut(combo)) return [];
  const allActions = extraActions.length > 0
    ? [...DESKTOP_SHORTCUT_ACTIONS, ...extraActions]
    : DESKTOP_SHORTCUT_ACTIONS;
  return allActions.filter(
    action =>
      action.id !== target.id &&
      action.context === target.context &&
      getEffectiveDesktopShortcutCombos(action, overrides).some(existing =>
        desktopShortcutCombosConflict(existing, combo, mac),
      ),
  );
}

export function sanitizeDesktopShortcutOverrides(
  value: unknown,
): Record<string, DesktopShortcutCombo> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const cleaned: Record<string, DesktopShortcutCombo> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof key !== 'string' || !key.trim() || typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (isDesktopUnassignedShortcut(trimmed)) {
      cleaned[key] = DESKTOP_UNASSIGNED_SHORTCUT;
      continue;
    }
    const combos = [
      ...new Set(
        trimmed
          .split(/\s+/)
          .filter(Boolean)
          .map(normalizeDesktopCombo)
          .filter(isValidDesktopShortcutCombo),
      ),
    ];
    if (combos.length > 0) {
      cleaned[key] = combos.join(DESKTOP_SHORTCUT_COMBO_SEPARATOR);
    }
  }
  return cleaned;
}

function createShortcutSettings() {
  return {
    overrides: signal<Record<string, DesktopShortcutCombo>>({}),
    operation: signal<Pick<CapturedHostOperation, 'scope' | 'current' | 'request'> | null>(null),
    saving: signal(false),
    revision: 0,
  };
}

const localShortcutSettings = createShortcutSettings();
const remoteShortcutSettings = new WeakMap<ActiveHostRuntime, {
  url?: string;
  authorizationID?: string;
  settings: ReturnType<typeof createShortcutSettings>;
}>();

function shortcutSettings(runtime: ActiveHostRuntime | null) {
  if (!runtime || runtime.connectionId === 'local') return localShortcutSettings;
  const connection = runtime.connection();
  const previous = remoteShortcutSettings.get(runtime);
  if (previous && previous.url === connection?.url && previous.authorizationID === connection?.authorizationID) return previous.settings;
  const settings = createShortcutSettings();
  remoteShortcutSettings.set(runtime, { url: connection?.url, authorizationID: connection?.authorizationID, settings });
  return settings;
}

/** Reactive shortcut overrides for the rendering window's Host. */
export function desktopShortcutOverrides(runtime = resolveActiveHostRuntime()) {
  return shortcutSettings(runtime).overrides();
}

export function desktopShortcutSettingsWritable(runtime: ActiveHostRuntime | null) {
  const settings = shortcutSettings(runtime);
  return !settings.saving() && settings.operation()?.current() === true;
}

export async function hydrateDesktopShortcutOverridesLocal(): Promise<void> {
  try {
    const raw = await Storage.getItem(SHORTCUT_OVERRIDES_STORAGE_KEY);
    if (!raw) return;
    const parsed = sanitizeDesktopShortcutOverrides(JSON.parse(raw));
    if (!localShortcutSettings.operation()) localShortcutSettings.overrides.set(parsed);
  } catch {
    // Ignore malformed local shortcut override cache.
  }
}

export async function syncDesktopShortcutOverridesFromHost(runtime: ActiveHostRuntime | null, operation: Pick<CapturedHostOperation, 'scope' | 'current' | 'request'>): Promise<void> {
  if (!runtime || !operation.current()) return;
  const settings = shortcutSettings(runtime);
  const revision = settings.revision;
  try {
    const res = await operation.request('/api/config/settings');
    if (!operation.current() || !res || typeof res !== 'object' || Array.isArray(res)) return;
    if (revision === settings.revision && !settings.saving()) {
      const cleaned = sanitizeDesktopShortcutOverrides((res as Record<string, unknown>).shortcutOverrides);
      settings.overrides.set(cleaned);
      if (settings === localShortcutSettings) void Storage.setItem(SHORTCUT_OVERRIDES_STORAGE_KEY, JSON.stringify(cleaned)).catch(() => {});
    }
    settings.operation.set(operation);
  } catch {
    // Non-blocking sync; local defaults/cache remain active.
  }
}

async function persistDesktopShortcutOverrides(
  next: Record<string, DesktopShortcutCombo>,
  runtime: ActiveHostRuntime | null,
): Promise<boolean> {
  const settings = shortcutSettings(runtime);
  const operation = runtime?.captureHostOperation();
  if (!operation?.current() || !desktopShortcutSettingsWritable(runtime)) return false;
  const cleaned = sanitizeDesktopShortcutOverrides(next);
  const previous = settings.overrides();
  settings.revision++;
  settings.saving.set(true);
  settings.overrides.set(cleaned);
  try {
    await operation.request('/api/config/settings', 'PUT', { shortcutOverrides: cleaned });
    if (settings === localShortcutSettings) void Storage.setItem(SHORTCUT_OVERRIDES_STORAGE_KEY, JSON.stringify(cleaned)).catch(() => {});
    return true;
  } catch {
    settings.overrides.set(previous);
    return false;
  } finally {
    settings.revision++;
    settings.saving.set(false);
  }
}

function writeDesktopActionCombos(
  nextOverrides: Record<string, DesktopShortcutCombo>,
  action: DesktopShortcutAction,
  combos: DesktopShortcutCombo[],
): void {
  const unique = [...new Set(combos.map(normalizeDesktopCombo).filter(Boolean))];
  const defaults = getDefaultDesktopShortcutCombos(action).map(normalizeDesktopCombo);
  if (
    unique.length === defaults.length &&
    unique.every((combo, index) => combo === defaults[index])
  ) {
    delete nextOverrides[action.id];
  } else {
    nextOverrides[action.id] =
      unique.length > 0
        ? unique.join(DESKTOP_SHORTCUT_COMBO_SEPARATOR)
        : DESKTOP_UNASSIGNED_SHORTCUT;
  }
}

/** Updates one combo slot of an action, strips conflicting combos from peers in the same context, and persists. */
export function applyDesktopShortcutBinding(
  action: DesktopShortcutAction,
  combo: DesktopShortcutCombo,
  index = 0,
  extraActions: readonly DesktopShortcutAction[] = [],
  runtime = resolveActiveHostRuntime(),
): Promise<boolean> {
  const prev = untracked(() => desktopShortcutOverrides(runtime));
  const normalized = normalizeDesktopCombo(combo);
  const remove = isDesktopUnassignedShortcut(normalized);
  if (!remove && isDesktopReservedShortcutCombo(normalized)) return Promise.resolve(false);
  const conflicts = remove
    ? []
    : findDesktopShortcutConflicts(action, normalized, prev, isDesktopMac(), extraActions);
  const nextOverrides: Record<string, DesktopShortcutCombo> = { ...prev };

  const current = [...getEffectiveDesktopShortcutCombos(action, prev)];
  if (remove) {
    current.splice(index, 1);
  } else if (index < current.length) {
    current[index] = normalized;
  } else {
    current.push(normalized);
  }
  writeDesktopActionCombos(nextOverrides, action, current);

  for (const conflict of conflicts) {
    const remaining = getEffectiveDesktopShortcutCombos(conflict, prev).filter(
      existing => !desktopShortcutCombosConflict(existing, normalized),
    );
    writeDesktopActionCombos(nextOverrides, conflict, remaining);
  }

  for (const id of [action.id, ...conflicts.map(c => c.id)]) {
    for (const legacyId of getDesktopLegacyShortcutIds(id)) {
      delete nextOverrides[legacyId];
    }
  }

  return persistDesktopShortcutOverrides(nextOverrides, runtime);
}

export function resetDesktopShortcutBinding(actionId: string, runtime = resolveActiveHostRuntime()): Promise<boolean> {
  const nextOverrides = { ...untracked(() => desktopShortcutOverrides(runtime)) };
  delete nextOverrides[actionId];
  for (const legacyId of getDesktopLegacyShortcutIds(actionId)) {
    delete nextOverrides[legacyId];
  }
  return persistDesktopShortcutOverrides(nextOverrides, runtime);
}

export function resetAllDesktopShortcutBindings(runtime = resolveActiveHostRuntime()): Promise<boolean> {
  return persistDesktopShortcutOverrides({}, runtime);
}
