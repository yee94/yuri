import { describe, expect, it } from 'vitest';
import { applySessionLiveEvent, applySessionMove, indexSessionDirectoryPagination, mergeDirectoryPagedSessions, sameJsonValue, sessionCatalogFrom, stabilizeSessions } from './session-catalog';
import type { RuntimeEvent, Session } from './model';
import { dict as en } from '../ui/src/lib/i18n/messages/en';
import { dict as zhCN } from '../ui/src/lib/i18n/messages/zh-CN';
import { dict as zhTW } from '../ui/src/lib/i18n/messages/zh-TW';
import { dict as ja } from '../ui/src/lib/i18n/messages/ja';
import { dict as ko } from '../ui/src/lib/i18n/messages/ko';
import { dict as fr } from '../ui/src/lib/i18n/messages/fr';
import { dict as es } from '../ui/src/lib/i18n/messages/es';
import { dict as pl } from '../ui/src/lib/i18n/messages/pl';
import { dict as ptBR } from '../ui/src/lib/i18n/messages/pt-BR';
import { dict as uk } from '../ui/src/lib/i18n/messages/uk';

const prior = (id: string, directory = '/repo', updated = 10): Session => ({ id, title: id, directory, updated });
const row = (id: string, updated = 20) => ({ id, title: id, time: { updated } });
const snapshot = (directories: unknown[], sync: object = {}) => ({ available: true, directories, sync });

