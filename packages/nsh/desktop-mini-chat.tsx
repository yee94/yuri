import {
  cleanup,
  computed,
  effect,
  Image,
  keymap,
  lifecycle,
  locale,
  platform,
  Scroll,
  signal,
  Text,
  untracked,
  View,
  type JSX,
  type Signal,
  type ViewRef,
} from 'nsh';
import { Button, Input, Popover } from 'nsh/base';
import { currentWindow, isAvailable as isDesktopAvailable, Window } from 'nsh/desktop';
import { normalizePath } from '../ui/src/lib/pathNormalization';
import { scoreByFuzzyQuery } from '../ui/src/lib/search/fuzzySearch';
import { formatTimeForLocale } from '../ui/src/lib/time-format-core';
import { formatContextTokens } from '../ui/src/mobile/chat/mobileContextUsage';
import type { DesktopChatProps } from './desktop-chat';
import { resolveProjectByDirectoryPath } from './desktop-draft-target';
import {
  HostRuntimeProvider,
  runWithHostRuntime,
  useHostRuntime,
  type HostRuntimeInstance,
} from './desktop-host-pool';
import { DESKTOP_BTN_TRANSITION, DesktopHorizontalReveal } from './desktop-motion';
import type { DesktopNewSessionWelcomeProps } from './desktop-new-session';
import {
  desktopShortcutOverrides,
  getEffectiveDesktopShortcutCombos,
  safeBindDesktopKeymap,
  shortcutComboToNshKeystroke,
} from './desktop-shortcut-registry';
import {
  emitDesktopShortcutCommand,
  type DesktopShortcutCommand,
} from './desktop-shortcuts';
import { DesktopQuitShortcutHint } from './desktop-quit-shortcut-hint';
import {
  bindDesktopEscapeBlocker,
  DESKTOP_ABORT_ESCAPE_WINDOW_MS,
} from './desktop-abort-escape';
import { cancelDesktopQuitShortcut } from './desktop-quit-shortcut';
import {
  desktopOpenMainTab,
  desktopOpenNewSession,
  desktopOpenSession,
  desktopShowToast,
  desktopState,
  DesktopWindowStateProvider,
  getDesktopWindowState,
  runWithDesktopWindowState,
  type DesktopContextUsage,
  useDesktopWindowActions,
} from './desktop-state';
import {
  DESKTOP_GEOMETRY,
  desktopColorWithAlpha,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  DESKTOP_GLASS_POPOVER_FADE_CLASS,
  DESKTOP_GLASS_POPOVER_TRANSITION,
  desktopGlassPopoverStyle,
  desktopGlassSelectionStyle,
  desktopGlassToolbarCapsuleActiveStyle,
  desktopGlassToolbarCapsuleHoverStyle,
  desktopGlassToolbarCapsuleStyle,
  desktopPalette,
  desktopStageOpaqueColor,
} from './desktop-theme';
import { titleBarRightInset } from './desktop-titlebar';
import {
  registerMiniChatWindowOwner,
  unregisterMiniChatWindowOwner,
} from './desktop-window-manager';
import { Icon } from './Icon';
import { language, t } from './i18n';
import { createQuery, createTimeout } from './kit';
import { createLazyComponent } from './lazy-component';
import { nameOf, record, text, type ChatTarget, type Project, type Row, type Session } from './model';
import { createSessionTitleGeneratingSignal } from './session-title-generation';
import { app, refresh } from './state';
import { NativeShimmerText } from './text-motion';
import { createNativeContactDateFormatter } from './transcript-time-core';

const LazyDesktopChat = createLazyComponent<DesktopChatProps>(() =>
  import('./desktop-chat').then(m => m.DesktopChat),
);
const LazyDesktopNewSessionWelcome = createLazyComponent<DesktopNewSessionWelcomeProps>(() =>
  import('./desktop-new-session').then(m => m.DesktopNewSessionWelcome),
);
const LazyAssistantAvatar = createLazyComponent<
  Parameters<typeof import('./assistants-avatar-live').AssistantAvatar>[0]
>(() => import('./assistants-avatar-live').then(m => m.AssistantAvatar));
const LazyAssistantWallpaper = createLazyComponent(() =>
  import('./assistants-workspace').then(m => m.AssistantWallpaper),
);

export type DesktopMiniChatRequest =
  | { mode: 'session'; session: Session; ownerWindowId: string }
  | { mode: 'draft'; directory?: string; projectId?: string | null; ownerWindowId: string }
  | { mode: 'assistant'; assistantId: string; ownerWindowId: string };

export type DesktopMiniChatViewportProps = {
  testID?: string;
  backgroundColor?: () => string;
  flexDirection?: 'row' | 'column';
  children?: JSX.Element;
};

export type DesktopMiniChatDeps = {
  /** Zoom-aware window root (`DesktopZoomViewport` in the application shell). */
  renderZoomViewport?: (props: DesktopMiniChatViewportProps) => JSX.Element;
  /** Navigates the owner window; defaults to `openDesktopMiniChatTargetInMain`. */
  onOpenInMain?: (target: DesktopMiniChatRequest) => void;
  /** Overrides the `new_mini_chat` shortcut; defaults to a draft MiniChat in the current directory. */
  onOpenDraftMiniChat?: () => void;
};

/** What one MiniChat window is showing; switching replaces the body in place. */
export type DesktopMiniChatView =
  | { mode: 'session'; session: Session }
  | { mode: 'draft'; directory: string; projectId: string | null; seq: number }
  | { mode: 'assistant'; assistantId: string };

// ---- Pure helpers ----

export function resolveMiniChatWindowId(
  ownerConnectionId: string,
  request: DesktopMiniChatRequest,
  draftSeq = 0,
): string {
  const prefix = `mini-chat:${ownerConnectionId}`;
  if (request.mode === 'session') return `${prefix}:${request.session.id}`;
  if (request.mode === 'assistant') return `${prefix}:assistant:${request.assistantId}`;
  return `${prefix}:draft:${draftSeq}`;
}

