import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import type { TextViewDocument, TextViewInline } from 'nsh/base';
import {
  applyStreamFadeToDocument,
  applyStreamFadeToPlainText,
  createStreamTextFadeTracker,
  formatColorWithFadeAlpha,
  indexDocumentForStreamFade,
  parseFadeColor,
  STREAM_FADE_DURATION_MS,
  STREAM_FADE_GRAPHEMES_PER_GROUP,
  STREAM_FADE_MAX_DELAY_MS,
  STREAM_FADE_MAX_DOC_BLOCKS,
  STREAM_FADE_MAX_GROUPS,
  STREAM_FADE_STAGGER_MS,
  streamFadeEaseOut,
} from './stream-text-fade';

const directory = path.dirname(fileURLToPath(import.meta.url));

describe('stream-text-fade pure model', () => {
  it('computes a monotonic CSS ease-out curve faster than linear in the first half', () => {
    expect(streamFadeEaseOut(-0.5)).toBe(0);
    expect(streamFadeEaseOut(0)).toBe(0);
    expect(streamFadeEaseOut(1)).toBe(1);
    expect(streamFadeEaseOut(1.5)).toBe(1);

    const mid = streamFadeEaseOut(0.5);
    expect(mid).toBeGreaterThan(0.6);
    expect(mid).toBeLessThan(0.8);

    let prev = 0;
    for (let step = 1; step <= 20; step++) {
      const next = streamFadeEaseOut(step / 20);
      expect(next).toBeGreaterThanOrEqual(prev);
      prev = next;
    }
  });

  it('parses hex/rgb/rgba colors and scales alpha against base alpha', () => {
    expect(parseFadeColor('#123')).toEqual({ r: 0x11, g: 0x22, b: 0x33, a: 255 });
    expect(parseFadeColor('#1238')).toEqual({ r: 0x11, g: 0x22, b: 0x33, a: 0x88 });
    expect(parseFadeColor('#1f2937')).toEqual({ r: 0x1f, g: 0x29, b: 0x37, a: 255 });
    expect(parseFadeColor('#1f293780')).toEqual({ r: 0x1f, g: 0x29, b: 0x37, a: 0x80 });
    expect(parseFadeColor('rgba(16, 32, 48, 0.5)')).toEqual({ r: 16, g: 32, b: 48, a: 128 });
    expect(parseFadeColor('rgb(16 32 48 / 50%)')).toEqual({ r: 16, g: 32, b: 48, a: 128 });
    expect(parseFadeColor('var(--foreground)')).toBeNull();

    expect(formatColorWithFadeAlpha({ r: 0x10, g: 0x20, b: 0x30, a: 255 }, 0)).toBe('#10203000');
    expect(formatColorWithFadeAlpha({ r: 0x10, g: 0x20, b: 0x30, a: 255 }, 255)).toBe('#102030ff');
    expect(formatColorWithFadeAlpha({ r: 0x10, g: 0x20, b: 0x30, a: 0x80 }, 0x80)).toBe('#10203040');
  });

  it('keeps initial text opaque, groups appended graphemes (including ZWJ emoji) by 4, staggers up to 80ms, and compacts after 160ms', () => {
    const tracker = createStreamTextFadeTracker();

    // Initial mounted text stays opaque.
    expect(tracker.sync('Existing ', true, 1000, 'part-1')).toBe(false);
    expect(tracker.sample(1000)).toEqual([]);

    // Append 8 graphemes including a ZWJ family emoji.
    const next = 'Existing 新增文字与表情👨‍👩‍👧‍👦';
    expect(tracker.sync(next, true, 1000, 'part-1')).toBe(true);

    // At t=1000, both groups are at alpha=0 (merged into a single run).
    expect(tracker.sample(1000)).toEqual([{ start: 'Existing '.length, end: next.length, alphaByte: 0 }]);

    // At t=1008, group 0 has progressed for 8ms while group 1 (stagger=8ms) just starts at 0.
    const runsAt1008 = tracker.sample(1008);
    expect(runsAt1008).toHaveLength(2);
    expect(next.slice(runsAt1008[0]!.start, runsAt1008[0]!.end)).toBe('新增文字');
    expect(runsAt1008[0]!.alphaByte).toBeGreaterThan(0);
    expect(next.slice(runsAt1008[1]!.start, runsAt1008[1]!.end)).toBe('与表情👨‍👩‍👧‍👦');
    expect(runsAt1008[1]!.alphaByte).toBe(0);

    // At t=1000 + 160, group 0 has settled into plain text while group 1 still fades.
    const runsAt1160 = tracker.sample(1000 + STREAM_FADE_DURATION_MS);
    expect(runsAt1160).toHaveLength(1);
    expect(next.slice(runsAt1160[0]!.start, runsAt1160[0]!.end)).toBe('与表情👨‍👩‍👧‍👦');
    expect(runsAt1160[0]!.alphaByte).toBeLessThan(255);

    // At t=1000 + 160 + 8, every group has settled.
    expect(tracker.sample(1000 + STREAM_FADE_DURATION_MS + STREAM_FADE_STAGGER_MS)).toEqual([]);
    expect(tracker.hasActive(1000 + STREAM_FADE_DURATION_MS + STREAM_FADE_STAGGER_MS)).toBe(false);
  });

  it('bounds active tail to 24 groups across bursts and settles immediately on completion, replacement, or row reuse', () => {
    const tracker = createStreamTextFadeTracker();
    tracker.sync('', true, 0, 'p1');

    // Burst of 200 graphemes -> only the final 24*4 = 96 graphemes animate, max stagger capped at 80ms.
    const burst = '字'.repeat(200);
    expect(tracker.sync(burst, true, 100, 'p1')).toBe(true);
    const runsAtStart = tracker.sample(100);
    expect(runsAtStart[0]!.start).toBe(200 - STREAM_FADE_MAX_GROUPS * STREAM_FADE_GRAPHEMES_PER_GROUP);
    expect(runsAtStart[runsAtStart.length - 1]!.end).toBe(200);

    // At 100 + 80 + 160 all groups finish even for 24 groups (stagger capped at 80ms).
    expect(tracker.hasActive(100 + STREAM_FADE_MAX_DELAY_MS + STREAM_FADE_DURATION_MS - 1)).toBe(true);
    expect(tracker.hasActive(100 + STREAM_FADE_MAX_DELAY_MS + STREAM_FADE_DURATION_MS)).toBe(false);

    // Streaming completion settles immediately.
    expect(tracker.sync(burst + '新增文本', true, 500, 'p1')).toBe(true);
    expect(tracker.sync(burst + '新增文本', false, 510, 'p1')).toBe(false);
    expect(tracker.sample(510)).toEqual([]);

    // Authoritative replacement settles immediately.
    expect(tracker.sync('hello', true, 600, 'p2')).toBe(false);
    expect(tracker.sync('hello world', true, 610, 'p2')).toBe(true);
    expect(tracker.sync('replaced content', true, 620, 'p2')).toBe(false);
    expect(tracker.sample(620)).toEqual([]);

    // Virtualized row reuse with a new identity settles immediately.
    expect(tracker.sync('replaced content more', true, 630, 'p2')).toBe(true);
    expect(tracker.sync('other message text', true, 640, 'p3')).toBe(false);
    expect(tracker.sample(640)).toEqual([]);
  });

  it('recolors only touched trailing blocks while keeping untouched blocks referentially identical and preserving links/code', () => {
    const firstBlock = { type: 'paragraph' as const, content: [{ type: 'text' as const, text: 'History paragraph.' }] };
    const codeBlock = { type: 'codeBlock' as const, code: 'const x = 1;', language: 'ts' };
    const tailBlock = {
      type: 'paragraph' as const,
      content: [
        { type: 'text' as const, text: 'See ' },
        { type: 'code' as const, code: 'foo()' },
        { type: 'text' as const, text: ' and ' },
        { type: 'link' as const, url: 'https://example.com', content: [{ type: 'text' as const, text: 'docs' }] },
        { type: 'text' as const, text: ' now' },
      ],
    };
    const doc: TextViewDocument = { blocks: [firstBlock, codeBlock, tailBlock] };
    const indexed = indexDocumentForStreamFade(doc);
    expect(indexed.plainText).toBe('History paragraph.See  and docs now');
    expect(indexed.blockLengths).toEqual(['History paragraph.'.length, 0, 'See  and docs now'.length]);

    const palette = {
      text: { r: 0x11, g: 0x22, b: 0x33, a: 255 },
      link: { r: 0x00, g: 0x66, b: 0xff, a: 255 },
    };
    const fadeStart = 'History paragraph.See  and '.length;
    const faded = applyStreamFadeToDocument(
      indexed,
      [{ start: fadeStart, end: indexed.plainText.length, alphaByte: 0x80 }],
      palette,
    );

    // Historical blocks are untouched and retain object identity.
    expect(faded.blocks[0]).toBe(firstBlock);
    expect(faded.blocks[1]).toBe(codeBlock);
    expect(faded.blocks[2]).not.toBe(tailBlock);

    const inlines = (faded.blocks[2] as { type: 'paragraph'; content: TextViewInline[] }).content;
    // Inline code stays literal and untouched.
    expect(inlines[1]).toBe(tailBlock.content[1]);
    // Link uses link color with faded alpha.
    expect(inlines[3]).toEqual({
      type: 'link',
      url: 'https://example.com',
      content: [{ type: 'textStyle', color: '#0066ff80', content: [{ type: 'text', text: 'docs' }] }],
    });
    // Trailing text uses text color with faded alpha.
    expect(inlines[4]).toEqual({
      type: 'textStyle',
      color: '#11223380',
      content: [{ type: 'text', text: ' now' }],
    });
  });

  it('splits plain text into opaque and faded segments', () => {
    const segments = applyStreamFadeToPlainText(
      'Hello world',
      [{ start: 6, end: 11, alphaByte: 0x40 }],
      { r: 0xaa, g: 0xbb, b: 0xcc, a: 255 },
    );
    expect(segments).toEqual([
      { text: 'Hello ' },
      { text: 'world', color: '#aabbcc40' },
    ]);
  });
});

