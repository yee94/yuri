import {
  cleanup,
  computed,
  effect,
  platform,
  signal,
  untracked,
  type Bounds,
  type Point,
  type Signal,
  type ViewRef,
} from 'nsh';
import type {
  DiffAnnotation,
  DiffLineRange,
  DiffViewRef,
  EditorBounds,
  EditorPosition,
  EditorSelection,
  TextViewRef,
  TextViewSelectionEvent,
} from 'nsh/base';
import { appendComposerQuote, EMPTY_COMPOSER_QUOTES } from '../ui/src/stores/composerQuotes';
import type { ChatTarget } from './model';
import { emitDesktopShortcutCommand } from './desktop-shortcuts';
import {
  desktopOpenMainTab,
  getDesktopWindowState,
  runWithDesktopWindowState,
  registerDesktopLifecycleHooks,
  useDesktopWindowState,
} from './desktop-state';

export const DESKTOP_ADD_TO_CHAT_SHORTCUT = 'mod+l';
export const DESKTOP_ADD_TO_SIDE_CHAT_SHORTCUT = 'mod+shift+s';

/** Grace delay before dropping selection when a native view briefly reports empty outside a menu press. */
export const DESKTOP_SELECTION_CLEAR_DELAY_MS = 80;
/** Grace window after releasing the selection menu so a press-clear race never drops onPress. */
export const DESKTOP_SELECTION_MENU_RELEASE_DELAY_MS = 140;
/** Short grace window so an outside press that actually starts a new DiffView gutter line selection does not clear it. */
export const DESKTOP_DIFF_SELECTION_OUTSIDE_GRACE_MS = 32;

export type DesktopSelectionActionHandlers = {
  addToChat: () => void | Promise<void>;
  addToSideChat?: () => void | Promise<void>;
  canAddToChat?: () => boolean;
  canAddToSideChat?: () => boolean;
  dismiss: () => void;
};

type DesktopSelectionRegistration = {
  owner: object;
  handlers: DesktopSelectionActionHandlers;
};

const activeSelectionByWindow = new Map<string, DesktopSelectionRegistration>();
const quotesStoreByWindow = new Map<string, Signal<Record<string, readonly string[]>>>();

function resolveWindowId(explicit?: string): string {
  return explicit?.trim() || useDesktopWindowState().windowId;
}

function getWindowQuotesSignal(windowId: string): Signal<Record<string, readonly string[]>> {
  let store = quotesStoreByWindow.get(windowId);
  if (!store) {
    store = signal<Record<string, readonly string[]>>({});
    quotesStoreByWindow.set(windowId, store);
  }
  return store;
}

/** Compact shortcut glyph aligned with WebView `TextSelectionMenu.tsx` (e.g. `⌘L`, `⇧⌘S`). */
export function formatDesktopSelectionShortcut(combo: string): string {
  const mac = platform.os === 'macos';
  const parts = combo
    .split('+')
    .map(part => part.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) return '';
  const keyRaw = parts[parts.length - 1]!;
  const key = keyRaw.length === 1 ? keyRaw.toUpperCase() : keyRaw;
  const mods = parts.slice(0, -1);
  if (!mac) {
    const labels = mods.map(mod =>
      mod === 'mod' || mod === 'ctrl' || mod === 'control'
        ? 'Ctrl'
        : mod === 'shift'
          ? 'Shift'
          : mod === 'alt' || mod === 'option'
            ? 'Alt'
            : mod,
    );
    return [...labels, key].join('+');
  }
  const order = ['⌃', '⌥', '⇧', '⌘'];
  const symbols = mods
    .map(mod =>
      mod === 'mod' || mod === 'meta' || mod === 'cmd' || mod === 'command'
        ? '⌘'
        : mod === 'shift'
          ? '⇧'
          : mod === 'alt' || mod === 'option'
            ? '⌥'
            : mod === 'ctrl' || mod === 'control'
              ? '⌃'
              : mod,
    )
    .sort((a, b) => order.indexOf(a) - order.indexOf(b));
  return [...symbols, key].join('');
}

function compareEditorPos(a: EditorPosition, b: EditorPosition): number {
  return a.line !== b.line ? a.line - b.line : a.column - b.column;
}

export type NormalizedEditorSelectionRange = {
  start: EditorPosition;
  end: EditorPosition;
  /** 1-based inclusive start line number. */
  startLine: number;
  /** 1-based inclusive end line number. */
  endLine: number;
};

