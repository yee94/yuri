import { batch, cleanup, computed, effect, signal, untracked } from 'nsh';
import { normalizePath } from '../ui/src/lib/pathNormalization';
import { deriveNewSessionDraftID } from '../ui/src/sync/input-draft-types';
import {
  insertAttachmentCitations,
  reconcileAttachmentCitations,
  removeAttachmentCitation,
} from './composer-attachments';
import type { NativeReference } from './composer-references';
import { openDraft, sameAttachment } from './drafts';
import type { Attachment, ChatTarget } from './model';

export type DesktopNewSessionDraftScope = Readonly<{
  hostID: string;
  target: ChatTarget;
  partitionKey: string;
}>;

type DurableDraftHandle = ReturnType<typeof openDraft>;

/**
 * Derives a stable durable draft partition for the desktop New Session composer,
 * matching Electron's `deriveNewSessionDraftID` rules:
 * - Project-bound drafts partition by `projectId` only so switching branches/worktrees
 *   within the same project never drops the in-progress draft.
 * - Unregistered directories partition by their normalized directory path.
 * - Unbound drafts fall back to `new-session:default`.
 */
export function resolveDesktopNewSessionDraftScope(input: {
  connectionId?: string | null;
  projectId?: string | null;
  directory?: string | null;
}): DesktopNewSessionDraftScope | null {
  const hostID = typeof input.connectionId === 'string' ? input.connectionId.trim() : '';
  if (!hostID) return null;

  const projectId = typeof input.projectId === 'string' ? input.projectId.trim() : '';
  const normDir = normalizePath(input.directory) ?? '';
  const draftID = deriveNewSessionDraftID({
    projectId: projectId || null,
    directory: normDir || null,
  });
  const targetDirectory = projectId ? '' : normDir;
  const target: ChatTarget = {
    kind: 'session',
    id: draftID,
    title: '',
    directory: targetDirectory,
  };

  return Object.freeze({
    hostID,
    target,
    partitionKey: JSON.stringify([hostID, targetDirectory, draftID]),
  });
}

export type DesktopNewSessionDraftOptions = {
  scope: () => DesktopNewSessionDraftScope | null;
  persistChatDraft: () => boolean | null;
  discardLocalAttachment?: (uri: string) => Promise<unknown>;
};

/**
 * Single-source-of-truth durable draft controller for the desktop New Session composer.
 * Persists ordinary text and staged attachments via `openDraft` (which respects
 * `persistChatDraft` and serializes storage writes per partition key).
 */
