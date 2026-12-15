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
    primarySize?: number;
  }) => MockVNode;
  mergeDictationTranscript: (base: string, transcript: string) => string;
  resolveDesktopDictationError: (cause: unknown) => { message: string; needsConfig: boolean };
  desktopVoiceInputPlaceholder: (asrSupported: boolean, dictationActive?: boolean) => string;
  desktopDictationAvailable: () => boolean;
  createDesktopDictation: (options: {
    getText: () => string;
    setText: (next: string) => void;
    disabled?: () => boolean;
    hasSelection?: () => boolean;
    getInputBoxRef?: () => { measure: () => Promise<{ pagePosition: { x: number; y: number }; bounds: { size: { width: number; height: number } } } | null> } | null | undefined;
    surfaceActive?: () => boolean;
    onBeforeStart?: () => void;
    preferPrimaryAction?: () => boolean;
    onError?: (message: string, meta?: { needsConfig?: boolean }) => void;
    onRecordingChange?: (recording: boolean) => void;
    blurInput?: () => void;
    focusInput?: () => void;
  }) => {
    status: () => 'idle' | 'starting' | 'recording' | 'processing' | 'error';
    level: () => number;
    errorMessage: () => string | null;
    heldMode: () => boolean;
    cursorPos: () => { x: number; y: number } | null;
    caretBounds: () => { x: number; y: number; height: number } | null;
    heldCursorVisible: () => boolean;
    captureReady: () => boolean;
    selectedRange: () => { start: number; end: number } | undefined;
    enabled: () => boolean;
    configuredProvider: () => 'local' | 'volcengine' | 'openai-compatible' | null | undefined;
    recording: () => boolean;
    starting: () => boolean;
    processing: () => boolean;
    loading: () => boolean;
    active: () => boolean;
    primaryAction: () => boolean;
    start: (opts?: { held?: boolean }) => Promise<void>;
    finish: (opts?: { restoreFocus?: boolean }) => Promise<void>;
    cancel: () => void;
    toggle: () => void;
    onPressDown: () => void;
    onPressUp: () => void;
    onPress: () => void;
    onInputPressDown: (e: {
      clickCount: number;
      pagePosition: { x: number; y: number };
      modifiers: { platform: boolean; control: boolean; alt: boolean; shift: boolean };
    }) => void;
    onInputMouseMove: (e: { pagePosition: { x: number; y: number } }) => void;
    onInputPressUp: () => void;
    cancelPendingInputHold: () => void;
    onCaretMove: (e: { bounds: { origin: { x: number; y: number }; size: { width: number; height: number } } }) => void;
  };
}

function loadDesktopVoice(options?: {
  locale?: string;
  hostAvailable?: boolean;
  dictationProvider?: 'local' | 'volcengine' | 'openai-compatible' | null;
  dictationConfigured?: boolean;
  nativeCall?: (name: string, input: Record<string, unknown>) => Promise<unknown>;
}) {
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
  const voiceSettingsSignal = makeSignal<
    { dictation?: 'local' | 'volcengine' | 'openai-compatible' | null; dictationConfigured?: boolean } | undefined
  >(
    options && 'dictationProvider' in options
      ? { dictation: options.dictationProvider, dictationConfigured: options.dictationConfigured }
      : { dictation: 'volcengine', dictationConfigured: options?.dictationConfigured ?? true },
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
    });

    it('uses locale-appropriate separators for English and Japanese', () => {
      const { voice: enVoice } = loadDesktopVoice({ locale: 'en' });
      expect(enVoice.desktopVoiceInputPlaceholder(false)).toBe(en['chat.chatInput.placeholder.chat']);
      expect(enVoice.desktopVoiceInputPlaceholder(true)).toBe(
        `${en['chat.chatInput.placeholder.chat']}, ${en['chat.dictation.holdHere']}`,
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
    it('keeps the microphone in its starting position while partial text updates the draft', async () => {
      const env = loadDesktopVoice();
      let draft = '';
      const dictation = env.voice.createDesktopDictation({ getText: () => draft, setText: text => { draft = text; }, preferPrimaryAction: () => !draft.trim() });

      expect(dictation.primaryAction()).toBe(true);
      await dictation.start();
      env.emitHost('voiceRecognition.partial', { text: 'streaming preview' });
      expect(draft).toBe('streaming preview');
      expect(dictation.selectedRange()).toEqual({ start: draft.length, end: draft.length });
      env.emitHost('voiceRecognition.partial', { text: '转写更新🎙️' });
      expect(draft).toBe('转写更新🎙️');
      expect(dictation.selectedRange()).toEqual({ start: draft.length, end: draft.length });
      expect(dictation.primaryAction()).toBe(true);
      await dictation.finish();
      expect(draft).toBe('final transcript');
      expect(dictation.selectedRange()).toBeUndefined();
      expect(dictation.primaryAction()).toBe(false);
      draft = '';
      expect(dictation.primaryAction()).toBe(true);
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
      env.emitHost('voiceRecognition.captureReady', {});
      expect(dictation.captureReady()).toBe(true);

      env.emitHost('desktop.pointer', { phase: 'move', x: 550, y: 140 });
      expect(dictation.cursorPos()).toEqual({ x: 550, y: 140 });
      env.emitHost('desktop.pointer', { phase: 'up' });
      expect(dictation.heldCursorVisible()).toBe(false);
      expect(dictation.captureReady()).toBe(false);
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

      const primary = env.voice.DesktopDictationButton({ testID: 'primary-mic', primarySize: 28, dictation });
      expect(findNode(primary, v => v.type === 'Button')?.props.style).toMatchObject({ width: 28, height: 28, borderRadius: 14, backgroundColor: '#FFFFFF' });
      expect(findNode(primary, v => v.type === 'Icon')?.props).toMatchObject({ name: 'mic', color: '#212121' });

      // Recording state uses voiceActive fill + primaryForeground inner glyph and suppresses hover wash
      await dictation.start();
      const primaryRecording = env.voice.DesktopDictationButton({ testID: 'primary-mic', primarySize: 28, dictation });
      expect(findNode(primaryRecording, v => v.type === 'Button')?.props.style).toMatchObject({ backgroundColor: '#3BCC80', opacity: 1 });
      expect(findNode(primaryRecording, v => v.type === 'Icon')?.props.name).toBe('mic-fill');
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
