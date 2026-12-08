import { describe, expect, test, vi } from 'vitest';
import fuzzysort from 'fuzzysort';
import { rankCommandPaletteResults } from './commandPaletteRank';

describe('global search mixed relevance', () => {
  test('ranks individual rows across types with the mention title tiers', () => {
    const results = [
      { id: 'body', title: 'Other conversation', detail: 'login' },
      { id: 'session', title: 'Fix login' },
      { id: 'command', title: 'login-helper' },
      { id: 'file', title: 'login' },
    ];
    expect(rankCommandPaletteResults(results, 'LOGIN').map(({ id }) => id))
      .toEqual(['file', 'command', 'session', 'body']);
  });

  test('retains source recency for tied titles and never drops authoritative matches', () => {
    const results = [{ title: 'login', id: 'new' }, { title: 'login', id: 'old' }, { title: 'Unrelated', id: 'indexed-hit' }];
    expect(rankCommandPaletteResults(results, 'login')).toEqual(results);
    expect(rankCommandPaletteResults(results, '')).toEqual(results);
  });

  test('orders rows of the same title tier by recency regardless of snippet fuzziness', () => {
    const results = [
      { id: 'old-strong', title: 'Run', detail: 'apple', time: 1 },
      { id: 'new-weak', title: 'Run', detail: 'a long unrelated lead-in before the word apple appears somewhere', time: 3 },
      { id: 'mid', title: 'Run', detail: 'some apple text', time: 2 },
    ];
    expect(rankCommandPaletteResults(results, 'apple').map(({ id }) => id)).toEqual(['new-weak', 'mid', 'old-strong']);
  });

  test('recency never lifts a row above a better title tier', () => {
    const results = [
      { id: 'stale-title', title: 'apple', time: 1 },
      { id: 'fresh-body', title: 'Other', detail: 'apple', time: 9 },
    ];
    expect(rankCommandPaletteResults(results, 'apple').map(({ id }) => id)).toEqual(['stale-title', 'fresh-body']);
  });

  test('fuzzy titles outrank detail-only matches', () => {
    expect(rankCommandPaletteResults([
      { title: 'Other', detail: 'CommandPalette' }, { title: 'CommandPalette.tsx' },
    ], 'CP').map(({ title }) => title)).toEqual(['CommandPalette.tsx', 'Other']);
  });

  test('scores each bounded candidate once per field, never in the sort comparator', () => {
    const single = vi.spyOn(fuzzysort, 'single');
    try {
      const results = Array.from({ length: 1000 }, (_, index) => ({ title: `login-${index}`, detail: 'body', id: index }));
      expect(rankCommandPaletteResults(results, 'login')).toHaveLength(1000);
      expect(single).toHaveBeenCalledTimes(2000);
    } finally {
      single.mockRestore();
    }
  });

  test('ranks multi-term title and cross-field matches above body-only matches', () => {
    const now = Date.now();
    const results = [
      { id: 'body-only', title: 'Other', detail: 'nsh 双端大搜记录', time: now },
      { id: 'cross-field', title: 'nsh 侧栏修复', detail: '涉及大搜跳转', time: now - 60_000 },
      { id: 'multi-title', title: 'nsh 双端大搜字号与信息密度', detail: 'yuri', time: now - 120_000 },
    ];
    expect(rankCommandPaletteResults(results, 'nsh 大搜').map(({ id }) => id))
      .toEqual(['multi-title', 'cross-field', 'body-only']);
  });

  test('applies smooth epoch time-decay so recent sessions lead while focused keyword hits beat month-old snippets', () => {
    const now = Date.now();
    const hour = 3_600_000;
    const day = 24 * hour;
    const results = [
      {
        id: 'month-old-chat',
        title: 'Unrelated old thread',
        detail: 'a long conversational snippet from last month that briefly mentioned theme once somewhere in the middle of a paragraph',
        time: now - 28 * day,
      },
      { id: 'theme-setting', title: '外观', detail: 'theme appearance 外观 主题' },
      { id: 'recent-chat', title: 'Unrelated today thread', detail: 'changed theme token just now', time: now - hour },
    ];
    expect(rankCommandPaletteResults(results, 'theme').map(({ id }) => id))
      .toEqual(['recent-chat', 'theme-setting', 'month-old-chat']);
  });

  test('gives a single fresh epoch-timed session recency over an untimed weak detail match', () => {
    const now = Date.now();
    const results = [
      { id: 'untimed', title: 'Other', detail: 'some notes mentioning relay somewhere' },
      { id: 'single-recent', title: 'Other', detail: 'relay log', time: now - 5 * 60_000 },
    ];
    expect(rankCommandPaletteResults(results, 'relay').map(({ id }) => id))
      .toEqual(['single-recent', 'untimed']);
  });

  test('ranks fresh active-worktree and active-project substring titles above stale unrelated prefix titles', () => {
    const now = Date.now();
    const hour = 3_600_000;
    const day = 24 * hour;
    const focus = {
      directory: '/worktrees/s_rpmi64k3',
      projectId: 'proj-yuri',
      projectPath: '/code/yuri',
      branch: 'feat/nsh-desktop',
    };
    const results = [
      { id: 'stale-root', title: '提交代码改动', directory: '/root', projectId: 'proj-root', time: now - 16 * day },
      { id: 'stale-other-1', title: '提交推送', directory: '/other', projectId: 'proj-other', branch: 'main', time: now - 15 * day },
      { id: 'stale-other-2', title: '提交推送代码', directory: '/other', projectId: 'proj-other', branch: 'main', time: now - 14 * day },
      { id: 'recent-other', title: '提交推送', directory: '/wxa', projectId: 'proj-wxa', branch: 'kf-i18n', time: now - 4 * day },
      { id: 'same-project', title: 'NSH question 提交问题', directory: '/code/yuri-nsh', projectId: 'proj-yuri', branch: 'release/0.4', time: now - 2 * day },
      { id: 'focus-wt-2', title: '拆分提交', directory: '/worktrees/s_rpmi64k3', projectId: 'proj-yuri', branch: 'feat/nsh-desktop', time: now - 3 * hour },
      { id: 'focus-wt-1', title: '变更拆分提交', directory: '/worktrees/s_rpmi64k3', projectId: 'proj-yuri', branch: 'feat/nsh-desktop', time: now - 1 * hour },
    ];
    expect(rankCommandPaletteResults(results, '提交', focus).map(({ id }) => id))
      .toEqual([
        'focus-wt-1',
        'focus-wt-2',
        'same-project',
        'recent-other',
        'stale-other-2',
        'stale-other-1',
        'stale-root',
      ]);
  });

  test('orders equal-time matches by focus proximity gradient: worktree+branch > worktree > project+branch > project > feature-branch > unrelated', () => {
    const now = Date.now();
    const focus = {
      directory: '/worktrees/wt-a',
      projectId: 'proj-yuri',
      projectPath: '/code/yuri',
      branch: 'feat/nsh-desktop',
    };
    const results = [
      { id: 'unrelated', title: 'Fix 提交 flow', directory: '/code/other', projectId: 'proj-other', branch: 'feat/other', time: now },
      { id: 'cross-feature-branch', title: 'Fix 提交 flow', directory: '/code/backend', projectId: 'proj-backend', branch: 'feat/nsh-desktop', time: now },
      { id: 'same-project', title: 'Fix 提交 flow', directory: '/code/yuri-other', projectId: 'proj-yuri', branch: 'main', time: now },
      { id: 'same-project-branch', title: 'Fix 提交 flow', directory: '/code/yuri-copy', projectId: 'proj-yuri', branch: 'feat/nsh-desktop', time: now },
      { id: 'same-wt-other-branch', title: 'Fix 提交 flow', directory: '/worktrees/wt-a', projectId: 'proj-yuri', branch: 'old/branch', time: now },
      { id: 'same-wt-same-branch', title: 'Fix 提交 flow', directory: '/worktrees/wt-a', projectId: 'proj-yuri', branch: 'feat/nsh-desktop', time: now },
    ];
    expect(rankCommandPaletteResults(results, '提交', focus).map(({ id }) => id))
      .toEqual([
        'same-wt-same-branch',
        'same-wt-other-branch',
        'same-project-branch',
        'same-project',
        'cross-feature-branch',
        'unrelated',
      ]);
  });

  test('does not boost unrelated projects merely because both are on a default branch like main', () => {
    const now = Date.now();
    const hour = 3_600_000;
    const focus = {
      directory: '/code/yuri',
      projectId: 'proj-yuri',
      projectPath: '/code/yuri',
      branch: 'main',
    };
    const results = [
      { id: 'other-main-older', title: 'Deploy pipeline', directory: '/code/other', projectId: 'proj-other', branch: 'main', time: now - 4 * hour },
      { id: 'other-feat-newer', title: 'Deploy pipeline', directory: '/code/third', projectId: 'proj-third', branch: 'feat/ci', time: now - 1 * hour },
    ];
    expect(rankCommandPaletteResults(results, 'deploy', focus).map(({ id }) => id))
      .toEqual(['other-feat-newer', 'other-main-older']);
  });

  test('preserves exact title match priority even when a non-exact title is in the active worktree', () => {
    const now = Date.now();
    const focus = {
      directory: '/worktrees/wt-a',
      projectId: 'proj-yuri',
      branch: 'feat/nsh-desktop',
    };
    const results = [
      { id: 'active-substring', title: '调整外观配色', directory: '/worktrees/wt-a', projectId: 'proj-yuri', branch: 'feat/nsh-desktop', time: now },
      { id: 'exact-setting', title: '外观' },
    ];
    expect(rankCommandPaletteResults(results, '外观', focus).map(({ id }) => id))
      .toEqual(['exact-setting', 'active-substring']);
  });
});