function createReactiveHarness(os: 'macos' | 'ios' = 'macos') {
  let listener: (() => void) | undefined;
  let now = 1000;
  let nextRaf = 1;
  const rafs = new Map<number, () => void>();
  const disposals: Array<() => void> = [];
  let batchDepth = 0;
  const pendingEffects = new Set<() => void>();

  const flushEffects = () => {
    while (pendingEffects.size > 0) {
      const batch = [...pendingEffects];
      pendingEffects.clear();
      for (const run of batch) run();
    }
  };

  const signal = <T,>(initial: T) => {
    let value = initial;
    const listeners = new Set<() => void>();
    const read = () => {
      if (listener) listeners.add(listener);
      return value;
    };
    return Object.assign(read, {
      set(next: T) {
        if (Object.is(value, next)) return;
        value = next;
        batchDepth++;
        try {
          for (const cb of [...listeners]) cb();
        } finally {
          batchDepth--;
          if (batchDepth === 0) flushEffects();
        }
      },
    });
  };
  const untracked = <T,>(fn: () => T) => {
    const saved = listener;
    listener = undefined;
    try {
      return fn();
    } finally {
      listener = saved;
    }
  };
  const computed = <T,>(fn: (prev?: T) => T) => {
    let value: T | undefined;
    let dirty = true;
    const listeners = new Set<() => void>();
    const recompute = () => {
      const saved = listener;
      listener = onDep;
      try {
        value = fn(value);
        dirty = false;
      } finally {
        listener = saved;
      }
    };
    const onDep = () => {
      if (!dirty) {
        dirty = true;
        for (const cb of [...listeners]) cb();
      }
    };
    return () => {
      if (listener) listeners.add(listener);
      if (dirty) recompute();
      return value as T;
    };
  };
  const effect = (fn: () => (() => void) | undefined) => {
    let dispose: (() => void) | undefined;
    let alive = true;
    const run = () => {
      if (!alive) return;
      dispose?.();
      const saved = listener;
      listener = schedule;
      try {
        dispose = fn();
      } finally {
        listener = saved;
      }
    };
    const schedule = () => {
      if (!alive) return;
      if (batchDepth > 0) pendingEffects.add(run);
      else run();
    };
    run();
    disposals.push(() => {
      alive = false;
      pendingEffects.delete(run);
      dispose?.();
    });
  };

  const lifecycleSig = signal<'active' | 'inactive' | 'background'>('active');
  const reduceMotionSig = signal(false);
  const colorSchemeSig = signal<'light' | 'dark'>('light');

  const nsh = {
    signal,
    computed,
    effect,
    untracked,
    cleanup: (fn: () => void) => disposals.push(fn),
    lifecycle: lifecycleSig,
    reduceMotion: reduceMotionSig,
    colorScheme: colorSchemeSig,
    platform: { os, desktop: os === 'macos' },
    token: (name: string) => (name === 'muted-foreground' ? '#667788' : '#112233'),
    Text: 'Text',
    View: 'View',
    Image: 'Image',
    locale: () => 'en-US',
  };

  const loadModule = (file: string, extraRequire: (id: string) => unknown) => {
    const source = readFileSync(path.join(directory, file), 'utf8');
    const code = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.React,
        jsxFactory: 'jsx',
        target: ts.ScriptTarget.ES2022,
      },
    }).outputText;
    const exports: Record<string, unknown> = {};
    runInNewContext(code, {
      exports,
      If: 'If',
      Each: 'Each',
      performance: { now: () => now },
      requestAnimationFrame: (cb: () => void) => {
        const id = nextRaf++;
        rafs.set(id, cb);
        return id;
      },
      cancelAnimationFrame: (id: number) => {
        rafs.delete(id);
      },
      jsx: (type: unknown, props: unknown, ...children: unknown[]) => ({ type, props, children }),
      require(id: string) {
        if (id === 'nsh') return nsh;
        return extraRequire(id);
      },
    });
    return exports;
  };

  const streamFadeModule = loadModule('stream-text-fade.ts', id => {
    throw new Error(`Unexpected dependency in stream-text-fade.ts: ${id}`);
  });

  return {
    nsh,
    streamFadeModule,
    lifecycle: lifecycleSig,
    reduceMotion: reduceMotionSig,
    colorScheme: colorSchemeSig,
    rafs,
    advance(ms: number) {
      now += ms;
      const pending = [...rafs.entries()];
      rafs.clear();
      for (const [, cb] of pending) cb();
    },
    setNow(next: number) {
      now = next;
    },
    dispose() {
      for (const fn of disposals) fn();
      disposals.length = 0;
    },
    loadModule,
  };
}