/** Normalizes an editor selection into ordered endpoints and 1-based inclusive line numbers. */
export function normalizeEditorSelectionRange(
  selection: EditorSelection | null | undefined,
): NormalizedEditorSelectionRange | null {
  if (!selection) return null;
  const cmp = compareEditorPos(selection.anchor, selection.head);
  if (cmp === 0) return null;
  const start = cmp < 0 ? selection.anchor : selection.head;
  const end = cmp < 0 ? selection.head : selection.anchor;
  const startLine = start.line + 1;
  // When a multi-line selection stops at column 0 of the next line, exclude that trailing line.
  const endLine = end.column === 0 && end.line > start.line ? end.line : end.line + 1;
  return { start, end, startLine, endLine: Math.max(startLine, endLine) };
}

export type MeasuredViewRect = {
  bounds: Bounds;
  pagePosition: Point;
};

function readWindowZoomFactor(windowId: string): number {
  const win = getDesktopWindowState(windowId) ?? useDesktopWindowState();
  const zoom = win ? untracked(win.state.zoomFactor) : 1;
  return typeof zoom === 'number' && Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
}

function sameBounds(a: Bounds | null, b: Bounds | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.origin.x === b.origin.x &&
    a.origin.y === b.origin.y &&
    a.size.width === b.size.width &&
    a.size.height === b.size.height
  );
}

/**
 * Compensates for unpatched NSH Core `page_bounds` returning `measure(id).page + localBounds.origin`
 * without multiplying `localBounds` by the enclosing `<DesktopZoomViewport>` zoom factor.
 * Idempotent once native `nsh-core` applies `origin.scale`: detects already-scaled bounds via size ratio.
 */
export function normalizeZoomedPageBounds(
  pageBounds: Bounds | null | undefined,
  localBounds: Bounds | null | undefined,
  zoom: number,
): Bounds | null {
  if (!pageBounds) return null;
  if (!localBounds || !Number.isFinite(zoom) || zoom <= 0 || Math.abs(zoom - 1) < 1e-4) {
    return pageBounds;
  }
  const lx = localBounds.origin.x;
  const ly = localBounds.origin.y;
  const lw = localBounds.size.width;
  const lh = localBounds.size.height;
  const px = pageBounds.origin.x;
  const py = pageBounds.origin.y;
  const pw = pageBounds.size.width;
  const ph = pageBounds.size.height;
  if (
    !Number.isFinite(lx) ||
    !Number.isFinite(ly) ||
    !Number.isFinite(lw) ||
    !Number.isFinite(lh) ||
    !Number.isFinite(px) ||
    !Number.isFinite(py) ||
    !Number.isFinite(pw) ||
    !Number.isFinite(ph)
  ) {
    return pageBounds;
  }
  const [localExtent, pageExtent] = lw >= lh ? [lw, pw] : [lh, ph];
  if (localExtent <= 0) return pageBounds;
  const unscaledErr = Math.abs(pageExtent - localExtent);
  const scaledErr = Math.abs(pageExtent - localExtent * zoom);
  if (scaledErr <= unscaledErr) {
    return pageBounds;
  }
  return {
    origin: {
      x: px + lx * (zoom - 1),
      y: py + ly * (zoom - 1),
    },
    size: {
      width: lw * zoom,
      height: lh * zoom,
    },
  };
}

/** Returns whether a root-view point lies inside a measured view rect. */
export function isPointInsideMeasuredRect(
  point: Point | null | undefined,
  rect: MeasuredViewRect | null | undefined,
  zoom = 1,
): boolean {
  if (!point || !rect) return false;
  const scale = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const { x, y } = point;
  const rx = rect.pagePosition.x;
  const ry = rect.pagePosition.y;
  const rw = rect.bounds.size.width * scale;
  const rh = rect.bounds.size.height * scale;
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(rx) ||
    !Number.isFinite(ry) ||
    !Number.isFinite(rw) ||
    !Number.isFinite(rh)
  ) {
    return false;
  }
  return x >= rx && x <= rx + rw && y >= ry && y <= ry + rh;
}

