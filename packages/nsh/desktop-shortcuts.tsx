import { host, lifecycle, platform, signal, Text, untracked, View, type ViewRef, type ViewStyle } from 'nsh';
import type { ModelRef } from './chat-models-helpers';
import { Icon } from './Icon';
import { t } from './i18n';
import type { ChatTarget, Session } from './model';
import {
  formatDesktopShortcutDisplay,
  getEffectiveDesktopShortcutCombo,
} from './desktop-shortcut-registry';
import {
  desktopColorWithAlpha,
  desktopGlassDividerColor,
  desktopGlassKbdStyle,
  desktopGlassPillStyle,
  desktopPalette,
} from './desktop-theme';
import type { DesktopFirstSendHandoff } from './desktop-state';

export const DESKTOP_MOD_HINT_DELAY_MS = 500;
export const DESKTOP_LEADER_TIMEOUT_MS = 2000;

export type DesktopShortcutCommand =
  | 'toggle-model-picker'
  | 'toggle-agent-picker'
  | 'cycle-thinking-variant'
  | 'cycle-favorite-model-forward'
  | 'cycle-favorite-model-backward'
  | 'compact-session'
  | 'open-draft-project-picker'
  | 'open-draft-branch-picker'
  | 'toggle-services-menu'
  | 'focus-input'
  | 'find-in-conversation'
  | 'abort-active-run'
  | 'toggle-dictation'
  | 'toggle-prompt-navigator'
  | 'open-new-terminal'
  | 'new-terminal-tab'
  | 'close-terminal-tab'
  | 'previous-terminal-tab'
  | 'next-terminal-tab'
  | 'move-session-up'
  | 'move-session-down';

type ShortcutListener = (cmd: DesktopShortcutCommand, targetWindowId: string) => void;
const commandListeners = new Set<ShortcutListener>();

/** Lightweight event bus connecting global desktop keymaps / Ctrl+X chords to active chat or draft views. */
export function emitDesktopShortcutCommand(cmd: DesktopShortcutCommand, targetWindowId: string): void {
  for (const listener of [...commandListeners]) {
    try {
      listener(cmd, targetWindowId);
    } catch {
      // One handler error must not block other shortcut consumers.
    }
  }
}

export function subscribeDesktopShortcutCommand(listener: ShortcutListener): () => void {
  commandListeners.add(listener);
  return () => {
    commandListeners.delete(listener);
  };
}

/** The favorite after (or before) the current model, wrapping; null when nothing would change. */
export function nextDesktopFavoriteModel(
  refs: readonly ModelRef[],
  current: { providerID?: string; modelID?: string },
  delta: 1 | -1,
): ModelRef | null {
  if (!refs.length) return null;
  const index = refs.findIndex(ref => ref.providerID === current.providerID && ref.modelID === current.modelID);
  const next = refs[index < 0 ? (delta > 0 ? 0 : refs.length - 1) : (index + delta + refs.length) % refs.length]!;
  return next.providerID === current.providerID && next.modelID === current.modelID ? null : next;
}

// First-send handoff for a window that swaps its draft for the new session itself (MiniChat),
// so it never goes through `desktopOpenSession` and never touches a main window's navigation.
const windowFirstSends = new Map<string, DesktopFirstSendHandoff>();
const windowFirstSendKey = (windowId: string, target: Pick<ChatTarget, 'id' | 'directory'>) =>
  JSON.stringify([windowId, target.id, target.directory]);

export function stageDesktopWindowFirstSend(
  windowId: string,
  target: Pick<ChatTarget, 'id' | 'directory'>,
  handoff: DesktopFirstSendHandoff,
): void {
  windowFirstSends.set(windowFirstSendKey(windowId, target), handoff);
}

export function consumeDesktopWindowFirstSend(
  windowId: string,
  target: Pick<ChatTarget, 'id' | 'directory'>,
): DesktopFirstSendHandoff | null {
  const key = windowFirstSendKey(windowId, target);
  const handoff = windowFirstSends.get(key) ?? null;
  windowFirstSends.delete(key);
  return handoff;
}

