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
      const runtimeScope = { hostID: 'local', lease: 'desktop-lease' };
      return {
        call(name, input) {
          if (name === 'authorization.cache.ready') return { owner: 'desktop-root', tickets: [] };
          if (name === 'authorization.cache.list') return [];
          if (name === 'authorization.cache.retry') return true;
          if (name === 'connection.list') {
            return {
              selected: 'local',
              runtimeScope,
              connections: [
                { id: 'local', label: 'Local', url: 'http://127.0.0.1:3456', lastUsedAt: 2 },
                { id: 'remote-1', label: 'Remote Dev', url: 'https://dev.example.com', lastUsedAt: 1 },
              ],
            };
          }
          if (name === 'desktop.localServer.ensure') {
            return { status: { openCodeReady: true, openCodeRunning: true } };
          }
          if (name === 'desktop.localServer.checkOpenCode') {
            return { openCodeRunning: true, isOpenCodeReady: true, openCodeStarting: false };
          }
          if (name === 'desktop.getInstalledApps') {
            return {
              apps: [
                { name: 'Finder' },
                { name: 'Terminal' },
                { name: 'Cursor' },
                { name: 'Visual Studio Code' },
              ],
              hasCache: true,
              isCacheStale: false,
            };
          }
          if (name === 'desktop.openInApp' || name === 'desktop.revealInFolder') return true;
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
                sessions: [{ id: 'ses_desk_1', title: 'Desktop smoke session', time: { updated: Date.now() } }],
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
            body = { data: {} };
          } else if (p.startsWith('/api/session/ses_desk_1/message')) {
            body = {
              data: [{
                id: 'msg_1',
                type: 'assistant',
                tokens: { input: 42000, output: 1200, reasoning: 0, cache: { read: 4800, write: 0 } },
                content: [{ type: 'text', text: sent ? 'Desktop reply received' : 'Welcome to Yuri Desktop NSH' }],
              }],
              complete: true,
            };
          } else if (p === '/api/github/auth/status') {
            body = {
              connected: true,
              user: { login: 'octocat', name: 'Octocat' },
              accounts: [
                { id: 'gh_1', current: true, source: 'oauth', user: { login: 'octocat', name: 'Octocat' } },
              ],
            };
          } else if (p.startsWith('/api/quota/providers')) {
            body = { providers: [] };
          } else if (p.startsWith('/api/quota/magpie')) {
            body = { sources: [] };
          } else if (p.startsWith('/api/git/worktrees')) {
            body = [];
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
            body = {
              current: 'main',
              isClean: false,
              files: [{ path: 'index.ts', index: ' ', working_dir: 'M' }],
              diffStats: { 'index.ts': { insertions: 4, deletions: 1 } },
            };
          } else if (p.startsWith('/api/git/diff')) {
            body = { diff: '@@ -1,1 +1,1 @@\\n-export const answer = 41;\\n+export const answer = 42;\\n' };
          } else if (p.startsWith('/api/git/remotes')) {
            body = [];
          } else if (p.startsWith('/api/yuri/assistants/bot_desk_1/contact/messages')) {
            body = { messages: [], nextCursor: null, complete: true, generation: 1, revision: 1 };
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

      // Verify Electron-aligned top-right header controls:
      // 1. Context usage ring (from wire contextRaw tokens) toggles context overview tab
      await app.waitFor("id:desktop-header-context-usage");
      await app.press("id:desktop-header-context-usage");
      await app.waitFor("id:desktop-workbench");
      await app.press("id:desktop-header-context-usage");

      // 2. WorkStatusToggle opens overlay on 1280px viewport showing project/branch/changes
      await app.waitFor("id:desktop-header-work-status-toggle");
      await app.press("id:desktop-header-work-status-toggle");
      await app.waitFor("id:desktop-work-status-panel");
      await app.waitFor("main");
      await app.keyboard.press("escape");

      // 3. OpenInApp split pill chevron shows Copy path + installed apps
      await app.waitFor("id:desktop-header-open-in-app-chevron");
      await app.press("id:desktop-header-open-in-app-chevron");
      await app.waitFor("id:desktop-open-in-app-cursor");
      await app.keyboard.press("escape");

      // 4. DesktopCurrentHostButton opens Services Popover (Instance / Usage / MCP)
      await app.waitFor("id:desktop-header-host-button");
      await app.press("id:desktop-header-host-button");
      await app.waitFor("id:desktop-services-popover");
      await app.press("id:desktop-services-tab-usage");
      await app.press("id:desktop-services-tab-mcp");
      await app.keyboard.press("escape");

      // 5. GitHub avatar indicator when connected
      await app.waitFor("id:desktop-header-github-avatar");

      // 6. Overflow menu (···) opens Browser panel tab in DesktopWorkbench
      await app.press("id:desktop-header-more-button");
      await app.waitFor("id:desktop-header-menu-browser");
      await app.press("id:desktop-header-menu-browser");
      await app.waitFor("id:desktop-browser-pane");
      await app.press("id:desktop-workbench-close");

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

      // Switch Sidebar Tasks <-> Projects view
      await app.press("id:desktop-sidebar-view-tasks");
      await app.press("id:desktop-sidebar-view-projects");

      // Switch to Exclusive Primary Views (Assistants, Schedules, Usage)
      await app.press("id:desktop-nav-assistants");
      await app.waitFor("Desktop Bot");
      await app.press("id:desktop-nav-schedules");
      await app.waitFor("Daily digest");
      await app.press("id:desktop-footer-usage");
      await app.waitFor("id:desktop-usage-view");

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