/** Returns whether an anchor's root-view Y coordinate is inside a measured viewport's vertical span. */
export function isAnchorYInsideViewport(
  anchorY: number,
  viewport: MeasuredViewRect | null | undefined,
  tolerance = 2,
  zoom = 1,
): boolean {
  if (!viewport || !Number.isFinite(anchorY)) return true;
  const scale = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const top = viewport.pagePosition.y;
  const height = viewport.bounds.size.height * scale;
  if (!Number.isFinite(top) || !Number.isFinite(height) || height <= 0) return true;
  return anchorY >= top - tolerance && anchorY <= top + height + tolerance;
}

/** Picks the best root-view anchor bounds for an editor selection (first visible row, matching WebView). */
export function anchorBoundsFromEditorRange(bounds: readonly EditorBounds[]): Bounds | null {
  let fallback: Bounds | null = null;
  for (const item of bounds) {
    const page = item?.pageBounds;
    if (!page) continue;
    if (
      !Number.isFinite(page.origin.x) ||
      !Number.isFinite(page.origin.y) ||
      !Number.isFinite(page.size.width) ||
      !Number.isFinite(page.size.height) ||
      (page.size.width <= 0 && page.size.height <= 0)
    ) {
      continue;
    }
    if (!fallback) fallback = page;
    const local = item.bounds;
    if (
      !local ||
      !Number.isFinite(local.origin.y) ||
      !Number.isFinite(local.size.height) ||
      local.origin.y + local.size.height > 0
    ) {
      return page;
    }
  }
  return fallback;
}

