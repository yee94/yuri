import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { resolveNshBinSync } from './scripts/nsh-toolchain.mjs';

const nshRoot = path.dirname(fileURLToPath(import.meta.url));
const cli = resolveNshBinSync();

function runDesktopSmoke(steps: string, options?: { platform?: 'macos' | 'windows'; draftDir?: string }) {
  const temp = mkdtempSync(path.join(tmpdir(), 'yuri-nsh-desktop-smoke-'));
  const hostPath = path.join(temp, 'desktop-host.js');
  const hostPlatform = options?.platform ?? 'macos';
  const draftDir = options?.draftDir ?? null;
  const macTestDir = options?.platform ? mkdtempSync(path.join(nshRoot, '.nsh', 'test', 'desktop-smoke-')) : null;
  writeFileSync(
    hostPath,
    `
    import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
    import { createHash } from 'node:crypto';
    import { join } from 'node:path';
    const draftDir = ${JSON.stringify(draftDir)};
    const draftFilePath = key => join(draftDir, createHash('sha256').update(String(key)).digest('hex') + '.json');
    export const params = { desktop: true, platform: ${JSON.stringify(hostPlatform)}, ...(draftDir ? { draftStorage: true } : {}) };
    export function createHost() {
      let sent = false;
      const sentSessionUsers = [];
      const sentContactMessages = [];
      let savedContent = 'export const answer = 42;\\n';
      let appearanceRev = 0;
      let sessionModel = { id: 'claude-4', providerID: 'anthropic' };
      const runtimeScope = { hostID: 'desktop-fixture', lease: 'desktop-lease' };
      return {
        call(name, input) {
          if (draftDir && name === 'draftStorage.read') {
            const fp = draftFilePath(input?.key ?? '');
            return existsSync(fp) ? readFileSync(fp, 'utf8') : null;
          }
          if (draftDir && name === 'draftStorage.write') {
            mkdirSync(draftDir, { recursive: true });
            writeFileSync(draftFilePath(input?.key ?? ''), String(input?.value ?? ''), 'utf8');
            return true;
          }
          if (name === 'authorization.cache.ready') return { owner: 'desktop-root', tickets: [] };
          if (name === 'authorization.cache.list') return [];
          if (name === 'authorization.cache.retry') return true;
          if (name === 'connection.list') {
            return {
              selected: 'desktop-fixture',
              runtimeScope,
              connections: [{ id: 'desktop-fixture', transportID: 'desktop-fixture-transport', label: 'Local Yuri', url: 'http://127.0.0.1:3456', lastUsedAt: 1 }],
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
                  { id: 'ses_desk_settled', title: 'Settled archive task', time: { updated: Date.now() - 3_600_000, settled: Date.now() - 1_800_000 } },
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
              data: [
                ...sentSessionUsers,
                { id: 'turn_idle_1', type: 'idle', outcome: 'succeeded' },
                {
                  id: 'msg_1',
                  type: 'assistant',
                  parentID: 'msg_user_1',
                  finish: 'stop',
                  snapshot: { start: 'snap_a', end: 'snap_b', files: ['snapshot-only.ts'] },
                  content: [{ type: 'text', text: sent ? 'Desktop reply received' : 'Welcome to Yuri Desktop NSH' }],
                },
                {
                  id: 'msg_user_1',
                  type: 'user',
                  text: 'Update snapshot file',
                },
              ],
              complete: true,
            };
          } else if (p.startsWith('/api/session/ses_desk_1/diff')) {
            body = {
              data: [
                {
                  file: 'snapshot-only.ts',
                  status: 'modified',
                  additions: 1,
                  deletions: 1,
                  patch: '@@ -1,1 +1,1 @@\\n-export const turnSnap = 1;\\n+export const turnSnap = 2;\\n',
                },
              ],
            };
          } else if (p.startsWith('/api/yuri/sessions/ses_desk_1/changes')) {
            body = {
              files: [
                {
                  file: 'snapshot-only.ts',
                  status: 'modified',
                  additions: 1,
                  deletions: 1,
                },
              ],
              diff: {
                file: 'snapshot-only.ts',
                status: 'modified',
                patch: '@@ -1,1 +1,1 @@\\n-export const turnSnap = 1;\\n+export const turnSnap = 2;\\n',
              },
            };
          } else if (p.startsWith('/api/session/ses_desk_1/inbox') || p.includes('/permission') || p.includes('/form')) {
            body = { data: [] };
          } else if (p.startsWith('/api/session/ses_desk_1/prompt')) {
            sent = true;
            sentSessionUsers.unshift({ id: input.body.id, type: 'user', text: input.body.text });
            body = { id: input.body.id, sessionID: 'ses_desk_1', type: 'user', payload: { text: input.body.text } };
          } else if (p.startsWith('/api/session/ses_desk_1/model')) {
            if (input.body?.model) {
              sessionModel = {
                id: input.body.model.id,
                providerID: input.body.model.providerID,
                ...(input.body.model.variant ? { variant: input.body.model.variant } : {}),
              };
            }
            body = { ok: true, model: sessionModel };
          } else if (p === '/api/session/ses_desk_1' || p.startsWith('/api/session/ses_desk_1?')) {
            body = { data: { id: 'ses_desk_1', title: 'Desktop smoke session', execution: { type: 'idle' }, model: sessionModel, agent: 'build', contextUsage: { percentage: 24, totalTokens: 48000, contextLimit: 200000 } } };
          } else if (p.startsWith('/api/config/catalog/providers')) {
            body = {
              schemaVersion: 1,
              providers: [
                { id: 'anthropic', name: 'Anthropic', models: { 'claude-4': { id: 'claude-4', name: 'Claude 4' } } },
                { id: 'openai', name: 'OpenAI', models: { 'gpt-5': { id: 'gpt-5', name: 'GPT 5' } } },
              ],
            };
          } else if (p.startsWith('/api/config/models/preferences') || p.startsWith('/api/yuri/model-preferences')) {
            body = { favorites: [], recents: [] };
          } else if (p.startsWith('/api/agent?')) {
            body = { data: [{ id: 'build', name: 'Build', mode: 'primary' }, { id: 'plan', name: 'Plan', mode: 'primary' }] };
          } else if (p.startsWith('/api/command')) {
            body = { data: [] };
          } else if (p.startsWith('/api/session?')) {
            body = {
              data: p.includes('search=vps')
                ? [{ id: 'ses_desk_1', title: 'Desktop smoke session', location: { directory: '/workspace/yuri' }, time: { updated: Date.now() } }]
                : [],
            };
          } else if (p.startsWith('/api/yuri/content-search')) {
            body = {
              hits: p.includes('q=vps')
                ? [{
                    sessionID: 'ses_desk_1',
                    messageID: 'msg_1',
                    role: 'assistant',
                    createdAt: Date.now() - 5000,
                    title: 'Desktop smoke session',
                    directory: '/workspace/yuri',
                    snippet: 'Switched tunnel to vps-us node successfully',
                  }]
                : [],
              index: { phase: 'ready', initializationRequired: false, sessions: 1, messages: 2 },
            };
          } else if (p.startsWith('/api/fs/find')) {
            body = {
              root: '/workspace/yuri',
              count: p.includes('query=vps') ? 1 : 0,
              files: p.includes('query=vps')
                ? [{ path: '/workspace/yuri/vps-config.ts', relativePath: 'vps-config.ts', type: 'file' }]
                : [],
              data: p.includes('query=vps')
                ? [{ path: 'vps-config.ts', type: 'file' }]
                : [],
            };
          } else if (p.startsWith('/api/fs/list')) {
            body = { entries: [{ name: 'index.ts', path: '/workspace/yuri/index.ts', isDirectory: false }] };
          } else if (p.startsWith('/api/fs/read')) {
            body = { content: savedContent };
          } else if (p === '/api/fs/write') {
            savedContent = input.body.content;
            body = { ok: true };
          } else if (p.startsWith('/api/git/status')) {
            body = { isGitRepository: true, current: 'main', isClean: false, files: [{ path: 'index.ts', index: ' ', working_dir: 'M' }] };
          } else if (p.startsWith('/api/git/file-diff')) {
            body = { original: 'export const answer = 41;\\n', modified: 'export const answer = 42;\\n', isBinary: false };
          } else if (p.startsWith('/api/git/diff')) {
            body = { diff: '@@ -1,1 +1,1 @@\\n-export const answer = 41;\\n+export const answer = 42;\\n' };
          } else if (p.startsWith('/api/git/remotes')) {
            body = [];
          } else if (p.startsWith('/api/yuri/assistants/bot_desk_1/contact/messages')) {
            body = { messages: sentContactMessages, nextCursor: null, complete: true, generation: 1, revision: 1 + sentContactMessages.length };
          } else if (p === '/api/yuri/assistants/bot_desk_1/messages') {
            sentContactMessages.push({
              messageID: input.body.messageID,
              role: 'user',
              createdAt: Date.now(),
              parts: input.body.parts ?? [],
            });
            body = { admitted: true, messageID: input.body.messageID };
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
    const result = macTestDir
      ? (() => {
          const testFile = path.join(macTestDir, 'smoke.test.ts');
          const entryPath = path.join(nshRoot, 'desktop-test-app.tsx');
          writeFileSync(
            testFile,
            `import { expect, open, test } from "nsh/test";
test("steps", async () => {
  const app = await open(${JSON.stringify(entryPath)}, { platform: ${JSON.stringify(options?.platform)}, width: 1280, height: 800, network: "live" });
  ${steps}
});
`,
          );
          return spawnSync(
            cli,
            ['test', testFile, '--web-host', hostPath],
            { cwd: nshRoot, encoding: 'utf8', timeout: 60_000 },
          );
        })()
      : spawnSync(
          cli,
          ['test', 'desktop-test-app.tsx', '--web-host', hostPath],
          { cwd: nshRoot, input: steps, encoding: 'utf8', timeout: 60_000 },
        );
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally {
    rmSync(temp, { recursive: true, force: true });
    if (macTestDir) rmSync(macTestDir, { recursive: true, force: true });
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

      // Open Git sidebar from the right workbench rail (composer no longer shows a git-branch button), then click changed file to open single-file Diff tab
      expect(app.shows("id:desktop-composer-changes")).toBe(false);
      await app.press("id:desktop-right-rail-git");
      await app.waitFor("id:desktop-git-sidebar");
      await app.press("id:changes-working-index.ts");
      await app.waitFor("id:desktop-diff-pane");
      await app.waitFor("id:desktop-diff-layout-toggle");
      await app.waitFor("id:desktop-diff-wrap-toggle");

      // Open historical turn snapshot changes from the transcript card and verify scope selector + snapshot file + snapshot diff text
      await app.waitFor("id:turn-changes-open");
      await app.press("id:turn-changes-open");
      await app.waitFor("id:desktop-diff-scope-selector");
      await app.waitFor("id:desktop-diff-file-header-snapshot-only.ts");
      await app.waitFor("export const turnSnap = 2;");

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

      // Switch Sidebar Tasks <-> Projects view and verify running elapsed timer + git branch footer + settled shelf
      await app.press("id:desktop-sidebar-view-tasks");
      await app.waitFor("Live running task");
      await app.waitFor("main");
      await app.waitFor("id:desktop-task-running-elapsed");
      await app.waitFor("id:desktop-sidebar-settled-shelf");
      await app.press("id:desktop-sidebar-settled-toggle");
      await app.waitFor("id:desktop-sidebar-settled-list");
      await app.waitFor("id:desktop-settled-row-ses_desk_settled");
      await app.waitFor("Settled archive task");
      await app.press("id:desktop-sidebar-settled-toggle");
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

      // Open Command Palette and verify global content search + file search + message navigation
      await app.press("id:desktop-global-search-button");
      await app.waitFor("id:desktop-command-palette");
      await app.type("id:desktop-command-palette-input", "vps");
      await app.waitFor("id:desktop-palette-item-msg:ses_desk_1:msg_1");
      await app.waitFor("Assistant: Switched tunnel to vps-us node successfully");
      await app.press("id:desktop-palette-tab-files");
      await app.waitFor("id:desktop-palette-item-file:/workspace/yuri:vps-config.ts");
      await app.press("id:desktop-palette-tab-sessions");
      await app.press("id:desktop-palette-item-msg:ses_desk_1:msg_1");
      await app.waitFor("id:desktop-command-palette", { state: "gone" });
      await app.waitFor("id:desktop-chat-transcript");
    `);
  }, 60_000);

  test('collapses and reopens sidebar and bottom terminal smoothly without layout conflict', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("id:desktop-sidebar");
      await app.waitFor("Desktop smoke session");
      await app.press("Desktop smoke session");
      await app.waitFor("Welcome to Yuri Desktop NSH");

      // Open Bottom Terminal Dock
      await app.press("id:desktop-global-search-button");
      await app.waitFor("id:desktop-command-palette");
      await app.press("id:desktop-palette-item-cmd:toggle-terminal");
      await app.waitFor("id:desktop-terminal-dock");
      await app.wait(260);

      const openHeader = app.layout("id:desktop-header");
      if (!openHeader || !(openHeader.x > 0 && openHeader.width < 1280)) {
        throw new Error("Expected header to sit beside open sidebar: " + JSON.stringify(openHeader));
      }
      const openTerm = app.layout("id:desktop-terminal-dock");
      if (!openTerm || !(openTerm.height >= 180)) {
        throw new Error("Expected bottom terminal dock to be visible: " + JSON.stringify(openTerm));
      }

      // Close sidebar and terminal back-to-back without waiting between them
      await app.press("id:desktop-sidebar-toggle-button");
      await app.press("id:desktop-terminal-close");
      await app.wait(320);

      const expandedHeader = app.layout("id:desktop-header");
      if (!expandedHeader || expandedHeader.x !== 0 || expandedHeader.width !== 1280) {
        throw new Error("Expected header to expand across full width after sidebar close: " + JSON.stringify(expandedHeader));
      }
      const closedSidebar = app.layout("id:desktop-sidebar");
      if (closedSidebar && !closedSidebar.hidden && closedSidebar.width > 0) {
        throw new Error("Expected sidebar to settle hidden after close: " + JSON.stringify(closedSidebar));
      }
      const closedTerm = app.layout("id:desktop-terminal-dock");
      if (closedTerm && !closedTerm.hidden && closedTerm.height > 0) {
        throw new Error("Expected terminal dock to settle hidden after close: " + JSON.stringify(closedTerm));
      }
      const chatRoot = app.layout("id:desktop-chat-transcript");
      if (!chatRoot || !(chatRoot.height > 550)) {
        throw new Error("Expected transcript to reclaim bottom terminal height: " + JSON.stringify(chatRoot));
      }

      // Re-open sidebar and terminal cleanly
      await app.press("id:desktop-sidebar-toggle-button");
      await app.waitFor("id:desktop-sidebar");
      await app.press("id:desktop-global-search-button");
      await app.waitFor("id:desktop-command-palette");
      await app.press("id:desktop-palette-item-cmd:toggle-terminal");
      await app.waitFor("id:desktop-terminal-dock");
      await app.wait(280);

      const restoredHeader = app.layout("id:desktop-header");
      if (!restoredHeader || !(restoredHeader.x > 0 && restoredHeader.width < 1280)) {
        throw new Error("Expected header to shift right when sidebar reopens: " + JSON.stringify(restoredHeader));
      }
      const restoredTerm = app.layout("id:desktop-terminal-dock");
      if (!restoredTerm || !(restoredTerm.height >= 180)) {
        throw new Error("Expected bottom terminal dock to restore full height: " + JSON.stringify(restoredTerm));
      }
    `);
  }, 60_000);

  test('supports full keyboard model switching flow via leader chord (auto-focus search and return focus to composer)', () => {
    runDesktopSmoke(`
      await app.waitFor("id:desktop-sidebar");
      await app.waitFor("Desktop smoke session");
      await app.press("Desktop smoke session");
      await app.waitFor("Welcome to Yuri Desktop NSH");

      // Focus composer first via shortcut, then trigger Ctrl+X M chord
      await app.keyboard.press("mod+i");
      await app.keyboard.press("ctrl+x");
      await app.keyboard.press("m");
      await app.waitFor("id:desktop-model-picker-modal");
      await app.waitFor("id:model-search");
      await app.waitFor("GPT 5");

      // Typing immediately goes to model search without clicking it
      await app.keyboard.press("g");
      await app.keyboard.press("p");
      await app.keyboard.press("t");
      await app.waitUntil(() => app.value("id:model-search") === "gpt");
      expect(app.value("id:desktop-composer-input")).toBe("");

      // Press Enter to pick highlighted GPT 5 and close the picker
      await app.keyboard.press("enter");
      await app.waitFor("id:desktop-model-picker-modal", { state: "gone" });
      await app.waitFor("GPT 5");

      // Wait past popover exit transition and verify focus returned to composer input
      await app.wait(220);
      await app.keyboard.press("h");
      await app.keyboard.press("i");
      await app.waitUntil(() => app.value("id:desktop-composer-input") === "hi");

      // Re-open with Ctrl+X M, dismiss with Escape, and verify focus returns to composer
      await app.keyboard.press("ctrl+x");
      await app.keyboard.press("m");
      await app.waitFor("id:desktop-model-picker-modal");
      await app.waitFor("id:model-search");
      await app.keyboard.press("escape");
      await app.waitFor("id:desktop-model-picker-modal", { state: "gone" });
      await app.wait(220);
      await app.keyboard.press("shift+1");
      await app.waitUntil(() => app.value("id:desktop-composer-input") === "hi!");

      // Verify Mod+Shift+M opens & toggles closed and returns focus to composer
      await app.keyboard.press("mod+shift+m");
      await app.waitFor("id:desktop-model-picker-modal");
      await app.waitFor("id:model-search");
      await app.keyboard.press("mod+shift+m");
      await app.waitFor("id:desktop-model-picker-modal", { state: "gone" });
      await app.wait(220);
      await app.keyboard.press("k");
      await app.waitUntil(() => app.value("id:desktop-composer-input") === "hi!k");

      // Verify the same keyboard flow on the New Session draft composer
      await app.keyboard.press("mod+n");
      await app.waitFor("id:desktop-new-session-input");
      await app.keyboard.press("ctrl+x");
      await app.keyboard.press("m");
      await app.waitFor("id:desktop-new-session-model-picker-modal");
      await app.waitFor("id:new-session-selection-search");
      await app.waitFor("GPT 5");

      await app.keyboard.press("g");
      await app.keyboard.press("p");
      await app.keyboard.press("t");
      await app.waitUntil(() => app.value("id:new-session-selection-search") === "gpt");
      expect(app.value("id:desktop-new-session-input")).toBe("");

      await app.keyboard.press("enter");
      await app.waitFor("id:desktop-new-session-model-picker-modal", { state: "gone" });
      await app.wait(220);
      await app.keyboard.press("o");
      await app.keyboard.press("k");
      await app.waitUntil(() => app.value("id:desktop-new-session-input") === "ok");
    `, { platform: 'macos' });
  }, 60_000);

  test('renders Electron-aligned SVG Yuri brand in sidebar topbar, opens Appearance on click, and updates live from settings', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("id:desktop-sidebar");
      await app.waitFor("id:desktop-sidebar-brand-button");
      await app.waitFor("id:desktop-sidebar-brand-mark");
      await app.waitFor("id:desktop-sidebar-brand-wordmark");
      expect(app.texts()).not.toContain("Yuri");

      // Clicking the brand opens Settings -> Appearance focused on sidebar-brand
      await app.press("id:desktop-sidebar-brand-button");
      await app.waitFor("id:desktop-settings-window");
      await app.waitFor("id:settings-target-appearance.sidebar-brand");
      await app.waitFor("id:settings-basics-sidebarBrandName");

      // Custom name without Yuri hides both portrait mark and SVG wordmark
      await app.clear("id:settings-basics-sidebarBrandName");
      await app.type("id:settings-basics-sidebarBrandName", "My Studio");
      await app.press("id:settings-preferences-save");
      await app.waitFor("My");
      await app.waitFor("Studio");
      await app.waitFor("id:desktop-sidebar-brand-mark", { state: "gone" });
      await app.waitFor("id:desktop-sidebar-brand-wordmark", { state: "gone" });

      // Mixed name containing standalone Yuri restores portrait + SVG wordmark beside custom word
      await app.clear("id:settings-basics-sidebarBrandName");
      await app.type("id:settings-basics-sidebarBrandName", "Yee Yuri");
      await app.press("id:settings-preferences-save");
      await app.waitFor("Yee");
      await app.waitFor("id:desktop-sidebar-brand-mark");
      await app.waitFor("id:desktop-sidebar-brand-wordmark");

      // Whitespace-only brand hides the sidebar brand slot completely (no fallback to Yuri)
      await app.clear("id:settings-basics-sidebarBrandName");
      await app.type("id:settings-basics-sidebarBrandName", "   ");
      await app.press("id:settings-preferences-save");
      await app.waitFor("id:desktop-sidebar-brand-button", { state: "gone" });
      await app.press("id:desktop-settings-close");
    `, { platform: 'macos' });
  }, 60_000);

  test('renders Windows titlebar controls, app menu button, Ctrl shortcuts, and mask-free views on Windows', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("Yuri Workspace");
      await app.waitFor("id:desktop-app-menu-button");
      await app.waitFor("id:desktop-windows-window-controls");

      // Open session and verify Ctrl+P command palette (Windows Mod = Ctrl)
      await app.press("Desktop smoke session");
      await app.waitFor("Welcome to Yuri Desktop NSH");
      await app.waitFor("id:desktop-windows-window-controls");
      await app.keyboard.press("ctrl+p");
      await app.waitFor("id:desktop-command-palette");
      await app.keyboard.press("escape");
      await app.waitFor("id:desktop-command-palette", { state: "gone" });

      // Right workbench renders Windows controls when expanded
      await app.press("id:desktop-header-right-panel-button");
      await app.waitFor("index.ts");
      await app.waitFor("id:desktop-windows-window-controls");
      await app.press("id:desktop-header-right-panel-button");

      // Exclusive views (Assistants, Schedules, Usage) render cleanly with Windows controls & gradient fallbacks
      await app.press("id:desktop-nav-assistants");
      await app.waitFor("Desktop Bot");
      await app.waitFor("id:desktop-windows-window-controls");
      await app.press("id:desktop-nav-schedules");
      await app.waitFor("Daily digest");
      await app.waitFor("id:desktop-windows-window-controls");
      await app.press("id:desktop-footer-usage");
      await app.waitFor("id:desktop-usage-view");
      await app.waitFor("id:desktop-windows-window-controls");
    `, { platform: 'windows' });
  }, 60_000);

  test('runs native send-flight animation on outgoing messages in both session and assistant chats', () => {
    runDesktopSmoke(`
      await app.setViewport(1280, 800);
      await app.waitFor("Desktop smoke session");
      await app.press("Desktop smoke session");
      await app.waitFor("Welcome to Yuri Desktop NSH");

      // Session send: type and press send, verify native send-flight pose activates and bubble settles.
      await app.type("id:desktop-composer-input", "hello desktop flight");
      await app.waitUntil(() => app.value("id:desktop-composer-input") === "hello desktop flight");
      await app.press("id:desktop-composer-send");
      await app.waitFor("id:session-send-flight");
      await app.waitFor("id:session-send-flight", { state: "gone" });
      await app.waitFor("hello desktop flight");
      expect(app.value("id:desktop-composer-input")).toBe("");

      // Assistant send: open Assistants view (Desktop Bot is auto-selected), send first message from empty state and second from populated list.
      await app.press("id:desktop-nav-assistants");
      await app.waitFor("id:desktop-assistant-empty-card");
      await app.waitFor("id:desktop-composer-input");
      await app.type("id:desktop-composer-input", "hello bot flight");
      await app.waitUntil(() => app.value("id:desktop-composer-input") === "hello bot flight");
      await app.press("id:desktop-composer-send");
      await app.waitFor("id:assistant-send-flight");
      await app.waitFor("id:assistant-send-flight", { state: "gone" });
      await app.waitFor("hello bot flight");
      expect(app.value("id:desktop-composer-input")).toBe("");

      await app.type("id:desktop-composer-input", "second bot flight");
      await app.waitUntil(() => app.value("id:desktop-composer-input") === "second bot flight");
      await app.press("id:desktop-composer-send");
      await app.waitFor("id:assistant-send-flight");
      await app.waitFor("id:assistant-send-flight", { state: "gone" });
      await app.waitFor("second bot flight");
      expect(app.value("id:desktop-composer-input")).toBe("");
    `);
  }, 60_000);

  test('persists session and new-session composer drafts across conversation switches and app restarts', () => {
    const sharedDraftDir = mkdtempSync(path.join(tmpdir(), 'yuri-nsh-desktop-draft-restart-'));
    try {
      // Process 1: type in New Session, Session A, and Session B; verify switching preserves each draft.
      runDesktopSmoke(`
        await app.setViewport(1280, 800);
        await app.waitFor("Yuri Workspace");
        await app.waitFor("id:desktop-new-session-input");

        await app.type("id:desktop-new-session-input", "new session draft body");
        await app.waitUntil(() => app.value("id:desktop-new-session-input") === "new session draft body");

        await app.press("Desktop smoke session");
        await app.waitFor("Welcome to Yuri Desktop NSH");
        await app.type("id:desktop-composer-input", "session A unfinished draft");
        await app.waitUntil(() => app.value("id:desktop-composer-input") === "session A unfinished draft");

        await app.press("Live running task");
        await app.waitFor("id:desktop-composer-input");
        await app.waitUntil(() => app.value("id:desktop-composer-input") === "");
        await app.type("id:desktop-composer-input", "session B draft note");
        await app.waitUntil(() => app.value("id:desktop-composer-input") === "session B draft note");

        // Switch back to Session A -> restores Session A draft
        await app.press("Desktop smoke session");
        await app.waitFor("Welcome to Yuri Desktop NSH");
        await app.waitUntil(() => app.value("id:desktop-composer-input") === "session A unfinished draft");

        // Switch back to New Session -> restores New Session draft
        await app.keyboard.press("mod+n");
        await app.waitFor("id:desktop-new-session-input");
        await app.waitUntil(() => app.value("id:desktop-new-session-input") === "new session draft body");

        // Wait past debounce so all writes are flushed before simulated process restart
        await app.wait(450);
      `, { platform: 'macos', draftDir: sharedDraftDir });

      // Process 2 (fresh restart): all three drafts must restore from persistent DraftStorage.
      runDesktopSmoke(`
        await app.setViewport(1280, 800);
        await app.waitFor("Yuri Workspace");
        await app.waitFor("id:desktop-new-session-input");
        await app.waitUntil(() => app.value("id:desktop-new-session-input") === "new session draft body");

        await app.press("Desktop smoke session");
        await app.waitFor("Welcome to Yuri Desktop NSH");
        await app.waitUntil(() => app.value("id:desktop-composer-input") === "session A unfinished draft");

        await app.press("Live running task");
        await app.waitFor("id:desktop-composer-input");
        await app.waitUntil(() => app.value("id:desktop-composer-input") === "session B draft note");
      `, { platform: 'macos', draftDir: sharedDraftDir });
    } finally {
      rmSync(sharedDraftDir, { recursive: true, force: true });
    }
  }, 120_000);
});