describe('NativeMessageText streaming fade integration', () => {
  const parseSimpleMarkdown = (md: string): TextViewDocument => ({
    blocks: md
      .split(/\n\n+/)
      .filter(Boolean)
      .map(paragraph => ({ type: 'paragraph' as const, content: [{ type: 'text' as const, text: paragraph }] })),
  });

  function mountMessageText(os: 'macos' | 'ios' = 'macos') {
    const h = createReactiveHarness(os);
    const TextView = Object.assign(
      (props: Record<string, unknown>) => props,
      { parse: vi.fn((md: string) => parseSimpleMarkdown(md)) },
    );

    const messageTextModule = h.loadModule('message-text.tsx', id => {
      if (id === 'nsh/base') return { TextView };
      if (id === './stream-text-fade') return h.streamFadeModule;
      if (id === '../ui/src/lib/messages/references/detect') return { buildMessageReferenceParts: () => null };
      if (id === '../ui/src/lib/theme/themes') {
        return {
          getDefaultTheme: () => ({
            colors: {
              surface: { foreground: '#112233', mutedForeground: '#667788' },
              primary: { base: '#2563eb' },
              markdown: { link: '#2563eb', blockquoteBorder: '#cccccc' },
              interactive: { border: '#cccccc' },
            },
          }),
        };
      }
      if (id === '../ui/src/stores/composerQuotes') return { splitQuotedConversationMessage: () => null };
      if (id === './Icon') return { Icon: 'Icon' };
      if (id === './file-type-icon') return { NativeFileTypeIcon: 'NativeFileTypeIcon' };
      if (id === './appearance') {
        return {
          nativeAppearance: { current: () => null },
          nativeChatTextStyle: () => ({ fontSize: 14, lineHeight: 22 }),
        };
      }
      if (id === './composer-inline-chips') return { referenceChipColors: () => ({ skill: '#000', primary: '#000' }) };
      if (id === './message-references') {
        return { decorateNativeMessageDocument: (d: unknown) => d, nativeReferenceLabel: () => '', nativeReferenceNode: 'ref' };
      }
      if (id === './message-mermaid') return { NativeMessageMermaid: 'Mermaid' };
      if (id === './i18n') return { t: (k: string) => k };
      if (id === './speech-document') return { indexSpeechDocument: () => () => undefined, speechAnchor: 'anchor' };
      throw new Error(`Unexpected dependency in message-text.tsx: ${id}`);
    });

    const markdown = h.nsh.signal('Initial');
    const streamFade = h.nsh.signal(true);
    const streamFadeKey = h.nsh.signal('part-1');
    const current = h.nsh.signal(true);
    const NativeMessageText = messageTextModule.NativeMessageText as (props: Record<string, unknown>) => {
      props: { markdown?: string; document?: TextViewDocument };
    };

    const render = () =>
      NativeMessageText({
        get markdown() {
          return markdown();
        },
        get streamFade() {
          return streamFade();
        },
        get streamFadeKey() {
          return streamFadeKey();
        },
        current,
      });

    return { h, TextView, markdown, streamFade, streamFadeKey, current, render };
  }

  it('starts new suffixes at alpha 0 on the same commit, advances via rAF, and returns to the markdown fast path on completion', () => {
    // Verify using reactive getter evaluation on the mounted instance.
    const h = createReactiveHarness('macos');
    const TextView = Object.assign('TextView', { parse: vi.fn((md: string) => parseSimpleMarkdown(md)) });

    // Compile NativeMessageText with reactive prop getters (as NSH JSX runtime does).
    const source = readFileSync(path.join(directory, 'message-text.tsx'), 'utf8');
    const code = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, jsxFactory: 'jsx', target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports: Record<string, unknown> = {};
    let capturedProps: Record<string, unknown> = {};
    runInNewContext(code, {
      exports,
      If: 'If',
      Each: 'Each',
      jsx: (type: unknown, props: Record<string, unknown>) => {
        if (type === TextView) capturedProps = props;
        return { type, props };
      },
      require(id: string) {
        if (id === 'nsh') return h.nsh;
        if (id === 'nsh/base') return { TextView };
        if (id === './stream-text-fade') return h.streamFadeModule;
        if (id === '../ui/src/lib/messages/references/detect') return { buildMessageReferenceParts: () => null };
        if (id === '../ui/src/lib/theme/themes') {
          return {
            getDefaultTheme: () => ({
              colors: {
                surface: { foreground: '#112233', mutedForeground: '#667788' },
                primary: { base: '#2563eb' },
                markdown: { link: '#2563eb', blockquoteBorder: '#cccccc' },
                interactive: { border: '#cccccc' },
              },
            }),
          };
        }
        if (id === '../ui/src/stores/composerQuotes') return { splitQuotedConversationMessage: () => null };
        if (id === './Icon') return { Icon: 'Icon' };
        if (id === './file-type-icon') return { NativeFileTypeIcon: 'NativeFileTypeIcon' };
        if (id === './appearance') return { nativeAppearance: { current: () => null }, nativeChatTextStyle: () => ({ fontSize: 14, lineHeight: 22 }) };
        if (id === './composer-inline-chips') return { referenceChipColors: () => ({ skill: '#000', primary: '#000' }) };
        if (id === './message-references') return { decorateNativeMessageDocument: (d: unknown) => d, nativeReferenceLabel: () => '', nativeReferenceNode: 'ref' };
        if (id === './message-mermaid') return { NativeMessageMermaid: 'Mermaid' };
        if (id === './i18n') return { t: (k: string) => k };
        if (id === './speech-document') return { indexSpeechDocument: () => () => undefined, speechAnchor: 'anchor' };
        throw new Error(`Unexpected dependency: ${id}`);
      },
    });

    const markdown = h.nsh.signal('Initial');
    const streamFade = h.nsh.signal(true);
    const streamFadeKey = h.nsh.signal('part-1');

    // Mount once; effect inside NativeMessageText tracks reactive updates.
    (exports.NativeMessageText as (props: Record<string, unknown>) => unknown)({
      get markdown() {
        return markdown();
      },
      get streamFade() {
        return streamFade();
      },
      get streamFadeKey() {
        return streamFadeKey();
      },
    });

    // Initial render stays on native markdown fast path, no rAF scheduled.
    expect(capturedProps.markdown).toBe('Initial');
    expect(capturedProps.document).toBeUndefined();
    expect(h.rafs.size).toBe(0);

    // Append text -> rAF immediately scheduled; parsed once.
    const parseCallsBefore = TextView.parse.mock.calls.length;
    markdown.set('Initial hello');
    expect(TextView.parse.mock.calls.length).toBe(parseCallsBefore + 1);
    expect(h.rafs.size).toBe(1);

    // Advancing rAF frames does NOT reparse markdown, and stops once settled.
    h.advance(80);
    expect(TextView.parse.mock.calls.length).toBe(parseCallsBefore + 1);
    expect(h.rafs.size).toBe(1);

    h.advance(160);
    expect(h.rafs.size).toBe(0);

    // Reduced motion cancels active fade immediately.
    markdown.set('Initial hello world');
    expect(h.rafs.size).toBe(1);
    h.reduceMotion.set(true);
    expect(h.rafs.size).toBe(0);

    // Backgrounding cancels active fade immediately on desktop; inactive keeps running.
    h.reduceMotion.set(false);
    markdown.set('Initial hello world again');
    expect(h.rafs.size).toBe(1);
    h.lifecycle.set('inactive');
    expect(h.rafs.size).toBe(1);
    h.lifecycle.set('background');
    expect(h.rafs.size).toBe(0);

    // Very long documents (> STREAM_FADE_MAX_DOC_BLOCKS) skip per-frame document bridging.
    h.lifecycle.set('active');
    const huge = Array.from({ length: STREAM_FADE_MAX_DOC_BLOCKS + 5 }, (_, i) => `Block ${i}`).join('\n\n');
    markdown.set(huge);
    markdown.set(`${huge}\n\nTail`);
    expect(h.rafs.size).toBe(0);

    h.dispose();
  });

  it('wires streamFade only to live assistant/reasoning/compaction outputs in transcript-body.tsx', () => {
    const source = readFileSync(path.join(directory, 'transcript-body.tsx'), 'utf8');
    expect(source).toContain('streamFadeKey={props.part.key}');
    expect(source).toContain('streamFadeTone="muted"');
    expect(source).toContain('streamFade={running()}');
    // UserText never enables streamFade.
    const userTextBlock = source.slice(source.indexOf('function UserText('), source.indexOf('function AttachmentPart('));
    expect(userTextBlock).not.toContain('streamFade');
  });

  it('pauses active fade when mobile goes inactive', () => {
    const { h, markdown, render } = mountMessageText('ios');
    render();
    markdown.set('Initial appended');
    expect(h.rafs.size).toBe(1);
    h.lifecycle.set('inactive');
    expect(h.rafs.size).toBe(0);
    h.dispose();
  });

  it('animates desktop contact plainText bubbles via nested Text fade spans without layout width jump', () => {
    const h = createReactiveHarness('macos');
    const bubbleModule = h.loadModule('assistants-bubble.tsx', id => {
      if (id === './stream-text-fade') return h.streamFadeModule;
      if (id === '../ui/src/lib/assistant-avatar/palette') return { assistantAvatarMessageColors: () => ({ foreground: '#112233', background: '#ffffff' }) };
      if (id === '../ui/src/lib/assistant-avatar/recipe') return { resolveAssistantAvatar: () => ({ color: 'blue' }) };
      if (id === './appearance') return { nativeChatTextStyle: () => ({ fontSize: 14, lineHeight: 22 }) };
      if (id === './assistants-presentation') return { assistantBubblePath: () => '', assistantBubbleRadius: 16 };
      if (id === './assistants-workspace') return { assistantPanelStyle: () => ({ backgroundColor: '#ffffff' }) };
      if (id === './i18n') return { language: () => 'en' };
      throw new Error(`Unexpected dependency in assistants-bubble.tsx: ${id}`);
    });

    const plainText = h.nsh.signal('Hello');
    const streamFade = h.nsh.signal(true);
    const AssistantTextBubble = bubbleModule.AssistantTextBubble as (props: Record<string, unknown>) => unknown;
    AssistantTextBubble({
      outgoing: false,
      seed: 'bot-1',
      get plainText() {
        return plainText();
      },
      get streamFade() {
        return streamFade();
      },
      streamFadeKey: 'contact-1',
    });

    expect(h.rafs.size).toBe(0);
    plainText.set('Hello world');
    expect(h.rafs.size).toBe(1);
    h.advance(200);
    expect(h.rafs.size).toBe(0);

    // Outgoing user bubbles never animate streamFade.
    plainText.set('Hello world!');
    expect(h.rafs.size).toBe(1);
    streamFade.set(false);
    expect(h.rafs.size).toBe(0);
    h.dispose();
  });
});