export function miniChatViewKey(view: DesktopMiniChatView): string {
  if (view.mode === 'session') return `session:${view.session.id}:${normalizePath(view.session.directory) ?? ''}`;
  if (view.mode === 'assistant') return `assistant:${view.assistantId}`;
  return `draft:${view.seq}`;
}

/** Identity used to focus an existing window instead of opening a twin; drafts never match. */
function miniChatContentKey(view: DesktopMiniChatView | DesktopMiniChatRequest): string | null {
  if (view.mode === 'session') return `session:${view.session.id}`;
  if (view.mode === 'assistant') return `assistant:${view.assistantId}`;
  return null;
}

function sessionWorktreeBranch(session: Session | null | undefined): string {
  if (!session) return '';
  const metadata = record(session.metadata);
  const direct = record((session as Session & { worktreeMetadata?: unknown }).worktreeMetadata);
  return (
    text(direct.branch) ||
    text(record(record(metadata.yuri).worktree).branch) ||
    text(record(metadata.worktree).branch)
  ).trim();
}

export function resolveMiniChatHeaderSubtitle(input: {
  directory: string | null | undefined;
  projects: readonly Project[];
  projectId?: string | null;
  gitBranch?: string | null;
  session?: Session | null;
}): { project: string; branch: string | null } {
  const directory = normalizePath(input.directory) ?? '';
  const matched =
    resolveProjectByDirectoryPath(input.projects, directory)?.project ??
    input.projects.find(item => item.id === input.projectId);
  const project = matched
    ? matched.label || matched.name || nameOf(matched.path)
    : directory
      ? nameOf(directory)
      : 'Yuri';
  const branch = (input.gitBranch?.trim() || sessionWorktreeBranch(input.session)).trim();
  return { project, branch: branch && branch !== 'HEAD' ? branch : null };
}

