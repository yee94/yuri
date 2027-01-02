import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { formatAbsoluteMessageTimestamp as sharedFormatAbsoluteMessageTimestamp } from '../ui/src/lib/time-format-core';
import { formatAbsoluteMessageTimestamp, formatAssistantFooterTimestamp } from './transcript-time-core';
import { createDesktopHistoryWindow, expandDesktopWindowedTailCount, resolveDesktopWindowedStartIndex } from './history-context';
import { messageFrom } from './model';
import { nativeBodyRows } from './transcript-body-model';
import { nativeRowTurnPresentation } from './transcript-tools-turn-model';

const root = path.dirname(fileURLToPath(import.meta.url));
type Node = { type: unknown; props: Record<string, unknown>; children: unknown[] };

function loadTurnMetrics() {
  const code = ts.transpileModule(readFileSync(path.join(root, 'transcript-tools-turn.tsx'), 'utf8'), {
    fileName: 'transcript-tools-turn.tsx',
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2023,
      jsx: ts.JsxEmit.React,
      jsxFactory: 'jsx',
      jsxFragmentFactory: 'Fragment',
    },
  }).outputText;

  const jsx = (type: unknown, props: Node['props'], ...children: unknown[]): Node => ({ type, props: props ?? {}, children });
  const exports = {} as typeof import('./transcript-tools-turn');
  vm.runInNewContext(code, {
    exports,
    jsx,
    Fragment: 'Fragment',
    If: 'If',
    Each: 'Each',
    require(id: string) {
      if (id === 'nsh' || id === './appearance-colors') {
        return {
          batch: (fn: () => void) => fn(),
          cleanup: () => {},
          computed: <T>(fn: () => T) => fn,
          createMotion: () => ({ style: {}, opacity: 1, play: async () => ({ finished: true }), reset: () => {}, stop: () => {} }),
          effect: (fn: () => void | (() => void)) => { fn(); },
          lifecycle: () => 'active',
          locale: () => 'zh-CN',
          platform: { os: 'macos', desktop: true },
          reduceMotion: () => false,
          signal: <T>(value: T) => Object.assign(() => value, { set(next: T) { value = next; } }),
          Text: 'Text',
          token: (name: string) => `token:${name}`,
          untracked: <T>(fn: () => T) => fn(),
          View: 'View',
        };
      }
      if (id === 'nsh/base') return { Button: 'Button' };
      if (id === './kit') return { createInterval: () => {}, createScopeLane: () => ({ lane: () => null }), createTimeout: () => ({ clear: () => {}, schedule: () => {} }) };
      if (id === './model') return { record: (v: unknown) => v, list: (v: unknown) => v };
      if (id === './runtime') return { query: () => '' };
      if (id === './catalog-persistence') return { catalogHydrationRevision: () => 0 };
      if (id === './chat-identity') return { NativeAgentAvatar: 'NativeAgentAvatar', NativeModelLogo: 'NativeModelLogo', nativeAgentAccent: () => '#000' };
      if (id === '../ui/src/components/chat/mobileControlsUtils') return { formatEffortLabel: (v: string) => v };
      if (id === './Icon') return { Icon: 'Icon' };
      if (id === './appearance') return { nativeChatTextStyle: () => ({ fontSize: 12 }), nativeToolPaletteTokens: () => ({ mutedForeground: '#888888' }) };
      if (id === './transcript-tools-turn-model') return { nativeTurnError: () => undefined, nativeTurnInterruption: () => undefined, nativeTurnModelName: () => '' };
      if (id === './i18n') return { language: () => 'zh-CN', t: (key: string) => key };
      if (id === './glass-surface') return { androidMotionInFlight: () => false };
      if (id === './text-motion') return { NativeShimmerText: 'NativeShimmerText' };
      if (id === '../ui/src/components/chat/lib/assistantStatusLabel') return { formatAssistantRetryLabel: () => '', STATUS_CLEAR_LINGER_MS: 0, STATUS_DISPLAY_TIME_MS: 0, STATUS_FADE_IN_MS: 0, STATUS_FADE_OUT_MS: 0 };
      if (id === '../ui/src/lib/formatDuration') return { formatDuration: (ms: number) => `${ms}ms` };
      if (id === './transcript-time-core') return { formatNativeTimeForLocale: () => '10:30' };
      throw new Error(`Unexpected import in transcript-tools-turn: ${id}`);
    },
  });
  return exports;
}

function collectNodes(value: unknown): Node[] {
  if (Array.isArray(value)) return value.flatMap(collectNodes);
  if (!value || typeof value !== 'object' || !('props' in value)) return [];
  const node = value as Node;
  if (node.type === 'If') {
    if (!node.props.when) return collectNodes(node.props.else);
    const whenValue = node.props.when;
    return node.children.flatMap(child => collectNodes(typeof child === 'function' ? child(() => whenValue) : child));
  }
  if (node.type === 'Fragment') return node.children.flatMap(collectNodes);
  if (typeof node.type === 'function') return collectNodes((node.type as (p: Record<string, unknown>) => unknown)(node.props));
  return [node, ...node.children.flatMap(collectNodes)];
}

