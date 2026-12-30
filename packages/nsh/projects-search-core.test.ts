import { describe, expect, it, vi } from 'vitest';
import { scoreByFuzzyQuery } from '../ui/src/lib/search/fuzzySearch';
import { mergeSearchConversations, mergeUniqueSearchMessages, mergeUniqueSearchSessions, previewSearchGroup, projectSearchGroups, searchFilesFrom, searchMessagesFrom, searchSessionsFrom, searchSessionsPageFrom, type ProjectSearchCommand, type SearchMessage } from './projects-search-core';

const session = (id: string) => ({ id, title: `needle ${id}`, directory: '/remote', updated: 1 });
const hit = (sessionID: string, messageID: string, createdAt: number): SearchMessage => ({ sessionID, messageID, createdAt, title: `needle ${sessionID}`, directory: '/remote', snippet: `body ${messageID}`, role: 'assistant' });
const commands: ProjectSearchCommand[] = Array.from({ length: 10 }, (_, index) => ({ id: `c${index}`, title: `needle ${index}`, group: 'commands', onSelect: vi.fn() }));
const projects = Array.from({ length: 10 }, (_, index) => ({ id: `p${index}`, name: `needle ${index}`, path: `/project/${index}` }));

describe('native search matches Web grouping contracts', () => {
  it('shows real scheduled forks and keeps the source, lookalikes and workers hidden', () => {
    const root = { ...session('source'), title: '[Scheduled] Review (fork #1)', metadata: { yuri: { scheduledTask: { taskID: 'job' } } } };
    const fork = { ...root, id: 'fork', fork: { sessionID: root.id } };
    expect(searchSessionsFrom({ data: [root, fork, { ...fork, id: 'child', parentID: 'fork' },
      { ...fork, id: 'renamed', title: 'Discuss review' }, { ...fork, id: 'worker', metadata: { yuri: { worker: { parentSessionID: 'fork' } } } }] }).map(s => s.id)).toEqual(['fork', 'renamed']);
  });
  it('merges title/body hits once per session, retaining title order and the newest exact message with deterministic ties', () => {
    const sessions = [session('s2'), session('s1'), session('s2')];
    const messages = [hit('s1', 'm1', 10), hit('s3', 'm3', 5), hit('s1', 'm2', 10), hit('s1', 'old', 9), hit('s3', 'm4', 6)];
    const rows = mergeSearchConversations(sessions, messages);
    expect(rows.map(row => [row.session.id, row.hit?.messageID])).toEqual([['s2', undefined], ['s1', 'm2'], ['s3', 'm4']]);
    expect(rows[1].session).toBe(sessions[1]); expect(rows[2].session.directory).toBe('/remote');
    expect(messages.map(row => row.messageID)).toEqual(['m1', 'm3', 'm2', 'old', 'm4']);
  });
  it('reuses Web substring and fuzzy ordering/limits without invoking command actions while deriving rows', () => {
    const files = projects.map(row => ({ path: `src/${row.name}.ts`, directory: '/focus' }));
    const input = { query: 'needle', commands: [...commands, ...commands.map(row => ({ ...row, id: `setting:${row.id}`, group: 'settings' as const }))], projects, sessions: [session('s')], messages: [hit('s', 'm', 1)], files };
    const groups = projectSearchGroups(input);
    expect(groups.commands).toEqual(scoreByFuzzyQuery(commands, 'needle', row => `${row.title} `, { limit: 7, noFuzzy: true }).map(row => row.item));
    expect(groups.commands).toHaveLength(7); expect(groups.settings).toHaveLength(7); expect(groups.projects).toHaveLength(7); expect(groups.files).toHaveLength(10); expect(groups.sessions).toHaveLength(1);
    const typo = projectSearchGroups({ ...input, query: 'nedle' });
    expect(typo.commands).toEqual([]); expect(typo.projects).toEqual(scoreByFuzzyQuery(projects, 'nedle', row => `${row.name} ${row.path}`, { limit: 7, threshold: 0.4 }).map(row => row.item));
    commands.forEach(row => expect(row.onSelect).not.toHaveBeenCalled());
  });
  it('has five independent previews, and the expanded group shows all already-fetched rows without paging or side effects', () => {
    const groups = projectSearchGroups({ query: 'needle', commands: [...commands, ...commands.map(row => ({ ...row, group: 'settings' as const }))], projects, sessions: projects.map(row => session(row.id)), messages: [], files: projects.map(row => ({ path: `needle-${row.id}.ts`, directory: '/focus' })) });
    for (const group of groups.order) {
      const rows = groups[group];
      expect(previewSearchGroup(rows as unknown[], 'needle', false).visible).toHaveLength(5);
      expect(previewSearchGroup(rows as unknown[], 'needle', false).remaining).toBe(rows.length - 5);
      expect(previewSearchGroup(rows as unknown[], 'needle', true)).toEqual({ visible: rows, remaining: 0 });
    }
  });
  it('blank query shows recent sessions before all commands, never settings/projects/files', () => {
    const groups = projectSearchGroups({ query: ' ', commands, projects, sessions: [session('s')], messages: [], files: [{ path: 'needle.ts', directory: '/focus' }] });
    expect(groups.order).toEqual(['sessions', 'commands']); expect(groups.commands).toHaveLength(10);
    expect(groups.settings).toEqual([]); expect(groups.projects).toEqual([]); expect(groups.files).toEqual([]);
    expect(previewSearchGroup(commands, '', false).visible).toBe(commands);
  });
  it('handles a 10k-session title/content overlap in a single output per identity without mutating authority', () => {
    const sessions = Array.from({ length: 10_000 }, (_, i) => session(`s${i}`)), messages = sessions.map((row, i) => hit(row.id, `m${i}`, i));
    const rows = mergeSearchConversations(sessions, messages);
    expect(rows).toHaveLength(10_000); expect(rows[9999].hit?.messageID).toBe('m9999');
    expect(rows.every((row, i) => row.session === sessions[i])).toBe(true);
  });
});