export function buildMiniChatContextRingSvg(input: {
  percentage: number;
  pending: boolean;
  dark: boolean;
  mutedForeground: string;
}): string {
  const progress = input.pending || !Number.isFinite(input.percentage)
    ? 0
    : Math.max(0, Math.min(100, input.percentage));
  const size = 18, strokeWidth = 2, r = (size - strokeWidth) / 2, c = 2 * Math.PI * r;
  const offset = c * (1 - progress / 100);
  const track = input.dark ? 'rgba(255, 255, 255, 0.20)' : 'rgba(0, 0, 0, 0.16)';
  const stroke = input.dark ? '#A0A0A0' : input.mutedForeground;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"><circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="${track}" stroke-width="${strokeWidth}"/><circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="${stroke}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-dasharray="${c.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}" transform="rotate(-90 ${size / 2} ${size / 2})"/></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

export function formatMiniChatContextPercent(usage: DesktopContextUsage, pendingLabel: string): string {
  return usage.pending ? pendingLabel : `${Math.min(usage.percentage, 999).toFixed(1)}%`;
}

export function formatMiniChatContextTokens(usage: DesktopContextUsage): string {
  const used = usage.pending ? '—' : formatContextTokens(usage.totalTokens);
  return `${used} / ${formatContextTokens(usage.contextLimit)}`;
}

export const MINI_CHAT_UNAVAILABLE_INITIAL_GRACE_MS = 5000;
export const MINI_CHAT_UNAVAILABLE_REMOVED_GRACE_MS = 1500;

export function resolveMiniChatSessionPresence(input: {
  found: boolean;
  catalogComplete: boolean;
  seen: boolean;
  child: boolean;
}): 'present' | 'pending' | 'missing' {
  if (input.found) return 'present';
  // A failed or partial catalog read never proves a session is gone.
  if (!input.catalogComplete) return 'pending';
  // Subagent sessions may never appear in the root session index.
  if (input.child && !input.seen) return 'present';
  return 'missing';
}

export function filterMiniChatSessions(sessions: readonly Session[], query: string, limit = 12): Session[] {
  const openable = sessions.filter(session => !!session.directory);
  const q = query.trim();
  if (!q) return openable.slice(0, limit);
  return scoreByFuzzyQuery(openable, q, s => [s.title, s.directory], { limit }).map(entry => entry.item);
}

export type MiniChatShortcutTarget =
  | { kind: 'close' }
  | { kind: 'new-mini-chat' }
  | { kind: 'new-draft' }
  | { kind: 'command'; command: DesktopShortcutCommand };

export type MiniChatShortcutBinding = {
  keystroke: string;
  target: MiniChatShortcutTarget;
  /** `escape` aborts on a double press and passes single presses through to popovers. */
  doublePress: boolean;
};

const command = (value: DesktopShortcutCommand): MiniChatShortcutTarget => ({ kind: 'command', command: value });

const MINI_CHAT_SHARED_SHORTCUTS: ReadonlyArray<readonly [string, MiniChatShortcutTarget]> = [
  ['close_context_panel_tab', { kind: 'close' }],
  ['new_mini_chat', { kind: 'new-mini-chat' }],
  ['focus_input', command('focus-input')],
  ['find_in_conversation', command('find-in-conversation')],
];

const MINI_CHAT_SESSION_SHORTCUTS: ReadonlyArray<readonly [string, MiniChatShortcutTarget]> = [
  ['new_chat', { kind: 'new-draft' }],
  ['open_model_selector', command('toggle-model-picker')],
  ['cycle_thinking_variant', command('cycle-thinking-variant')],
  ['cycle_favorite_model_forward', command('cycle-favorite-model-forward')],
  ['cycle_favorite_model_backward', command('cycle-favorite-model-backward')],
  ['abort_run', command('abort-active-run')],
  ['toggle_dictation', command('toggle-dictation')],
];

/** Electron defaults for actions the NSH shortcut registry does not list. */
const MINI_CHAT_FALLBACK_COMBOS: Readonly<Record<string, string>> = {
  cycle_favorite_model_forward: 'ctrl+]',
  cycle_favorite_model_backward: 'ctrl+[',
};

export function resolveMiniChatShortcutBindings(
  assistantMode: boolean,
  overrides: Readonly<Record<string, string>>,
): MiniChatShortcutBinding[] {
  const actions = assistantMode
    ? MINI_CHAT_SHARED_SHORTCUTS
    : [...MINI_CHAT_SHARED_SHORTCUTS, ...MINI_CHAT_SESSION_SHORTCUTS];
  const bindings: MiniChatShortcutBinding[] = [];
  for (const [actionId, target] of actions) {
    let combos = getEffectiveDesktopShortcutCombos(actionId, overrides);
    const fallback = MINI_CHAT_FALLBACK_COMBOS[actionId];
    if (!combos.length && fallback) combos = (overrides[actionId] || fallback).split(/\s+/);
    for (const combo of combos) {
      const keystroke = shortcutComboToNshKeystroke(combo);
      if (!keystroke) continue;
      bindings.push({ keystroke, target, doublePress: actionId === 'abort_run' && keystroke === 'escape' });
    }
  }
  return bindings;
}

// ---- Open / navigate ----

type MiniChatWindowRecord = { ownerWindowId: string; ownerConnectionId: string; contentKey: () => string | null };

const openMiniChats = new Map<string, MiniChatWindowRecord>();
export function miniChatOwnerWindowId(id: string): string | undefined {
  return openMiniChats.get(id)?.ownerWindowId;
}
let draftWindowSeq = 0;
let draftViewSeq = 0;

export function resetDesktopMiniChatForTest(): void {
  openMiniChats.clear();
  draftWindowSeq = 0;
  draftViewSeq = 0;
}

function initialMiniChatView(request: DesktopMiniChatRequest): DesktopMiniChatView {
  if (request.mode === 'session') return { mode: 'session', session: request.session };
  if (request.mode === 'assistant') return { mode: 'assistant', assistantId: request.assistantId };
  return {
    mode: 'draft',
    directory: request.directory ?? '',
    projectId: request.projectId ?? null,
    seq: ++draftViewSeq,
  };
}

export function openDesktopMiniChatTargetInMain(
  target: DesktopMiniChatRequest,
  ownerHost: HostRuntimeInstance | null = useHostRuntime(),
): void {
  // Never mint window state for a closed owner: it would be persisted and restored as a ghost window.
  const windowId = getDesktopWindowState(target.ownerWindowId) ? target.ownerWindowId : 'main';
  runWithDesktopWindowState(windowId, () =>
    runWithHostRuntime(ownerHost, () => {
      if (target.mode === 'session') {
        desktopOpenSession(target.session);
      } else if (target.mode === 'draft') {
        const projects = ownerHost ? ownerHost.projects() : app.projects();
        const project =
          projects.find(item => item.id === target.projectId) ??
          resolveProjectByDirectoryPath(projects, target.directory)?.project;
        desktopOpenNewSession(project ?? null, target.directory || undefined);
      } else {
        desktopState.creatingBot.set(false);
        desktopState.editingBot.set(null);
        desktopState.selectedAssistantId.set(target.assistantId);
        desktopOpenMainTab('assistant');
      }
    }),
  );
  if (isDesktopAvailable) Window.get(windowId)?.focus();
}

export function openDesktopMiniChatWindow(request: DesktopMiniChatRequest, deps: DesktopMiniChatDeps = {}): void {
  const ownerWindow = getDesktopWindowState(request.ownerWindowId);
  const ownerHost = useHostRuntime();
  const openInMain = () =>
    deps.onOpenInMain ? deps.onOpenInMain(request) : openDesktopMiniChatTargetInMain(request, ownerHost);
  if (!isDesktopAvailable) {
    openInMain();
    return;
  }
  if (request.mode === 'session' && !request.session.directory) return;
  const ownerConnectionId = ownerHost?.connectionId ?? untracked(app.connection)?.id ?? 'local';
  const wanted = miniChatContentKey(request);
  if (wanted) {
    for (const [id, entry] of openMiniChats) {
      if (entry.ownerConnectionId !== ownerConnectionId || entry.contentKey() !== wanted) continue;
      const existing = Window.get(id);
      if (existing) {
        existing.focus();
        return;
      }
      openMiniChats.delete(id);
    }
  }
  let winId = resolveMiniChatWindowId(
    ownerConnectionId,
    request,
    request.mode === 'draft' ? ++draftWindowSeq : 0,
  );
  const canonical = Window.get(winId);
  if (canonical) {
    const entry = openMiniChats.get(winId);
    if (!entry || entry.contentKey() === wanted) {
      canonical.focus();
      return;
    }
    // The canonical window was switched to other content in place; leave it alone.
    winId = `${winId}:alt:${++draftWindowSeq}`;
  }

  const view = signal<DesktopMiniChatView>(initialMiniChatView(request));
  const testID = `desktop-mini-chat-window-${
    request.mode === 'session' ? request.session.id : request.mode === 'assistant' ? `assistant-${request.assistantId}` : 'draft'
  }`;
  const title =
    request.mode === 'session'
      ? request.session.title || t('miniChat.header.session')
      : request.mode === 'draft'
        ? t('miniChat.header.newSession')
        : t('assistants.title');
  const release = () => {
    openMiniChats.delete(winId);
    unregisterMiniChatWindowOwner(winId);
  };

  try {
    openMiniChats.set(winId, { ownerWindowId: request.ownerWindowId, ownerConnectionId, contentKey: () => miniChatContentKey(untracked(view)) });
    registerMiniChatWindowOwner(winId, ownerConnectionId);
    Window.open(
      () => {
        cleanup(release);
        return (
          <DesktopWindowStateProvider value={ownerWindow ?? null}>
            <HostRuntimeProvider value={ownerHost}>
              <DesktopMiniChatSurface
                winId={winId}
                testID={testID}
                view={view}
                ownerWindowId={request.ownerWindowId}
                ownerHost={ownerHost}
                deps={deps}
              />
            </HostRuntimeProvider>
          </DesktopWindowStateProvider>
        );
      },
      {
        id: winId,
        title,
        defaultSize: { width: 460, height: 640 },
        minSize: { width: 340, height: 420 },
        defaultPosition: 'parentCenter',
        level: 'normal',
        titleBar: { style: 'hidden', height: DESKTOP_GEOMETRY.headerHeight },
        restoreBounds: true,
      },
    );
  } catch {
    release();
    openInMain();
    desktopShowToast(t('common.unavailable'), 'error');
  }
}

// ---- Window surface ----

function PlainViewport(props: DesktopMiniChatViewportProps) {
  return (
    <View
      testID={props.testID}
      style={{
        flex: 1,
        flexDirection: props.flexDirection ?? 'column',
        backgroundColor: props.backgroundColor?.(),
      }}
    >
      {props.children}
    </View>
  );
}

type MiniChatSurfaceProps = {
  winId: string;
  testID: string;
  view: Signal<DesktopMiniChatView>;
  ownerWindowId: string;
  ownerHost: HostRuntimeInstance | null;
  deps: DesktopMiniChatDeps;
};

export function DesktopMiniChatSurface(props: MiniChatSurfaceProps) {
  const { desktopState } = useDesktopWindowActions();
  const p = () => desktopPalette();
  const win = currentWindow();
  const { winId, ownerHost, view } = props;
  const mac = platform.os === 'macos';
  const assistantMode = untracked(view).mode === 'assistant';

  const sessions = () => (ownerHost ? ownerHost.sessions() : app.sessions());
  const projects = () => (ownerHost ? ownerHost.projects() : app.projects());
  const bots = () => (ownerHost ? ownerHost.bots() : app.bots());
  const catalog = () => (ownerHost ? ownerHost.notificationCatalog() : app.notificationCatalog());
  const rightControlsHovered = signal(false);

  const miniFocused = signal(true);
  const pinned = signal(false);
  const liveTitle = signal<{ key: string; title: string } | null>(null);
  const usage = signal<{ key: string; value: DesktopContextUsage } | null>(null);
  const unavailable = signal(false);

  const viewKey = computed(() => miniChatViewKey(view()));
  const sessionId = computed(() => {
    const current = view();
    return current.mode === 'session' ? current.session.id : '';
  });
  const catalogSession = computed(() => {
    const sid = sessionId();
    return sid ? (sessions().find(item => item.id === sid) ?? null) : null;
  });
  const activeSession = (): Session | null => {
    const current = view();
    return current.mode === 'session' ? (catalogSession() ?? current.session) : null;
  };
  const directory = computed(() => {
    const current = view();
    if (current.mode === 'draft') {
      return current.directory || projects().find(item => item.id === current.projectId)?.path || '';
    }
    return activeSession()?.directory ?? '';
  });

  cleanup(
    win.on('focusChange', e => {
      const focused = Boolean(e.focused);
      miniFocused.set(focused);
      if (!focused) cancelDesktopQuitShortcut(winId);
    }),
  );
  cleanup(() => cancelDesktopQuitShortcut(winId));

  let attentionScope: string | null = null;
  if (ownerHost) {
    effect(() => {
      ownerHost.runtimeScope();
      const connId = ownerHost.connection()?.id;
      const nextScope = connId ? JSON.stringify([ownerHost.epoch(), connId]) : null;
      if (attentionScope && attentionScope !== nextScope) {
        ownerHost.attention.setViewedSession(attentionScope, null, winId);
      }
      attentionScope = nextScope;
      if (nextScope) {
        ownerHost.attention.setViewedSession(
          nextScope,
          lifecycle() === 'active' && miniFocused() ? sessionId() || null : null,
          winId,
        );
      }
    });
  }
  cleanup(() => {
    if (ownerHost && attentionScope) {
      ownerHost.attention.setViewedSession(attentionScope, null, winId);
      attentionScope = null;
    }
  });

  effect(() => {
    const headerHeight = Math.max(28, Math.round(DESKTOP_GEOMETRY.headerHeight * desktopState.zoomFactor()));
    win.set({
      titleBar: {
        style: 'hidden',
        height: headerHeight,
        controlsOffset: mac ? { x: 16, y: Math.max(8, Math.round(headerHeight / 2 - 7)) } : null,
      },
    });
  });
  effect(() => {
    win.set({ level: pinned() ? 'floating' : 'normal' });
  });

  // Follow `session.moved`, which relocates the live session to another directory.
  effect(() => {
    const match = catalogSession();
    const current = untracked(view);
    if (!match?.directory || current.mode !== 'session' || current.session.id !== match.id) return;
    if (normalizePath(match.directory) !== normalizePath(current.session.directory)) {
      untracked(() => view.set({ mode: 'session', session: match }));
    }
  });

  const unavailableTimer = createTimeout();
  const seenSession = signal('');
  effect(() => {
    const match = catalogSession();
    if (match) untracked(() => seenSession.set(match.id));
  });
  const presence = computed(() => {
    const current = view();
    if (current.mode !== 'session') return `present:${viewKey()}`;
    const state = resolveMiniChatSessionPresence({
      found: !!catalogSession(),
      catalogComplete: catalog().domains.sessions === 'complete',
      seen: seenSession() === current.session.id,
      child: !!current.session.parentID,
    });
    return `${state}:${viewKey()}`;
  });
  effect(() => {
    const state = presence().split(':', 1)[0];
    untracked(() => {
      unavailableTimer.clear();
      if (state !== 'missing') {
        // A pending (incomplete) refresh keeps an already-shown unavailable card.
        if (state === 'present') unavailable.set(false);
        return;
      }
      const delay = seenSession() === sessionId()
        ? MINI_CHAT_UNAVAILABLE_REMOVED_GRACE_MS
        : MINI_CHAT_UNAVAILABLE_INITIAL_GRACE_MS;
      unavailableTimer.schedule(() => unavailable.set(true), delay);
    });
  });
  effect(() => {
    viewKey();
    untracked(() => unavailable.set(false));
  });

  const switchToSession = (session: Session) => {
    if (!session.directory) return;
    view.set({ mode: 'session', session });
  };
  const switchToDraft = () => {
    const dir = untracked(directory);
    const current = untracked(view);
    const projectId =
      resolveProjectByDirectoryPath(untracked(projects), dir)?.project.id ??
      (current.mode === 'draft' ? current.projectId : null);
    view.set({ mode: 'draft', directory: dir, projectId, seq: ++draftViewSeq });
  };

  const mainTarget = (): DesktopMiniChatRequest => {
    const current = untracked(view);
    const ownerWindowId = props.ownerWindowId;
    if (current.mode === 'session') {
      return { mode: 'session', session: untracked(activeSession) ?? current.session, ownerWindowId };
    }
    if (current.mode === 'assistant') return { mode: 'assistant', assistantId: current.assistantId, ownerWindowId };
    return { mode: 'draft', directory: untracked(directory), projectId: current.projectId, ownerWindowId };
  };
  const openMain = () => {
    runWithHostRuntime(ownerHost, () => {
      const target = mainTarget();
      if (props.deps.onOpenInMain) props.deps.onOpenInMain(target);
      else openDesktopMiniChatTargetInMain(target, ownerHost);
    });
    win.close();
  };
  const openDraftMiniChat = () => {
    if (props.deps.onOpenDraftMiniChat) {
      props.deps.onOpenDraftMiniChat();
      return;
    }
    runWithHostRuntime(ownerHost, () => {
      const dir =
        untracked(directory) ||
        untracked(projects).find(item => item.id === untracked(ownerHost?.activeProjectId ?? app.activeProjectId))?.path ||
        '';
      openDesktopMiniChatWindow(
        {
          mode: 'draft',
          directory: dir,
          projectId: resolveProjectByDirectoryPath(untracked(projects), dir)?.project.id ?? null,
          ownerWindowId: props.ownerWindowId,
        },
        props.deps,
      );
    });
  };

  // Bound only while focused, so unfocused MiniChats and the main window never compete.
  let lastAbortEscapeAt = 0;
  effect(() => {
    if (!miniFocused()) return;
    const unbinds = resolveMiniChatShortcutBindings(assistantMode, desktopShortcutOverrides()).map(binding =>
      safeBindDesktopKeymap(
        binding.keystroke,
        () => {
          if (!untracked(miniFocused)) return;
          if (binding.doublePress) {
            const now = Date.now();
            const second = now - lastAbortEscapeAt <= DESKTOP_ABORT_ESCAPE_WINDOW_MS;
            lastAbortEscapeAt = second ? 0 : now;
            if (!second) return;
          }
          const target = binding.target;
          if (target.kind === 'close') win.close();
          else if (target.kind === 'new-mini-chat') openDraftMiniChat();
          else if (target.kind === 'new-draft') switchToDraft();
          else emitDesktopShortcutCommand(target.command, winId);
        },
        binding.doublePress
          ? { when: 'always', passThrough: true, scope: 'window' }
          : { when: 'always', overFocused: true, scope: 'window' },
      ),
    );
    cleanup(() => {
      for (const unbind of unbinds) unbind();
    });
  });

  const generating = createSessionTitleGeneratingSignal(() => catalogSession()?.metadata);
  const headerTitle = computed(() => {
    const current = view();
    if (current.mode === 'draft') return t('miniChat.header.newSession');
    const live = liveTitle();
    return (
      catalogSession()?.title?.trim() ||
      (live && live.key === viewKey() ? live.title : '') ||
      (current.mode === 'session' ? current.session.title?.trim() : '') ||
      t('miniChat.header.session')
    );
  });
  const bot = computed<Row | null>(() => {
    const current = view();
    return current.mode === 'assistant' ? (bots().find(item => text(item.id) === current.assistantId) ?? null) : null;
  });
  const botTitle = () => text(bot()?.name) || t('assistants.title');
  effect(() => {
    win.set({ title: assistantMode ? botTitle() : headerTitle() });
  });

  const contextUsage = () => {
    const entry = usage();
    return view().mode === 'session' && !unavailable() && entry && entry.key === viewKey() ? entry.value : null;
  };

  const Viewport = props.deps.renderZoomViewport ?? PlainViewport;

  const renderContent = () => {
    const current = untracked(view);
    const key = miniChatViewKey(current);
    if (current.mode === 'draft') {
      return (
        <LazyDesktopNewSessionWelcome
          miniChat
          windowId={winId}
          initialDirectory={current.directory || undefined}
          initialProjectId={current.projectId}
          onSessionCreated={switchToSession}
        />
      );
    }
    if (current.mode === 'assistant') {
      return <MiniChatAssistantBody winId={winId} focused={miniFocused} bot={bot} catalog={catalog} ownerHost={ownerHost} />;
    }
    const target: ChatTarget = {
      kind: 'session',
      id: current.session.id,
      title: current.session.title,
      directory: current.session.directory,
    };
    return (
      <If when={!unavailable()} else={() => <MiniChatUnavailable />}>
        <LazyDesktopChat
          target={target}
          miniChat
          windowId={winId}
          windowFocused={miniFocused}
          onTitleChange={value => liveTitle.set({ key, title: value })}
          onContextUsageChange={value => usage.set(value ? { key, value } : null)}
        />
      </If>
    );
  };

  return (
    <Viewport testID={props.testID} backgroundColor={() => p().background} flexDirection="column">
      <View style={{ flex: 1, minHeight: 0, position: 'relative' }}>
        <View style={{ flex: 1, minHeight: 0 }}>
          <Each of={[viewKey()]} key={k => k}>
            {() => untracked(renderContent)}
          </Each>
        </View>

        <View
          testID="desktop-mini-chat-header"
          desktop={{ windowDrag: true }}
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            zIndex: 20,
            height: DESKTOP_GEOMETRY.headerHeight,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 8,
            backgroundColor: 'transparent',
            paddingLeft: mac ? Math.ceil(78 / desktopState.zoomFactor()) : 12,
            paddingRight: mac ? 10 : titleBarRightInset() + 8,
          }}
        >
          <View
            accessible={false}
            accessibilityElementsHidden
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              right: 0,
              height: p().dark ? 62 : 56,
              pointerEvents: 'none',
              backgroundImage: p().dark
                ? `linear-gradient(to bottom, ${desktopColorWithAlpha(p().background, 0.98)} 0%, ${desktopColorWithAlpha(p().background, 0.94)} 14%, ${desktopColorWithAlpha(p().background, 0.56)} 58%, ${desktopColorWithAlpha(p().background, 0)} 100%)`
                : `linear-gradient(to bottom, ${desktopColorWithAlpha(desktopStageOpaqueColor(), 0.92)} 0%, ${desktopColorWithAlpha(desktopStageOpaqueColor(), 0.68)} 34%, ${desktopColorWithAlpha(desktopStageOpaqueColor(), 0.24)} 74%, ${desktopColorWithAlpha(desktopStageOpaqueColor(), 0)} 100%)`,
            }}
          />
          <View
            desktop={{ windowDrag: true }}
            style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center' }}
          >
            <If
              when={!assistantMode}
              else={() => (
                <MiniChatAssistantIdentity bot={bot} title={botTitle} active={miniFocused} catalog={catalog} />
              )}
            >
              <MiniChatSessionSwitcher
                windowId={winId}
                title={headerTitle}
                generating={generating}
                directory={directory}
                session={activeSession}
                projectId={() => {
                  const current = view();
                  return current.mode === 'draft' ? current.projectId : null;
                }}
                projects={projects}
                sessions={sessions}
                selectedId={sessionId}
                focused={miniFocused}
                onSelect={switchToSession}
                onNewSession={switchToDraft}
                onDismiss={() => emitDesktopShortcutCommand('focus-input', winId)}
              />
            </If>
          </View>

          <View
            testID="desktop-mini-chat-right-controls"
            desktop={{ windowDrag: false }}
            onMouseEnter={() => rightControlsHovered.set(true)}
            onMouseLeave={() => rightControlsHovered.set(false)}
            style={{ flexDirection: 'row', alignItems: 'center', gap: 2, flexShrink: 0 }}
          >
            <If when={contextUsage() !== null}>
              {() => <MiniChatContextUsage usage={() => contextUsage()!} expanded={rightControlsHovered} />}
            </If>
            <Button
              testID="desktop-mini-chat-pin-button"
              accessibilityLabel={t(pinned() ? 'miniChat.actions.unpinAria' : 'miniChat.actions.pinAria')}
              style={{ ...headerButtonStyle(), ...desktopGlassSelectionStyle(pinned(), 14) }}
              hoverStyle={pinned() ? undefined : { backgroundColor: desktopGlassHoverFill() }}
              activeStyle={desktopGlassToolbarCapsuleActiveStyle()}
              onPress={() => pinned.set(!pinned())}
            >
              <Icon
                name={pinned() ? 'pushpin-2-fill' : 'pushpin-2'}
                size={15}
                color={pinned() ? p().foreground : p().mutedForeground}
              />
            </Button>
            <Button
              testID="desktop-mini-chat-open-main-button"
              accessibilityLabel={t('miniChat.actions.openMainAria')}
              style={headerButtonStyle()}
              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
              activeStyle={desktopGlassToolbarCapsuleActiveStyle()}
              onPress={openMain}
            >
              <Icon name="external-link" size={14} color={p().mutedForeground} />
            </Button>
          </View>
        </View>
      </View>
      <DesktopQuitShortcutHint windowId={winId} />
    </Viewport>
  );
}

