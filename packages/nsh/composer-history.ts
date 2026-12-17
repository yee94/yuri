import { localAttachmentURI, sameAttachmentValue } from './attachments';
import type { NativeReference } from './composer-references';
import type { Attachment } from './model';

export type ComposerHistorySnapshot = {
  text: string;
  references: NativeReference[];
  files: Attachment[];
  caret?: number;
};

export type ComposerEditHistoryOptions = {
  /** Maximum undo / redo steps retained per composer instance. Defaults to 64. */
  maxEntries?: number;
  /** Time window (ms) for coalescing contiguous single-character plain-text edits. Defaults to 600. */
  coalesceMs?: number;
  /** Clock override for deterministic tests. */
  now?: () => number;
};

type EditKind = 'insert' | 'delete' | 'discrete';

const DEFAULT_MAX_ENTRIES = 64;
const DEFAULT_COALESCE_MS = 600;

const activeHistoryRetention = new Set<() => ReadonlySet<string>>();

/** Returns true if any mounted composer undo/redo stack still references a staged local attachment URI. */
export function isAttachmentUriInComposerHistory(uri: string): boolean {
  if (!localAttachmentURI(uri)) return false;
  for (const readUris of activeHistoryRetention) {
    if (readUris().has(uri)) return true;
  }
  return false;
}

/** Test-only helper to ensure no stale history retention entries leak across isolated test runs. */
export function clearComposerHistoryForTest(): void {
  activeHistoryRetention.clear();
}

function cloneReference(ref: NativeReference): NativeReference {
  const { scope: _scope, ...rest } = ref;
  return { ...rest };
}

function cloneAttachment(file: Attachment): Attachment {
  return { ...file };
}

function cloneSnapshot(snapshot: ComposerHistorySnapshot): ComposerHistorySnapshot {
  return {
    text: snapshot.text,
    references: snapshot.references.map(cloneReference),
    files: snapshot.files.map(cloneAttachment),
    ...(snapshot.caret !== undefined ? { caret: snapshot.caret } : {}),
  };
}

function sameReferences(a: readonly NativeReference[], b: readonly NativeReference[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.kind !== y.kind ||
      x.value !== y.value ||
      x.label !== y.label ||
      x.display !== y.display ||
      x.start !== y.start ||
      x.end !== y.end ||
      x.directory !== y.directory ||
      x.description !== y.description
    ) {
      return false;
    }
  }
  return true;
}

function sameFiles(a: readonly Attachment[], b: readonly Attachment[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!sameAttachmentValue(a[i]!, b[i]!)) return false;
  }
  return true;
}

export function sameComposerHistorySnapshot(
  a: Pick<ComposerHistorySnapshot, 'text' | 'references' | 'files'> | null | undefined,
  b: Pick<ComposerHistorySnapshot, 'text' | 'references' | 'files'> | null | undefined,
): boolean {
  if (!a || !b) return false;
  return a.text === b.text && sameReferences(a.references, b.references) && sameFiles(a.files, b.files);
}

type TextDiff = {
  prefix: number;
  deleted: string;
  inserted: string;
  beforeCaret: number;
  afterCaret: number;
};

function diffText(prev: string, next: string): TextDiff {
  const minLen = Math.min(prev.length, next.length);
  let prefix = 0;
  while (prefix < minLen && prev.charCodeAt(prefix) === next.charCodeAt(prefix)) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    prev.charCodeAt(prev.length - 1 - suffix) === next.charCodeAt(next.length - 1 - suffix)
  ) {
    suffix++;
  }
  const prevEnd = prev.length - suffix;
  const nextEnd = next.length - suffix;
  return {
    prefix,
    deleted: prev.slice(prefix, prevEnd),
    inserted: next.slice(prefix, nextEnd),
    beforeCaret: prevEnd,
    afterCaret: nextEnd,
  };
}

function classifyPlainTextEdit(diff: TextDiff): EditKind {
  // Single UTF-16 char or surrogate pair (emoji) without newline.
  if (diff.deleted.length === 0 && diff.inserted.length > 0 && diff.inserted.length <= 2 && !diff.inserted.includes('\n')) {
    return 'insert';
  }
  if (diff.inserted.length === 0 && diff.deleted.length > 0 && diff.deleted.length <= 2 && !diff.deleted.includes('\n')) {
    return 'delete';
  }
  return 'discrete';
}

export type ComposerEditHistory = ReturnType<typeof createComposerEditHistory>;