describe('per-directory session-index display adoption', () => {
  it('replaces complete directories including successful empty, without retaining a phantom failed scope', () => {
    const value = sessionCatalogFrom(snapshot([{ directory: '/repo', sessions: [] }]), [prior('old'), prior('removed-directory', '/removed')]);
    expect(value).toEqual({ sessions: [], complete: true, issues: undefined });
  });
  it('seeds failed cold directories and refreshes newer rows without letting older entries regress prior rows', () => {
    const value = sessionCatalogFrom(snapshot([{ directory: '/repo', sessions: [row('old'), row('seed'), row('stale', 5)] }], { failedDirectories: ['/repo'] }), [prior('old'), prior('stale'), prior('missing')]);
    expect(value.complete).toBe(false);
    expect(value.sessions.find(row => row.id === 'old')?.updated).toBe(20);
    expect(value.sessions.find(row => row.id === 'stale')?.updated).toBe(10);
    expect(value.sessions.some(row => row.id === 'seed')).toBe(true);
    expect(value.sessions.some(row => row.id === 'missing')).toBe(true);
  });
  it('a pending directory adopts a generated title for a retained session', () => {
    const value = sessionCatalogFrom(snapshot([{ directory: '/repo', sessions: [{ id: 'new', title: 'Generated', time: { updated: 30 } }] }], { active: true, pendingDirectories: ['/repo'] }), [{ ...prior('new'), title: '' }]);
    expect(value.sessions.find(row => row.id === 'new')?.title).toBe('Generated');
  });
  it('one malformed directory preserves its prior rows while an unrelated complete directory adopts', () => {
    const value = sessionCatalogFrom(snapshot([{ directory: '/repo', sessions: null }, { directory: '/good', sessions: [row('new')] }]), [prior('keep')]);
    expect(value.issues?.failedDirectories).toEqual(['/repo']);
    expect(value.sessions.map(row => row.id)).toEqual(['new', 'keep']);
  });
  it('pending and active snapshots cannot clear unknown directories, while completed directories can clear', () => {
    const value = sessionCatalogFrom(snapshot([{ directory: '/repo', sessions: [] }, { directory: '/done', sessions: [] }], { active: true, completedDirectories: ['/done'], pendingDirectories: ['/repo'] }), [prior('keep'), prior('clear', '/done'), prior('not-listed', '/other')]);
    expect(value.sessions.map(row => row.id)).toEqual(['keep', 'not-listed']);
    expect(value.complete).toBe(false);
  });
  it('a bounded complete head retains only known older tail and replaces entries within its boundary', () => {
    const value = sessionCatalogFrom(snapshot([{ directory: '/repo', sessions: [row('new', 30), row('head', 20)], hasMore: true }]), [prior('head', '/repo', 25), prior('removed-within-head', '/repo', 22), prior('equal-boundary-tail', '/repo', 20), prior('tail', '/repo', 5)]);
    expect(value.sessions.map(row => row.id)).toEqual(['new', 'head', 'equal-boundary-tail', 'tail']);
    expect(value.complete).toBe(true);
  });

  it('indexes directory pagination metadata with structural sharing and merges paged directory sessions without losing references', () => {
    const first = indexSessionDirectoryPagination([
      { directory: '/repo/', hasMore: true, nextCursor: 'cur_2' },
      { directory: '/empty', hasMore: false, nextCursor: 'ignored' },
    ]);
    expect(first.get('/repo')).toEqual({ hasMore: true, nextCursor: 'cur_2' });
    expect(first.get('/empty')).toEqual({ hasMore: false, nextCursor: null });
    expect(indexSessionDirectoryPagination([
      { directory: '/repo', hasMore: true, nextCursor: 'cur_2' },
      { directory: '/empty', hasMore: false, nextCursor: null },
    ], first)).toBe(first);

    const existing = [prior('s2', '/repo', 200), prior('s1', '/repo', 100)];
    expect(mergeDirectoryPagedSessions(existing, [prior('s1', '/repo', 100)])).toBe(existing);
    const merged = mergeDirectoryPagedSessions(existing, [prior('s0', '/repo', 50)]);
    expect(merged.map(s => s.id)).toEqual(['s2', 's1', 's0']);
    expect(merged[0]).toBe(existing[0]);
    expect(merged[1]).toBe(existing[1]);
  });
  it('normalizes failed/pending path identity and rejects ambiguous or unscopable wire', () => {
    const value = sessionCatalogFrom(snapshot([{ directory: 'c:\\Repo', sessions: [] }], { failedDirectories: ['C:/Repo/'] }), [prior('keep', 'C:/Repo')]);
    expect(value.sessions.map(row => row.id)).toEqual(['keep']);
    for (const body of [{ available: false, directories: [] }, snapshot([{ directory: '', sessions: [] }]), snapshot([], { failedDirectories: 'unknown' }), snapshot([{ directory: '/repo', sessions: [] }, { directory: '/repo/', sessions: [] }])]) {
      expect(() => sessionCatalogFrom(body, [])).toThrow();
    }
  });
  it('global partial flags never yield completeness or erase unproven previous scopes', () => {
    const value = sessionCatalogFrom({ ...snapshot([{ directory: '/repo', sessions: [] }]), partial: true }, [prior('keep')]);
    expect(value.sessions.map(row => row.id)).toEqual(['keep']);
    expect(value.complete).toBe(false);
  });
  it('an unrelated partial directory does not block authoritative adoption on a directory explicitly marked partial: false', () => {
    const value = sessionCatalogFrom({
      ...snapshot([
        { directory: '/repo', partial: false, sessions: [row('fresh', 30)] },
        { directory: '/broken', partial: true, sessions: [] },
      ], { active: false, completed: 1, total: 1, completedDirectories: ['/other'] }),
      partial: true,
    }, [prior('stale', '/repo', 10), prior('keep-broken', '/broken', 10)]);
    expect(value.sessions.filter(item => item.directory === '/repo').map(item => item.id)).toEqual(['fresh']);
    expect(value.sessions.filter(item => item.directory === '/broken').map(item => item.id)).toEqual(['keep-broken']);
    expect(value.complete).toBe(false);
  });
  it('an unexplained completed/total deficit cannot clear an unproven directory even after sync becomes inactive', () => {
    const value = sessionCatalogFrom(snapshot([{ directory: '/repo', sessions: [] }, { directory: '/done', sessions: [] }], { active: false, completed: 1, total: 2, completedDirectories: ['/done'] }), [prior('keep'), prior('clear', '/done')]);
    expect(value.sessions.map(row => row.id)).toEqual(['keep']);
    expect(value.complete).toBe(false);
  });
  it('an explained failedDirectories deficit still allows healthy partial:false directories to adopt new sessions', () => {
    const value = sessionCatalogFrom(
      {
        ...snapshot(
          [
            { directory: '/repo/wt', partial: false, sessions: [row('pc-new', 40), row('keep', 10)] },
            { directory: '/broken', partial: true, sessions: [] },
          ],
          { active: false, completed: 1, total: 2, completedDirectories: ['/repo'], failedDirectories: ['/broken'] },
        ),
        partial: true,
      },
      [prior('keep', '/repo/wt', 10), prior('stay-broken', '/broken', 10)],
    );
    expect(value.sessions.filter(item => item.directory === '/repo/wt').map(item => item.id)).toEqual(['pc-new', 'keep']);
    expect(value.sessions.filter(item => item.directory === '/broken').map(item => item.id)).toEqual(['stay-broken']);
    expect(value.complete).toBe(false);
  });
  it('uses activityUpdatedAt for hasMore head/tail boundaries and retains activity-only bumps on incomplete directories', () => {
    const bumpedHead = { id: 'bumped', title: 'bumped', time: { updated: 5 }, metadata: { yuri: { titleRefresh: { activityUpdatedAt: 50 } } } };
    const value = sessionCatalogFrom(
      snapshot([{ directory: '/repo', sessions: [bumpedHead, row('head', 20)], hasMore: true }]),
      [prior('bumped', '/repo', 5), prior('head', '/repo', 20), prior('tail', '/repo', 10)],
    );
    expect(value.sessions.map(r => r.id)).toEqual(['bumped', 'head', 'tail']);
    const pendingValue = sessionCatalogFrom(
      snapshot([{ directory: '/repo', sessions: [bumpedHead] }], { active: true, pendingDirectories: ['/repo'] }),
      [prior('bumped', '/repo', 5)],
    );
    expect((pendingValue.sessions[0]?.metadata as { yuri?: { titleRefresh?: { activityUpdatedAt?: number } } })?.yuri?.titleRefresh?.activityUpdatedAt).toBe(50);
  });
  it('evicts a moved session from stale prior buckets when another directory reports it', () => {
    const value = sessionCatalogFrom(
      snapshot(
        [
          { directory: '/repo-main', sessions: [], hasMore: true },
          { directory: '/worktrees/feat', sessions: [row('moved', 50)] },
        ],
        { active: true, pendingDirectories: ['/repo-main'], completedDirectories: ['/worktrees/feat'] },
      ),
      [prior('moved', '/repo-main', 10), prior('stay', '/repo-main', 5)],
    );
    expect(value.sessions.filter(item => item.id === 'moved')).toEqual([
      expect.objectContaining({ id: 'moved', directory: '/worktrees/feat', updated: 50 }),
    ]);
    expect(value.sessions.some(item => item.id === 'stay' && item.directory === '/repo-main')).toBe(true);
  });
  it('applySessionMove updates directory and strips stale worktree metadata pointing at the old path', () => {
    const original: Session[] = [
      {
        id: 'ses_1',
        title: 'Glass',
        directory: '/repo-main',
        updated: 100,
        metadata: { yuri: { worktree: { path: '/repo-main', branch: 'main' }, keep: true } },
      },
    ];
    const moved = applySessionMove(original, 'ses_1', '/worktrees/feat/', { projectID: 'proj_1' });
    expect(moved).not.toBe(original);
    expect(moved[0]).toMatchObject({ id: 'ses_1', directory: '/worktrees/feat', projectID: 'proj_1' });
    expect((moved[0]?.metadata as { yuri?: Record<string, unknown> })?.yuri?.worktree).toBeUndefined();
    expect((moved[0]?.metadata as { yuri?: Record<string, unknown> })?.yuri?.keep).toBe(true);
    expect(applySessionMove(moved, 'ses_1', '/worktrees/feat', { projectID: 'proj_1' })).toBe(moved);
  });
  it('localizes the partial-display notice for all shipped languages without English placeholders', () => {
    for (const dictionary of [zhCN, zhTW, ja, ko, fr, es, pl, ptBR, uk]) {
      expect(dictionary['mobile.sessions.catalogPartial']).toBeTruthy();
      expect(dictionary['mobile.sessions.catalogPartial']).not.toBe(en['mobile.sessions.catalogPartial']);
    }
  });
});

