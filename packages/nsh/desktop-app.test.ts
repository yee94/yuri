import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { resolveNshBinSync } from './scripts/nsh-toolchain.mjs';

const nshRoot = path.dirname(fileURLToPath(import.meta.url));
const cli = resolveNshBinSync();

function runDesktopSmoke(steps: string) {
  const temp = mkdtempSync(path.join(tmpdir(), 'yuri-nsh-desktop-smoke-'));
  const hostPath = path.join(temp, 'desktop-host.js');
  writeFileSync(
    hostPath,
    `
    export const params = { desktop: true, platform: 'macos' };
    export function createHost() {
      let sent = false;
      let savedContent = 'export const answer = 42;\\n';
      let appearanceRev = 0;
      const runtimeScope = { hostID: 'desktop-fixture', lease: 'desktop-lease' };
      return {
        call(name, input) {
          if (name === 'authorization.cache.ready') return { owner: 'desktop-root', tickets: [] };
          if (name === 'authorization.cache.list') return [];
          if (name === 'authorization.cache.retry') return true;
          if (name === 'connection.list') {
            return {
              selected: 'desktop-fixture',
              runtimeScope,
              connections: [{ id: 'desktop-fixture', label: 'Local Yuri', url: 'http://127.0.0.1:3456', lastUsedAt: 1 }],
            };
          }
          if (name === 'runtime.stream' || name === 'runtime.stop') return true;
          if (name === 'appearance.reset') return { revision: ++appearanceRev };
          if (name === 'appearance.apply') {
            return {
              uiFontFamily: 'system-ui',
              monoFontFamily: 'monospace',
              assistantFontFamilies: { light: 'system-ui', dark: 'system-ui' },
              unsupportedFonts: [],
            };
          }
          if (name === 'terminal.create') return { sessionId: 'pty_1' };
          if (name === 'terminal.attach' || name === 'terminal.input' || name === 'terminal.resize' || name === 'terminal.close' || name === 'terminal.detach') return true;
          if (name !== 'runtime.request') return null;

          const p = input.path;
          let body = {};
          if (p === '/api/config/settings') {
            body = { projects: [{ id: 'proj_1', name: 'Yuri Workspace', path: '/workspace/yuri' }] };
          } else if (p === '/api/yuri/session-index') {
            body = {
              available: true,
              directories: [{
                directory: '/workspace/yuri',
                sessions: [
                  { id: 'ses_desk_1', title: 'Desktop smoke session', time: { updated: Date.now() } },
                  { id: 'ses_desk_run', title: 'Live running task', time: { updated: Date.now() - 120_000 } },
                ],
              }],
            };
          } else if (p === '/api/session-folders/order') {
            body = { revision: 0, sessionOrderByScope: {}, sessionOrderActivityByScope: {} };
          } else if (p === '/api/yuri/assistants/capability') {
            body = { supported: true, enabled: true };
          } else if (p === '/api/yuri/assistants/snapshot') {
            body = {
              enabled: true,
              revision: 1,
              assistants: [{ id: 'bot_desk_1', name: 'Desktop Bot', effectiveWorkspacePath: '/workspace/yuri', modelID: 'claude-4' }],
            };
          } else if (p === '/api/yuri/scheduled-tasks') {
            body = {
              tasks: [{ projectId: 'proj_1', task: { id: 'task_1', name: 'Daily digest', cron: '0 9 * * *', enabled: true } }],
              failedProjectIds: [],
            };
          } else if (p.startsWith('/api/yuri/scheduled-task-runs')) {
            body = { runs: [], complete: true, nextCursor: null };
          } else if (p === '/api/session/active') {
            body = { data: { ses_desk_run: { type: 'running' } } };
          } else if (p.startsWith('/api/session/ses_desk_1/message')) {
            body = {
              data: [{
                id: 'msg_1',
                type: 'assistant',
                content: [{ type: 'text', text: sent ? 'Desktop reply received' : 'Welcome to Yuri Desktop NSH' }],
              }],
              complete: true,
            };
          } else if (p.startsWith('/api/session/ses_desk_1/inbox') || p.includes('/permission') || p.includes('/form')) {
            body = { data: [] };
          } else if (p.startsWith('/api/session/ses_desk_1/prompt')) {
            sent = true;
            body = { id: input.body.id, sessionID: 'ses_desk_1', type: 'user', payload: { text: input.body.text } };
          } else if (p === '/api/session/ses_desk_1' || p.startsWith('/api/session/ses_desk_1?')) {
            body = { data: { id: 'ses_desk_1', title: 'Desktop smoke session', execution: { type: 'idle' }, model: { id: 'claude-4', providerID: 'anthropic' }, agent: 'build', contextUsage: { percentage: 24, totalTokens: 48000, contextLimit: 200000 } } };
          } else if (p.startsWith('/api/config/catalog/providers')) {
            body = { schemaVersion: 1, providers: [{ id: 'anthropic', name: 'Anthropic', models: { 'claude-4': { id: 'claude-4', name: 'Claude 4' } } }] };
          } else if (p.startsWith('/api/agent?')) {
            body = { data: [{ id: 'build', name: 'Build', mode: 'primary' }, { id: 'plan', name: 'Plan', mode: 'primary' }] };
          } else if (p.startsWith('/api/command')) {
            body = { data: [] };
          } else if (p.startsWith('/api/fs/list')) {
            body = { entries: [{ name: 'index.ts', path: '/workspace/yuri/index.ts', isDirectory: false }] };
          } else if (p.startsWith('/api/fs/read')) {
            body = { content: savedContent };
          } else if (p === '/api/fs/write') {
            savedContent = input.body.content;
            body = { ok: true };
          } else if (p.startsWith('/api/git/status')) {
            body = { isGitRepository: true, current: 'main', isClean: false, files: [{ path: 'index.ts', index: ' ', working_dir: 'M' }] };
          } else if (p.startsWith('/api/git/diff')) {
            body = { diff: '@@ -1,1 +1,1 @@\\n-export const answer = 41;\\n+export const answer = 42;\\n' };
          } else if (p.startsWith('/api/git/remotes')) {
            body = [];
          } else if (p.startsWith('/api/yuri/assistants/bot_desk_1/contact/messages')) {
            body = { messages: [], nextCursor: null, complete: true, generation: 1, revision: 1 };
          } else if (p.startsWith('/api/usage/analytics')) {
            const now = Date.UTC(2026, 11, 7, 12, 0, 0);
            const is30d = p.includes('range=30d');
            const cost = is30d ? 148.5 : 42.25;
            body = {
              summary: {
                costUsd: cost,
                totalTokens: is30d ? 24_000_000 : 6_800_000,
                inputTokens: 2_000_000,
                outputTokens: 800_000,
                reasoningTokens: 200_000,
                cacheReadTokens: 3_800_000,
                cacheWriteTokens: 0,
                cacheHitRate: 0.72,
                sessions: is30d ? 64 : 18,
                turns: is30d ? 410 : 126,
                errors: 0,
                avgTokensPerTurn: 53968,
                avgCostPerSession: 2.35,
                activeDays: 21,
                currentStreakDays: 5,
                longestStreakDays: 12,
              },
              previousPeriod: {
                costUsd: 35,
                totalTokens: 5_200_000,
                sessions: 14,
                turns: 98,
                costDeltaPct: 20.7,
                tokensDeltaPct: 30.8,
                sessionsDeltaPct: 28.6,
                turnsDeltaPct: 28.6,
              },
              buckets: [
                {
                  ts: now - 86400_000,
                  label: '12/6',
                  totalCostUsd: cost * 0.45,
                  totalTokens: 3_000_000,
                  inputTokens: 900_000,
                  outputTokens: 350_000,
                  reasoningTokens: 90_000,
                  cacheReadTokens: 1_660_000,
                  cacheWriteTokens: 0,
                  sessions: 8,
                  turns: 54,
                  breakdown: {
                    anthropic: { costUsd: cost * 0.3, tokens: 2_000_000, sessions: 5, turns: 36 },
                    openai: { costUsd: cost * 0.15, tokens: 1_000_000, sessions: 3, turns: 18 },
                  },
                },
                {
                  ts: now,
                  label: '12/7',
                  totalCostUsd: cost * 0.55,
                  totalTokens: 3_800_000,
                  inputTokens: 1_100_000,
                  outputTokens: 450_000,
                  reasoningTokens: 110_000,
                  cacheReadTokens: 2_140_000,
                  cacheWriteTokens: 0,
                  sessions: 10,
                  turns: 72,
                  breakdown: {
                    anthropic: { costUsd: cost * 0.35, tokens: 2_400_000, sessions: 6, turns: 48 },
                    openai: { costUsd: cost * 0.2, tokens: 1_400_000, sessions: 4, turns: 24 },
                  },
                },
              ],
              series: [
                { key: 'anthropic', label: 'Anthropic' },
                { key: 'openai', label: 'OpenAI' },
              ],
              providers: [
                { id: 'anthropic', label: 'Anthropic', costUsd: cost * 0.65, totalTokens: 4_400_000, sessions: 11, turns: 84, share: 0.65 },
                { id: 'openai', label: 'OpenAI', costUsd: cost * 0.35, totalTokens: 2_400_000, sessions: 7, turns: 42, share: 0.35 },
              ],
              models: [
                { id: 'claude-4-sonnet', label: 'Claude 4 Sonnet', providerId: 'anthropic', providerLabel: 'Anthropic', costUsd: cost * 0.65, totalTokens: 4_400_000, sessions: 11, turns: 84, share: 0.65 },
              ],
              projects: [
                { dir: '/workspace/yuri', label: 'Yuri Workspace', costUsd: cost, totalTokens: 6_800_000, sessions: 18, turns: 126, share: 1 },
              ],
              heatmap: Array.from({ length: 14 }, (_, i) => ({
                date: \`2026-11-\${String(i + 10).padStart(2, '0')}\`,
                costUsd: i * 1.5,
                totalTokens: i * 250_000,
                sessions: i % 4,
                turns: i * 3,
                level: (i % 5),
              })),
              availableFilters: {
                providers: [{ id: 'anthropic', label: 'Anthropic' }, { id: 'openai', label: 'OpenAI' }],
                models: [{ id: 'claude-4-sonnet', label: 'Claude 4 Sonnet' }],
                projects: [{ dir: '/workspace/yuri', label: 'Yuri Workspace' }],
              },
              meta: {
                range: is30d ? '30d' : '7d',
                groupBy: 'provider',
                bucketGranularity: 'day',
                startTs: now - 6 * 86400_000,
                endTs: now,
                sourcesCount: 1,
                lastSyncedAt: now,
                backfilling: false,
                backfillEarliestTs: now - 30 * 86400_000,
                emptyReason: null,
                generatedAt: now,
              },
            };
          } else if (p === '/api/quota/claude') {
            body = {
              providerId: 'claude',
              providerName: 'Claude',
              ok: true,
              configured: true,
              fetchedAt: Date.now(),
              usage: {
                windows: {
                  '5h': { usedPercent: 86, remainingPercent: 14, windowSeconds: 18000, resetAfterSeconds: 4200, resetAt: Date.now() + 4200_000, resetAtFormatted: '19:30', resetAfterFormatted: '1h 10m' },
                },
                models: {
                  'claude-opus-4': {
                    windows: {
                      weekly: { usedPercent: 40, remainingPercent: 60, windowSeconds: 604800, resetAfterSeconds: 86400, resetAt: Date.now() + 86400_000, resetAtFormatted: 'Mon', resetAfterFormatted: '1d' },
                    },
                  },
                },
              },
            };
          } else if (p === '/api/quota/codex') {
            body = {
              providerId: 'codex',
              providerName: 'Codex',
              ok: true,
              configured: true,
              fetchedAt: Date.now(),
              usage: {
                windows: {
                  weekly: { usedPercent: 22, remainingPercent: 78, windowSeconds: 604800, resetAfterSeconds: 259200, resetAt: Date.now() + 259200_000, resetAtFormatted: 'Thu', resetAfterFormatted: '3d' },
                },
              },
            };
          } else if (p.startsWith('/api/quota/magpie')) {
            body = { results: [], sources: [] };
          } else if (p.startsWith('/api/quota/')) {
            const id = decodeURIComponent(p.slice('/api/quota/'.length).split('?')[0]);
            body = { providerId: id, providerName: id, ok: true, configured: false, fetchedAt: Date.now(), usage: null };
          } else if (p.startsWith('/api/yuri/usage')) {
            body = { ok: true, providers: [] };
          }
          return { status: 200, body };
        },
      };
    }
    `,
  );

  try {
    const result = spawnSync(
      cli,
      ['test', 'desktop-test-app.tsx', '--web-host', hostPath],
      { cwd: nshRoot, input: steps, encoding: 'utf8', timeout: 60_000 },
    );
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

describe('Yuri NSH Desktop PC client', () => {
  test('renders Electron-aligned 3-column layout, opens session, workbench, terminal, views, settings, and command palette', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("Yuri Workspace");
      await app.waitFor("Desktop smoke session");

      // Open session from left sidebar and verify transcript
      await app.press("Desktop smoke session");
      await app.waitFor("Welcome to Yuri Desktop NSH");

      // Toggle Right Workbench Panel -> Files tree -> open index.ts in native Editor
      await app.press("id:desktop-header-right-panel-button");
      await app.waitFor("index.ts");
      await app.press("index.ts");
      await app.waitFor("id:desktop-file-editor-pane");

      // Open Git sidebar from composer changes button, then open Diff tab for modified file
      await app.press("id:desktop-composer-changes");
      await app.waitFor("id:desktop-git-sidebar");
      await app.press("Diff");
      await app.waitFor("id:desktop-diff-pane");

      // Verify Model picker popover opens and closes cleanly on Escape (matching Electron Popover)
      await app.press("id:desktop-composer-model-button");
      await app.waitFor("id:desktop-model-picker-modal");
      await app.keyboard.press("escape");

      // Toggle Bottom Terminal Dock via Command Palette (matching Electron: no standalone header button)
      await app.press("id:desktop-global-search-button");
      await app.waitFor("id:desktop-command-palette");
      await app.press("id:desktop-palette-item-cmd:toggle-terminal");
      await app.waitFor("id:desktop-terminal-dock");
      await app.press("id:desktop-terminal-close");

      // Switch Sidebar Tasks <-> Projects view and verify running elapsed timer + git branch footer
      await app.press("id:desktop-sidebar-view-tasks");
      await app.waitFor("Live running task");
      await app.waitFor("main · yuri");
      await app.waitFor("id:desktop-task-running-elapsed");
      await app.press("id:desktop-sidebar-view-projects");

      // Switch to Exclusive Primary Views (Assistants, Schedules, Usage)
      await app.press("id:desktop-nav-assistants");
      await app.waitFor("Desktop Bot");
      await app.press("id:desktop-nav-schedules");
      await app.waitFor("Daily digest");
      await app.press("id:desktop-footer-usage");
      await app.waitFor("id:desktop-usage-view");
      await app.waitFor("id:desktop-usage-hero-spend");
      await app.waitFor("$42.25");
      await app.waitFor("Claude 4 Sonnet");

      // Switch range (30d) and currency (CNY) on Overview tab
      await app.press("id:desktop-usage-range-30d");
      await app.waitFor("$148.5");
      await app.press("id:desktop-usage-currency-cny");
      await app.waitFor("¥1,077");

      // Switch to Subscription Limits tab, verify urgency-sorted quota cards, mode toggle, and model expansion
      await app.press("id:desktop-usage-tab-limits");
      await app.waitFor("id:desktop-usage-limits-panel");
      await app.waitFor("id:desktop-usage-limit-card-claude");
      await app.waitFor("id:desktop-usage-limit-card-codex");
      await app.press("id:desktop-usage-limits-mode-usage");
      await app.press("id:desktop-usage-limit-expand-claude");
      await app.waitFor("claude-opus-4");
      await app.press("id:desktop-usage-limits-filter-low");
      await app.waitFor("id:desktop-usage-limit-card-claude");

      // Open Settings Modal Window
      await app.press("id:desktop-footer-settings");
      await app.waitFor("id:desktop-settings-window");
      await app.press("id:desktop-settings-close");

      // Open Shortcuts Help Dialog
      await app.press("id:desktop-footer-shortcuts");
      await app.waitFor("id:desktop-shortcuts-dialog");
      await app.press("id:desktop-shortcuts-close");

      // Open Command Palette
      await app.press("id:desktop-global-search-button");
      await app.waitFor("id:desktop-command-palette");
    `);
  }, 60_000);
});
