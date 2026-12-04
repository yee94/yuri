import type { PluginListenerHandle } from '@capacitor/core';

import {
  filesFromNativeComposerPayload,
  getNativeIosComposerPlugin,
  hiddenNativeIosComposerWarmState,
  parseNativeComposerAcceptIndex,
  parseNativeComposerHeight,
  parseNativeComposerRemoveAttachmentId,
  parseNativeComposerSelection,
  setNativeComposerDocumentClass,
  skippedNamesFromNativeComposerPayload,
  type NativeIosComposerEventPayload,
  type NativeIosComposerPlugin,
  type NativeIosComposerState,
} from './native-ios-composer';

export type NativeIosComposerSessionHandlers = {
  onText: (text: string, composing: boolean, selection: { start: number; end: number } | null) => void;
  onSend: (text: string, sourceFrame?: NativeIosComposerEventPayload['sourceFrame']) => void;
  onAbort: () => void;
  onAttach: () => void;
  onFiles: (files: File[], skipped: string[]) => void;
  onRemoveAttachment: (id: string) => void;
  onOpenModel: () => void;
  onCycleAgent: () => void;
  onOpenAgent: () => void;
  onHeight: (height: number) => void;
  onScrollToBottom: () => void;
  onAutocompleteAccept: (index: number) => void;
  onAutocompleteDismiss: () => void;
};

/**
 * One native overlay for the process. ChatInput may remount on every phone
 * page (projects↔chat, nested push/pop); the UITextView / glass view must not.
 * Homepage `warm` pre-creates the glass while the tab bar is up so entering
 * chat is show/apply, not UIGlassEffect init. Leaving chat calls `conceal`
 * (`hide`) first so the pill is gone before the Projects underlay is fully on
 * screen. `dismiss` waits one macrotask for a same-flush remount; listeners
 * survive idle teardown; a new foreground claim replaces their owner generation
 * without rebuilding the installed glass view.
 */