describe('applySessionLiveEvent', () => {
  it('applies yuri:session-metadata for title shimmer while preserving index-synthesized sessionStatus, worktree, and activityUpdatedAt', () => {
    const base: Session[] = [
      {
        id: 's1',
        title: 'Draft',
        directory: '/repo',
        updated: 100,
        metadata: {
          yuri: {
            sessionStatus: { type: 'busy', changedAt: 50 },
            worktree: { branch: 'feat/nsh-desktop', path: '/repo' },
            titleRefresh: { activityUpdatedAt: 200 },
          },
        },
      },
      { id: 's2', title: 'Other', directory: '/repo', updated: 80 },
    ];
    const startEvent: RuntimeEvent = {
      key: 'global',
      type: 'yuri:session-metadata',
      directory: '',
      body: {
        sessionID: 's1',
        metadata: {
          yuri: {
            titleRefresh: { isGenerating: true, generationExpiresAt: 99_999 },
          },
        },
      },
    };
    const generating = applySessionLiveEvent(base, startEvent);
    expect(generating).not.toBe(base);
    expect(generating[1]).toBe(base[1]);
    expect(generating[0]!.metadata).toEqual({
      yuri: {
        sessionStatus: { type: 'busy', changedAt: 50 },
        worktree: { branch: 'feat/nsh-desktop', path: '/repo' },
        titleRefresh: { isGenerating: true, generationExpiresAt: 99_999, activityUpdatedAt: 200 },
      },
    });
    // Re-applying identical metadata preserves reference identity.
    expect(applySessionLiveEvent(generating, startEvent)).toBe(generating);

    // Clearing isGenerating via yuri:session-metadata stops shimmer immediately.
    const doneEvent: RuntimeEvent = {
      key: 'global',
      type: 'yuri:session-metadata',
      directory: '',
      body: {
        sessionID: 's1',
        metadata: {
          yuri: {
            titleRefresh: { lastAutoTitle: 'Smart Title' },
          },
        },
      },
    };
    const settled = applySessionLiveEvent(generating, doneEvent);
    expect(settled[0]!.metadata).toEqual({
      yuri: {
        sessionStatus: { type: 'busy', changedAt: 50 },
        worktree: { branch: 'feat/nsh-desktop', path: '/repo' },
        titleRefresh: { lastAutoTitle: 'Smart Title', activityUpdatedAt: 200 },
      },
    });
  });

  it('preserves an indexed fork workspace on light updates and accepts reassignment and removal', () => {
    const original: Session[] = [{ ...prior('fork', '/wt'), fork: { sessionID: 'source' }, metadata: { yuri: { workspaceId: 'a' } } }];
    const light = applySessionLiveEvent(original, { key: 'global', type: 'session.updated', directory: '/wt',
      body: { info: { id: 'fork', title: 'New title', metadata: {} } } });
    expect(light[0]?.metadata).toEqual(original[0]?.metadata);
    const update = (sessions: readonly Session[], workspaceId: string | null) => applySessionLiveEvent(sessions, {
      key: 'global', type: 'yuri:session-metadata', directory: '/wt', body: { sessionID: 'fork', metadata: { yuri: { workspaceId } } },
    });
    const moved = update(light, 'b');
    expect(moved[0]?.metadata).toEqual({ yuri: { workspaceId: 'b' } });
    expect(update(moved, null)[0]?.metadata).toEqual({ yuri: { workspaceId: null } });
    expect(sessionCatalogFrom(snapshot([{ directory: '/wt', sessions: [row('fork')] }]), moved).sessions[0]?.metadata).toBeUndefined();
  });

  it('applies session.renamed and session.updated titles and metadata without regressing updated timestamps', () => {
    const base: Session[] = [{ id: 's1', title: 'Old', directory: '/repo', updated: 500 }];
    const renamed = applySessionLiveEvent(base, {
      key: 'global',
      type: 'session.renamed',
      directory: '/repo',
      body: { sessionID: 's1', title: 'Renamed' },
    });
    expect(renamed[0]!.title).toBe('Renamed');
    expect(renamed[0]!.updated).toBe(500);

    const updated = applySessionLiveEvent(renamed, {
      key: 'global',
      type: 'session.updated',
      directory: '/repo',
      body: {
        info: {
          id: 's1',
          title: 'Final',
          time: { updated: 400 },
          metadata: { yuri: { titleRefresh: { isGenerating: true, generationExpiresAt: 88_888 } } },
        },
      },
    });
    expect(updated[0]!.title).toBe('Final');
    expect(updated[0]!.updated).toBe(500);
    expect(updated[0]!.metadata).toEqual({
      yuri: { titleRefresh: { isGenerating: true, generationExpiresAt: 88_888 } },
    });
  });
});