export type DesktopNavigableSession = Session | Extract<ChatTarget, { kind: 'session' }>;

/**
 * Stable lookup key for Mod+1..9 shortcut slots & prev/next session navigation.
 * Returns bare `session.id` for local sessions (preserving full backwards compatibility)
 * and a Hub/Host/Directory-scoped key for remote sessions.
 */
export function desktopSessionSlotKey(
  item: Pick<Session, 'id'> | Pick<Extract<ChatTarget, { kind: 'session' }>, 'id' | 'directory' | 'remote'>,
): string {
  if ('remote' in item && item.remote) {
    return `remote:${item.remote.hubId}:${item.remote.hostId}:${item.remote.instanceId}:${item.directory}:${item.id}`;
  }
  return item.id;
}

const windowNavigableSessionReaders = new Map<string, () => readonly DesktopNavigableSession[]>();

/** Registers a window's full logically visible sidebar session reader (unbounded past the 9 shortcut slots). */
export function registerDesktopNavigableSessions(
  windowId: string,
  read: () => readonly DesktopNavigableSession[],
): () => void {
  windowNavigableSessionReaders.set(windowId, read);
  return () => {
    if (windowNavigableSessionReaders.get(windowId) === read) {
      windowNavigableSessionReaders.delete(windowId);
    }
  };
}

/** An unmounted sidebar cannot supply targets for another window's shortcuts. */
export function readDesktopNavigableSessions(windowId: string): readonly DesktopNavigableSession[] {
  return windowNavigableSessionReaders.get(windowId)?.() ?? [];
}

/** Tracks whether the bottom terminal dock currently owns keyboard focus (for terminal-scoped shortcuts). */
export const desktopTerminalFocused = signal(false);
// Each window keeps its own first responder, so focusing one window's terminal must not clear another's.
const desktopTerminalFocusedWindowIds = signal<ReadonlySet<string>>(new Set());

export function setDesktopTerminalFocused(focused: boolean, windowId?: string): void {
  const prev = untracked(desktopTerminalFocusedWindowIds);
  const key = windowId ?? '';
  let next: Set<string>;
  if (focused) {
    if (prev.has(key)) return;
    next = new Set(prev);
    next.add(key);
  } else if (windowId) {
    if (!prev.has(key)) return;
    next = new Set(prev);
    next.delete(key);
  } else {
    if (prev.size === 0) return;
    next = new Set();
  }
  desktopTerminalFocusedWindowIds.set(next);
  desktopTerminalFocused.set(next.size > 0);
}

export function isDesktopTerminalFocused(windowId?: string): boolean {
  const ids = desktopTerminalFocusedWindowIds();
  if (!windowId) return ids.size > 0;
  return ids.has(windowId) || ids.has('');
}

/** O(1) lookup of a session's 1..9 shortcut slot (null if outside top 9). */
export function desktopSessionSlotNumber(sessionIdOrKey: string, slots: readonly DesktopNavigableSession[]): number | null {
  for (let i = 0; i < Math.min(9, slots.length); i++) {
    const slot = slots[i];
    if (slot && desktopSessionSlotKey(slot) === sessionIdOrKey) return i + 1;
  }
  return null;
}

// ---- Shared Shortcut Keycap Components (aligned with packages/ui/src/components/ui/kbd.tsx) ----

type ShortcutIconName = Parameters<typeof Icon>[0]['name'];

const SHORTCUT_TOKEN_ICONS: Readonly<Record<string, ShortcutIconName>> = {
  '⌘': 'command',
  cmd: 'command',
  command: 'command',
  meta: 'command',
  '↵': 'corner-down-left',
  enter: 'corner-down-left',
  return: 'corner-down-left',
  '↑': 'arrow-up',
  arrowup: 'arrow-up',
  up: 'arrow-up',
  '↓': 'arrow-down',
  arrowdown: 'arrow-down',
  down: 'arrow-down',
  '←': 'arrow-left',
  arrowleft: 'arrow-left',
  left: 'arrow-left',
  '→': 'arrow-right',
  arrowright: 'arrow-right',
  right: 'arrow-right',
  '⇧': 'arrow-up',
  shift: 'arrow-up',
};