export const createNativeIosComposerSession = (
  getPlugin: () => NativeIosComposerPlugin = getNativeIosComposerPlugin,
) => {
  let retainCount = 0;
  let hideTimer: ReturnType<typeof setTimeout> | null = null;
  let listeners: PluginListenerHandle[] = [];
  let handlers: NativeIosComposerSessionHandlers | null = null;
  let lastText = '';
  let concealed = false;
  let warmed = false;
  let foregroundOwner: symbol | null = null;
  let foregroundState: NativeIosComposerState | null = null;
  let foregroundReady = false;

  const cancelHide = (): void => {
    if (hideTimer === null) return;
    clearTimeout(hideTimer);
    hideTimer = null;
  };

  const dispatch = <K extends keyof NativeIosComposerSessionHandlers>(
    name: K,
    ...args: Parameters<NativeIosComposerSessionHandlers[K]>
  ): void => {
    const current = handlers;
    if (!current) return;
    (current[name] as (...values: typeof args) => void)(...args);
  };

  const attachListeners = async (owner?: symbol): Promise<void> => {
    if (listeners.length > 0) return;
    const plugin = getPlugin();
    const deliver: typeof dispatch = (name, ...args) => {
      if (owner && (foregroundOwner !== owner || !foregroundReady)) return;
      dispatch(name, ...args);
    };
    const next = await Promise.all([
      plugin.addListener('textChanged', (payload: NativeIosComposerEventPayload) => {
        const text = typeof payload.text === 'string' ? payload.text : '';
        if (owner && (foregroundOwner !== owner || !foregroundReady)) return;
        lastText = text;
        deliver('onText', text, payload.composing === true, parseNativeComposerSelection(payload));
      }),
      plugin.addListener('send', (payload: NativeIosComposerEventPayload) => {
        const text = typeof payload.text === 'string' ? payload.text : lastText;
        if (owner && (foregroundOwner !== owner || !foregroundReady)) return;
        lastText = text;
        const frame = payload.sourceFrame;
        if (frame && [frame.left, frame.top, frame.width, frame.height].every(Number.isFinite)
          && frame.width > 0 && frame.height > 0) deliver('onSend', text, frame);
        else deliver('onSend', text);
      }),
      plugin.addListener('abort', () => { deliver('onAbort'); }),
      plugin.addListener('attach', () => { deliver('onAttach'); }),
      plugin.addListener('filesPicked', (payload: NativeIosComposerEventPayload) => {
        if (owner && (foregroundOwner !== owner || !foregroundReady)) return;
        deliver(
          'onFiles',
          filesFromNativeComposerPayload(payload),
          skippedNamesFromNativeComposerPayload(payload),
        );
        if (!owner || foregroundOwner === owner) void getPlugin().focus();
      }),
      plugin.addListener('removeAttachment', (payload: NativeIosComposerEventPayload) => {
        const id = parseNativeComposerRemoveAttachmentId(payload);
        if (id) deliver('onRemoveAttachment', id);
      }),
      plugin.addListener('openModel', () => { deliver('onOpenModel'); }),
      plugin.addListener('cycleAgent', () => { deliver('onCycleAgent'); }),
      plugin.addListener('openAgent', () => { deliver('onOpenAgent'); }),
      plugin.addListener('heightChanged', (payload: NativeIosComposerEventPayload) => {
        deliver('onHeight', parseNativeComposerHeight(payload));
      }),
      plugin.addListener('scrollToBottom', () => { deliver('onScrollToBottom'); }),
      plugin.addListener('autocompleteAccept', (payload: NativeIosComposerEventPayload) => {
        deliver('onAutocompleteAccept', parseNativeComposerAcceptIndex(payload));
      }),
      plugin.addListener('autocompleteDismiss', () => { deliver('onAutocompleteDismiss'); }),
    ]);
    if (listeners.length > 0 || owner && foregroundOwner !== owner) {
      for (const handle of next) void handle.remove();
      return;
    }
    listeners = next;
  };

  const commitHide = (root: HTMLElement): void => {
    if (retainCount > 0) return;
    handlers = null;
    concealed = false;
    setNativeComposerDocumentClass(root, false);
    void getPlugin().dismiss();
  };

  return {
    owns(owner: symbol): boolean {
      return foregroundOwner === owner;
    },
    async claim(owner: symbol, root: HTMLElement, state: NativeIosComposerState, next: NativeIosComposerSessionHandlers): Promise<void> {
      cancelHide();
      for (const listener of listeners) void listener.remove();
      listeners = [];
      foregroundOwner = owner;
      foregroundState = state;
      foregroundReady = false;
      handlers = next;
      retainCount = 1;
      concealed = false;
      warmed = true;
      lastText = state.text;
      setNativeComposerDocumentClass(root, true);
      await attachListeners(owner);
      if (foregroundOwner !== owner) return;
      foregroundReady = true;
      await getPlugin().present(foregroundState ?? state);
    },
    updateOwner(owner: symbol, state: Partial<NativeIosComposerState> & { forceText?: boolean; caret?: number }): void {
      if (foregroundOwner !== owner) return;
      if (foregroundState) foregroundState = { ...foregroundState, ...state };
      if (typeof state.text === 'string') lastText = state.text;
      void getPlugin().update(state);
    },
    releaseOwner(owner: symbol, root: HTMLElement): void {
      if (foregroundOwner !== owner) return;
      foregroundOwner = null;
      foregroundState = null;
      foregroundReady = false;
      handlers = null;
      if (!concealed) void getPlugin().hide();
      concealed = true;
      setNativeComposerDocumentClass(root, false);
      this.release(root);
    },
    bind(next: NativeIosComposerSessionHandlers): void {
      handlers = next;
    },
    rememberText(text: string): void {
      lastText = text;
    },
    rememberState(state: NativeIosComposerState): void {
      lastText = state.text;
    },
    focus(): void {
      if (retainCount === 0 || concealed) return;
      void getPlugin().focus();
    },
    /**
     * Visual hide now. The UITextView / glass view stay installed so a later
     * retain or cancelled back can show them again. Teardown is `release`.
     * Reveal only unhides — it must not present last JS state over live text.
     */
    conceal(): void {
      if (concealed || retainCount === 0) return;
      concealed = true;
      void getPlugin().hide();
    },
    reveal(): void {
      if (!concealed || retainCount === 0) return;
      concealed = false;
      void getPlugin().show();
    },
    /**
     * Install the glass overlay while it is still hidden. Safe on the
     * homepage: does not set the document class or increment retainCount.
     * A later retain present() applies live state and unhides.
     */
    async warm(): Promise<void> {
      if (warmed || retainCount > 0) return;
      warmed = true;
      await getPlugin().present(hiddenNativeIosComposerWarmState());
    },
    async retain(root: HTMLElement, state: NativeIosComposerState): Promise<void> {
      cancelHide();
      retainCount += 1;
      concealed = false;
      warmed = true;
      lastText = state.text;
      setNativeComposerDocumentClass(root, true);
      if (listeners.length === 0) await attachListeners();
      await getPlugin().present(state);
    },
    release(root: HTMLElement): void {
      retainCount = Math.max(0, retainCount - 1);
      if (retainCount > 0) return;
      cancelHide();
      hideTimer = setTimeout(() => {
        hideTimer = null;
        commitHide(root);
      }, 0);
    },
    /**
     * Drop a warmed/retained overlay immediately (native-UI kill switch).
     * Resets `warmed` so a later `warm` can reinstall.
     */
    shutdown(root: HTMLElement = document.documentElement): void {
      cancelHide();
      const hadNativeOverlay = warmed || retainCount > 0;
      retainCount = 0;
      warmed = false;
      concealed = false;
      handlers = null;
      foregroundOwner = null;
      foregroundState = null;
      foregroundReady = false;
      setNativeComposerDocumentClass(root, false);
      if (hadNativeOverlay) void getPlugin().dismiss();
    },
    /** Test / reset only. */
    snapshot(): {
      retainCount: number;
      listenerCount: number;
      hidePending: boolean;
      concealed: boolean;
      warmed: boolean;
    } {
      return {
        retainCount,
        listenerCount: listeners.length,
        hidePending: hideTimer !== null,
        concealed,
        warmed,
      };
    },
  };
};

export type NativeIosComposerSession = ReturnType<typeof createNativeIosComposerSession>;

export const nativeIosComposerSession = createNativeIosComposerSession();