const headerButtonStyle = () => ({
  width: 28,
  height: 28,
  borderRadius: 14,
  alignItems: 'center' as const,
  justifyContent: 'center' as const,
  ...DESKTOP_BTN_TRANSITION,
});

function MiniChatSessionSwitcher(props: {
  windowId: string;
  title: () => string;
  generating: () => boolean;
  directory: () => string;
  session: () => Session | null;
  projectId: () => string | null;
  projects: () => Project[];
  sessions: () => Session[];
  selectedId: () => string;
  focused: () => boolean;
  onSelect: (session: Session) => void;
  onNewSession: () => void;
  onDismiss: () => void;
}) {
  const p = () => desktopPalette();
  const open = signal(false);
  bindDesktopEscapeBlocker(() => props.windowId, open);
  const query = signal('');
  const index = signal(0);
  const rows = new Map<string, ViewRef>();
  const filtered = computed(() => (open() ? filterMiniChatSessions(props.sessions(), query()) : []));

  const branchQuery = createQuery<string>({
    key: () => (props.directory() ? ['mini-chat-branch', props.directory()] : null),
    queryFn: async ({ request }) =>
      text(record(await request(`/api/git/status?directory=${encodeURIComponent(props.directory())}&mode=light`)).current),
    keepPreviousData: false,
  });
  effect(() => {
    if (props.focused()) untracked(() => void branchQuery.refetch(false));
  });
  const subtitle = computed(() =>
    resolveMiniChatHeaderSubtitle({
      directory: props.directory(),
      projects: props.projects(),
      projectId: props.projectId(),
      gitBranch: branchQuery.data(),
      session: props.session(),
    }),
  );

  let restoreFocus = false;
  const close = () => {
    restoreFocus = true;
    query.set('');
    open.set(false);
  };
  const select = (session: Session | undefined) => {
    if (!session) return;
    close();
    props.onSelect(session);
  };
  const newSession = () => {
    close();
    props.onNewSession();
  };

  effect(() => {
    query();
    untracked(() => index.set(0));
  });
  effect(() => {
    if (!open() || !props.focused()) return;
    const step = (delta: number) => {
      const length = untracked(filtered).length;
      if (length > 0) index.set((untracked(index) + delta + length) % length);
    };
    const unbinds = [
      keymap.bind({ down: () => step(1), up: () => step(-1) }, { when: 'always', repeat: true, overFocused: true, scope: 'window' }),
      keymap.bind(
        { enter: () => select(untracked(filtered)[untracked(index)]), escape: close },
        { when: 'always', overFocused: true, scope: 'window' },
      ),
    ];
    cleanup(() => {
      for (const unbind of unbinds) unbind();
    });
  });
  effect(() => {
    if (!open()) return;
    const item = filtered()[index()];
    if (item) untracked(() => rows.get(item.id)?.reveal({ vertical: 'nearest', animated: false }));
  });

  return (
    <Popover
      open={open()}
      placement="bottom"
      align="start"
      offset={6}
      margin={8}
      closeOnEscape
      closeOnPressOutside
      onOpenChange={e => {
        if (e.open) restoreFocus = false;
        else query.set('');
        open.set(e.open);
      }}
      onClose={() => {
        if (!restoreFocus) return;
        restoreFocus = false;
        props.onDismiss();
      }}
      popupStyle={{ ...desktopGlassPopoverStyle(16), width: 300, maxHeight: 360, padding: 10, ...DESKTOP_GLASS_POPOVER_TRANSITION }}
      popupStartingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
      popupEndingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
      trigger={
        <View
          testID="desktop-mini-chat-title-button"
          desktop={{ windowDrag: false }}
          role="button"
          accessibilityLabel={t('sessions.switcher.openAria')}
          style={{
            ...desktopGlassToolbarCapsuleStyle(14, { active: open() }),
            height: 36,
            maxWidth: '100%',
            minWidth: 0,
            flexShrink: 1,
            paddingHorizontal: 11,
            justifyContent: 'center',
            ...DESKTOP_BTN_TRANSITION,
          }}
          hoverStyle={desktopGlassToolbarCapsuleHoverStyle(open())}
          activeStyle={desktopGlassToolbarCapsuleActiveStyle()}
        >
          <NativeShimmerText
            testID="desktop-mini-chat-title"
            active={props.generating()}
            text={props.title()}
            shimmerBaseColor={p().mutedForeground}
            highlightColor={p().foreground}
            style={{
              fontSize: 13,
              lineHeight: 16,
              fontWeight: '500',
              color: p().foreground,
              minWidth: 0,
              numberOfLines: 1,
              textOverflow: 'ellipsis',
            }}
          />
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <Text style={{ fontSize: 10.5, lineHeight: 13, color: p().mutedForeground, flexShrink: 1, numberOfLines: 1, textOverflow: 'ellipsis' }}>
              {subtitle().project}
            </Text>
            <If when={subtitle().branch !== null}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2, flexShrink: 1, minWidth: 0 }}>
                <Icon name="git-branch" size={11} color={p().mutedForeground} />
                <Text style={{ fontSize: 10.5, lineHeight: 13, color: p().mutedForeground, flexShrink: 1, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                  {subtitle().branch ?? ''}
                </Text>
              </View>
            </If>
          </View>
        </View>
      }
    >
      <View testID="desktop-mini-chat-session-switcher" style={{ gap: 6 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <Input
            autoFocus
            value={query()}
            onChange={e => query.set(e.value)}
            onSubmit={() => select(filtered()[index()])}
            placeholder={t('sessions.switcher.openAria')}
            style={{
              flex: 1,
              height: 32,
              paddingHorizontal: 10,
              borderRadius: 10,
              borderWidth: 0,
              backgroundColor: desktopGlassInsetFill(),
              color: p().foreground,
              fontSize: 13,
            }}
          />
          <Button
            testID="desktop-mini-chat-new-session-button"
            accessibilityLabel={t('sessions.sidebar.header.actions.newSession')}
            style={{
              height: 32,
              paddingHorizontal: 9,
              borderRadius: 10,
              backgroundColor: desktopGlassInsetFill(),
              alignItems: 'center',
              justifyContent: 'center',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
            onPress={newSession}
          >
            <Icon name="add" size={15} color={p().foreground} />
          </Button>
        </View>
        <Scroll style={{ maxHeight: 290 }}>
          <View style={{ gap: 2 }}>
            <Each of={filtered()} key={s => s.id}>
              {(session, idx) => {
                const selected = () => props.selectedId() === session().id;
                const focused = () => index() === idx();
                return (
                  <Button
                    testID={`desktop-mini-chat-session-row-${session().id}`}
                    ref={node => {
                      const id = session().id;
                      if (node) rows.set(id, node);
                      else rows.delete(id);
                    }}
                    onMouseEnter={() => index.set(idx())}
                    style={{
                      paddingHorizontal: 10,
                      paddingVertical: 7,
                      ...desktopGlassSelectionStyle(selected(), 10),
                      ...(!selected() && focused() ? { backgroundColor: desktopGlassHoverFill() } : {}),
                      flexDirection: 'row',
                      alignItems: 'center',
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={selected() ? undefined : { backgroundColor: desktopGlassHoverFill() }}
                    onPress={() => select(session())}
                  >
                    <Text style={{ fontSize: 13, color: p().foreground, flex: 1, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                      {session().title || t('miniChat.header.session')}
                    </Text>
                  </Button>
                );
              }}
            </Each>
          </View>
        </Scroll>
      </View>
    </Popover>
  );
}

function MiniChatContextUsage(props: { usage: () => DesktopContextUsage; expanded: () => boolean }) {
  const p = () => desktopPalette();
  const ring = computed(() =>
    buildMiniChatContextRingSvg({
      percentage: props.usage().percentage,
      pending: props.usage().pending,
      dark: p().dark,
      mutedForeground: p().mutedForeground,
    }),
  );
  return (
    <View
      testID="desktop-mini-chat-context-usage"
      accessibilityLabel={`${t('contextUsage.aria.label')} ${formatMiniChatContextTokens(props.usage())}`}
      desktop={{ windowDrag: false }}
      style={{ height: 28, paddingHorizontal: 6, flexDirection: 'row', alignItems: 'center' }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, flexShrink: 0 }}>
        <Image src={ring()} fadeDuration={0} style={{ width: 18, height: 18 }} />
        <Text style={{ fontSize: 11.5, fontWeight: '600', color: p().foreground, flexShrink: 0, numberOfLines: 1 }}>
          {formatMiniChatContextPercent(props.usage(), t('contextUsage.pending'))}
        </Text>
      </View>
      <DesktopHorizontalReveal testID="desktop-mini-chat-context-usage-details" open={props.expanded} gap={5}>
        <Text style={{ fontSize: 11.5, color: p().mutedForeground, flexShrink: 0, numberOfLines: 1 }}>
          {formatMiniChatContextTokens(props.usage())}
        </Text>
      </DesktopHorizontalReveal>
    </View>
  );
}

function MiniChatUnavailable() {
  const p = () => desktopPalette();
  return (
    <View
      testID="desktop-mini-chat-unavailable"
      style={{ flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 24 }}
    >
      <View
        style={{
          ...desktopGlassToolbarCapsuleStyle(12),
          maxWidth: 360,
          paddingHorizontal: 16,
          paddingVertical: 12,
          alignItems: 'center',
          gap: 4,
        }}
      >
        <Text style={{ fontSize: 13, fontWeight: '500', color: p().foreground, textAlign: 'center' }}>
          {t('miniChat.unavailable.title')}
        </Text>
        <Text style={{ fontSize: 12, color: p().mutedForeground, textAlign: 'center' }}>
          {t('miniChat.unavailable.description')}
        </Text>
      </View>
    </View>
  );
}

const botWorking = (bot: Row | null) => bot?.working === true || !!bot?.activeContactTurn;

function MiniChatAssistantIdentity(props: {
  bot: () => Row | null;
  title: () => string;
  active: () => boolean;
  catalog: () => ReturnType<typeof app.notificationCatalog>;
}) {
  const p = () => desktopPalette();
  const status = () => {
    const bot = props.bot();
    if (!bot) return '';
    if (botWorking(bot)) return t('assistants.conversation.typing');
    const createdAt = record(bot.latestMessagePreview).createdAt;
    if (typeof createdAt === 'number' && Number.isFinite(new Date(createdAt).getTime())) {
      const tag = language() === 'system' ? locale() : language();
      const day = createNativeContactDateFormatter(tag, t('common.date.today'), t('common.date.yesterday'), new Date())(createdAt);
      const time = formatTimeForLocale(createdAt, '24h', tag, { hour: '2-digit' });
      return t('assistants.conversation.lastContact', { time: `${day} ${time}` });
    }
    return props.catalog().domains.bots === 'complete'
      ? t('assistants.conversation.neverContacted')
      : t('common.loading');
  };
  return (
    <View testID="desktop-mini-chat-assistant-identity" style={{ flexDirection: 'row', alignItems: 'center', gap: 8, minWidth: 0 }}>
      <If when={props.bot() !== null}>
        {() => (
          <View style={{ width: 32, height: 32, flexShrink: 0 }}>
            <LazyAssistantAvatar bot={props.bot()!} size={32} active={props.active()} />
          </View>
        )}
      </If>
      <View style={{ minWidth: 0, flexShrink: 1 }}>
        <Text style={{ fontSize: 13.5, lineHeight: 17, fontWeight: '500', color: p().foreground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
          {props.title()}
        </Text>
        <If when={status() !== ''}>
          <Text style={{ fontSize: 10.5, lineHeight: 14, color: p().mutedForeground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
            {status()}
          </Text>
        </If>
      </View>
    </View>
  );
}

function MiniChatAssistantBody(props: {
  winId: string;
  focused: () => boolean;
  bot: () => Row | null;
  catalog: () => ReturnType<typeof app.notificationCatalog>;
  ownerHost: HostRuntimeInstance | null;
}) {
  const p = () => desktopPalette();
  const retry = () => {
    void (props.ownerHost ? props.ownerHost.refresh() : refresh()).catch(() => {});
  };
  // Keep the chat mounted across catalog refreshes that replace the bot row.
  const botId = computed(() => text(props.bot()?.id));
  return (
    <View style={{ flex: 1, minHeight: 0, position: 'relative' }}>
      <LazyAssistantWallpaper />
      <If
        when={botId() !== ''}
        else={() => (
          <View
            testID="desktop-mini-chat-assistant-unavailable"
            style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 16, paddingHorizontal: 24 }}
          >
            <Text style={{ fontSize: 13, color: p().mutedForeground, textAlign: 'center' }}>
              {props.catalog().domains.bots === 'complete'
                ? t('assistants.state.unavailable')
                : t('common.loading')}
            </Text>
            <If when={props.catalog().error !== null}>
              <Button
                style={{
                  height: 32,
                  paddingHorizontal: 14,
                  borderRadius: 10,
                  backgroundColor: p().buttonSolid,
                  alignItems: 'center',
                  justifyContent: 'center',
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: p().buttonSolidHover }}
                onPress={retry}
              >
                <Text style={{ fontSize: 13, color: p().foreground }}>{t('startup.initRecovery.retry')}</Text>
              </Button>
            </If>
          </View>
        )}
      >
        <Each of={[botId()]} key={id => id}>
          {() => {
            const bot = untracked(props.bot)!;
            return (
              <LazyDesktopChat
                target={{
                  kind: 'assistant',
                  id: text(bot.id),
                  title: text(bot.name),
                  directory: text(bot.effectiveWorkspacePath),
                }}
                assistantSurface
                miniChat
                windowId={props.winId}
                windowFocused={props.focused}
                contactBot={props.bot}
              />
            );
          }}
        </Each>
      </If>
    </View>
  );
}
