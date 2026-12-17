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
  resolveStreamFadeFrameMs,
  sameStreamFadeRuns,
  STREAM_FADE_DURATION_MS,
  STREAM_FADE_FRAME_MS,
  STREAM_FADE_LONG_DOC_BLOCKS,
  STREAM_FADE_LONG_DOC_CHARS,
  STREAM_FADE_LONG_DOC_FRAME_MS,
  STREAM_FADE_MAX_DELAY_MS,
  STREAM_FADE_MAX_DOC_BLOCKS,
  STREAM_FADE_MAX_DOC_CHARS,
  STREAM_FADE_MAX_GROUPS,
  STREAM_FADE_STAGGER_MS,
  STREAM_FADE_VERY_LONG_DOC_BLOCKS,
  STREAM_FADE_VERY_LONG_DOC_CHARS,
  STREAM_FADE_VERY_LONG_DOC_FRAME_MS,
  streamFadeEaseOut,
} from './stream-text-fade';

const directory = path.dirname(fileURLToPath(import.meta.url));

describe('stream-text-fade pure model', () => {
  it('computes a gentle monotonic cubic-bezier LUT curve with soft whisper start and velvety settle', () => {
    expect(streamFadeEaseOut(-0.5)).toBe(0);
    expect(streamFadeEaseOut(0)).toBe(0);
    expect(streamFadeEaseOut(1)).toBe(1);
    expect(streamFadeEaseOut(1.5)).toBe(1);

    // Zero-slope whisper start prevents harsh frame-1 flash.
    expect(streamFadeEaseOut(0.05)).toBeGreaterThan(0);
    expect(streamFadeEaseOut(0.05)).toBeLessThan(0.05);

    const mid = streamFadeEaseOut(0.5);
    expect(mid).toBeGreaterThan(0.6);
    expect(mid).toBeLessThan(0.8);

    let prev = 0;
    for (let step = 1; step <= 40; step++) {
      const next = streamFadeEaseOut(step / 40);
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

  it('keeps initial text opaque, groups appended graphemes (including ZWJ emoji) by 2, staggers monotonically, and settles smoothly', () => {
    const tracker = createStreamTextFadeTracker();

    // Initial mounted text stays opaque.
    expect(tracker.sync('Existing ', true, 1000, 'part-1')).toBe(false);
    expect(tracker.sample(1000)).toEqual([]);

    // Append 4 graphemes including a ZWJ family emoji -> 2 fine groups of 2 graphemes.
    const next = 'Existing 新增表👨‍👩‍👧‍👦';
    expect(tracker.sync(next, true, 1000, 'part-1')).toBe(true);

    // At t=1000, both groups are at alpha=0 (merged into a single run).
    expect(tracker.sample(1000)).toEqual([{ start: 'Existing '.length, end: next.length, alphaByte: 0 }]);

    // After 1 stagger step, group 0 has started revealing while group 1 is still at alpha 0.
    const runsAtStagger = tracker.sample(1000 + STREAM_FADE_STAGGER_MS);
    expect(runsAtStagger).toHaveLength(2);
    expect(next.slice(runsAtStagger[0]!.start, runsAtStagger[0]!.end)).toBe('新增');
    expect(runsAtStagger[0]!.alphaByte).toBeGreaterThan(0);
    expect(next.slice(runsAtStagger[1]!.start, runsAtStagger[1]!.end)).toBe('表👨‍👩‍👧‍👦');
    expect(runsAtStagger[1]!.alphaByte).toBe(0);

    // Late in the reveal, group 0 is ahead of group 1 while group 1 is still smoothly settling.
    const runsLate = tracker.sample(1000 + Math.floor(STREAM_FADE_DURATION_MS * 0.75));
    expect(runsLate.length).toBeGreaterThanOrEqual(1);
    expect(runsLate[runsLate.length - 1]!.alphaByte).toBeLessThan(254);

    // At t=1000 + duration + stagger, every group has settled.
    expect(tracker.sample(1000 + STREAM_FADE_DURATION_MS + STREAM_FADE_STAGGER_MS)).toEqual([]);
    expect(tracker.hasActive(1000 + STREAM_FADE_DURATION_MS + STREAM_FADE_STAGGER_MS)).toBe(false);
  });

  it('fades a short newly mounted streaming chunk when fadeInitial is enabled while keeping long recycled rows opaque', () => {
    const tracker = createStreamTextFadeTracker();
    expect(tracker.sync('海还在。\n站台空了。', true, 1000, 'fresh-1', true)).toBe(true);
    const startRuns = tracker.sample(1000);
    expect(startRuns[0]!.start).toBe(0);
    expect(startRuns.at(-1)!.end).toBe('海还在。\n站台空了。'.length);
    expect(startRuns[0]!.alphaByte).toBe(0);

    // A long recycled row already past the initial threshold stays opaque immediately.
    expect(tracker.sync('字'.repeat(300), true, 2000, 'recycled-1', true)).toBe(false);
    expect(tracker.sample(2000)).toEqual([]);
  });

  it('keeps fast multiline output readable as the viewport follows the stream', () => {
    const tracker = createStreamTextFadeTracker();
    tracker.sync('', true, 0, 'numbers');
    let text = '';
    for (let i = 0; i < 40; i++) {
      text += '1234'.repeat(5);
      tracker.sync(text, true, i * 40, 'numbers');
    }
    const runs = tracker.sample(1560);
    expect(runs.length).toBeLessThanOrEqual(STREAM_FADE_MAX_GROUPS);
    expect(runs.at(-1)?.end).toBe(text.length);
    // Newest line stays visibly mid-fade while lines further up stay readable.
    expect(runs.find(r => r.start <= text.length - 40 && r.end > text.length - 40)?.alphaByte ?? 255).toBeLessThan(160);
    expect(runs.find(r => r.start <= text.length - 120 && r.end > text.length - 120)?.alphaByte ?? 255).toBeGreaterThan(160);
  });

  it('chains consecutive streaming chunks in strict reading order off the active wave frontier', () => {
    const tracker = createStreamTextFadeTracker();
    tracker.sync('', true, 1000, 'wave-1');
    // Chunk 1: 12 graphemes -> 6 groups starting at 1000, 1014, 1028, 1042, 1056, 1070.
    const chunk1 = '一二三四五六七八九十甲乙';
    expect(tracker.sync(chunk1, true, 1000, 'wave-1')).toBe(true);
    // Chunk 2 arrives 32ms later: must chain at >= 1070 + 14 = 1084 instead of overtaking group 3..5 at 1032.
    const chunk2 = `${chunk1}丙丁`;
    expect(tracker.sync(chunk2, true, 1032, 'wave-1')).toBe(true);

    const midRuns = tracker.sample(1060);
    // Earlier runs must always have >= alpha of later runs (strict reading-order reveal).
    for (let i = 1; i < midRuns.length; i++) {
      expect(midRuns[i - 1]!.alphaByte).toBeGreaterThanOrEqual(midRuns[i]!.alphaByte);
    }
    // Chunk 2 has not started fading yet at t=1060 (chained at 1084).
    const tailRun = midRuns[midRuns.length - 1]!;
    expect(chunk2.slice(tailRun.start, tailRun.end)).toContain('丙丁');
    expect(tailRun.alphaByte).toBe(0);
  });

  it('finishes in-flight and final-batch fades smoothly in finishing mode, while false/replacement/reuse settle immediately', () => {
    const tracker = createStreamTextFadeTracker();
    tracker.sync('Hello', true, 1000, 'p1');
    expect(tracker.sync('Hello world', true, 1020, 'p1')).toBe(true);

    // Stream ends on the same batch as a final appended suffix: finishing mode animates it instead of snapping.
    expect(tracker.sync('Hello world!', 'finishing', 1052, 'p1')).toBe(true);
    expect(tracker.sample(1052).length).toBeGreaterThan(0);

    // Once the final group finishes, finishing mode reports inactive and stays settled.
    const doneAt = 1052 + STREAM_FADE_MAX_DELAY_MS + STREAM_FADE_DURATION_MS;
    expect(tracker.sample(doneAt)).toEqual([]);
    expect(tracker.sync('Hello world!', 'finishing', doneAt, 'p1')).toBe(false);

    // A burst still fades from the first character within the same run budget.
    const burst = '字'.repeat(200);
    expect(tracker.sync('', true, 2000, 'p-burst')).toBe(false);
    expect(tracker.sync(burst, true, 2100, 'p-burst')).toBe(true);
    const runsAtStart = tracker.sample(2100);
    expect(runsAtStart[0]!.start).toBe(0);
    expect(tracker.sample(2250).length).toBeLessThanOrEqual(STREAM_FADE_MAX_GROUPS);
    expect(runsAtStart[runsAtStart.length - 1]!.end).toBe(200);
    expect(tracker.hasActive(2100 + STREAM_FADE_MAX_DELAY_MS + STREAM_FADE_DURATION_MS - 1)).toBe(true);
    expect(tracker.hasActive(2100 + STREAM_FADE_MAX_DELAY_MS + STREAM_FADE_DURATION_MS)).toBe(false);

    // Hard disable (false) settles immediately.
    expect(tracker.sync(burst + '新增文本', true, 3000, 'p-burst')).toBe(true);
    expect(tracker.sync(burst + '新增文本', false, 3010, 'p-burst')).toBe(false);
    expect(tracker.sample(3010)).toEqual([]);

    // Authoritative replacement settles immediately.
    expect(tracker.sync('hello', true, 3600, 'p2')).toBe(false);
    expect(tracker.sync('hello world', true, 3610, 'p2')).toBe(true);
    expect(tracker.sync('replaced content', true, 3620, 'p2')).toBe(false);
    expect(tracker.sample(3620)).toEqual([]);

    // Virtualized row reuse with a new identity settles immediately.
    expect(tracker.sync('replaced content more', true, 3630, 'p2')).toBe(true);
    expect(tracker.sync('other message text', 'finishing', 3640, 'p3')).toBe(false);
    expect(tracker.sample(3640)).toEqual([]);
  });

  it('adapts frame pacing by document budget and deduplicates identical fade runs', () => {
    expect(resolveStreamFadeFrameMs(4, 300)).toBe(STREAM_FADE_FRAME_MS);
    expect(resolveStreamFadeFrameMs(STREAM_FADE_LONG_DOC_BLOCKS + 1, 500)).toBe(STREAM_FADE_LONG_DOC_FRAME_MS);
    expect(resolveStreamFadeFrameMs(4, STREAM_FADE_LONG_DOC_CHARS + 1)).toBe(STREAM_FADE_LONG_DOC_FRAME_MS);
    expect(resolveStreamFadeFrameMs(STREAM_FADE_VERY_LONG_DOC_BLOCKS + 1, 500)).toBe(STREAM_FADE_VERY_LONG_DOC_FRAME_MS);
    expect(resolveStreamFadeFrameMs(4, STREAM_FADE_VERY_LONG_DOC_CHARS + 1)).toBe(STREAM_FADE_VERY_LONG_DOC_FRAME_MS);

    expect(sameStreamFadeRuns([{ start: 0, end: 2, alphaByte: 40 }], [{ start: 0, end: 2, alphaByte: 40 }])).toBe(true);
    expect(sameStreamFadeRuns([{ start: 0, end: 2, alphaByte: 40 }], [{ start: 0, end: 2, alphaByte: 42 }])).toBe(false);
    expect(sameStreamFadeRuns([{ start: 0, end: 2, alphaByte: 40 }], [])).toBe(false);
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

  it('preserves untouched list items and table rows by reference via lazy copy-on-write', () => {
    const firstItem = { children: [{ type: 'paragraph' as const, content: [{ type: 'text' as const, text: 'Item 1' }] }] };
    const secondItem = { children: [{ type: 'paragraph' as const, content: [{ type: 'text' as const, text: 'Item 2' }] }] };
    const headCell = { content: [{ type: 'text' as const, text: 'Col' }] };
    const row1 = [{ content: [{ type: 'text' as const, text: 'R1' }] }];
    const row2 = [{ content: [{ type: 'text' as const, text: 'R2 tail' }] }];
    const doc: TextViewDocument = {
      blocks: [
        { type: 'list', ordered: false, items: [firstItem, secondItem] },
        { type: 'table', head: [headCell], rows: [row1, row2] },
      ],
    };
    const indexed = indexDocumentForStreamFade(doc);
    const palette = { text: { r: 0x11, g: 0x22, b: 0x33, a: 255 }, link: { r: 0x00, g: 0x66, b: 0xff, a: 255 } };
    const fadeStart = indexed.plainText.length - 'tail'.length;
    const faded = applyStreamFadeToDocument(indexed, [{ start: fadeStart, end: indexed.plainText.length, alphaByte: 0x80 }], palette);

    // Entire untouched list keeps reference identity; table keeps untouched head & row1 by reference.
    expect(faded.blocks[0]).toBe(doc.blocks[0]);
    const fadedTable = faded.blocks[1] as Extract<TextViewDocument['blocks'][number], { type: 'table' }>;
    expect(fadedTable.head).toBe((doc.blocks[1] as typeof fadedTable).head);
    expect(fadedTable.rows?.[0]).toBe(row1);
    expect(fadedTable.rows?.[1]).not.toBe(row2);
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
        if (id === 'nsh' || id === './appearance-colors') return nsh;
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
      if (id === './agent-avatar') return { NativeAgentAvatar: 'NativeAgentAvatar' };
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
        if (id === 'nsh' || id === './appearance-colors') return h.nsh;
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
        if (id === './agent-avatar') return { NativeAgentAvatar: 'NativeAgentAvatar' };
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
    h.advance(120);
    expect(TextView.parse.mock.calls.length).toBe(parseCallsBefore + 1);
    expect(h.rafs.size).toBe(1);

    h.advance(STREAM_FADE_DURATION_MS + STREAM_FADE_MAX_DELAY_MS);
    expect(h.rafs.size).toBe(0);

    // Graceful stream end: flipping streamFade false lets the final suffix finish fading without reparsing.
    markdown.set('Initial hello world');
    const parseCallsAtEnd = TextView.parse.mock.calls.length;
    expect(h.rafs.size).toBe(1);
    streamFade.set(false);
    expect(h.rafs.size).toBe(1);
    h.advance(100);
    expect(TextView.parse.mock.calls.length).toBe(parseCallsAtEnd);
    expect(h.rafs.size).toBe(1);
    h.advance(STREAM_FADE_DURATION_MS + STREAM_FADE_MAX_DELAY_MS);
    expect(h.rafs.size).toBe(0);
    expect(TextView.parse.mock.calls.length).toBe(parseCallsAtEnd);

    // Reduced motion cancels active fade immediately.
    streamFade.set(true);
    markdown.set('Initial hello world!');
    expect(h.rafs.size).toBe(1);
    h.reduceMotion.set(true);
    expect(h.rafs.size).toBe(0);

    // Backgrounding cancels active fade immediately on desktop; inactive keeps running.
    h.reduceMotion.set(false);
    markdown.set('Initial hello world! again');
    expect(h.rafs.size).toBe(1);
    h.lifecycle.set('inactive');
    expect(h.rafs.size).toBe(1);
    h.lifecycle.set('background');
    expect(h.rafs.size).toBe(0);

    // Very long documents (> STREAM_FADE_MAX_DOC_BLOCKS) latch oversize and skip subsequent parses completely.
    h.lifecycle.set('active');
    const huge = Array.from({ length: STREAM_FADE_MAX_DOC_BLOCKS + 5 }, (_, i) => `Block ${i}`).join('\n\n');
    markdown.set(huge);
    const parsesAfterHuge = TextView.parse.mock.calls.length;
    markdown.set(`${huge}\n\nTail`);
    expect(TextView.parse.mock.calls.length).toBe(parsesAfterHuge);
    expect(h.rafs.size).toBe(0);

    // Very large single-block payloads (> STREAM_FADE_MAX_DOC_CHARS) skip TextView.parse completely.
    streamFadeKey.set('part-big-chars');
    const hugeChars = 'a'.repeat(STREAM_FADE_MAX_DOC_CHARS + 10);
    const parsesBeforeHugeChars = TextView.parse.mock.calls.length;
    markdown.set(hugeChars);
    expect(TextView.parse.mock.calls.length).toBe(parsesBeforeHugeChars);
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
    h.advance(STREAM_FADE_DURATION_MS + STREAM_FADE_MAX_DELAY_MS);
    expect(h.rafs.size).toBe(0);

    // Stream end lets the final plainText suffix finish fading gently, then stops cleanly.
    plainText.set('Hello world!');
    expect(h.rafs.size).toBe(1);
    streamFade.set(false);
    expect(h.rafs.size).toBe(1);
    h.advance(STREAM_FADE_DURATION_MS + STREAM_FADE_MAX_DELAY_MS);
    expect(h.rafs.size).toBe(0);
    h.dispose();
  });
});