/** Splits a display shortcut string (e.g. "⌘ + ⇧ + M", "⌘ + +", "Ctrl+X") into individual keycap tokens. */
export function parseDesktopShortcutTokens(shortcut: string): string[] {
  const trimmed = shortcut.trim();
  if (!trimmed) return [];
  if (trimmed === '+') return ['+'];

  const tokens: string[] = [];
  let current = '';
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '+') {
      const part = current.trim();
      if (part) {
        tokens.push(part);
        current = '';
      } else {
        tokens.push('+');
        current = '';
      }
    } else {
      current += ch;
    }
  }
  const tail = current.trim();
  if (tail) tokens.push(tail);
  return tokens;
}

/** Resolves the sprite icon name for a hint-variant keycap token (matching Web `kbd.tsx`). */
export function desktopShortcutIconForToken(token: string): ShortcutIconName | null {
  return SHORTCUT_TOKEN_ICONS[token.trim().toLowerCase()] ?? null;
}

function formatKeycapText(token: string): string {
  return /^[a-z]$/i.test(token) ? token.toUpperCase() : token;
}

/**
 * Single keyboard keycap pill aligned with Web `Kbd` (`variant="hint"` borderless capsule vs `variant="default"`).
 */
export function DesktopKbd(props: {
  token: string;
  variant?: 'default' | 'hint';
  tone?: 'default' | 'selection';
  style?: ViewStyle;
}) {
  const p = () => desktopPalette();
  const variant = () => props.variant ?? 'hint';
  const tone = () => props.tone ?? 'default';
  const iconName = () =>
    variant() === 'hint' ? desktopShortcutIconForToken(props.token) : null;
  const displayText = () => formatKeycapText(props.token);
  const compact = () => !!iconName() || displayText().length <= 1;

  const inkColor = () => {
    if (tone() === 'selection') return p().selectionForeground;
    if (variant() === 'hint') {
      return p().dark ? 'rgba(222, 222, 222, 0.50)' : 'rgba(33, 33, 33, 0.54)';
    }
    return p().dark ? 'rgba(222, 222, 222, 0.88)' : 'rgba(33, 33, 33, 0.85)';
  };

  const chipStyle = (): ViewStyle => {
    const isHint = variant() === 'hint';
    const isSelected = tone() === 'selection';
    if (isHint) {
      return {
        height: 18,
        minWidth: compact() ? 18 : 20,
        paddingHorizontal: compact() ? 5 : 6,
        borderRadius: 999,
        borderWidth: 0,
        backgroundColor: isSelected
          ? p().selection
          : p().dark
            ? 'rgba(255, 255, 255, 0.065)'
            : 'rgba(33, 33, 33, 0.06)',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
        ...props.style,
      };
    }
    return {
      height: 20,
      minWidth: 20,
      paddingHorizontal: 6,
      borderRadius: 6,
      borderWidth: 0.5,
      borderColor: isSelected
        ? p().selection
        : p().dark
          ? 'rgba(255, 255, 255, 0.12)'
          : 'rgba(0, 0, 0, 0.10)',
      backgroundColor: isSelected
        ? p().selection
        : p().dark
          ? 'rgba(255, 255, 255, 0.08)'
          : 'rgba(0, 0, 0, 0.055)',
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
      ...props.style,
    };
  };

  return (
    <View style={chipStyle()} accessible={false}>
      <If
        when={!!iconName()}
        else={() => (
          <Text
            style={{
              fontSize: variant() === 'hint' ? 10 : 10.5,
              fontWeight: variant() === 'hint' ? '500' : '600',
              lineHeight: variant() === 'hint' ? 12 : 13,
              color: inkColor(),
            }}
          >
            {displayText()}
          </Text>
        )}
      >
        <Icon name={iconName()!} size={10} strokeWidth={1.9} color={inkColor()} />
      </If>
    </View>
  );
}