export function createComposerEditHistory(options: ComposerEditHistoryOptions = {}) {
  const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
  const coalesceMs = Math.max(0, options.coalesceMs ?? DEFAULT_COALESCE_MS);
  const now = options.now ?? (() => Date.now());

  let currentSnapshot: ComposerHistorySnapshot | null = null;
  let past: ComposerHistorySnapshot[] = [];
  let future: ComposerHistorySnapshot[] = [];
  let lastEditKind: EditKind | null = null;
  let lastEditCaret: number | null = null;
  let lastEditAt = 0;
  let disposed = false;

  const retainedLocalAttachmentUris = (): ReadonlySet<string> => {
    const uris = new Set<string>();
    const collect = (list: readonly ComposerHistorySnapshot[]) => {
      for (const entry of list) {
        for (const file of entry.files) {
          if (file.kind !== 'contact' && localAttachmentURI(file.uri)) {
            uris.add(file.uri);
          }
        }
      }
    };
    collect(past);
    collect(future);
    return uris;
  };
  activeHistoryRetention.add(retainedLocalAttachmentUris);

  const pushBounded = (stack: ComposerHistorySnapshot[], entry: ComposerHistorySnapshot) => {
    stack.push(entry);
    if (stack.length > maxEntries) {
      stack.splice(0, stack.length - maxEntries);
    }
  };

  function reset(snapshot: ComposerHistorySnapshot): void {
    currentSnapshot = cloneSnapshot(snapshot);
    past = [];
    future = [];
    lastEditKind = null;
    lastEditCaret = currentSnapshot.caret ?? currentSnapshot.text.length;
    lastEditAt = 0;
  }

  function sync(
    next: ComposerHistorySnapshot,
    syncOptions?: { discrete?: boolean },
  ): boolean {
    if (disposed) return false;
    if (!currentSnapshot) {
      reset(next);
      return false;
    }
    if (sameComposerHistorySnapshot(currentSnapshot, next)) {
      if (next.caret !== undefined) currentSnapshot.caret = next.caret;
      return false;
    }

    const prev = currentSnapshot;
    const diff = diffText(prev.text, next.text);
    const structureChanged =
      !sameReferences(prev.references, next.references) || !sameFiles(prev.files, next.files);
    const kind: EditKind =
      syncOptions?.discrete || structureChanged ? 'discrete' : classifyPlainTextEdit(diff);
    const timestamp = now();

    // Unbatched paired writes (e.g. `setDocument(text)` immediately followed by `attachments.set(files)`
    // in the same synchronous tick) produce a half-updated intermediate snapshot. Fold the second write
    // into `currentSnapshot` rather than pushing the torn intermediate state onto `past`.
    const sameTickStructuralPair =
      structureChanged &&
      prev.text === next.text &&
      past.length > 0 &&
      future.length === 0 &&
      timestamp === lastEditAt &&
      past[past.length - 1]!.text !== next.text;

    if (sameTickStructuralPair) {
      currentSnapshot = cloneSnapshot({
        ...next,
        caret: next.caret ?? prev.caret,
      });
      lastEditKind = 'discrete';
      return true;
    }

    const contiguous =
      lastEditCaret !== null &&
      ((kind === 'insert' && diff.prefix === lastEditCaret) ||
        (kind === 'delete' && diff.beforeCaret === lastEditCaret));

    const canCoalesce =
      kind !== 'discrete' &&
      kind === lastEditKind &&
      contiguous &&
      past.length > 0 &&
      future.length === 0 &&
      timestamp - lastEditAt <= coalesceMs;

    const nextEntry = cloneSnapshot({
      ...next,
      caret: next.caret ?? diff.afterCaret,
    });

    if (canCoalesce) {
      currentSnapshot = nextEntry;
      lastEditCaret = diff.afterCaret;
      lastEditAt = timestamp;
      return true;
    }

    const beforeEntry = cloneSnapshot({
      ...prev,
      caret: prev.caret ?? diff.beforeCaret,
    });
    pushBounded(past, beforeEntry);
    future = [];
    currentSnapshot = nextEntry;
    lastEditKind = kind;
    lastEditCaret = diff.afterCaret;
    lastEditAt = timestamp;
    return true;
  }

  function undo(): ComposerHistorySnapshot | null {
    if (disposed || past.length === 0 || !currentSnapshot) return null;
    const target = past.pop()!;
    pushBounded(future, cloneSnapshot(currentSnapshot));
    currentSnapshot = cloneSnapshot(target);
    lastEditKind = null;
    lastEditCaret = currentSnapshot.caret ?? currentSnapshot.text.length;
    lastEditAt = 0;
    return cloneSnapshot(currentSnapshot);
  }

  function redo(): ComposerHistorySnapshot | null {
    if (disposed || future.length === 0 || !currentSnapshot) return null;
    const target = future.pop()!;
    pushBounded(past, cloneSnapshot(currentSnapshot));
    currentSnapshot = cloneSnapshot(target);
    lastEditKind = null;
    lastEditCaret = currentSnapshot.caret ?? currentSnapshot.text.length;
    lastEditAt = 0;
    return cloneSnapshot(currentSnapshot);
  }

  function dispose(): void {
    disposed = true;
    past = [];
    future = [];
    currentSnapshot = null;
    activeHistoryRetention.delete(retainedLocalAttachmentUris);
  }

  return {
    current: () => (currentSnapshot ? cloneSnapshot(currentSnapshot) : null),
    canUndo: () => past.length > 0,
    canRedo: () => future.length > 0,
    peekUndo: () => (past.length > 0 ? cloneSnapshot(past[past.length - 1]!) : null),
    peekRedo: () => (future.length > 0 ? cloneSnapshot(future[future.length - 1]!) : null),
    reset,
    sync,
    undo,
    redo,
    dispose,
  };
}