export function createDesktopNewSessionDraft(options: DesktopNewSessionDraftOptions) {
  const active = signal<DurableDraftHandle | null>(null);
  const fallbackText = signal('');
  const fallbackAttachments = signal<Attachment[]>([]);
  let activeKey: string | null = null;
  let disposed = false;

  const closeActive = () => {
    const prev = untracked(active);
    active.set(null);
    activeKey = null;
    if (prev) {
      void prev.close().catch(() => {});
    }
  };

  effect(() => {
    if (disposed) return;
    const nextScope = options.scope();
    const nextKey = nextScope?.partitionKey ?? null;
    if (nextKey === activeKey) return;
    untracked(() => {
      closeActive();
      if (!nextScope) return;
      activeKey = nextKey;
      active.set(
        openDraft(nextScope.hostID, nextScope.target, {
          persistChatDraft: options.persistChatDraft,
          discardLocalAttachment: options.discardLocalAttachment,
        }),
      );
    });
  });

  cleanup(() => {
    disposed = true;
    closeActive();
  });

  const text = computed(() => {
    const current = active();
    return current ? current.draft() : fallbackText();
  });

  const attachments = computed<Attachment[]>(() => {
    const current = active();
    return current ? current.attachments() : fallbackAttachments();
  });

  const references = computed<readonly NativeReference[]>(() => {
    const current = active();
    return current ? current.references() : [];
  });

  const status = computed<'loading' | 'ready' | 'error'>(() => {
    const current = active();
    return current ? current.status() : 'ready';
  });

  const error = computed(() => {
    const current = active();
    return current ? current.error() : '';
  });

  const setText = (next: string) => {
    const current = untracked(active);
    if (current) {
      current.setDraftText(next);
    } else {
      fallbackText.set(next);
    }
  };

  const addAttachments = (items: readonly Attachment[]) => {
    if (items.length === 0) return;
    const current = untracked(active);
    const existing = current ? untracked(current.attachments) : untracked(fallbackAttachments);
    const existingUris = new Set(
      existing.map(a => (a.kind === 'contact' ? a.attachmentID : a.uri)),
    );
    const merged = [
      ...existing,
      ...items.filter(a => a.kind !== 'contact' && !existingUris.has(a.uri)),
    ];
    if (merged.length === existing.length) return;
    if (current) {
      current.attachments.set(merged);
    } else {
      fallbackAttachments.set(merged);
    }
  };

  const addPickedAttachments = (
    items: readonly Attachment[],
    selection?: { start: number; end: number },
  ): number | undefined => {
    if (items.length === 0) return undefined;
    const current = untracked(active);
    const existing = current ? untracked(current.attachments) : untracked(fallbackAttachments);
    const existingUris = new Set(
      existing.map(a => (a.kind === 'contact' ? a.attachmentID : a.uri)),
    );
    const unique = items.filter(a => a.kind !== 'contact' && !existingUris.has(a.uri));
    if (unique.length === 0) return undefined;
    if (current) {
      return current.addPickedAttachments(unique, selection, { includeIconSlot: false });
    }
    const inserted = insertAttachmentCitations(
      { text: untracked(fallbackText), references: [] },
      existing,
      unique,
      selection,
      { includeIconSlot: false },
    );
    batch(() => {
      fallbackText.set(inserted.document.text);
      fallbackAttachments.set(inserted.files);
    });
    return inserted.caret;
  };

  const removeAttachment = (target: Attachment) => {
    const current = untracked(active);
    if (current) {
      const match = untracked(current.attachments).find(item =>
        item.kind === 'contact' || target.kind === 'contact'
          ? item === target
          : sameAttachment(item, target),
      );
      if (match) current.removeAttachment(match);
      return;
    }
    const existing = untracked(fallbackAttachments);
    const next = existing.filter(item => {
      if (item.kind === 'contact' || target.kind === 'contact') return item !== target;
      return !sameAttachment(item, target);
    });
    if (next.length === existing.length) return;
    batch(() => {
      if (!next.some(v => v.name.toLowerCase() === target.name.toLowerCase())) {
        fallbackText.set(
          removeAttachmentCitation({ text: untracked(fallbackText), references: [] }, target.name).text,
        );
      }
      fallbackAttachments.set(next);
    });
  };

  const editAttachmentCitations = (next: string) => {
    const current = untracked(active);
    if (current) return current.editAttachmentCitations(next);
    const files = untracked(fallbackAttachments);
    const edited = files.length
      ? reconcileAttachmentCitations({ text: untracked(fallbackText), references: [] }, next, files)
      : null;
    if (edited) {
      batch(() => {
        fallbackText.set(edited.text);
        fallbackAttachments.set(edited.files);
      });
    }
    return edited;
  };

  const clear = async (): Promise<void> => {
    const current = untracked(active);
    if (current) {
      batch(() => {
        current.setDraftText('');
        current.attachments.set([]);
      });
      await current.flush().catch(() => {});
    } else {
      batch(() => {
        fallbackText.set('');
        fallbackAttachments.set([]);
      });
    }
  };

  const flush = async (): Promise<void> => {
    const current = untracked(active);
    if (current) {
      await current.flush();
    }
  };

  const retry = async (): Promise<void> => {
    const current = untracked(active);
    if (current) {
      await current.retry();
    }
  };

  const ready = (): Promise<void> => untracked(active)?.ready ?? Promise.resolve();

  return {
    text,
    attachments,
    references,
    status,
    error,
    setText,
    addAttachments,
    addPickedAttachments,
    removeAttachment,
    editAttachmentCitations,
    clear,
    flush,
    retry,
    ready,
    close: closeActive,
  };
}