describe('stabilizeSessions & sameJsonValue', () => {
  it('reuses unchanged Session references at 500-row scale and returns the same array when nothing changed', () => {
    const prev: Session[] = Array.from({ length: 500 }, (_, i) => ({
      id: `ses-${i}`,
      title: `Session ${i}`,
      directory: '/repo',
      updated: 1000 + i,
      metadata: { yuri: { workspaceId: 'proj-1', titleRefresh: { activityUpdatedAt: 1000 + i } } },
    }));

    const identicalIncoming = prev.map(s => ({
      ...s,
      metadata: { yuri: { workspaceId: 'proj-1', titleRefresh: { activityUpdatedAt: s.updated } } },
    }));
    expect(stabilizeSessions(prev, identicalIncoming)).toBe(prev);

    const oneMutated = identicalIncoming.map((s, idx) => (idx === 42 ? { ...s, title: 'Renamed 42' } : s));
    const stabilized = stabilizeSessions(prev, oneMutated);
    expect(stabilized).not.toBe(prev);
    let reused = 0;
    for (let i = 0; i < prev.length; i += 1) {
      if (stabilized[i] === prev[i]) reused += 1;
    }
    expect(reused).toBe(499);
    expect(stabilized[42]!.title).toBe('Renamed 42');
  });

  it('matches JSON structural equality without stringification mismatches on key order or undefined fields', () => {
    expect(sameJsonValue({ a: 1, b: { c: [1, 2] }, d: undefined }, { b: { c: [1, 2] }, a: 1 })).toBe(true);
    expect(sameJsonValue({ a: 1, b: 2 }, { a: 1, b: 3 })).toBe(false);
    expect(sameJsonValue([1, 2], { 0: 1, 1: 2 })).toBe(false);
  });
});
