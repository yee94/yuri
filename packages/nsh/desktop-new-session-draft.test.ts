import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const runtime = vi.hoisted(() => {
  type Reaction = { run: () => void; deps: Set<Set<Reaction>> };
  let tracking: Reaction | undefined;
  const cleanups: Array<() => void> = [];
  const files = new Map<string, string>();

  const untracked = <T>(work: () => T): T => {
    const before = tracking;
    tracking = undefined;
    try {
      return work();
    } finally {
      tracking = before;
    }
  };

  function signal<T>(initial: T) {
    let value = initial;
    const deps = new Set<Reaction>();
    const read = () => {
      if (tracking) {
        deps.add(tracking);
        tracking.deps.add(deps);
      }
      return value;
    };
    const set = (next: T) => {
      if (Object.is(next, value)) return;
      value = next;
      for (const r of [...deps]) r.run();
    };
    return Object.assign(read, {
      set,
      update: (work: (prev: T) => T) => set(work(value)),
    });
  }

  function computed<T>(fn: () => T) {
    return () => fn();
  }

  function effect(fn: () => void) {
    const reaction: Reaction = {
      deps: new Set(),
      run() {
        for (const dep of reaction.deps) dep.delete(reaction);
        reaction.deps.clear();
        const prev = tracking;
        tracking = reaction;
        try {
          fn();
        } finally {
          tracking = prev;
        }
      },
    };
    reaction.run();
    cleanups.push(() => {
      for (const dep of reaction.deps) dep.delete(reaction);
      reaction.deps.clear();
    });
  }

  function cleanup(fn: () => void) {
    cleanups.push(fn);
  }

  function batch<T>(work: () => T): T {
    return work();
  }

  function disposeAll() {
    while (cleanups.length) {
      cleanups.pop()?.();
    }
  }

  return {
    signal,
    computed,
    effect,
    cleanup,
    batch,
    untracked,
    files,
    disposeAll,
  };
});

vi.mock('nsh', () => ({
  signal: runtime.signal,
  computed: runtime.computed,
  effect: runtime.effect,
  cleanup: runtime.cleanup,
  batch: runtime.batch,
  untracked: runtime.untracked,
  Storage: {
    getItem: async (key: string) => runtime.files.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      runtime.files.set(key, value);
    },
    removeItem: async (key: string) => {
      runtime.files.delete(key);
    },
  },
}));

