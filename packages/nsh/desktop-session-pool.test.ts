import { describe, expect, it } from 'vitest';
import type { ChatTarget } from './model';
import {
  DESKTOP_RETAINED_CHAT_MAX_ENTRIES,
  EMPTY_DESKTOP_RETAINED_CHAT_POOL,
  desktopChatMountKey,
  desktopChatSessionKey,
  reconcileDesktopRetainedChats,
  type DesktopRetainedChatEntry,
} from './desktop-session-pool';

function makeEntry(id: string, rev = 0, dir = '/repo'): DesktopRetainedChatEntry {
  const target: ChatTarget = { kind: 'session', id, directory: dir };
  return {
    mountKey: desktopChatMountKey(target, rev),
    sessionKey: desktopChatSessionKey(target),
    target,
  };
}

describe('reconcileDesktopRetainedChats', () => {
  it('keeps rendered order and array reference identical on warm cache hits (zero native view reordering)', () => {
    const a = makeEntry('s-a');
    const b = makeEntry('s-b');
    const c = makeEntry('s-c');

    let pool = reconcileDesktopRetainedChats(EMPTY_DESKTOP_RETAINED_CHAT_POOL, a);
    pool = reconcileDesktopRetainedChats(pool, b);
    pool = reconcileDesktopRetainedChats(pool, c);
    const renderedRefBeforeHit = pool.rendered;

    expect(pool.rendered.map(entry => entry.mountKey)).toEqual([a.mountKey, b.mountKey, c.mountKey]);
    expect(pool.lruKeys).toEqual([a.mountKey, b.mountKey, c.mountKey]);

    // Switching back to A is a warm hit: LRU updates, but `rendered` keeps exact reference & order.
    const hitA = reconcileDesktopRetainedChats(pool, a);
    expect(hitA.rendered).toBe(renderedRefBeforeHit);
    expect(hitA.lruKeys).toEqual([b.mountKey, c.mountKey, a.mountKey]);

    // Re-selecting the already most-recent entry returns the exact same pool reference (no reactive churn).
    expect(reconcileDesktopRetainedChats(hitA, a)).toBe(hitA);
  });

  it('evicts the least-recently-used inactive entry once the pool exceeds maxEntries', () => {
    expect(DESKTOP_RETAINED_CHAT_MAX_ENTRIES).toBe(3);
    const a = makeEntry('s-a');
    const b = makeEntry('s-b');
    const c = makeEntry('s-c');
    const d = makeEntry('s-d');

    let pool = reconcileDesktopRetainedChats(EMPTY_DESKTOP_RETAINED_CHAT_POOL, a);
    pool = reconcileDesktopRetainedChats(pool, b);
    pool = reconcileDesktopRetainedChats(pool, c);
    // Touch A so B becomes least-recently used.
    pool = reconcileDesktopRetainedChats(pool, a);
    // Opening D evicts B, keeping A, C, D.
    pool = reconcileDesktopRetainedChats(pool, d);

    expect(pool.rendered.map(entry => entry.target.id)).toEqual(['s-a', 's-c', 's-d']);
    expect(pool.lruKeys).toEqual([c.mountKey, a.mountKey, d.mountKey]);
  });

  it('replaces an older syncRevision for the same logical session in place without consuming a second slot', () => {
    const a0 = makeEntry('s-a', 0);
    const b0 = makeEntry('s-b', 0);
    const c0 = makeEntry('s-c', 0);
    const a1 = makeEntry('s-a', 1);

    let pool = reconcileDesktopRetainedChats(EMPTY_DESKTOP_RETAINED_CHAT_POOL, a0);
    pool = reconcileDesktopRetainedChats(pool, b0);
    pool = reconcileDesktopRetainedChats(pool, c0);
    pool = reconcileDesktopRetainedChats(pool, a1);

    expect(pool.rendered.map(entry => entry.mountKey)).toEqual([a1.mountKey, b0.mountKey, c0.mountKey]);
    expect(pool.lruKeys).toEqual([b0.mountKey, c0.mountKey, a1.mountKey]);
  });

  it('replaces a prior directory entry in place when a session moves to a new worktree', () => {
    const oldEntry = makeEntry('s-a', 0, '/repo/main');
    const other = makeEntry('s-b', 0, '/repo/main');
    const movedEntry = makeEntry('s-a', 0, '/worktrees/feat');

    let pool = reconcileDesktopRetainedChats(EMPTY_DESKTOP_RETAINED_CHAT_POOL, oldEntry);
    pool = reconcileDesktopRetainedChats(pool, other);
    pool = reconcileDesktopRetainedChats(pool, movedEntry);

    expect(pool.rendered.map(entry => entry.mountKey)).toEqual([other.mountKey, movedEntry.mountKey].sort());
    expect(pool.rendered.some(entry => entry.target.directory === '/repo/main' && entry.target.id === 's-a')).toBe(false);
    expect(pool.lruKeys).toEqual([other.mountKey, movedEntry.mountKey]);
  });

  it('preserves warm entries when switching to draft (null active entry)', () => {
    const a = makeEntry('s-a');
    const b = makeEntry('s-b');

    let pool = reconcileDesktopRetainedChats(EMPTY_DESKTOP_RETAINED_CHAT_POOL, a);
    pool = reconcileDesktopRetainedChats(pool, b);
    const onDraft = reconcileDesktopRetainedChats(pool, null);

    expect(onDraft).toBe(pool);
    expect(onDraft.rendered.map(entry => entry.target.id)).toEqual(['s-a', 's-b']);
  });
});