function fileBasename(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function fenceForCode(code: string): string {
  let maxRun = 0;
  const matches = code.match(/`+/g);
  if (matches) {
    for (const run of matches) {
      if (run.length > maxRun) maxRun = run.length;
    }
  }
  return '`'.repeat(Math.max(3, maxRun + 1));
}

/** Formats selected code from Editor / DiffView into a Markdown quote carrying file path & line range. */
export function formatCodeSelectionQuote(input: {
  path: string;
  startLine?: number;
  endLine?: number;
  language?: string;
  code: string;
}): string {
  const normalizedCode = input.code.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  if (!normalizedCode.trim()) return '';
  const name = fileBasename(input.path) || input.path.trim();
  const hasStart = typeof input.startLine === 'number' && Number.isFinite(input.startLine) && input.startLine > 0;
  const hasEnd = typeof input.endLine === 'number' && Number.isFinite(input.endLine) && input.endLine > 0;
  const lineSuffix = hasStart
    ? hasEnd && input.endLine !== input.startLine
      ? `:${Math.min(input.startLine!, input.endLine!)}-${Math.max(input.startLine!, input.endLine!)}`
      : `:${input.startLine}`
    : '';
  const header = name ? `\`${name}${lineSuffix}\`\n` : '';
  const lang = input.language?.trim() ?? '';
  const fence = fenceForCode(normalizedCode);
  return `${header}${fence}${lang}\n${normalizedCode}\n${fence}`;
}

export function registerDesktopSelection(
  owner: object,
  handlers: DesktopSelectionActionHandlers,
  windowId?: string,
): void {
  const id = resolveWindowId(windowId);
  const previous = activeSelectionByWindow.get(id);
  if (previous && previous.owner !== owner) {
    activeSelectionByWindow.delete(id);
    try {
      previous.handlers.dismiss();
    } catch {
      // Previous owner teardown must not block new selection registration.
    }
  }
  activeSelectionByWindow.set(id, { owner, handlers });
}

export function unregisterDesktopSelection(owner: object, windowId?: string): void {
  const id = resolveWindowId(windowId);
  const current = activeSelectionByWindow.get(id);
  if (current && current.owner === owner) {
    activeSelectionByWindow.delete(id);
  }
}

export function dismissDesktopSelection(windowId?: string): void {
  const id = resolveWindowId(windowId);
  const current = activeSelectionByWindow.get(id);
  if (!current) return;
  activeSelectionByWindow.delete(id);
  try {
    current.handlers.dismiss();
  } catch {
    // Ignore dismiss errors during navigation or teardown.
  }
}

/**
 * Intercepts selection shortcuts (`mod+l` / `mod+shift+s`) when the window has an active
 * text or code selection, matching WebView's capture-phase priority over global bindings.
 */
export function consumeDesktopSelectionShortcut(
  action: 'chat' | 'btw',
  windowId?: string,
): boolean {
  const id = resolveWindowId(windowId);
  const current = activeSelectionByWindow.get(id);
  if (!current) return false;
  if (action === 'chat') {
    if (current.handlers.canAddToChat && !current.handlers.canAddToChat()) return false;
    void current.handlers.addToChat();
    return true;
  }
  if (!current.handlers.addToSideChat) return false;
  if (current.handlers.canAddToSideChat && !current.handlers.canAddToSideChat()) return false;
  void current.handlers.addToSideChat();
  return true;
}

export function desktopConversationQuoteKey(target: ChatTarget | null | undefined): string {
  if (!target || target.kind !== 'session' || !target.id) return 'draft';
  if (target.remote) {
    return `remote:${target.remote.hubId}:${target.remote.hostId}:${target.remote.instanceId}:${target.directory}:${target.id}`;
  }
  return `session:${target.directory}:${target.id}`;
}

export function desktopConversationQuotes(key: string, windowId?: string): readonly string[] {
  const store = getWindowQuotesSignal(resolveWindowId(windowId));
  return store()[key] ?? EMPTY_COMPOSER_QUOTES;
}

export function desktopAddConversationQuote(
  quote: string,
  target?: ChatTarget | null,
  options?: { windowId?: string; focusComposer?: boolean },
): boolean {
  const trimmed = quote.trim();
  if (!trimmed) return false;
  const id = resolveWindowId(options?.windowId);
  const win = getDesktopWindowState(id);
  const resolvedTarget = target !== undefined ? target : win ? untracked(win.state.activeChat) : null;
  if (resolvedTarget && resolvedTarget.kind !== 'session') return false;
  const key = desktopConversationQuoteKey(resolvedTarget);
  const store = getWindowQuotesSignal(id);
  const prevMap = untracked(store);
  const prev = prevMap[key] ?? EMPTY_COMPOSER_QUOTES;
  const next = appendComposerQuote(prev, trimmed);
  if (next !== prev) {
    store.set({ ...prevMap, [key]: next });
  }
  if (win && untracked(win.state.activeMainTab) !== 'chat') {
    runWithDesktopWindowState(win, () => desktopOpenMainTab('chat'));
  }
  if (options?.focusComposer !== false) {
    emitDesktopShortcutCommand('focus-input', id);
  }
  return true;
}

export function desktopRemoveConversationQuote(key: string, index: number, windowId?: string): void {
  const store = getWindowQuotesSignal(resolveWindowId(windowId));
  const prevMap = untracked(store);
  const prev = prevMap[key];
  if (!prev || index < 0 || index >= prev.length) return;
  const next = prev.filter((_, i) => i !== index);
  if (next.length === 0) {
    const rest = { ...prevMap };
    delete rest[key];
    store.set(rest);
  } else {
    store.set({ ...prevMap, [key]: next });
  }
}

export function desktopClearAdmittedConversationQuotes(
  key: string,
  admitted: readonly string[],
  windowId?: string,
): void {
  if (admitted.length === 0) return;
  const store = getWindowQuotesSignal(resolveWindowId(windowId));
  const prevMap = untracked(store);
  const staged = prevMap[key];
  if (!staged || staged.length === 0) return;
  // Clear only the exact prefix/set admitted on send so quotes added while in-flight survive.
  const exactMatch =
    staged.length === admitted.length && staged.every((item, idx) => item === admitted[idx]);
  if (exactMatch) {
    const rest = { ...prevMap };
    delete rest[key];
    store.set(rest);
    return;
  }
  const admittedSet = new Set(admitted);
  const remaining = staged.filter(item => !admittedSet.has(item));
  if (remaining.length === 0) {
    const rest = { ...prevMap };
    delete rest[key];
    store.set(rest);
  } else if (remaining.length !== staged.length) {
    store.set({ ...prevMap, [key]: remaining });
  }
}

export function desktopResetSelectionState(windowId?: string): void {
  const id = resolveWindowId(windowId);
  dismissDesktopSelection(id);
  const store = quotesStoreByWindow.get(id);
  if (store) store.set({});
}

export function desktopDisposeSelectionWindow(windowId: string): void {
  const id = windowId.trim();
  if (!id) return;
  dismissDesktopSelection(id);
  activeSelectionByWindow.delete(id);
  quotesStoreByWindow.delete(id);
}

registerDesktopLifecycleHooks({
  onHostReset: windowId => desktopResetSelectionState(windowId),
  onWindowDispose: windowId => desktopDisposeSelectionWindow(windowId),
});

export type DesktopTextSelectionEntry = {
  source: TextViewRef;
  text: string;
  markdown?: string;
  pageBounds: Bounds | null;
};

/**
 * Reusable state machine for selectable `TextView` regions on desktop (Chat transcript
 * and Markdown preview), handling press-clear races, markdown prefetch, and window-level
 * single-active-selection coordination.
 */
export function createDesktopTextSelectionController(deps: {
  windowId?: string;
  allowed: () => boolean;
  canAddToChat?: () => boolean;
  canAddToSideChat: () => boolean;
  onAddToChat: (markdown: string) => void | Promise<void>;
  onAddToSideChat: (markdown: string) => void | Promise<void>;
  fallbackAnchor?: () => Bounds | ViewRef | null;
}) {
  const owner = {};
  const windowId = resolveWindowId(deps.windowId);
  const entry = signal<DesktopTextSelectionEntry | null>(null);
  let clearTimer: ReturnType<typeof setTimeout> | undefined;
  let releaseTimer: ReturnType<typeof setTimeout> | undefined;
  let menuPressed = false;
  let clearedWhilePressed = false;

  const cancelTimers = () => {
    clearTimeout(clearTimer);
    clearTimer = undefined;
    clearTimeout(releaseTimer);
    releaseTimer = undefined;
  };

  const holdMenuPress = () => {
    menuPressed = true;
    clearedWhilePressed = false;
    cancelTimers();
  };

  const releaseMenuPress = () => {
    clearTimeout(releaseTimer);
    releaseTimer = setTimeout(() => {
      releaseTimer = undefined;
      menuPressed = false;
      if (clearedWhilePressed) {
        clearedWhilePressed = false;
        entry.set(null);
        unregisterDesktopSelection(owner, windowId);
      }
    }, DESKTOP_SELECTION_MENU_RELEASE_DELAY_MS);
  };

  const dismiss = (clearNative = false) => {
    menuPressed = false;
    clearedWhilePressed = false;
    cancelTimers();
    const prev = untracked(entry);
    entry.set(null);
    unregisterDesktopSelection(owner, windowId);
    if (clearNative && prev) {
      try {
        prev.source.node.clearSelection();
      } catch {
        // Ignore clear failures on unmounted native nodes.
      }
    }
  };

  async function resolveMarkdown(selected: DesktopTextSelectionEntry): Promise<string> {
    const live = await selected.source.selectedText({ format: 'markdown' }).catch(() => '');
    return live.trim() || selected.markdown || selected.text.trim();
  }

  async function runAction(toBtw: boolean) {
    menuPressed = false;
    clearedWhilePressed = false;
    cancelTimers();
    const selected = untracked(entry);
    if (!selected || !deps.allowed()) return;
    if (toBtw ? !deps.canAddToSideChat() : deps.canAddToChat && !deps.canAddToChat()) return;
    const markdown = await resolveMarkdown(selected);
    if (!markdown) {
      dismiss(true);
      return;
    }
    dismiss(true);
    if (toBtw) await deps.onAddToSideChat(markdown);
    else await deps.onAddToChat(markdown);
  }

  function onQuoteSelection(source: TextViewRef, text: string, event?: TextViewSelectionEvent) {
    const previous = untracked(entry);
    if (!text.trim()) {
      if (previous?.source !== source) return;
      if (menuPressed) {
        clearedWhilePressed = true;
        return;
      }
      clearTimeout(clearTimer);
      clearTimer = setTimeout(() => {
        clearTimer = undefined;
        if (!menuPressed && untracked(entry) === previous) {
          entry.set(null);
          unregisterDesktopSelection(owner, windowId);
        }
      }, DESKTOP_SELECTION_CLEAR_DELAY_MS);
      return;
    }

    clearedWhilePressed = false;
    clearTimeout(clearTimer);
    clearTimer = undefined;
    if (!deps.allowed()) return;

    const pageBounds =
      event?.pageBounds !== undefined
        ? normalizeZoomedPageBounds(event.pageBounds, event.bounds, readWindowZoomFactor(windowId))
        : previous?.source === source
          ? previous.pageBounds
          : null;
    if (
      previous &&
      previous.source === source &&
      previous.text === text &&
      sameBounds(previous.pageBounds, pageBounds)
    ) {
      return;
    }

    const next: DesktopTextSelectionEntry = { source, text, pageBounds };
    entry.set(next);
    void source
      .selectedText({ format: 'markdown' })
      .then(md => {
        if (untracked(entry) === next && md.trim()) next.markdown = md.trim();
      })
      .catch(() => {});

    if (previous && previous.source !== source) {
      try {
        previous.source.node.clearSelection();
      } catch {
        // Ignore clear errors on replaced selection owners.
      }
    }

    registerDesktopSelection(owner, {
      canAddToChat: deps.canAddToChat,
      canAddToSideChat: deps.canAddToSideChat,
      addToChat: () => runAction(false),
      addToSideChat: () => runAction(true),
      dismiss: () => dismiss(true),
    }, windowId);
  }

  function handlePressOutside(event?: { pagePosition?: Point }) {
    const current = untracked(entry);
    if (!current) return;
    const point = event?.pagePosition;
    const measure = current.source.node.measure;
    if (!point || typeof measure !== 'function') {
      dismiss(true);
      return;
    }
    void Promise.resolve(measure.call(current.source.node))
      .then(rect => {
        if (untracked(entry) !== current) return;
        dismiss(!isPointInsideMeasuredRect(point, rect, readWindowZoomFactor(windowId)));
      })
      .catch(() => {
        if (untracked(entry) === current) dismiss(true);
      });
  }

  effect(() => {
    if (!deps.allowed()) {
      untracked(() => dismiss(true));
    }
  });

  cleanup(() => {
    cancelTimers();
    unregisterDesktopSelection(owner, windowId);
  });

  const open = computed(() => deps.allowed() && entry() !== null);
  const anchor = computed<Bounds | ViewRef | null>(() => {
    const current = entry();
    if (!current) return null;
    return current.pageBounds ?? deps.fallbackAnchor?.() ?? current.source.node;
  });

  return Object.freeze({
    entry,
    open,
    anchor,
    onQuoteSelection,
    holdMenuPress,
    releaseMenuPress,
    handlePressOutside,
    addToChat: () => runAction(false),
    addToSideChat: () => runAction(true),
    dismiss: () => dismiss(false),
    clearSelection: () => dismiss(true),
  });
}

export type DesktopDiffSelectionEntry = {
  range: DiffLineRange;
  text: string;
  anchorId: string;
};

/**
 * Reusable state machine for `DiffView` line selection on desktop: anchors the floating
 * action menu to a zero-height `DiffAnnotation` beneath the last selected line (including
 * soft-wrapped continuations), hides it cleanly when scrolled outside the diff viewport,
 * and clears native line highlights on Escape, outside blur, or selection replacement.
 */
export function createDesktopDiffSelectionController(deps: {
  getRef: () => DiffViewRef | undefined;
  allowed: () => boolean;
  canAddToChat?: () => boolean;
  canAddToSideChat: () => boolean;
  formatQuote: (entry: { range: DiffLineRange; text: string }) => string;
  onAddToChat: (quote: string) => void | Promise<void>;
  onAddToSideChat: (quote: string) => void | Promise<void>;
}) {
  const owner = {};
  const windowId = useDesktopWindowState().windowId;
  const entry = signal<DesktopDiffSelectionEntry | null>(null);
  const anchorNode = signal<ViewRef | null>(null);
  const anchorInView = signal(true);
  let selectionSeq = 0;
  let visibilitySeq = 0;
  let anchorEpoch = 0;
  let outsideDismissTimer: ReturnType<typeof setTimeout> | undefined;

  const cancelOutsideDismiss = () => {
    clearTimeout(outsideDismissTimer);
    outsideDismissTimer = undefined;
  };

  const dismiss = (clearNative = false) => {
    cancelOutsideDismiss();
    selectionSeq++;
    visibilitySeq++;
    entry.set(null);
    anchorNode.set(null);
    anchorInView.set(true);
    unregisterDesktopSelection(owner, windowId);
    const view = deps.getRef();
    if (clearNative && view) {
      try {
        view.setSelectedLines(null);
      } catch {
        // Ignore clear errors on unmounted diff views.
      }
    }
  };

  const runAction = (toBtw: boolean) => {
    const sel = untracked(entry);
    if (!sel || !deps.allowed()) return;
    if (toBtw ? !deps.canAddToSideChat() : deps.canAddToChat && !deps.canAddToChat()) return;
    const quote = deps.formatQuote({ range: sel.range, text: sel.text });
    dismiss(true);
    if (!quote) return;
    if (toBtw) void deps.onAddToSideChat(quote);
    else void deps.onAddToChat(quote);
  };

  const onLineSelectionChange = (range: DiffLineRange | null) => {
    cancelOutsideDismiss();
    const view = deps.getRef();
    if (!range || !view || !untracked(deps.allowed)) {
      dismiss(false);
      return;
    }
    const seq = ++selectionSeq;
    void view
      .selectedText()
      .then(selectedText => {
        if (seq !== selectionSeq || deps.getRef() !== view || !untracked(deps.allowed)) return;
        if (!selectedText.trim()) {
          dismiss(false);
          return;
        }
        const prev = untracked(entry);
        const sameAnchorLine =
          prev !== null && prev.range.side === range.side && prev.range.end === range.end;
        const anchorId = sameAnchorLine
          ? prev.anchorId
          : `desktop-selection-anchor-${(anchorEpoch = (anchorEpoch + 1) & 1)}`;
        if (!sameAnchorLine) {
          anchorNode.set(null);
        }
        anchorInView.set(true);
        entry.set({ range, text: selectedText, anchorId });
        registerDesktopSelection(owner, {
          canAddToChat: deps.canAddToChat,
          canAddToSideChat: deps.canAddToSideChat,
          addToChat: () => runAction(false),
          addToSideChat: () => runAction(true),
          dismiss: () => dismiss(true),
        }, windowId);
      })
      .catch(() => {
        if (seq === selectionSeq) dismiss(false);
      });
  };

  const attachAnchorNode = (annotationId: string, node: ViewRef | null) => {
    if (node && untracked(entry)?.anchorId === annotationId) {
      anchorNode.set(node);
    }
  };

  const detachAnchorNode = (node: ViewRef | null) => {
    if (node && untracked(anchorNode) === node) {
      anchorNode.set(null);
    }
  };

  const syncAnchorVisibility = () => {
    const view = deps.getRef();
    const anchor = untracked(anchorNode);
    if (!view || !anchor || !untracked(entry)) return;
    if (typeof anchor.measure !== 'function' || typeof view.node?.measure !== 'function') return;
    const seq = ++visibilitySeq;
    void Promise.all([
      Promise.resolve(anchor.measure()).catch(() => null),
      Promise.resolve(view.node.measure()).catch(() => null),
    ]).then(([anchorRect, diffRect]) => {
      if (seq !== visibilitySeq || deps.getRef() !== view || untracked(anchorNode) !== anchor) {
        return;
      }
      if (!anchorRect || !diffRect) return;
      anchorInView.set(isAnchorYInsideViewport(anchorRect.pagePosition.y, diffRect, 2, readWindowZoomFactor(windowId)));
    });
  };

  const handlePressOutside = () => {
    if (!untracked(entry)) return;
    const seqAtPress = selectionSeq;
    cancelOutsideDismiss();
    outsideDismissTimer = setTimeout(() => {
      outsideDismissTimer = undefined;
      if (selectionSeq === seqAtPress && untracked(entry) !== null) {
        dismiss(true);
      }
    }, DESKTOP_DIFF_SELECTION_OUTSIDE_GRACE_MS);
  };

  effect(() => {
    if (!deps.allowed()) {
      untracked(() => dismiss(true));
    }
  });

  cleanup(() => {
    cancelOutsideDismiss();
    unregisterDesktopSelection(owner, windowId);
  });

  const annotations = computed<DiffAnnotation[]>(() => {
    const sel = entry();
    if (!sel || !deps.allowed()) return [];
    return [{ id: sel.anchorId, side: sel.range.side, line: sel.range.end }];
  });

  const open = computed(() => deps.allowed() && entry() !== null && anchorInView());

  return Object.freeze({
    entry,
    annotations,
    open,
    anchor: anchorNode,
    anchorInView,
    onLineSelectionChange,
    attachAnchorNode,
    detachAnchorNode,
    syncAnchorVisibility,
    handlePressOutside,
    addToChat: () => runAction(false),
    addToSideChat: () => runAction(true),
    dismiss: () => dismiss(false),
    clearSelection: () => dismiss(true),
  });
}
