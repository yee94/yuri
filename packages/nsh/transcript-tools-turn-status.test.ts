import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { defaultNativeToolThemeTokens, nativeTypographyStyle } from './appearance-core';
import { messageFrom } from './model';
import { nativeBodyRows } from './transcript-body-model';
import * as realTurnModel from './transcript-tools-turn-model';

type Node = { type: unknown; props: Record<string, unknown>; children: unknown[] };

function loadTurnModule(options: { desktop: boolean; scheme?: 'light' | 'dark'; realModel?: boolean }) {
  let listener: (() => void) | undefined;
  const disposals: Array<() => void> = [];
  const signal = <T,>(initial: T) => {
    let value = initial;
    const observers = new Set<() => void>();
    const read = () => {
      if (listener) observers.add(listener);
      return value;
    };
    return Object.assign(read, {
      set(next: T) {
        if (Object.is(value, next)) return;
        value = next;
        for (const fn of [...observers]) fn();
      },
    });
  };
  const untracked = <T,>(fn: () => T) => {
    const saved = listener;
    listener = undefined;
    try { return fn(); } finally { listener = saved; }
  };
  const lifecycle = signal<'active' | 'inactive' | 'background'>('active');
  const reduceMotion = signal(false);
  const navigating = signal(false);
  const motions: Array<{ play: ReturnType<typeof vi.fn>; reset: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; style: Record<string, unknown> }> = [];
  const scheme = options.scheme ?? 'dark';
  const palette = options.desktop ? defaultNativeToolThemeTokens(scheme) : undefined;

  const Fragment = 'Fragment';
  const If = (props: Record<string, unknown>) => {
    if (!props.when) return props.else;
    return typeof props.children === 'function' ? (props.children as (value: () => unknown) => unknown)(() => props.when) : props.children;
  };
  const Each = (props: Record<string, unknown>) => {
    const items = (props.of as unknown[]) ?? [];
    const render = props.children as (item: () => unknown, index: () => number) => unknown;
    return { type: Fragment, props: {}, children: items.map((v, i) => render(() => v, () => i)) };
  };
  const h = (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): Node => {
    const bag = props ?? {};
    if (!Object.prototype.hasOwnProperty.call(bag, 'children')) {
      bag.children = children.length === 1 ? children[0] : children;
    }
    return { type, props: bag, children };
  };
  const collect = (value: unknown): Node[] => {
    if (!value || typeof value !== 'object') return [];
    if (Array.isArray(value)) return value.flatMap(collect);
    const node = value as Node;
    if (typeof node.type === 'function') {
      return collect((node.type as (p: Record<string, unknown>) => unknown)(node.props));
    }
    return [node, ...node.children.flatMap(collect)];
  };

  const source = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'transcript-tools-turn.tsx'), 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.React,
      jsxFactory: 'h',
      jsxFragmentFactory: 'Fragment',
      target: ts.ScriptTarget.ES2023,
    },
  }).outputText;

  const exports: Record<string, unknown> = {};
  vm.runInNewContext(code, {
    exports,
    h,
    Fragment,
    If,
    Each,
    require(id: string) {
      if (id === 'nsh' || id === './appearance-colors') {
        return {
          batch: (fn: () => void) => fn(),
          cleanup: (fn: () => void) => disposals.push(fn),
          computed: <T,>(fn: () => T) => fn,
          createMotion: () => {
            const m = { play: vi.fn(() => Promise.resolve({ finished: true })), reset: vi.fn(), stop: vi.fn(), style: {} };
            motions.push(m);
            return m;
          },
          effect: (fn: () => (() => void) | void) => {
            let stop: (() => void) | void;
            const run = () => {
              stop?.();
              const saved = listener;
              listener = run;
              try { stop = fn(); } finally { listener = saved; }
            };
            run();
            disposals.push(() => stop?.());
          },
          lifecycle,
          locale: () => 'zh-CN',
          platform: { os: options.desktop ? 'macos' : 'ios', desktop: options.desktop },
          reduceMotion,
          signal,
          Text: 'Text',
          token: (name: string) => `token:${name}`,
          untracked,
          View: 'View',
        };
      }
      if (id === 'nsh/base') return { Button: 'Button' };
      if (id === './kit') return { createInterval: vi.fn(), createScopeLane: vi.fn(), createTimeout: () => {
        let handle: ReturnType<typeof setTimeout> | undefined;
        const clear = () => clearTimeout(handle);
        disposals.push(clear);
        return { schedule(fn: () => void, ms: number) { clear(); handle = setTimeout(fn, ms); }, clear };
      } };
      if (id === './model') return { record: (v: unknown) => v ?? {}, list: (v: unknown) => (Array.isArray(v) ? v : []) };
      if (id === './runtime') return { query: () => '' };
      if (id === './catalog-persistence') return { catalogHydrationRevision: () => 0 };
      if (id === './chat-identity') return { NativeAgentAvatar: 'NativeAgentAvatar', NativeModelLogo: 'NativeModelLogo', nativeAgentAccent: () => '#83d6c5' };
      if (id === '../ui/src/components/chat/mobileControlsUtils') return { formatEffortLabel: (v: string) => v };
      if (id === './Icon') return { Icon: 'Icon' };
      if (id === './appearance') {
        return {
          nativeChatTextStyle: (role: 'uiHeader' | 'meta' | 'uiLabel' | 'markdown' | 'code' | 'micro') =>
            nativeTypographyStyle(null, role, { desktop: options.desktop }),
          nativeToolPaletteTokens: () => palette,
        };
      }
      if (id === './transcript-tools-turn-model') {
        return options.realModel ? realTurnModel : { nativeTurnError: () => null, nativeTurnInterruption: () => null, nativeTurnModelName: () => '' };
      }
      if (id === './i18n') return { language: () => 'zh-CN', t: (k: string) => k };
      if (id === './glass-surface') return { androidMotionInFlight: navigating };
      if (id === './text-motion') return { NativeShimmerText: 'NativeShimmerText' };
      if (id === '../ui/src/components/chat/lib/assistantStatusLabel') {
        return {
          formatAssistantRetryLabel: () => '',
          STATUS_CLEAR_LINGER_MS: 120,
          STATUS_DISPLAY_TIME_MS: 800,
          STATUS_FADE_IN_MS: 180,
          STATUS_FADE_OUT_MS: 150,
        };
      }
      if (id === '../ui/src/lib/formatDuration') return { formatDuration: () => '3m7s' };
      if (id === './transcript-time-core') return { formatNativeTimeForLocale: () => '12:00' };
      throw new Error(`Unexpected require: ${id}`);
    },
  });

  return {
    exports: exports as {
      createNativeReplyStatusPresentation: (
        read: () => { turnID?: string; label: string; generic: boolean; turnStartedAt?: number; retry?: { attempt?: number; next?: number }; waiting?: true } | null,
        current: () => boolean,
      ) => { displayed: () => { turnID?: string; label: string } | null; paintedLabel: () => string; opacity: unknown; heightChanged: () => void; hidden: () => boolean };
      NativeSessionReplyStatus: (props: Record<string, unknown>) => Node;
      NativeTurnHeader: (props: Record<string, unknown>) => Node;
      NativeTurnError: (props: Record<string, unknown>) => Node;
      NativeTurnInterruption: (props: Record<string, unknown>) => Node;
    },
    collect,
    lifecycle,
    reduceMotion,
    motions,
    signal,
    dispose: () => disposals.forEach(fn => fn()),
  };
}