describe('strict search authorities', () => {
  it('rejects malformed responses rather than turning a failed domain into empty success', () => {
    expect(() => searchSessionsFrom({ data: [null] })).toThrow();
    expect(() => searchMessagesFrom({ hits: [{ ...hit('s', 'm', 1), createdAt: '1' }] })).toThrow();
    expect(() => searchMessagesFrom({ hits: [{ ...hit('s', 'm', 1), createdAt: NaN }] })).toThrow();
    expect(() => searchMessagesFrom({ hits: [{ ...hit('s', 'm', 1), messageID: '' }] })).toThrow();
    expect(() => searchFilesFrom({ data: [null] }, '/focus')).toThrow();
    expect(searchSessionsFrom({ data: [] })).toEqual([]); expect(searchMessagesFrom({ hits: [] })).toEqual([]); expect(searchFilesFrom({ data: [] }, '/focus')).toEqual([]);
  });
  it('drops title hits the Web session list never shows: child, background-tagged and system-owned sessions', () => {
    const row = (id: string, extra: Record<string, unknown> = {}) => ({ id, title: `needle ${id}`, location: { directory: '/p' }, time: { updated: 1 }, ...extra });
    const data = [
      row('ok'), row('child', { parentID: 'ok' }), row('tagged', { title: '[Scheduled] needle' }), row('assistant', { title: '[Assistant] needle' }),
      row('secondary', { title: 'smartfetch-secondary' }), row('task', { metadata: { yuri: { scheduledTask: { taskID: 't' } } } }),
      row('bot', { metadata: { yuri: { assistant: { assistantID: 'a' } } } }), row('contact', { metadata: { yuri: { assigned: { from: 'contact' }, assistant: { assistantID: 'a' } } } }),
    ];
    expect(searchSessionsFrom({ data }).map(item => item.id)).toEqual(['ok', 'contact']);
  });
  it('preserves projectID and worktree branch/project metadata from session search responses', () => {
    const parsed = searchSessionsFrom({
      data: [{
        id: 's-wt',
        title: '按事项合并提交',
        location: { directory: '/code/yuri-nsh' },
        projectID: 'oc-proj-yuri',
        time: { updated: 1000 },
        metadata: {
          yuri: {
            worktree: {
              projectId: 'proj-yuri',
              projectDirectory: '/code/yuri',
              worktreeRoot: '/code/yuri-nsh',
              path: '/code/yuri-nsh',
              branch: 'yuri/nsh',
            },
          },
        },
      }],
    });
    expect(parsed).toEqual([{
      id: 's-wt',
      title: '按事项合并提交',
      directory: '/code/yuri-nsh',
      updated: 1000,
      projectID: 'oc-proj-yuri',
      branch: 'yuri/nsh',
      worktreeProjectId: 'proj-yuri',
      worktreeProjectDirectory: '/code/yuri',
    }]);
  });
  it('deduplicates file identities inside one Focus without widening their scope', () => {
    expect(searchFilesFrom({ data: ['src/a.ts', { path: 'src/a.ts' }, { path: 'b.ts' }] }, '/focus')).toEqual([{ path: 'src/a.ts', directory: '/focus' }, { path: 'b.ts', directory: '/focus' }]);
    expect(searchFilesFrom({ files: [{ path: '/focus/src/c.ts', relativePath: 'src/c.ts' }, { path: '/focus/src/c.ts', relativePath: 'src/c.ts' }] }, '/focus')).toEqual([{ path: 'src/c.ts', directory: '/focus' }]);
  });
  it('retains archived sessions in global search and only reports hasMore when raw page hits limit', () => {
    const archivedRow = {
      id: 'ses_archived',
      title: 'Archived conversation',
      location: { directory: '/worktree' },
      time: { created: 10, updated: 20, archived: 30 },
    };
    const partial = searchSessionsPageFrom({ data: [archivedRow], cursor: { next: 'anchor_cursor' } }, 30);
    expect(partial.sessions.map(s => s.id)).toEqual(['ses_archived']);
    expect(partial.hasMore).toBe(false);
    expect(partial.nextCursor).toBeNull();

    const fullData = Array.from({ length: 30 }, (_, i) => ({
      id: `s${i}`,
      title: i === 29 ? '[Scheduled] bg' : `Chat ${i}`,
      location: { directory: '/worktree' },
      time: { updated: 100 - i, ...(i === 0 ? { archived: 99 } : {}) },
    }));
    const full = searchSessionsPageFrom({ data: fullData, cursor: { next: 'cur_page_2' } }, 30);
    expect(full.rawCount).toBe(30);
    expect(full.sessions).toHaveLength(29);
    expect(full.sessions[0]?.id).toBe('s0');
    expect(full.hasMore).toBe(true);
    expect(full.nextCursor).toBe('cur_page_2');

    expect(mergeUniqueSearchSessions([session('a'), session('b')], [session('b'), session('c')]).map(s => s.id)).toEqual(['a', 'b', 'c']);
    expect(mergeUniqueSearchMessages([hit('a', 'm1', 1)], [hit('a', 'm1', 1), hit('a', 'm2', 2)]).map(m => m.messageID)).toEqual(['m1', 'm2']);
  });
});