describe('assistant footer timestamp parity with Electron', () => {
  it('formats local YYYY-MM-DD HH:mm identically to Electron MessageBody', () => {
    const completed = new Date(2026, 11, 8, 9, 5).getTime();
    const created = new Date(2026, 11, 8, 8, 45).getTime();
    expect(formatAbsoluteMessageTimestamp(completed)).toBe('2026-12-08 09:05');
    expect(formatAbsoluteMessageTimestamp(completed)).toBe(sharedFormatAbsoluteMessageTimestamp(completed));
    expect(formatAssistantFooterTimestamp({ created, completed })).toBe('2026-12-08 09:05');
    expect(formatAssistantFooterTimestamp({ created })).toBe('2026-12-08 08:45');
    expect(formatAssistantFooterTimestamp({ created: 0, completed: 0 })).toBeUndefined();
    expect(formatAssistantFooterTimestamp(undefined)).toBeUndefined();
  });

  it('reveals timestamp in NativeTurnMetrics only when hovered on desktop', () => {
    const { NativeTurnMetrics } = loadTurnMetrics();
    const hiddenTree = collectNodes(NativeTurnMetrics({
      messageID: 'm-1',
      tps: '81.6 tok/s',
      duration: '19m 29s',
      timestamp: '2026-12-08 15:54',
      timestampVisible: false,
    }));
    expect(hiddenTree.find(n => n.props.testID === 'history-timestamp-m-1')).toBeUndefined();

    const hoveredTree = collectNodes(NativeTurnMetrics({
      messageID: 'm-1',
      tps: '81.6 tok/s',
      duration: '19m 29s',
      timestamp: '2026-12-08 15:54',
      timestampVisible: true,
    }));
    const rootMetrics = hoveredTree[0];
    expect(rootMetrics?.props.class).toContain('flex-row');
    expect(rootMetrics?.props.class).not.toContain('flex-wrap');
    expect(rootMetrics?.props.style).toMatchObject({ flexShrink: 0 });
    const tsNode = hoveredTree.find(n => n.props.testID === 'history-timestamp-m-1');
    expect(tsNode).toBeDefined();
    expect(tsNode?.children).toEqual(['2026-12-08 15:54']);
    expect(tsNode?.props.style).toMatchObject({ color: '#888888', fontVariant: ['tabular-nums'], numberOfLines: 1, flexShrink: 0 });

    // Timestamp still renders on hover even when TPS and duration are absent.
    const timestampOnly = collectNodes(NativeTurnMetrics({
      messageID: 'm-2',
      timestamp: '2026-12-08 15:55',
      timestampVisible: true,
    }));
    expect(timestampOnly.find(n => n.props.testID === 'history-timestamp-m-2')?.children).toEqual(['2026-12-08 15:55']);
  });
});