describe('desktop-new-session-draft', () => {
  let tempDir = '';

  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers();
    runtime.files.clear();
    tempDir = await mkdtemp(join(tmpdir(), 'yuri-desktop-ns-draft-'));
  });

  afterEach(async () => {
    runtime.disposeAll();
    vi.useRealTimers();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('derives Electron-aligned partition keys: project > normalized directory > default, isolated by host', async () => {
    const { resolveDesktopNewSessionDraftScope } = await import('./desktop-new-session-draft');

    expect(resolveDesktopNewSessionDraftScope({ connectionId: null, projectId: 'proj-a', directory: '/repo/a' })).toBeNull();

    const mainTree = resolveDesktopNewSessionDraftScope({
      connectionId: 'local',
      projectId: 'proj-a',
      directory: '/repo/a',
    });
    const worktree = resolveDesktopNewSessionDraftScope({
      connectionId: 'local',
      projectId: 'proj-a',
      directory: '/repo/a-wt-feature',
    });
    expect(mainTree?.target.id).toBe('new-session:project:proj-a');
    expect(mainTree?.partitionKey).toBe(worktree?.partitionKey);

    const otherProject = resolveDesktopNewSessionDraftScope({
      connectionId: 'local',
      projectId: 'proj-b',
      directory: '/repo/b',
    });
    expect(otherProject?.target.id).toBe('new-session:project:proj-b');
    expect(otherProject?.partitionKey).not.toBe(mainTree?.partitionKey);

    const otherHost = resolveDesktopNewSessionDraftScope({
      connectionId: 'ssh:remote-1',
      projectId: 'proj-a',
      directory: '/repo/a',
    });
    expect(otherHost?.partitionKey).not.toBe(mainTree?.partitionKey);

    const unregistered = resolveDesktopNewSessionDraftScope({
      connectionId: 'local',
      projectId: null,
      directory: '/tmp/unregistered/',
    });
    expect(unregistered?.target.id).toBe('new-session:directory:/tmp/unregistered');
    expect(unregistered?.target.directory).toBe('/tmp/unregistered');

    const fallback = resolveDesktopNewSessionDraftScope({
      connectionId: 'local',
      projectId: null,
      directory: '',
    });
    expect(fallback?.target.id).toBe('new-session:default');
  });

  it('preserves text and attachments across project switches, conversation switches, and simulated app restarts', async () => {
    const { createDesktopNewSessionDraft, resolveDesktopNewSessionDraftScope } = await import(
      './desktop-new-session-draft'
    );

    const connId = runtime.signal<string | null>('local');
    const projectId = runtime.signal<string | null>('proj-a');
    const directory = runtime.signal<string | null>('/repo/a');
    const persist = runtime.signal<boolean | null>(true);
    const discarded: string[] = [];

    const first = createDesktopNewSessionDraft({
      scope: () =>
        resolveDesktopNewSessionDraftScope({
          connectionId: connId(),
          projectId: projectId(),
          directory: directory(),
        }),
      persistChatDraft: () => persist(),
      discardLocalAttachment: async uri => {
        discarded.push(uri);
      },
    });
    await first.ready();

    first.setText('Refactor auth flow in proj A');
    first.addAttachments([
      {
        kind: 'session',
        uri: 'local-attachment:11111111-1111-1111-1111-111111111111',
        name: 'spec.md',
        mime: 'text/markdown',
      },
    ]);

    // Switching worktree within the same project must keep the draft untouched.
    directory.set('/repo/a-worktree-2');
    expect(first.text()).toBe('Refactor auth flow in proj A');
    expect(first.attachments()).toHaveLength(1);

    // Switching to another project flushes proj-a and opens an isolated draft for proj-b.
    projectId.set('proj-b');
    directory.set('/repo/b');
    await first.ready();
    expect(first.text()).toBe('');
    expect(first.attachments()).toEqual([]);

    first.setText('Draft for proj B');

    // Switching back to proj-a restores proj-a's draft and attachments.
    projectId.set('proj-a');
    directory.set('/repo/a');
    await first.ready();
    expect(first.text()).toBe('Refactor auth flow in proj A');
    expect(first.attachments()).toEqual([
      {
        kind: 'session',
        uri: 'local-attachment:11111111-1111-1111-1111-111111111111',
        name: 'spec.md',
        mime: 'text/markdown',
      },
    ]);

    // Unmount (e.g. switch to a session) and simulate full process restart.
    first.setText('Updated right before quit');
    const { flushAllDrafts } = await import('./drafts');
    await flushAllDrafts();
    runtime.disposeAll();

    vi.resetModules();
    const restartedModule = await import('./desktop-new-session-draft');
    const reopened = restartedModule.createDesktopNewSessionDraft({
      scope: () =>
        restartedModule.resolveDesktopNewSessionDraftScope({
          connectionId: 'local',
          projectId: 'proj-a',
          directory: '/repo/a',
        }),
      persistChatDraft: () => true,
      discardLocalAttachment: async uri => {
        discarded.push(uri);
      },
    });
    await reopened.ready();
    expect(reopened.text()).toBe('Updated right before quit');
    expect(reopened.attachments()).toHaveLength(1);

    // Clearing on successful send empties disk record and discards staged attachment.
    await reopened.clear();
    expect(reopened.text()).toBe('');
    expect(reopened.attachments()).toEqual([]);
    expect(discarded).toContain('local-attachment:11111111-1111-1111-1111-111111111111');

    runtime.disposeAll();
    vi.resetModules();
    const afterClearModule = await import('./desktop-new-session-draft');
    const afterClear = afterClearModule.createDesktopNewSessionDraft({
      scope: () =>
        afterClearModule.resolveDesktopNewSessionDraftScope({
          connectionId: 'local',
          projectId: 'proj-a',
          directory: '/repo/a',
        }),
      persistChatDraft: () => true,
    });
    await afterClear.ready();
    expect(afterClear.text()).toBe('');
    expect(afterClear.attachments()).toEqual([]);
  });

  it('respects persistChatDraft=false by keeping ordinary text out of durable storage', async () => {
    const { createDesktopNewSessionDraft, resolveDesktopNewSessionDraftScope } = await import(
      './desktop-new-session-draft'
    );

    const draft = createDesktopNewSessionDraft({
      scope: () =>
        resolveDesktopNewSessionDraftScope({
          connectionId: 'local',
          projectId: 'proj-ephemeral',
          directory: '/repo/e',
        }),
      persistChatDraft: () => false,
    });
    await draft.ready();
    draft.setText('do not persist me');
    expect(draft.text()).toBe('do not persist me');
    await draft.flush();
    runtime.disposeAll();

    vi.resetModules();
    const nextModule = await import('./desktop-new-session-draft');
    const reopened = nextModule.createDesktopNewSessionDraft({
      scope: () =>
        nextModule.resolveDesktopNewSessionDraftScope({
          connectionId: 'local',
          projectId: 'proj-ephemeral',
          directory: '/repo/e',
        }),
      persistChatDraft: () => true,
    });
    await reopened.ready();
    expect(reopened.text()).toBe('');
  });

  it('preserves pasted image chip when copying from fallback new-session draft after typing text', async () => {
    const { createDesktopNewSessionDraft } = await import('./desktop-new-session-draft');
    const { applyComposerPaste, clearComposerClipboardForTest } = await import('./composer-clipboard');
    clearComposerClipboardForTest();
    const draft = createDesktopNewSessionDraft({
      scope: () => null,
      persistChatDraft: () => true,
    });
    const img = { kind: 'session' as const, uri: 'local-attachment:44444444-4444-4444-8444-444444444444', name: 'image.png', mime: 'image/png' };
    draft.addPickedAttachments([img], { start: 0, end: 0 });
    draft.setText(`${draft.text()}看看这个`);
    expect(draft.text()).toBe(' [image-1.png] 看看这个');

    const pasted = applyComposerPaste(
      { text: '', references: [], files: [], selection: { start: 0, end: 0 } },
      draft.text(),
      { includeIconSlot: false },
    );
    expect(pasted).not.toBeNull();
    expect(pasted!.text).toBe(' [image-1.png] 看看这个');
    expect(pasted!.files).toEqual([{ ...img, name: 'image-1.png' }]);
    clearComposerClipboardForTest();
  });

  it('caps cumulative attachments at 10 in fallback and active new-session drafts', async () => {
    const { createDesktopNewSessionDraft } = await import('./desktop-new-session-draft');
    const draft = createDesktopNewSessionDraft({
      scope: () => null,
      persistChatDraft: () => true,
    });
    const makeFiles = (start: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({
        kind: 'session' as const,
        uri: `local-attachment:${String(start + i).padStart(8, '0')}-2222-4222-8222-222222222222`,
        name: `doc-${start + i}.pdf`,
        mime: 'application/pdf',
      }));

    draft.addPickedAttachments(makeFiles(1, 6));
    draft.addPickedAttachments(makeFiles(7, 8));
    expect(draft.attachments()).toHaveLength(10);

    draft.addAttachments(makeFiles(20, 4));
    expect(draft.attachments()).toHaveLength(10);
  });
});
