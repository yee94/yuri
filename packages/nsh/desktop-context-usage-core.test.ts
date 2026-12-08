import { describe, expect, it } from 'vitest';
import { layoutContextCells } from '../ui/src/components/layout/contextWindowMap';
import {
  buildContextFreeHatchSvg,
  buildContextGridSvg,
  buildContextLookIconSvg,
  buildContextSparklineSvg,
  buildDesktopContextMessagePagePath,
  buildDesktopContextUsageViewModel,
  computeContextGridMetrics,
  countDesktopContextRawPageItems,
  desktopContextChartColors,
  extractDesktopContextNextCursor,
  formatDesktopContextDateTime,
  formatDesktopContextMoney,
  formatDesktopContextNumber,
  formatProviderDisplayFallback,
  hitTestContextGridCell,
  mergeDesktopContextDescPages,
  normalizeDesktopContextMessages,
  resolveDesktopContextProviderModel,
} from './desktop-context-usage-core';

describe('desktop-context-usage-core', () => {
  it('merges descending pages oldest-first, deduplicates by id, and preserves user system prompt', () => {
    const page1 = {
      data: [
        {
          id: 'm3',
          type: 'assistant',
          time: { created: 3000, streamed: 4000, completed: 4000 },
          model: { providerID: 'magpie-us%2Fgroup', id: 'group/cc-claude-sonnet-5.5' },
          tokens: { input: 10_000, output: 1_500, reasoning: 500, cache: { read: 20_000, write: 2_000 } },
          cost: 0.042,
          content: [
            { type: 'text', text: 'Done updating the context usage pane.' },
          ],
        },
        {
          id: 'm2',
          type: 'user',
          time: { created: 2000 },
          text: 'Reimplement the context usage view.',
        },
      ],
      cursor: { next: 'cursor-1' },
    };

    const page2 = {
      data: [
        // Intentional overlap with page1 to verify deduplication
        {
          id: 'm2',
          type: 'user',
          time: { created: 2000 },
          text: 'Reimplement the context usage view.',
        },
        {
          id: 'm1',
          type: 'user',
          time: { created: 1000 },
          system: 'You are a helpful coding assistant.',
          text: 'Hello',
        },
      ],
      cursor: { next: null },
    };

    expect(extractDesktopContextNextCursor(page1)).toBe('cursor-1');
    expect(extractDesktopContextNextCursor(page2)).toBeNull();

    const merged = mergeDesktopContextDescPages('ses_1', [page1, page2]);
    expect(merged.map(m => m.info.id)).toEqual(['m1', 'm2', 'm3']);
    expect((merged[0]?.info as { system?: string }).system).toBe('You are a helpful coding assistant.');
  });

  it('normalizes legacy { info, parts } entries alongside v2 projection rows', () => {
    const normalized = normalizeDesktopContextMessages('ses_legacy', [
      {
        info: { id: 'u1', role: 'user', time: { created: 100 } },
        parts: [{ id: 'p1', type: 'text', text: 'Hi' }],
      },
      {
        info: {
          id: 'a1',
          role: 'assistant',
          providerID: 'anthropic',
          modelID: 'claude-sonnet-4-5',
          time: { created: 200, streamed: 1200, completed: 1200 },
          tokens: { input: 500, output: 200, cache: { read: 4500, write: 0 } },
          cost: 0.015,
        },
        parts: [{ id: 'p2', type: 'text', text: 'Hello!' }],
      },
    ]);

    expect(normalized).toHaveLength(2);
    expect(normalized[0]?.info.sessionID).toBe('ses_legacy');
    expect(normalized[1]?.info.tokens?.output).toBe(200);
  });

  it('resolves catalog provider name, model display name, and context limit including URL-encoded provider IDs', () => {
    const providers = [
      {
        id: 'magpie-us/group',
        name: 'Magpie Us Group',
        models: {
          'group/cc-claude-sonnet-5.5': {
            id: 'group/cc-claude-sonnet-5.5',
            name: 'CC Claude Sonnet 5.5',
            limit: { context: 400_000 },
          },
        },
      },
    ];

    const resolved = resolveDesktopContextProviderModel(
      providers,
      'magpie-us%2Fgroup',
      'group/cc-claude-sonnet-5.5',
    );
    expect(resolved).toEqual({
      providerID: 'magpie-us%2Fgroup',
      modelID: 'group/cc-claude-sonnet-5.5',
      providerName: 'Magpie Us Group',
      modelName: 'CC Claude Sonnet 5.5',
      contextLimit: 400_000,
    });

    // Fallback when provider is absent from catalog still decodes %2F cleanly
    expect(formatProviderDisplayFallback('magpie-us%2Fgroup')).toBe('Magpie Us Group');
    const fallback = resolveDesktopContextProviderModel(
      [],
      'magpie-us%2Fgroup',
      'group/cc-claude-sonnet-5.5',
    );
    expect(fallback.providerName).toBe('Magpie Us Group');
    expect(fallback.modelName).not.toContain('group/');
    expect(fallback.contextLimit).toBeNull();
  });

  it('computes WebView-matching window usage, cache hit rate, parts breakdown, cost, and session TPS', () => {
    const messages = normalizeDesktopContextMessages('ses_main', {
      data: [
        {
          id: 'u1',
          type: 'user',
          time: { created: 1000 },
          system: 'System prompt baseline text.',
          text: 'Inspect src/app.ts and check context usage.',
        },
        {
          id: 'a1',
          type: 'assistant',
          time: { created: 2000, streamed: 4000, completed: 4000 },
          finish: 'tool-calls',
          model: { providerID: 'magpie-us/group', id: 'group/cc-claude-sonnet-5.5' },
          tokens: { input: 8_000, output: 1_000, reasoning: 0, cache: { read: 22_000, write: 2_000 } },
          cost: 0.02,
          content: [
            {
              type: 'tool',
              id: 't1',
              name: 'read',
              state: {
                status: 'completed',
                input: { filePath: '/repo/src/app.ts' },
                output: 'export const app = () => "hello world";\n'.repeat(40),
              },
            },
          ],
        },
        {
          id: 'a2',
          type: 'assistant',
          time: { created: 5000, streamed: 7000, completed: 7000 },
          finish: 'stop',
          model: { providerID: 'magpie-us/group', id: 'group/cc-claude-sonnet-5.5' },
          tokens: { input: 10_000, output: 2_000, reasoning: 1_000, cache: { read: 40_000, write: 0 } },
          cost: 0.035,
          content: [
            { type: 'text', text: 'I read src/app.ts and summarized the structure.' },
          ],
        },
      ],
    });

    const providers = [
      {
        id: 'magpie-us/group',
        name: 'Magpie Us Group',
        models: [
          {
            id: 'group/cc-claude-sonnet-5.5',
            name: 'CC Claude Sonnet 5.5',
            limit: { context: 200_000 },
          },
        ],
      },
    ];

    const vm = buildDesktopContextUsageViewModel({
      session: { id: 'ses_main', title: 'Context Usage Parity', time: { created: 900 } },
      messages,
      providers,
      showAssistantTps: true,
      untitledLabel: 'Untitled',
    });

    expect(vm.sessionTitle).toBe('Context Usage Parity');
    expect(vm.messagesCount).toBe(3);
    expect(vm.userMessagesCount).toBe(1);
    expect(vm.assistantMessagesCount).toBe(2);
    expect(vm.createdAt).toBe(900);
    expect(vm.contextLimit).toBe(200_000);
    expect(vm.providerModel.providerName).toBe('Magpie Us Group');
    expect(vm.providerModel.modelName).toBe('CC Claude Sonnet 5.5');

    // Last prompt = 10_000 + 40_000 + 0 = 50_000; windowUsed = prompt + output = 52_000
    expect(vm.window.used).toBe(52_000);
    expect(vm.window.cache).toEqual({ read: 40_000, total: 50_000 });
    expect(vm.cacheHitRate.percent).toBeCloseTo(80, 1);
    expect(vm.window.requestTotals).toEqual([32_000, 50_000]);
    expect(vm.totalAssistantCost).toBeCloseTo(0.055, 6);
    expect(vm.sessionTpsLabel).toBeTruthy();

    // Context parts include files + system + chat and sum to windowUsed
    const partKinds = vm.window.parts.map(p => p.kind);
    expect(partKinds).toContain('files');
    expect(partKinds).toContain('chat');
    const sumPartTokens = vm.window.parts.reduce((acc, part) => acc + part.tokens, 0);
    expect(sumPartTokens).toBe(52_000);
  });

  it('falls back to session metadata when no messages have token usage yet', () => {
    const vm = buildDesktopContextUsageViewModel({
      session: {
        id: 'ses_empty',
        title: '',
        time: { created: 1700000000000 },
        model: { providerID: 'openai', id: 'gpt-5' },
      },
      messages: [],
      providers: [
        {
          id: 'openai',
          name: 'OpenAI',
          models: [{ id: 'gpt-5', name: 'GPT-5', limit: { context: 128_000 } }],
        },
      ],
      showAssistantTps: false,
      untitledLabel: 'Untitled Session',
    });

    expect(vm.sessionTitle).toBe('Untitled Session');
    expect(vm.window.used).toBe(0);
    expect(vm.window.cache).toBeNull();
    expect(vm.contextLimit).toBe(128_000);
    expect(vm.providerModel.providerName).toBe('OpenAI');
    expect(vm.providerModel.modelName).toBe('GPT-5');
    expect(vm.sessionTpsLabel).toBeNull();
  });

  it('builds valid grid metrics, cell hit-tests, and SVG data URIs', () => {
    const colors = desktopContextChartColors(true, '#4C9DF3', '#141414');
    const metrics = computeContextGridMetrics(520, false);
    expect(metrics.cols).toBe(50);
    expect(metrics.rows).toBe(8);

    const parts = [
      { kind: 'system' as const, tokens: 10_000, items: [{ id: 's1', kind: 'baseline' as const, name: '', count: 1, tokens: 10_000, pieces: [] }] },
      { kind: 'chat' as const, tokens: 20_000, items: [{ id: 'c1', kind: 'turn' as const, name: '1', count: 1, tokens: 20_000, pieces: [] }] },
    ];
    const cells = layoutContextCells(parts, 30_000, 100_000);
    expect(cells).toHaveLength(400);

    const firstHit = hitTestContextGridCell(2, 2, metrics, cells);
    expect(firstHit?.index).toBe(0);
    expect(firstHit?.cell?.kind).toBe('system');
    expect(hitTestContextGridCell(-5, 2, metrics, cells)).toBeNull();

    const gridUri = buildContextGridSvg(cells, parts, { type: 'part', kind: 'system' }, colors, metrics);
    expect(gridUri.startsWith('data:image/svg+xml,')).toBe(true);
    expect(decodeURIComponent(gridUri)).toContain('fill-opacity="0.16"');

    const sparkUri = buildContextSparklineSvg([10_000, 25_000, 42_000], 100_000, {
      line: colors.primary,
      area: colors.primaryFill,
      limitLine: colors.limitLine,
      dotStroke: colors.dotStroke,
    });
    expect(sparkUri.startsWith('data:image/svg+xml,')).toBe(true);
    expect(decodeURIComponent(sparkUri)).toContain('<polyline');

    expect(buildContextLookIconSvg('map', '#fff').startsWith('data:image/svg+xml,')).toBe(true);
    expect(buildContextLookIconSvg('grid', '#fff').startsWith('data:image/svg+xml,')).toBe(true);
    expect(buildContextFreeHatchSvg('#fff', 100, 80).startsWith('data:image/svg+xml,')).toBe(true);
  });

  it('formats numbers, currency, and timestamps cleanly', () => {
    expect(formatDesktopContextNumber(12345, 'en-US')).toBe('12,345');
    expect(formatDesktopContextMoney(0, 'en-US')).toBe('$0.00');
    expect(formatDesktopContextMoney(0.0025, 'en-US')).toBe('$0.0025');
    expect(formatDesktopContextMoney(1.25, 'en-US')).toBe('$1.25');
    expect(formatDesktopContextDateTime(null, 'en-US', '24h')).toBeNull();
    expect(formatDesktopContextDateTime(1700000000000, 'en-US', '24h')).toBeTruthy();
  });

  it('builds OpenCode v2 compliant message pagination paths without combining order=desc and cursor', () => {
    const first = buildDesktopContextMessagePagePath('ses_1', '/repo/work', { limit: 100, cursor: null });
    expect(first).toBe('/api/session/ses_1/message?directory=%2Frepo%2Fwork&limit=100&order=desc');

    const second = buildDesktopContextMessagePagePath('ses_1', '/repo/work', { limit: 100, cursor: 'opaque_tok_2' });
    expect(second).toBe('/api/session/ses_1/message?directory=%2Frepo%2Fwork&limit=100&cursor=opaque_tok_2');
    expect(second).not.toContain('order=desc');

    const msgCursor = buildDesktopContextMessagePagePath('ses_1', '', { limit: 100, cursor: 'msg_abc123' });
    expect(msgCursor).toContain('/api/session/ses_1/message?limit=100&cursor=');
    expect(msgCursor).not.toContain('order=desc');
    expect(msgCursor).not.toContain('directory=');

    expect(countDesktopContextRawPageItems({ data: [{ id: '1', type: 'idle' }, { id: '2', type: 'user' }] })).toBe(2);
    expect(countDesktopContextRawPageItems([{ id: '1' }])).toBe(1);
    expect(countDesktopContextRawPageItems({})).toBe(0);
  });

  it('does not mismatch non-slash model IDs to the first catalog model and matches stripped slash prefixes', () => {
    const providers = [
      {
        id: 'magpie-us/group',
        name: 'Magpie Us Group',
        models: [
          { id: 'first-unrelated-model', name: 'Wrong Model', limit: { context: 64_000 } },
          { id: 'cc-claude-sonnet-5.5', name: 'CC Claude Sonnet 5.5', limit: { context: 400_000 } },
        ],
      },
    ];

    const unknown = resolveDesktopContextProviderModel(providers, 'magpie-us%2Fgroup', 'non-existent-model');
    expect(unknown.contextLimit).toBeNull();
    expect(unknown.modelName).not.toBe('Wrong Model');

    const prefixed = resolveDesktopContextProviderModel(providers, 'magpie-us%2Fgroup', 'group/cc-claude-sonnet-5.5');
    expect(prefixed.providerName).toBe('Magpie Us Group');
    expect(prefixed.modelName).toBe('CC Claude Sonnet 5.5');
    expect(prefixed.contextLimit).toBe(400_000);
  });

  it('skips compaction rows and falls back to session contextUsage when message token breakdown is unavailable', () => {
    const vm = buildDesktopContextUsageViewModel({
      session: {
        id: 'ses_fallback',
        title: 'Fallback Session',
        model: { providerID: 'magpie-us%2Fgroup', id: 'group/cc-claude-sonnet-5.5' },
        contextUsage: { totalTokens: 317_600, contextLimit: 400_000, percentage: 79.4 },
      },
      messages: normalizeDesktopContextMessages('ses_fallback', {
        data: [
          {
            id: 'm_compact',
            type: 'compaction',
            status: 'completed',
            tokens: { input: 999_999, output: 100 },
          },
        ],
      }),
      providers: [],
      showAssistantTps: false,
      untitledLabel: 'Untitled',
    });

    expect(vm.contextLimit).toBe(400_000);
    expect(vm.window.used).toBe(317_600);
    expect(vm.providerModel.providerName).toBe('Magpie Us Group');
    expect(vm.providerModel.modelName).toBe('CC Claude Sonnet 5.5');
  });
});
