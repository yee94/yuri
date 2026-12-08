import { describe, expect, it } from 'vitest';
import { applySessionLiveEvent, applySessionMove, sessionCatalogFrom } from './session-catalog';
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
    const value = sessionCatalogFrom(snapshot([{ directory: '/repo', sessions: [row('new', 30), row('head', 20)], hasMore: true }]), [prior('head', '/repo', 25), prior('removed-within-head', '/repo', 22), prior('tail', '/repo', 5)]);
    expect(value.sessions.map(row => row.id)).toEqual(['new', 'head', 'tail']);
    expect(value.complete).toBe(true);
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
