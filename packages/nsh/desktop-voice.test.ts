import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import * as radashi from 'radashi';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dict as en } from '../ui/src/lib/i18n/messages/en';
import { dict as ja } from '../ui/src/lib/i18n/messages/ja';
import { dict as zhCN } from '../ui/src/lib/i18n/messages/zh-CN';
import * as asrDirectRunner from './asr-direct-runner';
import {
  BUILTIN_STARTERS,
  DEFAULT_GLOBAL_STARTERS,
  globalStarterRefs,
  resolveStarters,
} from './new-session-ui-helpers';

const root = path.dirname(fileURLToPath(import.meta.url));
const compiledVoiceSource = ts.transpileModule(
  readFileSync(path.join(root, 'desktop-voice.tsx'), 'utf8'),
  {
    fileName: path.join(root, 'desktop-voice.tsx'),
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2023,
      jsx: ts.JsxEmit.React,
      jsxFactory: 'jsx',
    },
  },
).outputText;

type SignalBox<T> = (() => T) & {
  set: (next: T) => void;
  update: (updater: (prev: T) => T) => void;
};

type MockVNode = {
  type: unknown;
  props: Record<string, unknown>;
  children: unknown[];
};

interface DesktopVoiceModule {
  DESKTOP_COMPOSER_LEFT_GAP: number;
  desktopDictationRingStyle: (active: boolean) => Record<string, unknown>;
  DesktopComposerAttachButton: (props: {
    testID?: string;
    label?: string;
    disabled?: boolean;
    dimmed?: boolean;
    variant?: 'footer' | 'inline';
    onPress: () => void;
  }) => MockVNode;
  DesktopDictationButton: (props: {
    dictation: ReturnType<DesktopVoiceModule['createDesktopDictation']>;
    disabled?: boolean;
    testID?: string;
    variant?: 'footer' | 'inline';
  }) => MockVNode;
  mergeDictationTranscript: (base: string, transcript: string) => string;
  resolveDesktopDictationError: (cause: unknown) => { message: string; needsConfig: boolean };
  desktopVoiceRecordingPlaceholder: (options?: {
    heldMode?: boolean;
    heldEditMode?: boolean;
    autoSend?: boolean;
  }) => string;
  desktopVoiceInputPlaceholder: (
    asrSupported: boolean,
    dictationActive?: boolean,
    options?: { heldMode?: boolean; heldEditMode?: boolean; autoSend?: boolean },
  ) => string;
  mapDesktopListeningLevel: (rawLevel: number) => number;
  computeDesktopListeningBars: (history: readonly [number, number, number]) => readonly [number, number, number, number];
  desktopDictationAvailable: () => boolean;
  createDesktopDictation: (options: {
    getText: () => string;
    setText: (next: string) => void;
    disabled?: () => boolean;
    hasSelection?: () => boolean;
    getInputBoxRef?: () => { measure: () => Promise<{ pagePosition: { x: number; y: number }; bounds: { size: { width: number; height: number } } } | null> } | null | undefined;
    surfaceActive?: () => boolean;
    onBeforeStart?: () => void;
    onSubmit?: () => void | Promise<void>;
    onError?: (message: string, meta?: { needsConfig?: boolean }) => void;
    onRecordingChange?: (recording: boolean) => void;
    blurInput?: () => void;
    focusInput?: () => void;
  }) => {
    status: () => 'idle' | 'starting' | 'recording' | 'processing' | 'error';
    level: () => number;
    errorMessage: () => string | null;
    heldMode: () => boolean;
    heldEditMode: () => boolean;
    supportsAutoSend: boolean;
    cursorPos: () => { x: number; y: number } | null;
    caretBounds: () => { x: number; y: number; height: number } | null;
    heldCursorVisible: () => boolean;
    captureReady: () => boolean;
    selectedRange: () => { start: number; end: number } | undefined;
    enabled: () => boolean;
    configuredProvider: () => 'local' | 'volcengine' | 'openai-compatible' | null | undefined;
    recording: () => boolean;
    starting: () => boolean;
    listening: () => boolean;
    processing: () => boolean;
    loading: () => boolean;
    active: () => boolean;
    start: (opts?: { held?: boolean }) => Promise<void>;
    finish: (opts?: { restoreFocus?: boolean; autoSend?: boolean }) => Promise<void>;
    cancel: () => void;
    toggle: () => void;
    onPressDown: (e?: { pagePosition?: { x: number; y: number } }) => void;
    onPressUp: () => void;
    onPress: () => void;
    onInputPressDown: (e: {
      clickCount: number;
      pagePosition: { x: number; y: number };
      modifiers: { platform: boolean; control: boolean; alt: boolean; shift: boolean };
    }) => void;
    onInputMouseMove: (e: { pagePosition: { x: number; y: number } }) => void;
    onInputPressUp: (e?: { button?: 'left' | 'right' | 'middle' | 'back' | 'forward' | null }) => void;
    onInputContextMenu: () => void;
    onOverlayMouseMove: (e: { pagePosition: { x: number; y: number } }) => void;
    onOverlayMouseUp: (e?: { button?: 'left' | 'right' | 'middle' | 'back' | 'forward' | null }) => void;
    onOverlayContextMenu: () => void;
    cancelPendingInputHold: () => void;
    onCaretMove: (e: { bounds: { origin: { x: number; y: number }; size: { width: number; height: number } } }) => void;
  };
}

