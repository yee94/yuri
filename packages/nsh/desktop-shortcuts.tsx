import { host, lifecycle, platform, signal, Text, untracked, View } from 'nsh';
import { t } from './i18n';
import type { Session } from './model';
import {
  desktopGlassKbdStyle,
  desktopGlassPillStyle,
  desktopPalette,
} from './desktop-theme';

export const DESKTOP_MOD_HINT_DELAY_MS = 500;
export const DESKTOP_LEADER_TIMEOUT_MS = 2000;

export type DesktopShortcutCommand =
  | 'toggle-model-picker'
  | 'toggle-agent-picker'
  | 'cycle-thinking-variant'
  | 'compact-session'
  | 'open-draft-project-picker'
  | 'open-draft-branch-picker'
  | 'toggle-services-menu';

type ShortcutListener = (cmd: DesktopShortcutCommand) => void;
const commandListeners = new Set<ShortcutListener>();

/** Lightweight event bus connecting global desktop keymaps / Ctrl+X chords to active chat or draft views. */
export function emitDesktopShortcutCommand(cmd: DesktopShortcutCommand): void {
  for (const listener of [...commandListeners]) {
    try {
      listener(cmd);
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

/** Ordered first 9 logically visible sidebar session rows (for global Mod+1..9 & Cmd-hold badges). */
export const desktopVisibleSessionSlots = signal<readonly Session[]>([]);

/** O(1) lookup of a session's 1..9 shortcut slot (null if outside top 9). */
export function desktopSessionSlotNumber(sessionId: string): number | null {
  const slots = desktopVisibleSessionSlots();
  for (let i = 0; i < Math.min(9, slots.length); i++) {
    if (slots[i]?.id === sessionId) return i + 1;
  }
  return null;
}

// ---- Delayed Primary Modifier (Cmd / Ctrl) Hold Controller (500ms, matching Electron useDelayedModKeyHeld) ----

export const desktopModHintsVisible = signal(false);

export function createDelayedModHintController(options: {
  setVisible: (visible: boolean) => void;
  delayMs?: number;
  schedule?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  cancel?: (id: ReturnType<typeof setTimeout>) => void;
}) {
  const delayMs = options.delayMs ?? DESKTOP_MOD_HINT_DELAY_MS;
  const schedule = options.schedule ?? ((cb, ms) => setTimeout(cb, ms));
  const cancel = options.cancel ?? (id => clearTimeout(id));
  let held = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (timer !== null) {
      cancel(timer);
      timer = null;
    }
  };

  return {
    press() {
      if (held) return;
      held = true;
      clearTimer();
      timer = schedule(() => {
        timer = null;
        if (held) options.setVisible(true);
      }, delayMs);
    },
    release() {
      held = false;
      clearTimer();
      options.setVisible(false);
    },
    isHeld: () => held,
  };
}

const modHintController = createDelayedModHintController({
  setVisible: next => desktopModHintsVisible.set(next),
});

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
        const anyOther =
          (platform?.os === 'macos'
            ? p.control === true || p.alt === true || p.shift === true
            : p.alt === true || p.shift === true || p.command === true);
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

export function createDesktopLeaderController(options?: {
  timeoutMs?: number;
  schedule?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  cancel?: (id: ReturnType<typeof setTimeout>) => void;
}) {
  const timeoutMs = options?.timeoutMs ?? DESKTOP_LEADER_TIMEOUT_MS;
  const schedule = options?.schedule ?? ((cb, ms) => setTimeout(cb, ms));
  const cancel = options?.cancel ?? (id => clearTimeout(id));
  const pending = signal(false);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let token = 0;

  const clearTimer = () => {
    if (timer !== null) {
      cancel(timer);
      timer = null;
    }
  };

  return {
    pending,
    arm() {
      const currentToken = ++token;
      clearTimer();
      pending.set(true);
      timer = schedule(() => {
        timer = null;
        if (token === currentToken) {
          pending.set(false);
        }
      }, timeoutMs);
    },
    clear() {
      token++;
      clearTimer();
      if (untracked(pending)) pending.set(false);
    },
  };
}

export const desktopLeaderKey = createDesktopLeaderController();

const LEADER_CORE_ACTIONS = [
  { key: 'M', labelKey: 'chat.leaderKey.action.model' as const },
  { key: 'A', labelKey: 'chat.leaderKey.action.agent' as const },
  { key: 'N', labelKey: 'chat.leaderKey.action.newSession' as const },
  { key: 'C', labelKey: 'chat.leaderKey.action.compact' as const },
] as const;

/**
 * Floating Liquid Glass HUD rendered directly above the desktop composer
 * while the `Ctrl+X` leader chord window is armed (matching Electron `LeaderKeyHint.tsx`).
 */
export function DesktopLeaderKeyHint(props: {
  showProjectAction?: boolean;
  showBranchAction?: boolean;
}) {
  const p = () => desktopPalette();
  const isMac = platform?.os === 'macos';
  const leaderLabel = isMac ? '⌃X' : 'Ctrl+X';

  const actions = () => [
    ...LEADER_CORE_ACTIONS,
    ...(props.showProjectAction ? [{ key: 'P', labelKey: 'chat.leaderKey.action.project' as const }] : []),
    ...(props.showBranchAction ? [{ key: 'B', labelKey: 'chat.leaderKey.action.branch' as const }] : []),
  ];

  return (
    <If when={desktopLeaderKey.pending() && lifecycle() === 'active'}>
      <View
        testID="desktop-leader-key-hint"
        accessibilityLabel={t('chat.leaderKey.pendingAria')}
        style={{
          alignSelf: 'center',
          marginBottom: 8,
          paddingHorizontal: 10,
          paddingVertical: 5,
          flexDirection: 'row',
          alignItems: 'center',
          gap: 7,
          pointerEvents: 'none',
          ...desktopGlassPillStyle(12),
        }}
      >
        <View
          style={{
            ...desktopGlassKbdStyle(),
            paddingHorizontal: 6,
            height: 20,
            opacity: 0.72,
          }}
        >
          <Text style={{ fontSize: 11, fontWeight: '600', color: p().foreground }}>
            {leaderLabel}
          </Text>
        </View>
        <Text style={{ fontSize: 11, color: p().mutedForeground }}>·</Text>
        <Each of={actions()} key={item => item.key}>
          {(item, index) => (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
              <If when={index() > 0}>
                <Text style={{ fontSize: 11, color: p().mutedForeground }}>·</Text>
              </If>
              <View
                style={{
                  ...desktopGlassKbdStyle(),
                  minWidth: 19,
                  height: 19,
                  paddingHorizontal: 5,
                }}
              >
                <Text style={{ fontSize: 10.5, fontWeight: '600', color: p().foreground }}>
                  {item().key}
                </Text>
              </View>
              <Text style={{ fontSize: 11.5, color: p().mutedForeground }}>
                {t(item().labelKey)}
              </Text>
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}