describe('desktop tail windowing preserves latest turn duration after long streaming turns', () => {
  const user = (id: string, created: number) => messageFrom({ id, type: 'user', time: { created }, content: [{ type: 'text', text: id }] })!;
  const step = (id: string, created: number, streamed: number, completed: number, finish: 'tool-calls' | 'stop') => messageFrom({
    id,
    type: 'assistant',
    time: { created, streamed, completed },
    tokens: { output: 69, reasoning: 0 },
    finish,
    content: [{ type: 'text', text: id }],
  })!;

  it('keeps the opening user message of a >80-step tail turn so duration is never dropped', () => {
    const olderTurn = [
      user('u-old', 1_000),
      step('a-old', 1_100, 2_100, 2_200, 'stop'),
    ];
    const longTurnStart = 10_000;
    const longTurn = [
      user('u-long', longTurnStart),
      ...Array.from({ length: 90 }, (_, index) => {
        const created = longTurnStart + 1_000 + index * 2_000;
        const streamed = created + 1_000;
        const completed = created + 1_500;
        return step(`a-long-${index}`, created, streamed, completed, index === 89 ? 'stop' : 'tool-calls');
      }),
    ];
    const all = [...olderTurn, ...longTurn];

    const start = resolveDesktopWindowedStartIndex(all, 48, true);
    expect(start).toBe(olderTurn.length);

    const windowed = all.slice(start);
    const rows = nativeBodyRows(windowed);
    const assistantRow = rows.find(row => row.head.role === 'assistant')!;
    const presentation = nativeRowTurnPresentation(assistantRow, false);
    expect(presentation.footer).toBe(true);
    expect(presentation.tps).toBe('69.0 tok/s');
    expect(presentation.duration).toBe('3m 1s');
    expect(presentation.startedAt).toBe(longTurnStart);
  });

  it('retains the displayed reply through the next user prompt and reasoning before the first tool', () => {
    const all = [user('opening', 1), ...Array.from({ length: 90 }, (_, i) =>
      step(`step-${i}`, 10 + i * 10, 11 + i * 10, 12 + i * 10, i === 89 ? 'stop' : 'tool-calls'))];
    const windowStart = createDesktopHistoryWindow();
    let start = windowStart(all, 6, true);
    expect(start).toBe(0);
    const thinking = messageFrom({ id: 'thinking', type: 'assistant', parentID: 'continue',
      content: [{ type: 'reasoning', text: 'Thinking' }] })!;
    for (const message of [user('continue', 1000), thinking]) {
      all.push(message);
      start = windowStart(all, 6, true);
      const rows = nativeBodyRows(all.slice(start));
      expect(rows.some(row => row.tail.id === 'step-89')).toBe(true);
    }
    expect(createDesktopHistoryWindow()(all, 6, true)).toBe(91);
    all.push(user('third', 1400), step('third-reply', 1500, 1600, 1700, 'stop'));
    expect(windowStart(all, 6, true)).toBe(0);
    all.push(user('fourth', 1800), step('fourth-reply', 1900, 2000, 2100, 'stop'));
    expect(windowStart(all, 6, true)).toBe(91);
    expect(windowStart(all, all.length, true)).toBe(0);
    expect(windowStart([], 6, true)).toBe(0);
    expect(windowStart(all, 6, true)).toBe(91);
  });

  it('still aligns forward to a newer turn instead of pulling in an older huge turn', () => {
    const hugeOlder = [
      user('u-huge', 1_000),
      ...Array.from({ length: 90 }, (_, index) => step(`a-huge-${index}`, 2_000 + index * 1_000, 2_500 + index * 1_000, 2_800 + index * 1_000, index === 89 ? 'stop' : 'tool-calls')),
    ];
    const recentTurn = [
      user('u-recent', 200_000),
      step('a-recent', 201_000, 202_000, 203_000, 'stop'),
    ];
    const all = [...hugeOlder, ...recentTurn];

    const start = resolveDesktopWindowedStartIndex(all, 48, true);
    expect(start).toBe(hugeOlder.length);
  });

  it('expands past a 400+ step preceding turn in one step instead of stalling at the current boundary', () => {
    const hugeFirstTurn = [
      user('u-1', 1_000),
      ...Array.from({ length: 407 }, (_, index) => step(`a-1-${index}`, 2_000 + index * 1_000, 2_500 + index * 1_000, 2_800 + index * 1_000, index === 406 ? 'stop' : 'tool-calls')),
    ];
    const secondTurn = [
      user('u-2', 500_000),
      ...Array.from({ length: 81 }, (_, index) => step(`a-2-${index}`, 501_000 + index * 1_000, 501_500 + index * 1_000, 501_800 + index * 1_000, 'tool-calls')),
    ];
    const all = [...hugeFirstTurn, ...secondTurn];

    // Initial cold open still stays at Turn 2.
    const initialStart = resolveDesktopWindowedStartIndex(all, 48, true);
    expect(initialStart).toBe(hugeFirstTurn.length);

    // Expanding once must reveal Turn 1 immediately rather than snapping back to `hugeFirstTurn.length`.
    const expandedLimit = expandDesktopWindowedTailCount(all, initialStart, 48, 36, true);
    expect(resolveDesktopWindowedStartIndex(all, expandedLimit, true)).toBe(0);
  });

  it('expands one preceding turn at a time across multi-turn transcripts with a long middle turn', () => {
    const turn1 = [user('u-1', 1_000), step('a-1', 1_500, 1_600, 1_800, 'stop')];
    const turn2 = [
      user('u-2', 10_000),
      ...Array.from({ length: 120 }, (_, index) => step(`a-2-${index}`, 11_000 + index * 1_000, 11_500 + index * 1_000, 11_800 + index * 1_000, index === 119 ? 'stop' : 'tool-calls')),
    ];
    const turn3 = [user('u-3', 200_000), step('a-3', 201_000, 201_500, 201_800, 'stop')];
    const all = [...turn1, ...turn2, ...turn3];

    const start0 = resolveDesktopWindowedStartIndex(all, 48, true);
    expect(start0).toBe(turn1.length + turn2.length);

    const limit1 = expandDesktopWindowedTailCount(all, start0, 48, 36, true);
    const start1 = resolveDesktopWindowedStartIndex(all, limit1, true);
    expect(start1).toBe(turn1.length);

    const limit2 = expandDesktopWindowedTailCount(all, start1, limit1, 36, true);
    const start2 = resolveDesktopWindowedStartIndex(all, limit2, true);
    expect(start2).toBe(0);
  });

  it('wires expandDesktopWindowedTailCount into desktop-chat older history commits and local prefix expansion', () => {
    const source = readFileSync(path.join(root, 'desktop-chat.tsx'), 'utf8');
    expect(source).toContain('beforeOlderHistoryCommit: () => beforeOlderHistoryCommitRef?.()');
    const occurrences = source.match(/expandDesktopWindowedTailCount\(/g) ?? [];
    expect(occurrences.length).toBeGreaterThanOrEqual(2);
  });
});