describe('NativeSessionReplyStatus & NativeTurnHeader desktop parity', () => {
  it('renders the desktop status in body type with a muted clock and gates the orb on lifecycle', () => {
    const h = loadTurnModule({ desktop: true, scheme: 'dark' });
    const current = h.signal(true);
    const presentation = {
      displayed: () => ({ label: '正在准备', generic: true, turnStartedAt: Date.now() - 187_000 }),
      paintedLabel: () => '正在准备',
      hidden: () => false,
      opacity: 1,
    };

    const nodes = h.collect(h.exports.NativeSessionReplyStatus({ presentation, current }));
    const orb = nodes.find(n => n.props.testID === 'session-reply-orb');
    const label = nodes.find(n => n.props.testID === 'session-reply-status-label');
    const elapsed = nodes.find(n => n.props.testID === 'session-reply-status-elapsed');

    expect(orb?.props.style).toEqual({ width: 14, height: 14 });
    expect(label?.props).toMatchObject({
      shimmerBaseColor: '#848484',
      highlightColor: '#DEDEDE',
      style: expect.objectContaining({ fontSize: 14, lineHeight: 24, color: '#848484' }),
    });
    expect(elapsed?.props.style).toMatchObject({
      fontSize: 14,
      lineHeight: 24,
      color: '#848484',
      opacity: 0.7,
      fontVariant: ['tabular-nums'],
    });

    // Desktop animates while active or unfocused (inactive), and resets when backgrounded or reduced-motion.
    expect(h.motions[0].play).toHaveBeenCalledTimes(1);
    h.lifecycle.set('inactive');
    expect(h.motions[0].reset).not.toHaveBeenCalled();
    h.lifecycle.set('background');
    expect(h.motions[0].reset).toHaveBeenCalledTimes(1);
    h.lifecycle.set('active');
    expect(h.motions[0].play).toHaveBeenCalledTimes(2);
    h.reduceMotion.set(true);
    expect(h.motions[0].reset).toHaveBeenCalledTimes(2);
    h.dispose();
  });

  it('preserves the mobile 12px orb, uses body type and pauses when inactive on iOS', () => {
    const h = loadTurnModule({ desktop: false, scheme: 'dark' });
    const current = h.signal(true);
    const presentation = {
      displayed: () => ({ label: '正在准备', generic: true, turnStartedAt: Date.now() - 12_000 }),
      paintedLabel: () => '正在准备',
      hidden: () => false,
      opacity: 1,
    };

    const nodes = h.collect(h.exports.NativeSessionReplyStatus({ presentation, current }));
    const orb = nodes.find(n => n.props.testID === 'session-reply-orb');
    const label = nodes.find(n => n.props.testID === 'session-reply-status-label');

    expect(orb?.props.style).toEqual({ width: 12, height: 12 });
    expect(label?.props.style).toMatchObject({ fontSize: nativeTypographyStyle(null, 'markdown').fontSize });
    expect(h.motions[0].play).toHaveBeenCalledTimes(1);
    h.lifecycle.set('inactive');
    expect(h.motions[0].reset).toHaveBeenCalledTimes(1);
    h.dispose();
  });

  it('uses desktop 15px uiHeader and theme foreground in NativeTurnHeader', () => {
    const h = loadTurnModule({ desktop: true, scheme: 'dark' });
    const nodes = h.collect(h.exports.NativeTurnHeader({
      message: { id: 'm1', modelID: 'gemini-4-neon', agent: 'build' },
      modelName: 'Gemini 4 Neon',
    }));
    const titleNode = nodes.find(n => n.type === 'Text' && n.children.includes('Gemini 4 Neon'));
    expect(titleNode?.props.style).toMatchObject({
      fontSize: 15,
      lineHeight: 18.75,
      color: '#DEDEDE',
    });
    h.dispose();
  });

  it('replaces the working orb and status with the armed abort prompt on first Escape', () => {
    const h = loadTurnModule({ desktop: true, scheme: 'dark' });
    const current = h.signal(true);
    const presentation = {
      displayed: () => ({ label: '正在准备', generic: true, turnStartedAt: Date.now() - 45_000 }),
      paintedLabel: () => '正在准备',
      hidden: () => false,
      opacity: 1,
    };

    const nodes = h.collect(
      h.exports.NativeSessionReplyStatus({
        presentation,
        current,
        abortPrompt: () => true,
      }),
    );
    const prompt = nodes.find(n => n.props.testID === 'session-reply-abort-prompt');
    const promptLabel = nodes.find(n => n.props.testID === 'session-reply-abort-prompt-label');
    const icon = nodes.find(n => n.type === 'Icon');

    expect(prompt).toBeDefined();
    expect(promptLabel?.props).toMatchObject({
      active: true,
      text: 'chat.statusRow.abortPrompt',
      shimmerBaseColor: '#848484',
      highlightColor: '#DEDEDE',
    });
    expect(icon?.props).toMatchObject({ name: 'error-warning', size: 14 });
    expect(nodes.find(n => n.props.testID === 'session-reply-orb')).toBeUndefined();
    expect(nodes.find(n => n.props.testID === 'session-reply-status-elapsed')).toBeUndefined();
    h.dispose();
  });

  it('locks fixed single-line height on NativeSessionReplyStatus (desktop & mobile) and NativeTurnHeader across text changes', () => {
    for (const desktop of [true, false]) {
      const expectedRowHeight = desktop ? 24 : 20;
      const expectedHeaderHeight = desktop ? 19 : 18;
      const h = loadTurnModule({ desktop, scheme: 'dark' });
      const current = h.signal(true);
      const presentation = {
        displayed: () => ({ label: '正在发送消息', generic: false, turnStartedAt: Date.now() - 3_000 }),
        paintedLabel: () => '正在发送消息',
        hidden: () => false,
        opacity: 1,
      };
      const statusNodes = h.collect(h.exports.NativeSessionReplyStatus({ presentation, current }));
      const row = statusNodes.find(n => n.props.testID === 'session-reply-status');
      const label = statusNodes.find(n => n.props.testID === 'session-reply-status-label');
      const elapsed = statusNodes.find(n => n.props.testID === 'session-reply-status-elapsed');
      expect(row?.props.style).toMatchObject({ height: expectedRowHeight });
      const { fontSize, fontFamily } = nativeTypographyStyle(null, 'markdown', { desktop });
      const statusText = { fontSize, fontFamily, lineHeight: expectedRowHeight, height: expectedRowHeight };
      expect(label?.props.style).toMatchObject(statusText);
      expect(elapsed?.props.style).toMatchObject(statusText);

      const abortNodes = h.collect(h.exports.NativeSessionReplyStatus({ presentation, current, abortPrompt: () => true }));
      const abortRow = abortNodes.find(n => n.props.testID === 'session-reply-abort-prompt');
      expect(abortRow?.props.style).toMatchObject({ height: expectedRowHeight });

      const emptyHeaderNodes = h.collect(h.exports.NativeTurnHeader({
        message: { id: 'm-empty', modelID: 'gemini-4-neon' },
        modelName: '',
      }));
      const populatedHeaderNodes = h.collect(h.exports.NativeTurnHeader({
        message: { id: 'm-full', modelID: 'gemini-4-neon', agent: 'build', variant: 'high' },
        modelName: 'Gemini 4 Neon',
      }));
      expect(emptyHeaderNodes.find(n => n.props.testID === 'turn-header-m-empty')?.props.style).toMatchObject({ height: expectedHeaderHeight });
      expect(populatedHeaderNodes.find(n => n.props.testID === 'turn-header-m-full')?.props.style).toMatchObject({ height: expectedHeaderHeight });
      h.dispose();
    }
  });

  it.each([true, false])('keeps a single status slot hidden until height settles and cancels stale reveals (desktop=%s)', desktop => {
    vi.useFakeTimers();
    const h = loadTurnModule({ desktop });
    try {
      const status = h.signal<{ label: string; generic: boolean; waiting?: true } | null>({ label: '正在撰写', generic: false });
      const p = h.exports.createNativeReplyStatusPresentation(status, h.signal(true));
      expect(p.hidden()).toBe(true);
      for (let i = 0; i < 10; i++) {
        vi.advanceTimersByTime(300);
        p.heightChanged();
        expect(p.hidden()).toBe(true);
        expect(p.displayed()?.label).toBe('正在撰写');
      }
      vi.advanceTimersByTime(900);
      expect(p.hidden()).toBe(false);
      p.heightChanged();
      expect(p.hidden()).toBe(true);
      status.set({ label: '等待授权', generic: false, waiting: true });
      expect(p.hidden()).toBe(false);
      status.set(null);
      vi.advanceTimersByTime(600);
      expect(p.displayed()).toBeNull();
    } finally { h.dispose(); vi.useRealTimers(); }
  });

  it('crossfades mobile status text once settled and skips redundant animations for unchanged labels', () => {
    vi.useFakeTimers();
    const h = loadTurnModule({ desktop: false, scheme: 'dark' });
    try {
      const status = h.signal<{ label: string; generic: boolean } | null>(null);
      const p = h.exports.createNativeReplyStatusPresentation(status, h.signal(true));
      status.set({ label: '正在思考', generic: false });
      expect(p.hidden()).toBe(true);
      expect(h.motions).toHaveLength(0);
      vi.advanceTimersByTime(900);
      expect(p.hidden()).toBe(false);
      // Repeated token ticks with the same label do not trigger an animation.
      status.set({ label: '正在思考', generic: false });
      expect(h.motions).toHaveLength(0);
      // Changing to a new label once visible crossfades in place.
      status.set({ label: '正在读取文件', generic: false });
      expect(h.motions[0]?.play).toHaveBeenCalledTimes(1);
      expect(h.motions[0]?.play).toHaveBeenCalledWith(expect.objectContaining({ keyframes: [{ opacity: 1 }, { opacity: 0 }] }));
    } finally { h.dispose(); vi.useRealTimers(); }
  });

  it('switches status text in place across turnID transitions without unmounting through null', () => {
    const h = loadTurnModule({ desktop: true, scheme: 'dark' });
    const current = h.signal(true);
    const status = h.signal<{ turnID?: string; label: string; generic: boolean } | null>({
      turnID: 'turn-opt',
      label: '正在建立对话',
      generic: false,
    });
    const presentation = h.exports.createNativeReplyStatusPresentation(status, current);
    const observed: Array<string | null> = [];
    // Observe every transition on displayed() after initial mount.
    const originalSet = (presentation.displayed as unknown as { set?: (v: unknown) => void }).set;
    if (originalSet) {
      (presentation.displayed as unknown as { set: (v: { label?: string } | null) => void }).set = v => {
        observed.push(v?.label ?? null);
        originalSet(v);
      };
    }
    status.set({ turnID: 'turn-real', label: '正在思考', generic: false });
    expect(observed).not.toContain(null);
    expect(presentation.displayed()?.label).toBe('正在思考');
    expect(presentation.paintedLabel()).toBe('正在思考');
    h.dispose();
  });

  it('renders NativeTurnError on mobile for provider 429 quota/rate-limit, info, and live execution errors while leaving muted interruptions to NativeTurnInterruption', () => {
    const h = loadTurnModule({ desktop: false, scheme: 'dark', realModel: true });
    try {
      const user = messageFrom({ id: 'u-1', type: 'user', text: 'Hello' })!;
      const quotaAssistant = messageFrom({
        id: 'a-quota',
        type: 'assistant',
        parentID: 'u-1',
        error: { type: 'provider.quota', status: 429, message: 'Quota exceeded for model' },
      })!;
      const quotaRow = nativeBodyRows([user, quotaAssistant]).at(-1)!;
      const quotaErrorNodes = h.collect(h.exports.NativeTurnError({ row: quotaRow }));
      const quotaInterruptNodes = h.collect(h.exports.NativeTurnInterruption({ row: quotaRow }));
      expect(quotaErrorNodes.find(n => n.props.testID === `turn-error-${quotaRow.key}`)).toBeDefined();
      expect(quotaErrorNodes.some(n => n.type === 'Text' && n.children.includes('chat.response.quota'))).toBe(true);
      expect(quotaErrorNodes.some(n => n.type === 'Text' && n.children.includes('Quota exceeded for model'))).toBe(true);
      expect(quotaInterruptNodes).toHaveLength(0);

      const infoAssistant = messageFrom({
        id: 'a-info',
        type: 'assistant',
        parentID: 'u-1',
        error: { type: 'compaction.unavailable', message: 'Nothing to compact yet' },
      })!;
      const infoRow = nativeBodyRows([user, infoAssistant]).at(-1)!;
      const infoErrorNodes = h.collect(h.exports.NativeTurnError({ row: infoRow }));
      expect(infoErrorNodes.find(n => n.props.testID === `turn-error-${infoRow.key}`)).toBeDefined();
      expect(infoErrorNodes.some(n => n.type === 'Text' && n.children.includes('chat.response.compactionUnavailable'))).toBe(true);

      const stoppedAssistant = messageFrom({
        id: 'a-stop',
        type: 'assistant',
        parentID: 'u-1',
        error: { type: 'aborted', message: 'Session interrupted by user' },
      })!;
      const stoppedRow = nativeBodyRows([user, stoppedAssistant]).at(-1)!;
      expect(h.collect(h.exports.NativeTurnError({ row: stoppedRow }))).toHaveLength(0);
      expect(h.collect(h.exports.NativeTurnInterruption({ row: stoppedRow })).some(n => n.type === 'Text' && n.children.includes('chat.response.stopped'))).toBe(true);

      const userOnlyRow = nativeBodyRows([user]).at(-1)!;
      const liveErrorNodes = h.collect(h.exports.NativeTurnError({ row: userOnlyRow, executionError: '429 Too Many Requests' }));
      expect(liveErrorNodes.find(n => n.props.testID === `turn-error-${userOnlyRow.key}`)).toBeDefined();
      expect(liveErrorNodes.some(n => n.type === 'Text' && n.children.includes('429 Too Many Requests'))).toBe(true);
    } finally {
      h.dispose();
    }
  });

  it('wires mobile chat-page to render NativeTurnError alongside NativeTurnInterruption behind hasNativeTurnErrorSource and shared executionError toasts', () => {
    const chatPage = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'chat-page.tsx'), 'utf8');
    expect(chatPage).toContain('hasNativeTurnErrorSource');
    expect(chatPage).toContain('<NativeTurnInterruption');
    expect(chatPage).toContain('<NativeTurnError');
    expect(chatPage).toContain('createExecutionErrorNoticeTracker');
  });
});