/**
 * Renders a shortcut combination as a horizontal sequence of independent keycap pills joined by "+".
 * Matches Web `ShortcutKbd` (`packages/ui/src/components/ui/kbd.tsx`).
 */
export function DesktopShortcutKbd(props: {
  shortcut: string;
  variant?: 'default' | 'hint';
  tone?: 'default' | 'selection';
  style?: ViewStyle;
}) {
  const p = () => desktopPalette();
  const variant = () => props.variant ?? 'hint';
  const tokens = () => parseDesktopShortcutTokens(props.shortcut);
  const plusColor = () =>
    variant() === 'hint'
      ? p().dark
        ? 'rgba(222, 222, 222, 0.36)'
        : 'rgba(33, 33, 33, 0.40)'
      : p().mutedForeground;

  return (
    <If when={tokens().length > 0}>
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 4,
          flexShrink: 0,
          ...props.style,
        }}
      >
        <Each of={tokens()} key={(tok, idx) => `${tok}-${idx}`}>
          {(tok, idx) => (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              <If when={idx() > 0}>
                <Text
                  style={{
                    fontSize: 10,
                    fontWeight: variant() === 'hint' ? '400' : '600',
                    lineHeight: 12,
                    color: plusColor(),
                  }}
                >
                  +
                </Text>
              </If>
              <DesktopKbd token={tok()} variant={variant()} tone={props.tone} />
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}

/**
 * Renders one or more alternative shortcut combinations separated by "or" (e.g. `⌘ + ⇧ + [ 或 ⌘ + ↑`).
 */
export function DesktopShortcutComboList(props: {
  combos: readonly string[];
  variant?: 'default' | 'hint';
  joiner?: string;
}) {
  const p = () => desktopPalette();
  const list = () => (props.combos ?? []).filter(Boolean);
  const joiner = () => props.joiner ?? t('helpDialog.keyCombiner.or');
  const joinerColor = () =>
    p().dark ? 'rgba(222, 222, 222, 0.48)' : 'rgba(33, 33, 33, 0.52)';

  return (
    <If when={list().length > 0}>
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'flex-end',
          flexWrap: 'wrap',
          gap: 6,
          flexShrink: 0,
        }}
      >
        <Each of={list()} key={(combo, idx) => `${combo}-${idx}`}>
          {(combo, idx) => (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <If when={idx() > 0}>
                <Text style={{ fontSize: 11, color: joinerColor() }}>{joiner()}</Text>
              </If>
              <DesktopShortcutKbd shortcut={combo()} variant={props.variant ?? 'hint'} />
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}

// ---- Delayed Primary Modifier (Cmd / Ctrl) Hold Controller (500ms, matching Electron useDelayedModKeyHeld) ----

type TimerOptions = {
  schedule?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  cancel?: (id: ReturnType<typeof setTimeout>) => void;
};

function createInjectableTimeout(options?: TimerOptions) {
  const scheduleFn = options?.schedule ?? ((cb, ms) => setTimeout(cb, ms));
  const cancelFn = options?.cancel ?? (id => clearTimeout(id));
  let handle: ReturnType<typeof setTimeout> | null = null;

  const clear = () => {
    if (handle !== null) {
      cancelFn(handle);
      handle = null;
    }
  };
  const schedule = (cb: () => void, ms: number) => {
    clear();
    handle = scheduleFn(() => {
      handle = null;
      cb();
    }, ms);
  };
  return { schedule, clear };
}

export const desktopModHintsVisible = signal(false);

export function createDelayedModHintController(
  options: TimerOptions & {
    setVisible: (visible: boolean) => void;
    delayMs?: number;
  },
) {
  const delayMs = options.delayMs ?? DESKTOP_MOD_HINT_DELAY_MS;
  const timer = createInjectableTimeout(options);
  let held = false;

  return {
    press() {
      if (held) return;
      held = true;
      timer.schedule(() => {
        if (held) options.setVisible(true);
      }, delayMs);
    },
    release() {
      held = false;
      timer.clear();
      options.setVisible(false);
    },
    isHeld: () => held,
  };
}

const modHintController = createDelayedModHintController({
  setVisible: next => desktopModHintsVisible.set(next),
});

type PrimaryModifierListener = (held: boolean) => void;
const primaryModifierListeners = new Set<PrimaryModifierListener>();
let primaryModifierHeld = false;

export function isDesktopPrimaryModifierHeld(): boolean {
  return primaryModifierHeld;
}

export function subscribeDesktopPrimaryModifier(listener: PrimaryModifierListener): () => void {
  primaryModifierListeners.add(listener);
  return () => {
    primaryModifierListeners.delete(listener);
  };
}

function setDesktopPrimaryModifierHeld(held: boolean): void {
  if (primaryModifierHeld === held) return;
  primaryModifierHeld = held;
  for (const listener of [...primaryModifierListeners]) {
    try {
      listener(held);
    } catch {
      // One modifier listener error must not block others.
    }
  }
}

let nativeModifiersWired = false;

export function notifyDesktopPrimaryModifier(held: boolean): void {
  if (held) modHintController.press();
  else modHintController.release();
}

export function clearDesktopModHints(): void {
  modHintController.release();
}

/** Subscribe once to native desktop modifier transitions (`desktop.modifiers` from macOS NSEvent flagsChanged). */
export function ensureDesktopModifierMonitor(): void {
  if (nativeModifiersWired) return;
  nativeModifiersWired = true;
  try {
    if (host.available()) {
      host.on('desktop.modifiers', (payload: unknown) => {
        if (!payload || typeof payload !== 'object') return;
        const p = payload as Record<string, unknown>;
        const primary = p.primary === true;
        setDesktopPrimaryModifierHeld(primary);
        const anyOther =
          platform?.os === 'macos'
            ? p.control === true || p.alt === true || p.shift === true
            : p.alt === true || p.shift === true || p.command === true;
        if (primary && !anyOther) {
          notifyDesktopPrimaryModifier(true);
        } else {
          notifyDesktopPrimaryModifier(false);
        }
      });
    }
  } catch {
    // Graceful no-op in headless/test hosts without native event bridge.
  }
}

// ---- Ctrl+X Leader Key State Machine (2000ms timeout, matching Electron useLeaderKeyStore) ----

export function createDesktopLeaderController(
  options?: TimerOptions & { timeoutMs?: number },
) {
  const timeoutMs = options?.timeoutMs ?? DESKTOP_LEADER_TIMEOUT_MS;
  const timer = createInjectableTimeout(options);
  const pending = signal(false);
  let token = 0;
  let restore: (() => void) | undefined;

  function clear() {
    token++;
    timer.clear();
    restore = undefined;
    if (untracked(pending)) pending.set(false);
  }

  function cancel() {
    const focus = restore;
    clear();
    focus?.();
  }

  return {
    pending,
    focusedComposerHasSelection: signal<(() => boolean) | undefined>(undefined),
    clear,
    cancel,
    takeFocus(view: ViewRef, restoreFocus: () => void) {
      if (!untracked(pending) || restore) return;
      restore = restoreFocus;
      view.focus();
    },
    arm() {
      const currentToken = ++token;
      pending.set(true);
      timer.schedule(() => {
        if (token === currentToken) cancel();
      }, timeoutMs);
    },
  };
}

const windowShortcuts = new WeakMap<object, {
  desktopLeaderKey: ReturnType<typeof createDesktopLeaderController>;
  desktopShortcutCaptureActive: ReturnType<typeof signal<boolean>>;
}>();

export function desktopShortcutsForWindow(owner: object) {
  let state = windowShortcuts.get(owner);
  if (!state) {
    state = { desktopLeaderKey: createDesktopLeaderController(), desktopShortcutCaptureActive: signal(false) };
    windowShortcuts.set(owner, state);
  }
  return state;
}

const LEADER_CORE_ACTIONS = [
  { key: 'M', labelKey: 'chat.leaderKey.action.model' as const },
  { key: 'A', labelKey: 'chat.leaderKey.action.agent' as const },
  { key: 'N', labelKey: 'chat.leaderKey.action.newSession' as const },
  { key: 'C', labelKey: 'chat.leaderKey.action.compact' as const },
] as const;

/**
 * Subtle floating Liquid Glass pending-state HUD anchored above the desktop composer
 * without occupying layout height while the leader chord window is armed.
 */
export function DesktopLeaderKeyHint(props: {
  active: () => boolean;
  leader: ReturnType<typeof createDesktopLeaderController>;
  inputFocused: () => boolean;
  composing: () => boolean;
  restoreFocus: () => void;
  showProjectAction?: boolean;
  showBranchAction?: boolean;
}) {
  const p = () => desktopPalette();
  const leaderDisplay = () =>
    formatDesktopShortcutDisplay(getEffectiveDesktopShortcutCombo('leader_key') || 'ctrl+x');

  const actions = () => [
    ...LEADER_CORE_ACTIONS,
    ...(props.showProjectAction ? [{ key: 'P', labelKey: 'chat.leaderKey.action.project' as const }] : []),
    ...(props.showBranchAction ? [{ key: 'B', labelKey: 'chat.leaderKey.action.branch' as const }] : []),
  ];

  const actionKeycapInk = () =>
    desktopColorWithAlpha(p().foreground, p().dark ? 0.86 : 0.82);
  const actionLabelColor = () =>
    desktopColorWithAlpha(p().foreground, p().dark ? 0.68 : 0.64);

  const renderActionKeycap = (label: string) => (
    <View
      accessible={false}
      style={{
        ...desktopGlassKbdStyle(),
        height: 18,
        minWidth: 18,
        paddingHorizontal: 5,
        borderRadius: 999,
        flexShrink: 0,
      }}
    >
      <Text
        style={{
          fontSize: 10.5,
          fontWeight: '600',
          lineHeight: 12,
          color: actionKeycapInk(),
        }}
      >
        {formatKeycapText(label)}
      </Text>
    </View>
  );

  return (
    <If when={props.leader.pending() && props.active() && lifecycle() === 'active'}>
      <View
        testID="desktop-leader-key-hint-anchor"
        focusable
        ref={view => {
          // A focused editable field lets the IME consume the next letter before keymap sees it.
          if (!view || !untracked(props.inputFocused) || untracked(props.composing)) return;
          props.leader.takeFocus(view, props.restoreFocus);
        }}
        onBlur={props.leader.clear}
        style={{
          position: 'absolute',
          left: 0,
          right: 0,
          top: -42,
          height: 36,
          justifyContent: 'flex-end',
          alignItems: 'center',
          // Win32 keyboard::targetable rejects `none` even on focusable views.
          // The pill below still ignores clicks, so the whole hint is click-through.
          pointerEvents: platform.os === 'windows' ? 'box-none' : 'none',
          zIndex: 20,
        }}
      >
        <View
          testID="desktop-leader-key-hint"
          accessibilityLabel={t('chat.leaderKey.pendingAria')}
          style={{
            ...desktopGlassPillStyle(999),
            height: 30,
            paddingLeft: 6,
            paddingRight: 12,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 8,
            pointerEvents: 'none',
          }}
        >
          <DesktopShortcutKbd shortcut={leaderDisplay()} variant="hint" />
          <View
            accessible={false}
            style={{
              width: 0.5,
              height: 12,
              backgroundColor: desktopGlassDividerColor(),
              flexShrink: 0,
            }}
          />
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: 10,
            }}
          >
            <Each of={actions()} key={item => item.key}>
              {item => (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
                  {renderActionKeycap(item().key)}
                  <Text
                    style={{
                      fontSize: 11,
                      fontWeight: '400',
                      lineHeight: 14,
                      color: actionLabelColor(),
                    }}
                  >
                    {t(item().labelKey)}
                  </Text>
                </View>
              )}
            </Each>
          </View>
        </View>
      </View>
    </If>
  );
}
