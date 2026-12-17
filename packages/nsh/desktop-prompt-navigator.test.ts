import { describe, expect, it } from 'vitest';
import { buildSessionMentionInstruction } from '../ui/src/composer/session-mention-instruction';
import { nativeMessageReferenceContext } from './message-references';
import type { Message } from './model';
import { nativeBodyRows } from './transcript-body-model';
import {
  buildDesktopPromptNavigatorModel,
  computeWheelStepDelta,
  PROMPT_NAV_MAX_VISIBLE_TICKS,
  PROMPT_NAV_PREVIEW_MAX_CHARS,
  PROMPT_NAV_REPLY_MAX_CHARS,
  PROMPT_NAV_TICK_ACTIVE_WIDTH_PX,
  PROMPT_NAV_TICK_BASE_WIDTH_PX,
  PROMPT_NAV_TICK_FOCUS_WIDTH_PX,
  resolveActivePromptTurnId,
  resolvePromptCarouselDirection,
  resolvePromptNarrowGutter,
  resolvePromptPrependAdjustment,
  resolvePromptPreviewCardTop,
  resolvePromptRelativeIndex,
  resolvePromptTickWidth,
  resolvePromptWindowStart,
} from './desktop-prompt-navigator-core';

function userMessage(
  id: string,
  textValue: string,
  extra?: { parts?: Record<string, unknown>[]; info?: Record<string, unknown> },
): Message {
  const content = extra?.parts ?? [{ id: `${id}-p1`, type: 'text', text: textValue }];
  return {
    id,
    role: 'user',
    text: textValue,
    reasoning: '',
    tools: [],
    cards: [],
    files: [],
    error: '',
    content,
    projectionInfo: { id, role: 'user', ...(extra?.info ?? {}) },
  };
}

function assistantMessage(
  id: string,
  parentID: string,
  textValue: string,
  extra?: { parts?: Record<string, unknown>[] },
): Message {
  const content = extra?.parts ?? [{ id: `${id}-p1`, type: 'text', text: textValue }];
  return {
    id,
    role: 'assistant',
    text: textValue,
    reasoning: '',
    tools: [],
    cards: [],
    files: [],
    error: '',
    content,
    projectionInfo: { id, role: 'assistant', parentID },
  };
}