function loadDesktopVoice(options?: {
  locale?: string;
  hostAvailable?: boolean;
  dictationProvider?: 'local' | 'volcengine' | 'openai-compatible' | `plugin:${string}` | null;
  dictationConfigured?: boolean;
  nativeCall?: (name: string, input: Record<string, unknown>) => Promise<unknown>;
}) {
  asrDirectRunner.resetDirectAsrCachesForTest();
  const activeLocale = options?.locale ?? 'zh-CN';
  const hostAvailable = options?.hostAvailable ?? true;
  const hostListeners = new Map<string, Set<(payload: unknown) => void>>();
  const keyBindings = new Map<string, () => void>();
  const cleanups: Array<() => void> = [];
  const effects: Array<() => void> = [];

  let activeEffectCleanup: Array<() => void> | null = null;

  const makeSignal = <T,>(initial: T): SignalBox<T> => {
    let value = initial;
    const subscribers = new Set<() => void>();
    const fn = (() => {
      if (currentEffectRunner) subscribers.add(currentEffectRunner);
      return value;
    }) as SignalBox<T>;
    fn.set = (next: T) => {
      if (Object.is(value, next)) return;
      value = next;
      for (const run of [...subscribers]) run();
    };
    fn.update = (updater: (prev: T) => T) => {
      fn.set(updater(value));
    };
    return fn;
  };

  let currentEffectRunner: (() => void) | null = null;

  const runEffect = (fn: () => void) => {
    let localCleanups: Array<() => void> = [];
    const runner = () => {
      for (const off of localCleanups) off();
      localCleanups = [];
      const prevRunner = currentEffectRunner;
      const prevCleanups = activeEffectCleanup;
      currentEffectRunner = runner;
      activeEffectCleanup = localCleanups;
      try {
        fn();
      } finally {
        currentEffectRunner = prevRunner;
        activeEffectCleanup = prevCleanups;
      }
    };
    effects.push(runner);
    runner();
    cleanups.push(() => {
      for (const off of localCleanups) off();
      localCleanups = [];
    });
  };

  const nativeCalls: Array<{ name: string; input: Record<string, unknown> }> = [];
  const nativeCall =
    options?.nativeCall ??
    (async (name: string, input: Record<string, unknown>) => {
      if (name === 'voiceRecognition.capabilities') return { supported: true };
      if (name === 'voiceRecognition.start') return { ok: true, owner: input.owner, revision: input.revision };
      if (name === 'voiceRecognition.finish') return { text: 'final transcript' };
      if (name === 'voiceRecognition.cancel') return true;
      return null;
    });

  const dicts: Record<string, Record<string, string>> = {
    'zh-CN': zhCN,
    en,
    ja,
  };
  const dict = dicts[activeLocale] ?? en;

  const lifecycleSignal = makeSignal<'active' | 'inactive' | 'background'>('active');
  const windowId = makeSignal('main');
  const focusedId = makeSignal<string | null>('main');
  const voiceSettingsSignal = makeSignal<
    {
      dictation?: 'local' | 'volcengine' | 'openai-compatible' | `plugin:${string}` | null;
      dictationConfigured?: boolean;
      scope?: { hostID: string; lease: string };
    } | undefined
  >(
    options && 'dictationProvider' in options
      ? {
          dictation: options.dictationProvider,
          dictationConfigured: options.dictationConfigured,
          scope: { hostID: 'host-1', lease: 'lease-1' },
        }
      : {
          dictation: 'volcengine',
          dictationConfigured: options?.dictationConfigured ?? true,
          scope: { hostID: 'host-1', lease: 'lease-1' },
        },
  );

  const customRequire = (id: string) => {
    if (id === 'nsh') {
      return {
        signal: makeSignal,
        computed: <T,>(fn: () => T) => fn,
        effect: runEffect,
        cleanup: (fn: () => void) => {
          if (activeEffectCleanup) activeEffectCleanup.push(fn);
          else cleanups.push(fn);
        },
        untracked: <T,>(fn: () => T) => {
          const prev = currentEffectRunner;
          currentEffectRunner = null;
          try {
            return fn();
          } finally {
            currentEffectRunner = prev;
          }
        },
        locale: () => activeLocale,
        lifecycle: lifecycleSignal,
        host: {
          available: () => hostAvailable,
          on: (event: string, listener: (payload: unknown) => void) => {
            let set = hostListeners.get(event);
            if (!set) {
              set = new Set();
              hostListeners.set(event, set);
            }
            set.add(listener);
            return () => {
              set?.delete(listener);
            };
          },
        },
        keymap: {
          bind: (key: string, handler: () => void) => {
            keyBindings.set(key, handler);
            return () => {
              if (keyBindings.get(key) === handler) keyBindings.delete(key);
            };
          },
        },
        Animated: {
          timing: (val: { set: (v: number) => void }, cfg: { toValue: number }) => ({
            start: () => { val.set(cfg.toValue); return Promise.resolve(); },
            stop: () => {},
          }),
          parallel: (anims: Array<{ start: () => Promise<void>; stop: () => void }>) => ({
            start: () => Promise.all(anims.map(a => a.start())),
            stop: () => { for (const a of anims) a.stop(); },
          }),
        },
        AnimatedValue: class {
          value: number;
          constructor(v: number) { this.value = v; }
          set(v: number) { this.value = v; }
          interpolate() { return this.value; }
        },
        Canvas: 'Canvas',
        createMotion: () => ({ style: {}, play: () => Promise.resolve(), stop: () => {}, reset: () => {} }),
        reduceMotion: () => false,
        Overlay: 'Overlay',
        platform: { os: 'macos' },
        Text: 'Text',
        View: 'View',
      };
    }
    if (id === 'nsh/base') {
      return { Button: 'Button' };
    }
    if (id === 'nsh/desktop') return {
      isAvailable: true,
      currentWindow: () => ({ id: windowId() }),
      focusedWindow: () => focusedId() ? { id: focusedId() } : null,
    };
    if (id === './desktop-window-keyboard') return { desktopWindowAcceptsKeys: () => true };
    if (id === './desktop-motion') {
      return {
        DESKTOP_BTN_TRANSITION: {},
        DESKTOP_ICON_SPRING_ACTIVE_STYLE: { transform: [{ scale: 0.96 }] },
        DESKTOP_SEND_ACTIVE_STYLE: { transform: [{ scale: 0.96 }] },
        DESKTOP_SOLID_ACTIVE_STYLE: {},
        DesktopSpinner: 'DesktopSpinner',
        desktopIconSpringHoverStyle: (bg?: string) => ({ backgroundColor: bg ?? 'rgba(255,255,255,0.06)' }),
        desktopSendButtonHoverStyle: () => ({ opacity: 0.92 }),
        desktopSpringTransition: () => ({}),
      };
    }
    if (id === './desktop-theme') {
      return {
        desktopColorWithAlpha: (color: string, alpha: number) => `${color}@${alpha}`,
        desktopGlassHoverFill: () => 'rgba(255,255,255,0.09)',
        ELECTRON_LIGHT_PALETTE: { background: '#FFFFFF', foreground: '#212121' },
        desktopPalette: () => ({
          dark: true,
          foreground: '#DEDEDE',
          primary: '#4C9DF3',
          primaryForeground: '#191C22',
          error: '#BF616A',
          mutedForeground: '#848484',
          hover: 'rgba(255,255,255,0.06)',
          voiceActive: '#3BCC80',
        }),
      };
    }
    if (id === './Icon') return { Icon: 'Icon' };
    if (id === './asr-direct-runner') return asrDirectRunner;
    if (id === './voice-activity-icon') return { NativeVoiceActivityIcon: 'NativeVoiceActivityIcon' };
    if (id === './i18n') {
      return {
        language: () => 'system',
        effectiveLocale: () => activeLocale,
        t: (key: string) => dict[key] ?? en[key as keyof typeof en] ?? key,
      };
    }
    if (id === './runtime') {
      return {
        native: async (name: string, input: Record<string, unknown>) => {
          nativeCalls.push({ name, input });
          return nativeCall(name, input);
        },
      };
    }
    if (id === './desktop-shortcut-registry') {
      return {
        formatDesktopShortcutDisplay: () => '⌥V',
        getEffectiveDesktopShortcutCombos: () => ['alt+v'],
      };
    }
    if (id === './voice-settings') {
      return {
        observeNativeVoiceSettings: () => voiceSettingsSignal,
        isVoiceSettingsChangedError: (cause: unknown) => {
          const msg = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : '';
          return msg === 'settingsChanged' || msg.includes('speech_settings_changed') || msg.includes('settingsChanged');
        },
        refreshNativeVoiceSettings: async (input: {
          scope: { hostID: string; lease: string } | null | undefined;
          current: () => boolean;
          request: (path: string) => Promise<unknown>;
        }) => {
          if (!input.scope || !input.current()) return undefined;
          asrDirectRunner.invalidateDirectAsrTickets();
          const raw = (await input.request('/api/voice/settings')) as Record<string, unknown> | null;
          if (!input.current() || !raw) return undefined;
          const dictation =
            raw.dictationEnabled === false
              ? null
              : typeof raw.sttProvider === 'string'
                ? raw.sttProvider
                : undefined;
          const next = {
            scope: input.scope,
            dictation,
            dictationConfigured: raw.configured !== false,
          };
          voiceSettingsSignal.set(next as never);
          return next;
        },
      };
    }
    if (id === './state') {
      return {
        app: {
          runtimeScope: () => ({ hostID: 'host-1', lease: 'lease-1' }),
        },
      };
    }
    if (id === 'radashi') return radashi;
    throw new Error(`Unexpected require in desktop-voice.test.ts: ${id}`);
  };

  const jsxFactory = (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): MockVNode => ({
    type,
    props: props ?? {},
    children,
  });
  const mod = { exports: {} as DesktopVoiceModule };
  const script = new vm.Script(
    `(function(require, module, exports, jsx, If, setTimeout, clearTimeout) { ${compiledVoiceSource} })`,
  );
  const runner = script.runInThisContext();
  runner(
    customRequire,
    mod,
    mod.exports,
    jsxFactory,
    'If',
    (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
    (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  );

  return {
    voice: mod.exports,
    nativeCalls,
    keyBindings,
    lifecycleSignal,
    windowId,
    focusedId,
    voiceSettingsSignal,
    emitHost(event: string, payload: unknown) {
      for (const listener of hostListeners.get(event) ?? []) {
        listener(payload);
      }
    },
    dispose() {
      for (const off of cleanups.splice(0)) off();
    },
  };
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
}

describe('desktop-voice', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('mergeDictationTranscript', () => {
    it('handles empty base, trailing spaces, newlines, CJK, English, and empty transcript', () => {
      const { voice } = loadDesktopVoice();
      expect(voice.mergeDictationTranscript('', 'hello world')).toBe('hello world');
      expect(voice.mergeDictationTranscript('hello', 'world')).toBe('hello world');
      expect(voice.mergeDictationTranscript('hello ', 'world')).toBe('hello world');
      expect(voice.mergeDictationTranscript('line 1\n', 'line 2')).toBe('line 1\nline 2');
      expect(voice.mergeDictationTranscript('你好', '世界')).toBe('你好世界');
      expect(voice.mergeDictationTranscript('你好', 'world')).toBe('你好 world');
      expect(voice.mergeDictationTranscript('hello', '世界')).toBe('hello 世界');
      expect(voice.mergeDictationTranscript('existing draft', '   ')).toBe('existing draft');
      expect(voice.mergeDictationTranscript('', '  trimmed  ')).toBe('trimmed');
    });
  });

  describe('desktopVoiceInputPlaceholder', () => {
    it('matches Electron zh-CN placeholder with and without ASR', () => {
      const { voice } = loadDesktopVoice({ locale: 'zh-CN' });
      expect(voice.desktopVoiceInputPlaceholder(false)).toBe(
        '输入消息，@ 添加引用，/ 选择命令，! 运行 Shell',
      );
      expect(voice.desktopVoiceInputPlaceholder(true)).toBe(
        '输入消息，@ 添加引用，/ 选择命令，! 运行 Shell，按住鼠标语音输入文字',
      );
      expect(voice.desktopVoiceInputPlaceholder(true, true)).toBe(
        zhCN['chat.dictation.recordingPlaceholder'],
      );
      expect(voice.desktopVoiceInputPlaceholder(true, true, { heldMode: true, heldEditMode: false })).toBe(
        zhCN['chat.dictation.recordingPlaceholderSend'],
      );
      expect(voice.desktopVoiceInputPlaceholder(true, true, { heldMode: true, heldEditMode: true })).toBe(
        zhCN['chat.dictation.recordingPlaceholderEdit'],
      );
      expect(voice.desktopVoiceInputPlaceholder(true, true, { heldMode: true, autoSend: false })).toBe(
        zhCN['chat.dictation.recordingPlaceholder'],
      );
    });

    it('uses locale-appropriate separators for English and Japanese', () => {
      const { voice: enVoice } = loadDesktopVoice({ locale: 'en' });
      expect(enVoice.desktopVoiceInputPlaceholder(false)).toBe(en['chat.chatInput.placeholder.chat']);
      expect(enVoice.desktopVoiceInputPlaceholder(true)).toBe(
        `${en['chat.chatInput.placeholder.chat']}, ${en['chat.dictation.holdHere']}`,
      );
      expect(enVoice.desktopVoiceRecordingPlaceholder({ heldMode: true, heldEditMode: false })).toBe(
        en['chat.dictation.recordingPlaceholderSend'],
      );
      expect(enVoice.desktopVoiceRecordingPlaceholder({ heldMode: true, heldEditMode: true })).toBe(
        en['chat.dictation.recordingPlaceholderEdit'],
      );

      const { voice: jaVoice } = loadDesktopVoice({ locale: 'ja' });
      expect(jaVoice.desktopVoiceInputPlaceholder(true)).toBe(
        `${ja['chat.chatInput.placeholder.chat']}、${ja['chat.dictation.holdHere']}`,
      );
    });
  });

  describe('desktopDictationAvailable', () => {
    it('returns true when native capabilities report supported and false when null/unsupported', async () => {
      const supportedEnv = loadDesktopVoice({
        nativeCall: async name => (name === 'voiceRecognition.capabilities' ? { supported: true } : null),
      });
      expect(supportedEnv.voice.desktopDictationAvailable()).toBe(false);
      await flushMicrotasks();
      expect(supportedEnv.voice.desktopDictationAvailable()).toBe(true);

      const unsupportedEnv = loadDesktopVoice({
        nativeCall: async () => null,
      });
      expect(unsupportedEnv.voice.desktopDictationAvailable()).toBe(false);
      await flushMicrotasks();
      expect(unsupportedEnv.voice.desktopDictationAvailable()).toBe(false);
    });
  });

  describe('createDesktopDictation', () => {
    it('tracks the insertion point while partial text updates the draft', async () => {
      const env = loadDesktopVoice();
      let draft = '';
      const dictation = env.voice.createDesktopDictation({ getText: () => draft, setText: text => { draft = text; } });

      await dictation.start();
      env.emitHost('voiceRecognition.partial', { text: 'streaming preview' });
      expect(draft).toBe('streaming preview');
      expect(dictation.selectedRange()).toEqual({ start: draft.length, end: draft.length });
      env.emitHost('voiceRecognition.partial', { text: '转写更新🎙️' });
      expect(draft).toBe('转写更新🎙️');
      expect(dictation.selectedRange()).toEqual({ start: draft.length, end: draft.length });
      await dictation.finish();
      expect(draft).toBe('final transcript');
      expect(dictation.selectedRange()).toBeUndefined();
    });

    it('merges partial transcripts, finishes with final transcript, and restores base on cancel', async () => {
      const env = loadDesktopVoice({
        nativeCall: async (name, input) => {
          if (name === 'voiceRecognition.start') {
            return { ok: true, owner: input.owner, revision: input.revision };
          }
          if (name === 'voiceRecognition.finish') {
            return { text: 'fix the bug' };
          }
          return true;
        },
      });

      let draft = 'Please';
      const recordingStates: boolean[] = [];
      const dictation = env.voice.createDesktopDictation({
        getText: () => draft,
        setText: next => {
          draft = next;
        },
        onRecordingChange: active => recordingStates.push(active),
      });

      await dictation.start();
      expect(dictation.status()).toBe('recording');
      expect(recordingStates).toEqual([true]);
      expect(env.keyBindings.has('escape')).toBe(true);
      expect(env.keyBindings.has('enter')).toBe(true);

      env.emitHost('voiceRecognition.partial', { text: 'fix the' });
      expect(draft).toBe('Please fix the');

      env.emitHost('voiceRecognition.level', { level: 0.72 });
      expect(dictation.level()).toBeCloseTo(0.72);

      // Confirm via Enter binding
      env.keyBindings.get('enter')?.();
      await flushMicrotasks();
      expect(dictation.status()).toBe('idle');
      expect(draft).toBe('Please fix the bug');
      expect(recordingStates).toEqual([true, false]);
      expect(env.keyBindings.has('escape')).toBe(false);
      expect(env.keyBindings.has('enter')).toBe(false);

      // Start again and cancel via Escape — restores snapshotted base cleanly
      await dictation.start();
      expect(dictation.status()).toBe('recording');
      env.emitHost('voiceRecognition.partial', { text: 'discarded words' });
      expect(draft).toBe('Please fix the bug discarded words');

      env.keyBindings.get('escape')?.();
      expect(dictation.status()).toBe('idle');
      expect(draft).toBe('Please fix the bug');
      expect(env.nativeCalls.some(c => c.name === 'voiceRecognition.cancel')).toBe(true);

      env.dispose();
    });

    it('supports 500ms press-and-hold without double-toggling on release', async () => {
      vi.useFakeTimers();
      const env = loadDesktopVoice({
        nativeCall: async (name, input) => {
          if (name === 'voiceRecognition.start') {
            return { ok: true, owner: input.owner, revision: input.revision };
          }
          if (name === 'voiceRecognition.finish') {
            return { text: 'held speech' };
          }
          return true;
        },
      });

      let draft = '';
      const dictation = env.voice.createDesktopDictation({
        getText: () => draft,
        setText: next => {
          draft = next;
        },
      });

      dictation.onPressDown();
      expect(env.nativeCalls.filter(c => c.name === 'voiceRecognition.start')).toHaveLength(1);
      await flushMicrotasks();
      expect(dictation.status()).toBe('recording');
      expect(dictation.heldMode()).toBe(false);

      vi.advanceTimersByTime(500);
      await flushMicrotasks();
      expect(dictation.status()).toBe('recording');
      expect(dictation.heldMode()).toBe(true);

      dictation.onPressUp();
      dictation.onPress(); // Trailing click after release must be suppressed
      await flushMicrotasks();
      expect(dictation.status()).toBe('idle');
      expect(draft).toBe('held speech');
      expect(env.nativeCalls.filter(c => c.name === 'voiceRecognition.start')).toHaveLength(1);

      // Short press (<500ms) starts on press-down, keeps recording after release, and stops on next click
      dictation.onPressDown();
      await flushMicrotasks();
      expect(dictation.status()).toBe('recording');
      dictation.onPressUp();
      dictation.onPress();
      await flushMicrotasks();
      expect(dictation.status()).toBe('recording');
      expect(dictation.heldMode()).toBe(false);
      dictation.onPressDown();
      dictation.onPressUp();
      dictation.onPress();
      await flushMicrotasks();
      expect(dictation.status()).toBe('idle');
      expect(env.nativeCalls.filter(c => c.name === 'voiceRecognition.start')).toHaveLength(2);

      env.dispose();
    });

    it('uses configured sttProvider and streaming from voice settings, and reacts to disable/provider switch', async () => {
      const beforeStart = vi.fn();
      const env = loadDesktopVoice({
        dictationProvider: 'volcengine',
        nativeCall: async (name, input) => {
          if (name === 'voiceRecognition.capabilities') {
            return {
              supported: true,
              providers: ['local', 'openai-compatible', 'volcengine'],
              streaming: true,
            };
          }
          if (name === 'voiceRecognition.start') {
            return { owner: input.owner, revision: input.revision, provider: input.provider };
          }
          if (name === 'voiceRecognition.finish') return { text: '火山识别成功' };
          return null;
        },
      });

      let draft = '';
      const dictation = env.voice.createDesktopDictation({
        getText: () => draft,
        setText: next => { draft = next; },
        onBeforeStart: beforeStart,
      });
      await flushMicrotasks();

      expect(dictation.enabled()).toBe(true);
      await dictation.start();
      expect(beforeStart).toHaveBeenCalledTimes(1);
      const startCall = env.nativeCalls.find(c => c.name === 'voiceRecognition.start');
      expect(startCall?.input).toMatchObject({
        provider: 'volcengine',
        streaming: true,
        expectedHost: { hostID: 'host-1', lease: 'lease-1' },
      });

      // Disabling dictation in Voice settings cancels active recording cleanly
      env.voiceSettingsSignal.set({ dictation: null });
      expect(dictation.enabled()).toBe(false);
      expect(dictation.status()).toBe('idle');
      expect(env.nativeCalls.some(c => c.name === 'voiceRecognition.cancel')).toBe(true);

      env.dispose();
    });

    it('supports Electron-aligned 500ms press-and-hold on composer input with drag cancel and focus restoration', async () => {
      vi.useFakeTimers();
      const blurInput = vi.fn();
      const focusInput = vi.fn();
      const env = loadDesktopVoice({
        dictationProvider: 'openai-compatible',
        nativeCall: async (name, input) => {
          if (name === 'voiceRecognition.capabilities') {
            return { supported: true, providers: ['openai-compatible'], streaming: true };
          }
          if (name === 'voiceRecognition.start') {
            return { owner: input.owner, revision: input.revision, provider: input.provider };
          }
          if (name === 'voiceRecognition.finish') return { text: 'input hold text' };
          return null;
        },
      });

      let draft = '';
      const dictation = env.voice.createDesktopDictation({
        getText: () => draft,
        setText: next => { draft = next; },
        blurInput,
        focusInput,
      });
      await flushMicrotasks();

      const mods = { platform: false, control: false, alt: false, shift: false };

      // Drag > 6px cancels pending hold
      dictation.onInputPressDown({ clickCount: 1, pagePosition: { x: 100, y: 100 }, modifiers: mods });
      dictation.onInputMouseMove({ pagePosition: { x: 110, y: 100 } });
      vi.advanceTimersByTime(600);
      await flushMicrotasks();
      expect(dictation.status()).toBe('idle');
      expect(blurInput).not.toHaveBeenCalled();

      // Clean 500ms hold blurs input, starts held recording, and release confirms + restores focus
      dictation.onInputPressDown({ clickCount: 1, pagePosition: { x: 100, y: 100 }, modifiers: mods });
      vi.advanceTimersByTime(500);
      await flushMicrotasks();
      expect(blurInput).toHaveBeenCalledTimes(1);
      expect(dictation.status()).toBe('recording');
      expect(dictation.heldMode()).toBe(true);

      dictation.onInputPressUp();
      await flushMicrotasks();
      expect(dictation.status()).toBe('idle');
      expect(draft).toBe('input hold text');
      expect(focusInput).toHaveBeenCalledTimes(1);

      // Window blur while recording finalizes dictation cleanly
      await dictation.start();
      expect(dictation.status()).toBe('recording');
      env.lifecycleSignal.set('inactive');
      await flushMicrotasks();
      expect(dictation.status()).toBe('idle');

      env.dispose();
    });

    it('tracks macOS window-level desktop.pointer hold, cursor follow outside input, release confirm, and caret geometry', async () => {
      vi.useFakeTimers();
      const blurInput = vi.fn();
      const focusInput = vi.fn();
      let hasSel = false;
      const env = loadDesktopVoice({
        dictationProvider: 'volcengine',
        nativeCall: async (name, input) => {
          if (name === 'voiceRecognition.capabilities') {
            return { supported: true, providers: ['volcengine'], streaming: true };
          }
          if (name === 'voiceRecognition.start') {
            return { owner: input.owner, revision: input.revision, provider: input.provider };
          }
          if (name === 'voiceRecognition.finish') return { text: '全局长按确认' };
          return null;
        },
      });

      let draft = '';
      const dictation = env.voice.createDesktopDictation({
        getText: () => draft,
        setText: next => { draft = next; },
        hasSelection: () => hasSel,
        getInputBoxRef: () => ({
          measure: async () => ({
            pagePosition: { x: 200, y: 500 },
            bounds: { size: { width: 400, height: 80 } },
          }),
        }),
        blurInput,
        focusInput,
      });
      await flushMicrotasks();

      const mods = { platform: false, control: false, alt: false, shift: false };

      // Press outside the input box must not trigger hold-to-talk
      env.emitHost('desktop.pointer', { phase: 'down', x: 50, y: 50, clickCount: 1, modifiers: mods });
      await flushMicrotasks();
      vi.advanceTimersByTime(600);
      await flushMicrotasks();
      expect(dictation.status()).toBe('idle');
      expect(dictation.heldCursorVisible()).toBe(false);

      // Press inside input box while text is selected must not trigger hold-to-talk
      hasSel = true;
      env.emitHost('desktop.pointer', { phase: 'down', x: 260, y: 530, clickCount: 1, modifiers: mods });
      await flushMicrotasks();
      vi.advanceTimersByTime(600);
      await flushMicrotasks();
      expect(dictation.status()).toBe('idle');
      hasSel = false;

      // Press inside input box for 500ms -> activates held listening cursor and tracks move outside input
      env.emitHost('desktop.pointer', { phase: 'down', x: 260, y: 530, clickCount: 1, modifiers: mods });
      await flushMicrotasks();
      vi.advanceTimersByTime(500);
      await flushMicrotasks();
      expect(blurInput).toHaveBeenCalledTimes(1);
      expect(dictation.status()).toBe('recording');
      expect(dictation.heldCursorVisible()).toBe(true);
      expect(dictation.cursorPos()).toEqual({ x: 260, y: 530 });

      // Drag far outside the input box — cursor follows and recording stays active
      env.emitHost('desktop.pointer', { phase: 'move', x: 920, y: 120 });
      expect(dictation.cursorPos()).toEqual({ x: 920, y: 120 });
      expect(dictation.status()).toBe('recording');

      // Partial transcription follows the native caret position.
      dictation.onCaretMove({ bounds: { origin: { x: 48, y: 4 }, size: { width: 2, height: 18 } } });
      expect(dictation.caretBounds()).toEqual({ x: 48, y: 4, height: 18 });
      env.emitHost('voiceRecognition.partial', { text: '全局长按' });
      expect(draft).toBe('全局长按');

      // Release anywhere in the window confirms dictation and hides listening cursor
      env.emitHost('desktop.pointer', { phase: 'up', x: 920, y: 120 });
      await flushMicrotasks();
      expect(dictation.status()).toBe('idle');
      expect(dictation.heldCursorVisible()).toBe(false);
      expect(draft).toBe('全局长按确认');
      expect(focusInput).toHaveBeenCalledTimes(1);

      env.dispose();
    });

    it('follows the latest pointer from the start of a hold and restores it on release before ASR is ready', async () => {
      vi.useFakeTimers();
      let ready!: (result: unknown) => void;
      const starting = new Promise(resolve => { ready = resolve; });
      const env = loadDesktopVoice({
        nativeCall: async name => {
          if (name === 'voiceRecognition.capabilities') return { supported: true };
          if (name === 'voiceRecognition.start') return starting;
          if (name === 'voiceRecognition.finish') return { text: 'confirmed' };
          return true;
        },
      });
      let draft = '';
      const dictation = env.voice.createDesktopDictation({
        getText: () => draft,
        setText: next => { draft = next; },
        getInputBoxRef: () => ({
          measure: async () => ({ pagePosition: { x: 0, y: 0 }, bounds: { size: { width: 400, height: 80 } } }),
        }),
      });
      await flushMicrotasks();

      env.emitHost('desktop.pointer', { phase: 'down', x: 100, y: 20 });
      env.emitHost('desktop.pointer', { phase: 'move', x: 104, y: 22 });
      await flushMicrotasks();
      vi.advanceTimersByTime(500);
      expect(dictation.status()).toBe('starting');
      expect(dictation.heldCursorVisible()).toBe(true);
      expect(dictation.cursorPos()).toEqual({ x: 104, y: 22 });
      expect(dictation.captureReady()).toBe(false);
      expect(dictation.listening()).toBe(false);
      env.emitHost('voiceRecognition.captureReady', {});
      expect(dictation.captureReady()).toBe(true);
      expect(dictation.listening()).toBe(true);

      env.emitHost('desktop.pointer', { phase: 'move', x: 550, y: 140 });
      expect(dictation.cursorPos()).toEqual({ x: 550, y: 140 });
      env.emitHost('desktop.pointer', { phase: 'up' });
      expect(dictation.heldCursorVisible()).toBe(false);
      expect(dictation.captureReady()).toBe(false);
      expect(dictation.listening()).toBe(false);
      expect(env.nativeCalls.map(call => call.name)).toContain('voiceRecognition.stopCapture');

      ready({ ok: true });
      await flushMicrotasks();
      expect(dictation.status()).toBe('idle');
      expect(draft).toBe('confirmed');
      env.dispose();
    });

    it('guides user to configure voice instead of surfacing raw error codes when unconfigured', async () => {
      const onError = vi.fn();
      const env = loadDesktopVoice({
        locale: 'zh-CN',
        dictationProvider: 'volcengine',
        dictationConfigured: false,
      });

      // Helper maps raw native codes to localized guidance and never leaks bare error codes.
      expect(env.voice.resolveDesktopDictationError(new Error('voice_recognition_unavailable'))).toEqual({
        message: zhCN['chat.dictation.error.notConfigured'],
        needsConfig: true,
      });
      expect(env.voice.resolveDesktopDictationError(new Error('audio_queue_new_input_failed:-50'))).toEqual({
        message: zhCN['chat.dictation.error.microphoneNotFound'],
        needsConfig: false,
      });
      expect(env.voice.resolveDesktopDictationError(new Error('volcengine_asr_ws_closed'))).toEqual({
        message: zhCN['chat.dictation.failed'],
        needsConfig: false,
      });

      let draft = '';
      const dictation = env.voice.createDesktopDictation({
        getText: () => draft,
        setText: next => { draft = next; },
        onError,
      });
      await flushMicrotasks();

      // Proactive guard: short-circuits without calling voiceRecognition.start when unconfigured
      await dictation.start();
      expect(env.nativeCalls.filter(c => c.name === 'voiceRecognition.start')).toHaveLength(0);
      expect(dictation.status()).toBe('error');
      expect(onError).toHaveBeenCalledWith(zhCN['chat.dictation.error.notConfigured'], { needsConfig: true });

      env.dispose();
    });

    it('aligns composer attach and dictation buttons with Electron geometry, stroke weight, and foreground colors', async () => {
      const env = loadDesktopVoice({ locale: 'zh-CN' });
      let draft = '';
      const dictation = env.voice.createDesktopDictation({
        getText: () => draft,
        setText: next => { draft = next; },
      });
      await flushMicrotasks();

      const findNode = (node: unknown, match: (v: MockVNode) => boolean): MockVNode | null => {
        if (!node || typeof node !== 'object') return null;
        const v = node as MockVNode;
        if (match(v)) return v;
        if (v.props?.else) {
          const inElse = findNode(v.props.else, match);
          if (inElse) return inElse;
        }
        for (const child of v.children ?? []) {
          const found = findNode(child, match);
          if (found) return found;
        }
        return null;
      };

      // Footer variant (Session / New Session composer): both 24x24 rounded-6, 18px icon, 1.5 stroke, foreground color, 6% foreground hover wash
      const attachFooter = env.voice.DesktopComposerAttachButton({ testID: 'attach', onPress: () => {} });
      const attachIcon = findNode(attachFooter, v => v.type === 'Icon')!;
      const dictationFooter = env.voice.DesktopDictationButton({ testID: 'mic', dictation });
      const dictationBtn = findNode(dictationFooter, v => v.type === 'Button')!;
      const micIcon = findNode(dictationFooter, v => v.type === 'NativeVoiceActivityIcon')!;

      expect(attachFooter.props.style).toMatchObject({ width: 24, height: 24, borderRadius: 6 });
      expect(dictationBtn.props.style).toMatchObject({ width: 24, height: 24, borderRadius: 6 });
      expect(attachFooter.props.hoverStyle).toEqual({ backgroundColor: '#DEDEDE@0.06' });
      expect(dictationBtn.props.hoverStyle).toEqual({ backgroundColor: '#DEDEDE@0.06' });
      expect(attachIcon.props).toMatchObject({ name: 'attachment-2', size: 18, strokeWidth: 1.5, color: '#DEDEDE' });
      expect(micIcon.props).toMatchObject({
        kind: 'mic',
        active: false,
        size: 18,
        strokeWidth: 1.5,
        color: '#DEDEDE',
        activeFill: '#3BCC80',
        activeColor: '#191C22',
      });
      expect(attachFooter.props.tooltip).toBe(zhCN['chat.chatInput.actions.attachFiles']);

      // Inline pill variant (Assistant Contact composer): both 30x30 circular pill controls with glass hover fill
      const attachInline = env.voice.DesktopComposerAttachButton({ testID: 'attach', variant: 'inline', onPress: () => {} });
      const dictationInline = env.voice.DesktopDictationButton({ testID: 'mic', variant: 'inline', dictation });
      const dictationInlineBtn = findNode(dictationInline, v => v.type === 'Button')!;
      expect(attachInline.props.style).toMatchObject({ width: 30, height: 30, borderRadius: 15 });
      expect(dictationInlineBtn.props.style).toMatchObject({ width: 30, height: 30, borderRadius: 15 });
      expect(attachInline.props.hoverStyle).toEqual({ backgroundColor: 'rgba(255,255,255,0.09)' });
      expect(dictationInlineBtn.props.hoverStyle).toEqual({ backgroundColor: 'rgba(255,255,255,0.09)' });

      // Recording state uses voiceActive fill + primaryForeground inner glyph and suppresses hover wash
      await dictation.start();
      const recordingTree = env.voice.DesktopDictationButton({ testID: 'mic', dictation });
      const recordingBtn = findNode(recordingTree, v => v.type === 'Button')!;
      const recordingIcon = findNode(recordingTree, v => v.type === 'NativeVoiceActivityIcon')!;
      const footerHintIf = findNode(
        recordingTree,
        v => v.type === 'If' && v.children.some(c => (c as MockVNode)?.type === 'Text'),
      )!;
      const footerHint = findNode(footerHintIf, v => v.type === 'Text');
      expect(recordingBtn.props.hoverStyle).toBeUndefined();
      expect(recordingIcon.props).toMatchObject({ active: true, activeFill: '#3BCC80', activeColor: '#191C22' });
      expect(footerHintIf.props.when).toBe(true);
      expect(footerHint?.props.style).toMatchObject({ lineHeight: 14, numberOfLines: 1 });

      // Inline pill variant hides inline hint text while recording so pill input width/height stays fixed
      const inlineRecordingTree = env.voice.DesktopDictationButton({ testID: 'mic', variant: 'inline', dictation });
      const inlineHintIf = findNode(
        inlineRecordingTree,
        v => v.type === 'If' && v.children.some(c => (c as MockVNode)?.type === 'Text'),
      )!;
      expect(inlineHintIf.props.when).toBe(false);

      // Active dictation ring uses inset outline (0 layout impact: no borderWidth / padding changes)
      expect(env.voice.desktopDictationRingStyle(false)).toEqual({});
      const activeRing = env.voice.desktopDictationRingStyle(true);
      expect(activeRing).toEqual({
        outlineWidth: 1,
        outlineStyle: 'solid',
        outlineColor: '#3BCC80@0.56',
        outlineOffset: -1,
      });
      expect(activeRing.borderWidth).toBeUndefined();
      expect(activeRing.padding).toBeUndefined();

      env.dispose();
    });

    it('maps microphone audio level into resting silence and reactive 4-bar wave propagation', () => {
      const env = loadDesktopVoice();
      // Silence and low background noise stay completely still at 0
      expect(env.voice.mapDesktopListeningLevel(0)).toBe(0);
      expect(env.voice.mapDesktopListeningLevel(0.01)).toBe(0);
      expect(env.voice.mapDesktopListeningLevel(0.014)).toBe(0);
      expect(env.voice.computeDesktopListeningBars([0, 0, 0])).toEqual([0, 0, 0, 0]);

      // Quiet speech still produces clear visual motion without saturating early
      const whisper = env.voice.mapDesktopListeningLevel(0.05);
      const normal = env.voice.mapDesktopListeningLevel(0.18);
      expect(whisper).toBeGreaterThan(0.35);
      expect(normal).toBeGreaterThan(whisper);
      expect(normal).toBeLessThan(1);
      expect(env.voice.mapDesktopListeningLevel(0.6)).toBe(1);

      const onset = env.voice.computeDesktopListeningBars([normal, 0, 0]);
      expect(onset[1]).toBe(normal);
      expect(onset[2]).toBeCloseTo(normal * 0.92, 5);
      expect(onset[0]).toBeLessThan(onset[1]);
      expect(onset[3]).toBe(0);

      const trailing = env.voice.computeDesktopListeningBars([0, whisper, normal]);
      expect(trailing[1]).toBe(0);
      expect(trailing[0]).toBeCloseTo(whisper * 0.9, 5);
      expect(trailing[3]).toBeGreaterThan(trailing[0]);

      env.dispose();
    });

    it('only measures and sends from the focused window for a shared pointer broadcast (#262)', async () => {
      vi.useFakeTimers();
      const env = loadDesktopVoice({ dictationProvider: 'local' });
      const submitted: string[] = [];
      const mount = (id: string) => {
        env.windowId.set(id);
        let draft = '';
        const measure = vi.fn(async () => ({ pagePosition: { x: 0, y: 0 }, bounds: { size: { width: 400, height: 80 } } }));
        env.voice.createDesktopDictation({
          getText: () => draft,
          setText: text => { draft = text; },
          getInputBoxRef: () => ({ measure }),
          surfaceActive: () => true,
          onSubmit: () => { submitted.push(id); draft = ''; },
        });
        return measure;
      };
      const local = mount('main'), relay = mount('main-2'), mini = mount('mini-chat:session');
      await flushMicrotasks();
      const hold = async () => {
        env.emitHost('desktop.pointer', { phase: 'down', x: 100, y: 20 });
        await vi.advanceTimersByTimeAsync(500);
        env.emitHost('desktop.pointer', { phase: 'up' });
        await flushMicrotasks();
      };
      await hold();
      expect(submitted).toEqual(['main']);
      expect(relay).not.toHaveBeenCalled();
      expect(mini).not.toHaveBeenCalled();
      for (const id of ['main-2', 'mini-chat:session', null]) {
        env.focusedId.set(id);
        await hold();
      }
      expect(submitted).toEqual(['main', 'main-2', 'mini-chat:session']);
      for (const measure of [local, relay, mini]) expect(measure).toHaveBeenCalledTimes(1);
      expect(env.nativeCalls.filter(c => c.name === 'voiceRecognition.start')).toHaveLength(3);
      env.dispose();
    });

    it('disarms a pending hold even if focus returns before the threshold', async () => {
      vi.useFakeTimers();
      const env = loadDesktopVoice({ dictationProvider: 'local' });
      const voice = env.voice.createDesktopDictation({ getText: () => '', setText: vi.fn() });
      await flushMicrotasks();
      voice.onInputPressDown({ clickCount: 1, pagePosition: { x: 100, y: 20 }, modifiers: { platform: false, control: false, alt: false, shift: false } });
      await vi.advanceTimersByTimeAsync(250);
      env.focusedId.set('main-2');
      env.focusedId.set('main');
      await vi.advanceTimersByTimeAsync(250);
      expect(env.nativeCalls.some(c => c.name === 'voiceRecognition.start')).toBe(false);
      env.dispose();
    });

    it('keeps the transcript as a draft when focus moves before recognition completes', async () => {
      vi.useFakeTimers();
      const env = loadDesktopVoice({ dictationProvider: 'local' });
      let draft = '';
      const onSubmit = vi.fn(), focusInput = vi.fn();
      const voice = env.voice.createDesktopDictation({
        getText: () => draft, setText: text => { draft = text; }, onSubmit, focusInput,
      });
      await flushMicrotasks();
      voice.onInputPressDown({ clickCount: 1, pagePosition: { x: 100, y: 20 }, modifiers: { platform: false, control: false, alt: false, shift: false } });
      await vi.advanceTimersByTimeAsync(500);
      env.emitHost('desktop.pointer', { phase: 'up' });
      env.focusedId.set('main-2');
      await flushMicrotasks();
      expect(draft).toBe('final transcript');
      expect(onSubmit).not.toHaveBeenCalled();
      expect(focusInput).not.toHaveBeenCalled();
      env.dispose();
    });

    it('auto-sends on hold-to-talk release by default and switches live to edit mode while right-click is held', async () => {
      vi.useFakeTimers();
      const submitted: string[] = [];
      const focusInput = vi.fn();
      let nextFinal = '自动发送这句话';
      const env = loadDesktopVoice({
        locale: 'zh-CN',
        dictationProvider: 'local',
        nativeCall: async (name, input) => {
          if (name === 'voiceRecognition.capabilities') return { supported: true, providers: ['local'], streaming: true };
          if (name === 'voiceRecognition.start') return { ok: true, owner: input.owner, revision: input.revision };
          if (name === 'voiceRecognition.finish') return { text: nextFinal };
          return true;
        },
      });

      let draft = '';
      const dictation = env.voice.createDesktopDictation({
        getText: () => draft,
        setText: next => { draft = next; },
        getInputBoxRef: () => ({
          measure: async () => ({
            pagePosition: { x: 100, y: 400 },
            bounds: { size: { width: 400, height: 80 } },
          }),
        }),
        onSubmit: () => {
          submitted.push(draft);
          draft = '';
        },
        focusInput,
      });
      await flushMicrotasks();

      const findNode = (node: unknown, match: (v: MockVNode) => boolean): MockVNode | null => {
        if (!node || typeof node !== 'object') return null;
        const v = node as MockVNode;
        if (match(v)) return v;
        if (v.props?.else) {
          const inElse = findNode(v.props.else, match);
          if (inElse) return inElse;
        }
        for (const child of v.children ?? []) {
          const found = findNode(child, match);
          if (found) return found;
        }
        return null;
      };

      const mods = { platform: false, control: false, alt: false, shift: false };

      // 1. Default hold-to-talk release auto-sends without refocusing for edit.
      env.emitHost('desktop.pointer', { phase: 'down', x: 180, y: 430, clickCount: 1, modifiers: mods });
      await flushMicrotasks();
      vi.advanceTimersByTime(500);
      await flushMicrotasks();
      expect(dictation.heldMode()).toBe(true);
      expect(dictation.heldEditMode()).toBe(false);
      expect(
        env.voice.desktopVoiceInputPlaceholder(true, dictation.listening(), {
          heldMode: dictation.heldMode(),
          heldEditMode: dictation.heldEditMode(),
          autoSend: dictation.supportsAutoSend,
        }),
      ).toBe(zhCN['chat.dictation.recordingPlaceholderSend']);

      const sendHintTree = env.voice.DesktopDictationButton({ testID: 'mic', dictation });
      expect(findNode(sendHintTree, v => v.type === 'Text')?.children).toEqual([zhCN['chat.dictation.releaseSend']]);

      env.emitHost('desktop.pointer', { phase: 'up', x: 180, y: 430 });
      await flushMicrotasks();
      expect(submitted).toEqual(['自动发送这句话']);
      expect(draft).toBe('');
      expect(focusInput).not.toHaveBeenCalled();

      // 2. Holding right-click switches live to edit mode; releasing left-click while right-click is held keeps draft and focuses input.
      nextFinal = '先改一下再发';
      env.emitHost('desktop.pointer', { phase: 'down', x: 180, y: 430, clickCount: 1, modifiers: mods });
      await flushMicrotasks();
      vi.advanceTimersByTime(500);
      await flushMicrotasks();
      env.emitHost('desktop.pointer', { phase: 'secondaryDown' });
      expect(dictation.heldEditMode()).toBe(true);
      expect(
        env.voice.desktopVoiceInputPlaceholder(true, dictation.listening(), {
          heldMode: dictation.heldMode(),
          heldEditMode: dictation.heldEditMode(),
          autoSend: dictation.supportsAutoSend,
        }),
      ).toBe(zhCN['chat.dictation.recordingPlaceholderEdit']);

      const editHintTree = env.voice.DesktopDictationButton({ testID: 'mic', dictation });
      expect(findNode(editHintTree, v => v.type === 'Text')?.children).toEqual([zhCN['chat.dictation.releaseEdit']]);

      env.emitHost('desktop.pointer', { phase: 'up', x: 180, y: 430 });
      await flushMicrotasks();
      expect(submitted).toEqual(['自动发送这句话']);
      expect(draft).toBe('先改一下再发');
      expect(focusInput).toHaveBeenCalledTimes(1);
      // Trailing right-up after left release clears secondary state cleanly.
      env.emitHost('desktop.pointer', { phase: 'secondaryUp' });
      expect(dictation.heldEditMode()).toBe(false);

      // 3. Releasing right-click keeps edit mode active during the 350ms grace window so near-simultaneous dual-button release still edits.
      draft = '';
      nextFinal = '几乎同时松开仍算编辑';
      env.emitHost('desktop.pointer', { phase: 'down', x: 180, y: 430, clickCount: 1, modifiers: mods });
      await flushMicrotasks();
      vi.advanceTimersByTime(500);
      await flushMicrotasks();
      env.emitHost('desktop.pointer', { phase: 'secondaryDown' });
      expect(dictation.heldEditMode()).toBe(true);
      env.emitHost('desktop.pointer', { phase: 'secondaryUp' });
      // Within 350ms grace window: edit mode and placeholder stay active, and releasing left-click edits instead of auto-sending.
      vi.advanceTimersByTime(200);
      expect(dictation.heldEditMode()).toBe(true);
      env.emitHost('desktop.pointer', { phase: 'up', x: 180, y: 430 });
      await flushMicrotasks();
      expect(submitted).toEqual(['自动发送这句话']);
      expect(draft).toBe('几乎同时松开仍算编辑');
      expect(focusInput).toHaveBeenCalledTimes(2);

      // 4. Releasing right-click and continuing to hold past the 350ms grace window reverts back to send mode before left release.
      draft = '';
      nextFinal = '恢复发送';
      env.emitHost('desktop.pointer', { phase: 'down', x: 180, y: 430, clickCount: 1, modifiers: mods });
      await flushMicrotasks();
      vi.advanceTimersByTime(500);
      await flushMicrotasks();
      dictation.onOverlayContextMenu();
      expect(dictation.heldEditMode()).toBe(true);
      // Right-button mouseUp on overlay starts the grace window and never finishes the left-button hold.
      dictation.onOverlayMouseUp({ button: 'right' });
      expect(dictation.heldEditMode()).toBe(true);
      expect(dictation.status()).toBe('recording');
      // Re-pressing right-click inside the grace window cancels the countdown cleanly.
      vi.advanceTimersByTime(150);
      dictation.onOverlayContextMenu();
      vi.advanceTimersByTime(500);
      expect(dictation.heldEditMode()).toBe(true);
      // Releasing right-click and waiting out the 350ms grace window switches back to auto-send.
      dictation.onOverlayMouseUp({ button: 'right' });
      vi.advanceTimersByTime(350);
      expect(dictation.heldEditMode()).toBe(false);
      expect(dictation.status()).toBe('recording');
      dictation.onOverlayMouseUp({ button: 'left' });
      await flushMicrotasks();
      expect(submitted).toEqual(['自动发送这句话', '恢复发送']);

      // 5. Empty transcription never auto-sends pre-existing draft text.
      draft = '已有草稿';
      nextFinal = '   ';
      env.emitHost('desktop.pointer', { phase: 'down', x: 180, y: 430, clickCount: 1, modifiers: mods });
      await flushMicrotasks();
      vi.advanceTimersByTime(500);
      await flushMicrotasks();
      env.emitHost('desktop.pointer', { phase: 'up', x: 180, y: 430 });
      await flushMicrotasks();
      expect(submitted).toEqual(['自动发送这句话', '恢复发送']);
      expect(draft).toBe('已有草稿');
      expect(focusInput).toHaveBeenCalledTimes(3);

      // 6. Click/shortcut toggle recording (non-held) does not auto-send on Enter.
      draft = '';
      nextFinal = '单击确认编辑';
      await dictation.start({ held: false });
      env.keyBindings.get('enter')?.();
      await flushMicrotasks();
      expect(submitted).toEqual(['自动发送这句话', '恢复发送']);
      expect(draft).toBe('单击确认编辑');

      // 7. Holding the microphone button 500ms also auto-sends unless right-click is held.
      draft = '';
      nextFinal = '按钮长按发送';
      dictation.onPressDown({ pagePosition: { x: 20, y: 20 } });
      await flushMicrotasks();
      vi.advanceTimersByTime(500);
      expect(dictation.heldMode()).toBe(true);
      dictation.onPressUp();
      await flushMicrotasks();
      expect(submitted).toEqual(['自动发送这句话', '恢复发送', '按钮长按发送']);

      env.dispose();
    });

    it.each([
      { fails: false, expected: '桌面直连同构成功。' },
      { fails: true, expected: '桌面直连' },
    ])('uses the native plugin ASR result or keeps the draft (finish fails: $fails)', async ({ fails, expected }) => {
      let activeSessionId = '';
      const env = loadDesktopVoice({
        locale: 'zh-CN',
        dictationProvider: 'plugin:yuri-plugin-free-asr:wetype',
        dictationConfigured: true,
        nativeCall: async (name, input) => {
          if (name === 'voiceRecognition.capabilities') {
            return { supported: true, providers: ['local', 'openai-compatible', 'volcengine'], streaming: true };
          }
          if (name === 'asrDirect.capabilities') {
            return { audioFormats: ['opus-20ms', 'pcm16-16k'], driverRuntime: 'native', maximumSeconds: 60 };
          }
          if (name === 'runtime.request') {
            if (input.path === '/api/voice/session') {
              return {
                status: 200,
                body: JSON.stringify({
                  transport: 'plugin-direct',
                  providerId: 'plugin:yuri-plugin-free-asr:wetype',
                  driverHash: 'wetype-hash-v1',
                  audioFormat: 'opus-20ms',
                  expiresAt: Date.now() + 600_000,
                  allowedOrigins: ['wss://wetype.weixin.qq.com'],
                  ticket: { host: 'wetype.weixin.qq.com', uin: '123456', aesKey: '0123456789abcdef0123456789abcdef' },
                }),
              };
            }
            if (String(input.path).includes('/driver')) {
              return {
                status: 200,
                body: JSON.stringify({
                  providerId: 'plugin:yuri-plugin-free-asr:wetype',
                  hash: 'wetype-hash-v1',
                  audioFormat: 'opus-20ms',
                  code: 'return { createSession() { return {}; } };',
                }),
              };
            }
          }
          if (name === 'asrDirect.driverLoad') return { compiled: true };
          if (name === 'asrDirect.sessionStart') {
            activeSessionId = String(input.sessionId ?? '');
            return { ok: true };
          }
          if (name === 'asrDirect.sessionFinish') {
            if (fails) throw new Error('asr_direct_replay_unavailable');
            return { text: '桌面直连同构成功。' };
          }
          if (name === 'asrDirect.sessionCancel') return null;
          return null;
        },
      });

      let draft = '';
      const dictation = env.voice.createDesktopDictation({
        getText: () => draft,
        setText: next => { draft = next; },
      });
      await new Promise(r => setTimeout(r, 0));
      await flushMicrotasks();

      // Prewarm ran in background: driver loaded once and ticket cached
      expect(dictation.enabled()).toBe(true);
      expect(env.nativeCalls.filter(c => c.name === 'asrDirect.driverLoad')).toHaveLength(1);

      await dictation.start({ held: false });
      expect(dictation.status()).toBe('recording');
      expect(activeSessionId).toBeTruthy();
      expect(env.nativeCalls.filter(c => c.name === 'voiceRecognition.start')).toHaveLength(0);
      expect(env.nativeCalls.filter(c => c.name === 'asrDirect.sessionStart')).toHaveLength(1);

      env.emitHost('asrDirect.level', { sessionId: activeSessionId, level: 0.35 });
      expect(dictation.level()).toBeCloseTo(0.35, 3);
      env.emitHost('asrDirect.partial', { sessionId: activeSessionId, text: '桌面直连' });
      expect(draft).toBe('桌面直连');

      await dictation.finish({ restoreFocus: false });
      expect(dictation.status()).toBe(fails ? 'error' : 'idle');
      expect(draft).toBe(expected);
      // Driver was compiled once during prewarm and reused on dictation start
      expect(env.nativeCalls.filter(c => c.name === 'asrDirect.driverLoad')).toHaveLength(1);
      expect(env.nativeCalls.filter(c => c.name === 'voiceRecognition.finish')).toHaveLength(0);

      env.dispose();
    });

    it('recovers seamlessly when starting with stale wetype after Host switched to doubao (409 speech_settings_changed)', async () => {
      let activeSessionId = '';
      const requestedSessionProviders: string[] = [];
      const errors: string[] = [];
      const env = loadDesktopVoice({
        locale: 'zh-CN',
        dictationProvider: 'plugin:yuri-plugin-free-asr:wetype',
        dictationConfigured: true,
        nativeCall: async (name, input) => {
          if (name === 'voiceRecognition.capabilities') {
            return { supported: true, providers: ['local', 'openai-compatible', 'volcengine'], streaming: true };
          }
          if (name === 'asrDirect.capabilities') {
            return { audioFormats: ['opus-20ms', 'pcm16-16k'], driverRuntime: 'native', maximumSeconds: 60 };
          }
          if (name === 'runtime.request') {
            if (input.path === '/api/voice/settings') {
              return {
                status: 200,
                body: JSON.stringify({
                  dictationEnabled: true,
                  sttProvider: 'plugin:yuri-plugin-free-asr:doubao',
                  configured: true,
                }),
              };
            }
            if (input.path === '/api/voice/session') {
              const body = typeof input.body === 'string' ? JSON.parse(input.body) : input.body;
              const provider = String((body as Record<string, unknown>)?.provider ?? '');
              requestedSessionProviders.push(provider);
              if (provider === 'plugin:yuri-plugin-free-asr:wetype') {
                return {
                  status: 409,
                  body: JSON.stringify({ error: 'speech_settings_changed' }),
                };
              }
              return {
                status: 200,
                body: JSON.stringify({
                  transport: 'plugin-direct',
                  providerId: 'plugin:yuri-plugin-free-asr:doubao',
                  driverHash: 'doubao-hash-v1',
                  audioFormat: 'opus-20ms',
                  expiresAt: Date.now() + 600_000,
                  allowedOrigins: ['wss://openspeech.bytedance.com'],
                  ticket: { host: 'openspeech.bytedance.com', token: 'doubao-tok' },
                }),
              };
            }
            if (String(input.path).includes('/driver')) {
              return {
                status: 200,
                body: JSON.stringify({
                  providerId: 'plugin:yuri-plugin-free-asr:doubao',
                  hash: 'doubao-hash-v1',
                  audioFormat: 'opus-20ms',
                  code: 'return { createSession() { return {}; } };',
                }),
              };
            }
          }
          if (name === 'asrDirect.driverLoad') return { compiled: true };
          if (name === 'asrDirect.sessionStart') {
            activeSessionId = String(input.sessionId ?? '');
            return { ok: true };
          }
          if (name === 'asrDirect.sessionFinish') {
            return { text: '切回豆包输入法立即成功。' };
          }
          if (name === 'asrDirect.sessionCancel') return null;
          return null;
        },
      });

      let draft = '';
      const dictation = env.voice.createDesktopDictation({
        getText: () => draft,
        setText: next => { draft = next; },
        onError: msg => { errors.push(msg); },
      });
      await new Promise(r => setTimeout(r, 0));
      await flushMicrotasks();

      await dictation.start({ held: false });
      expect(errors).toEqual([]);
      expect(dictation.status()).toBe('recording');
      expect(activeSessionId).toBeTruthy();
      expect(requestedSessionProviders).toContain('plugin:yuri-plugin-free-asr:wetype');
      expect(requestedSessionProviders).toContain('plugin:yuri-plugin-free-asr:doubao');

      await dictation.finish({ restoreFocus: false });
      expect(dictation.status()).toBe('idle');
      expect(draft).toBe('切回豆包输入法立即成功。');
      expect(errors).toEqual([]);
      env.dispose();
    });

    it('recovers seamlessly when native builtin start rejects with settingsChanged after Host switched to doubao', async () => {
      const errors: string[] = [];
      const env = loadDesktopVoice({
        locale: 'zh-CN',
        dictationProvider: 'local',
        dictationConfigured: true,
        nativeCall: async (name, input) => {
          if (name === 'voiceRecognition.capabilities') {
            return { supported: true, providers: ['local', 'openai-compatible', 'volcengine'], streaming: true };
          }
          if (name === 'asrDirect.capabilities') {
            return { audioFormats: ['opus-20ms', 'pcm16-16k'], driverRuntime: 'native', maximumSeconds: 60 };
          }
          if (name === 'voiceRecognition.start') {
            throw new Error('settingsChanged');
          }
          if (name === 'runtime.request') {
            if (input.path === '/api/voice/settings') {
              return {
                status: 200,
                body: JSON.stringify({
                  dictationEnabled: true,
                  sttProvider: 'plugin:yuri-plugin-free-asr:doubao',
                  configured: true,
                }),
              };
            }
            if (input.path === '/api/voice/session') {
              return {
                status: 200,
                body: JSON.stringify({
                  transport: 'plugin-direct',
                  providerId: 'plugin:yuri-plugin-free-asr:doubao',
                  driverHash: 'doubao-hash-v2',
                  audioFormat: 'opus-20ms',
                  expiresAt: Date.now() + 600_000,
                  allowedOrigins: ['wss://openspeech.bytedance.com'],
                  ticket: { host: 'openspeech.bytedance.com', token: 'doubao-tok-2' },
                }),
              };
            }
            if (String(input.path).includes('/driver')) {
              return {
                status: 200,
                body: JSON.stringify({
                  providerId: 'plugin:yuri-plugin-free-asr:doubao',
                  hash: 'doubao-hash-v2',
                  audioFormat: 'opus-20ms',
                  code: 'return { createSession() { return {}; } };',
                }),
              };
            }
          }
          if (name === 'asrDirect.driverLoad') return { compiled: true };
          if (name === 'asrDirect.sessionStart') return { ok: true };
          if (name === 'asrDirect.sessionFinish') return { text: '本地切豆包成功。' };
          if (name === 'asrDirect.sessionCancel') return null;
          return null;
        },
      });

      let draft = '';
      const dictation = env.voice.createDesktopDictation({
        getText: () => draft,
        setText: next => { draft = next; },
        onError: msg => { errors.push(msg); },
      });
      await new Promise(r => setTimeout(r, 0));
      await flushMicrotasks();

      await dictation.start({ held: false });
      expect(dictation.status()).toBe('recording');
      await dictation.finish({ restoreFocus: false });
      expect(dictation.status()).toBe('idle');
      expect(draft).toBe('本地切豆包成功。');
      expect(errors).toEqual([]);
      env.dispose();
    });
  });

  describe('starter prompts integration', () => {
    it('resolves Electron default global starters (explore, catch-up, weigh, debug, review)', () => {
      const refs = globalStarterRefs({});
      expect(refs).toEqual(DEFAULT_GLOBAL_STARTERS);
      expect(refs.map(r => r.name)).toEqual(['explore', 'catch-up', 'weigh', 'debug', 'review']);

      const resolved = resolveStarters(refs, 'global', [], [], key => zhCN[key] ?? en[key]);
      expect(resolved.map(item => item.label)).toEqual([
        '探索代码库',
        '同步当前进度',
        '权衡方案选择',
        '调试问题',
        '审查我的改动',
      ]);
      expect(resolved.map(item => item.submitText)).toEqual([
        '/explore',
        '/catch-up',
        '/weigh',
        '/debug',
        '/workspace-review',
      ]);
      expect(BUILTIN_STARTERS.map(s => s.name)).toContain('craft-goal');
    });

    it('resolves pinned custom commands and skills from settings', () => {
      const refs = globalStarterRefs({
        draftStarters: [
          { type: 'command', name: 'explore' },
          { type: 'command', name: 'deploy-preview' },
          { type: 'skill', name: 'code-review' },
          { type: 'skill', name: 'missing-skill' },
        ],
      });
      const resolved = resolveStarters(
        refs,
        'global',
        [{ name: 'deploy-preview' }],
        [{ name: 'code-review' }],
        key => en[key],
      );
      expect(resolved).toHaveLength(3);
      expect(resolved[0]).toMatchObject({ label: en['chat.draftPresets.explore.label'], submitText: '/explore' });
      expect(resolved[1]).toMatchObject({ label: 'Deploy preview', icon: 'terminal-box', submitText: '/deploy-preview' });
      expect(resolved[2]).toMatchObject({ label: 'Code review', icon: 'book-open', submitText: '@code-review' });
    });
  });
});
