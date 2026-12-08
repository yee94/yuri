import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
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

interface DesktopVoiceModule {
  mergeDictationTranscript: (base: string, transcript: string) => string;
  desktopVoiceInputPlaceholder: (asrSupported: boolean) => string;
  desktopDictationAvailable: () => boolean;
  createDesktopDictation: (options: {
    getText: () => string;
    setText: (next: string) => void;
    disabled?: () => boolean;
    onError?: (message: string) => void;
    onRecordingChange?: (recording: boolean) => void;
  }) => {
    status: () => 'idle' | 'starting' | 'recording' | 'processing' | 'error';
    level: () => number;
    errorMessage: () => string | null;
    heldMode: () => boolean;
    recording: () => boolean;
    starting: () => boolean;
    processing: () => boolean;
    loading: () => boolean;
    active: () => boolean;
    start: (opts?: { held?: boolean }) => Promise<void>;
    finish: () => Promise<void>;
    cancel: () => void;
    toggle: () => void;
    onPressDown: () => void;
    onPressUp: () => void;
    onPress: () => void;
  };
}

function loadDesktopVoice(options?: {
  locale?: string;
  hostAvailable?: boolean;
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
        Text: 'Text',
        View: 'View',
      };
    }
    if (id === 'nsh/base') {
      return { Button: 'Button' };
    }
    if (id === './desktop-motion') {
      return {
        DESKTOP_BTN_TRANSITION: {},
        DESKTOP_ICON_SPRING_ACTIVE_STYLE: {},
        DESKTOP_SOLID_ACTIVE_STYLE: {},
        DesktopSpinner: 'DesktopSpinner',
        desktopIconSpringHoverStyle: () => ({}),
        desktopSpringTransition: () => ({}),
      };
    }
    if (id === './desktop-theme') {
      return {
        desktopColorWithAlpha: (color: string) => color,
        desktopPalette: () => ({
          dark: true,
          primary: '#0072C3',
          error: '#DA1E28',
          mutedForeground: '#8A8A8A',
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
    if (id === './state') {
      return {
        app: {
          runtimeScope: () => ({ hostID: 'host-1', lease: 'lease-1' }),
        },
      };
    }
    throw new Error(`Unexpected require in desktop-voice.test.ts: ${id}`);
  };

  const mod = { exports: {} as DesktopVoiceModule };
  const script = new vm.Script(
    `(function(require, module, exports, jsx, setTimeout, clearTimeout) { ${compiledVoiceSource} })`,
  );
  const runner = script.runInThisContext();
  runner(
    customRequire,
    mod,
    mod.exports,
    () => null,
    (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
    (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  );

  return {
    voice: mod.exports,
    nativeCalls,
    keyBindings,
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