describe('desktop-prompt-navigator-core', () => {
  it('projects real prompts, strips reference chips from plain preview, excludes synthetic injections, and maps assistant rows', () => {
    const longPath = 'long-path/'.repeat(25);
    const messages: Message[] = [
      userMessage('turn-1', `[/attachments/${longPath}image.png] [skill:review] 请检查 [说明](https://example.com) [普通文本]`),
      assistantMessage('reply-1', 'turn-1', '这是对应的 AI 回复。'),
      // Synthetic user injection (should be excluded from rail ticks)
      userMessage('synthetic-1', 'Continue loop', {
        parts: [{ id: 'syn-p1', type: 'text', text: 'Continue loop', synthetic: true }],
      }),
      assistantMessage('reply-1b', 'synthetic-1', '补充回复。'),
      // Chip-only prompt (plainPreview becomes empty so UI falls back to noTextContent)
      userMessage('turn-2', '[image.png] [command:/commands/review.md]'),
      assistantMessage('reply-2', 'turn-2', 'x'.repeat(PROMPT_NAV_REPLY_MAX_CHARS + 50)),
    ];

    const rows = nativeBodyRows(messages);
    const model = buildDesktopPromptNavigatorModel(messages, rows);

    expect(model.entries.map(e => e.turnId)).toEqual(['turn-1', 'turn-2']);
    expect(model.entries[0]?.plainPreview).toBe('请检查 [说明](https://example.com) [普通文本]');
    expect(model.entries[0]?.replyPreview).toBe('补充回复。');
    expect(model.entries[1]?.plainPreview).toBe('');
    expect(model.entries[1]?.replyPreview?.length).toBe(PROMPT_NAV_REPLY_MAX_CHARS);

    // Every assistant row maps back to its owning prompt turnId (supporting assistant-only viewport visibility)
    const assistantRows = rows.filter(r => r.head.role === 'assistant');
    expect(assistantRows.length).toBeGreaterThanOrEqual(2);
    for (const row of assistantRows) {
      const owner = model.rowKeyToTurnId.get(row.key);
      expect(owner === 'turn-1' || owner === 'turn-2').toBe(true);
    }
  });

  it('truncates long plain previews to 160 chars with ellipsis', () => {
    const longPrompt = 'a'.repeat(PROMPT_NAV_PREVIEW_MAX_CHARS + 40);
    const messages = [
      userMessage('u1', longPrompt),
      userMessage('u2', 'second'),
    ];
    const rows = nativeBodyRows(messages);
    const model = buildDesktopPromptNavigatorModel(messages, rows);
    expect(model.entries[0]?.plainPreview.length).toBe(PROMPT_NAV_PREVIEW_MAX_CHARS + 1);
    expect(model.entries[0]?.plainPreview.endsWith('…')).toBe(true);
  });

  it('keeps shell-mode marker messages as "$ <command>" entries', () => {
    const messages: Message[] = [
      userMessage('shell-1', 'The following tool was executed by the user', {
        parts: [
          {
            id: 'sh-u1',
            type: 'text',
            synthetic: true,
            text: 'The following tool was executed by the user',
          },
        ],
      }),
      assistantMessage('shell-reply-1', 'shell-1', '', {
        parts: [
          {
            id: 'sh-a1',
            type: 'tool',
            tool: 'bash',
            state: { status: 'completed', input: { command: 'bun run test' }, output: 'ok' },
          },
        ],
      }),
      userMessage('u2', 'Follow-up prompt'),
    ];
    const rows = nativeBodyRows(messages);
    const model = buildDesktopPromptNavigatorModel(messages, rows);

    expect(model.entries.map(e => e.turnId)).toEqual(['shell-1', 'u2']);
    expect(model.entries[0]?.plainPreview).toBe('$ bun run test');
  });

  it('computes Codex-style proximity wave tick widths', () => {
    expect(resolvePromptTickWidth(0, null, false)).toBe(PROMPT_NAV_TICK_BASE_WIDTH_PX);
    expect(resolvePromptTickWidth(0, null, true)).toBe(PROMPT_NAV_TICK_ACTIVE_WIDTH_PX);
    expect(resolvePromptTickWidth(5, 5, false)).toBe(PROMPT_NAV_TICK_FOCUS_WIDTH_PX);
    expect(resolvePromptTickWidth(5, 5, true)).toBe(PROMPT_NAV_TICK_FOCUS_WIDTH_PX);
    // Neighbor distance 1 tapers between base and focus
    expect(resolvePromptTickWidth(4, 5, false)).toBe(16);
    expect(resolvePromptTickWidth(3, 5, false)).toBe(14);
    expect(resolvePromptTickWidth(2, 5, false)).toBe(12);
    expect(resolvePromptTickWidth(1, 5, false)).toBe(PROMPT_NAV_TICK_BASE_WIDTH_PX);
  });

  it('glides window smoothly in center and contain modes and shifts cleanly on prepend', () => {
    const total = 100;
    expect(resolvePromptWindowStart(0, total, 50, 'center')).toBe(50 - Math.floor(PROMPT_NAV_MAX_VISIBLE_TICKS / 2));
    expect(resolvePromptWindowStart(0, total, 2, 'center')).toBe(0);
    expect(resolvePromptWindowStart(0, total, 99, 'center')).toBe(total - PROMPT_NAV_MAX_VISIBLE_TICKS);

    // Contain mode keeps window stationary when target already inside [10, 40)
    expect(resolvePromptWindowStart(10, total, 25, 'contain')).toBe(10);
    expect(resolvePromptWindowStart(10, total, 5, 'contain')).toBe(5);
    expect(resolvePromptWindowStart(10, total, 45, 'contain')).toBe(45 - PROMPT_NAV_MAX_VISIBLE_TICKS + 1);

    // Prepend shifts windowStart & highlightedIndex by added count
    const entries = Array.from({ length: 15 }, (_, i) => ({
      turnId: `t-${i}`,
      rowKey: `r-${i}`,
      parts: [],
      sourceParts: [],
      rawText: `p-${i}`,
      plainPreview: `p-${i}`,
    }));
    const shifted = resolvePromptPrependAdjustment('t-5', 10, entries, 2, 4);
    expect(shifted).toEqual({ shifted: true, windowStart: 7, highlightedIndex: 9 });

    // Appending at end does not shift
    const appended = resolvePromptPrependAdjustment('t-0', 10, entries, 2, 4);
    expect(appended).toEqual({ shifted: false, windowStart: 2, highlightedIndex: 4 });
  });

  it('resolves pointer index, edge carousel direction, narrow gutter, preview clamping, and wheel stepping', () => {
    expect(resolvePromptRelativeIndex(0, 10)).toBe(0);
    expect(resolvePromptRelativeIndex(25, 10)).toBe(2);
    expect(resolvePromptRelativeIndex(999, 10)).toBe(9);
    expect(resolvePromptRelativeIndex(10, 0)).toBeNull();

    expect(resolvePromptCarouselDirection(10, 360, true, true)).toBe(-1);
    expect(resolvePromptCarouselDirection(10, 360, false, true)).toBe(0);
    expect(resolvePromptCarouselDirection(350, 360, true, true)).toBe(1);
    expect(resolvePromptCarouselDirection(350, 360, true, false)).toBe(0);
    expect(resolvePromptCarouselDirection(180, 360, true, true)).toBe(0);

    // Wide viewport leaves plenty of left margin -> full 28px gutter; narrow viewport -> 12px gutter
    expect(resolvePromptNarrowGutter(1200, 800)).toBe(false);
    expect(resolvePromptNarrowGutter(840, 800)).toBe(true);
    // Inline WorkStatus reserve shifts the column left; narrow left margin shrinks the gutter
    expect(resolvePromptNarrowGutter(1200, 960, 210)).toBe(true);
    expect(resolvePromptNarrowGutter(1340, 960, 210)).toBe(false);

    // Preview card top stays clamped inside pane bounds
    expect(resolvePromptPreviewCardTop(6, 120, 40, 400, 8)).toBe(8 - 40);
    expect(resolvePromptPreviewCardTop(300, 120, 40, 400, 8)).toBe(400 - 120 - 8 - 40);

    // Wheel accumulator steps by 48px
    expect(computeWheelStepDelta(24, 'points', 0)).toEqual({ steps: 0, nextRemainder: 24 });
    expect(computeWheelStepDelta(24, 'points', 24)).toEqual({ steps: 1, nextRemainder: 0 });
    expect(computeWheelStepDelta(-2, 'lines', 0)).toEqual({ steps: -1, nextRemainder: 0 });
  });

  it('picks active turn id from visible turns or falls back to latest entry', () => {
    const entries = [
      { turnId: 't1', rowKey: 'r1', parts: [], sourceParts: [], rawText: '1', plainPreview: '1' },
      { turnId: 't2', rowKey: 'r2', parts: [], sourceParts: [], rawText: '2', plainPreview: '2' },
      { turnId: 't3', rowKey: 'r3', parts: [], sourceParts: [], rawText: '3', plainPreview: '3' },
    ];
    expect(resolveActivePromptTurnId(entries, new Set(['t1', 't2']), false)).toBe('t1');
    expect(resolveActivePromptTurnId(entries, new Set(['t1', 't2']), true)).toBe('t2');
    expect(resolveActivePromptTurnId(entries, new Set(), true)).toBe('t3');
  });

  it('preserves session-mention sourceParts for preview chips and strips @Session from plainPreview', () => {
    const instruction = buildSessionMentionInstruction([{ id: 'ses_scroll', title: 'Session 自动滚动', directory: '/repo', messages: [] }])!;
    const messages: Message[] = [
      userMessage('turn-session', `@Session 自动滚动 看看这个还是\n${instruction}`),
      assistantMessage('reply-session', 'turn-session', '好的'),
    ];
    const rows = nativeBodyRows(messages);
    const model = buildDesktopPromptNavigatorModel(messages, rows);
    const entry = model.entries[0]!;
    expect(entry.rawText).toBe('@Session 自动滚动 看看这个还是');
    expect(entry.plainPreview).toBe('看看这个还是');
    expect(nativeMessageReferenceContext(entry.sourceParts, entry.rawText).sessionMentions).toEqual([
      { sessionId: 'ses_scroll', sessionLabel: 'Session 自动滚动', directory: '/repo' },
    ]);
  });
});
