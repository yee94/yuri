import { isImageFile } from '../ui/src/lib/toolHelpers';
import { errMsg, record } from './model';

export type ChangesSnapshot = { isClean: boolean; current?: string; tracking?: string | null; ahead?: number; behind?: number; oversized?: boolean; revision?: string; files: Array<{ path: string; index: string; working_dir: string }>; diffStats?: Record<string, { insertions: number; deletions: number }> };
export type HistoricalChange = { path: string; repoDirectory?: string; repoRelativePath?: string; patch?: string; before?: string; after?: string; isBinary?: boolean; additions?: number; deletions?: number; status?: 'added' | 'deleted' | 'modified' | 'renamed'; writeFallback?: boolean };
export type ChangesSource = ({ kind: 'workspace'; directory: string; workspaceDirectories?: readonly string[]; path?: string; staged?: boolean; targetLine?: number } | { kind: 'turn'; directory: string; sessionID: string; messageID: string; files: HistoricalChange[]; path?: string; targetLine?: number; revision?: string | number; loadFile?: (path: string) => Promise<HistoricalChange | undefined> }) & { remote?: import('./runtime').RemoteRuntimeTarget };
export type ChangesRead = (path: string) => Promise<unknown>;
export type PatchLine = { text: string; kind: 'meta' | 'context' | 'added' | 'removed'; oldLine: number | null; newLine: number | null };

const enc = encodeURIComponent;
let authorityRevision = 0;
/** One monotonic order for status dispatch and write completion, independent of wall-clock time. */
export const nextChangesAuthorityRevision = () => ++authorityRevision;
class DiffTooLarge extends Error {}
/** The turn recorded no authoritative body for this file; retrying the same read cannot produce one. */
export class HistoricalDiffUnavailable extends Error {}

export function relativeDiffPath(filePath: string, directory: string): string {
  const normFile = filePath.replace(/\\/g, '/').trim();
  const normDir = directory.replace(/\\/g, '/').replace(/\/+$/, '');
  if (normDir && normFile.startsWith(`${normDir}/`)) return normFile.slice(normDir.length + 1);
  return normFile;
}

/** Fallback diff body when the Host recorded no historical diff for a completed write tool. */
export function historicalWriteFallback(file: HistoricalChange | null | undefined): HistoricalChange | null {
  if (!file || file.writeFallback !== true || typeof file.after !== 'string') return null;
  const { patch: _patch, writeFallback: _fallback, ...rest } = file;
  return { ...rest, before: '', after: file.after, status: file.status ?? 'added' };
}

// Check before splitting a patch or creating DiffView's virtual rows and intraline data.
function requireBoundedDiff(raster: boolean, ...texts: string[]) {
  let units = 0, lines = 0;
  for (const text of texts) {
    if ((units += text.length) > 512 * 1024) throw new DiffTooLarge();
    // Historical raster data is decoded as a thumbnail rather than diffed as one line.
    if (raster && text.startsWith('data:image/')) continue;
    for (let start = 0; start < text.length;) {
      const nl = text.indexOf('\n', start);
      if ((nl < 0 ? text.length : nl) - start > 16 * 1024 || ++lines > 16_000) throw new DiffTooLarge();
      if (nl < 0) break;
      start = nl + 1;
    }
  }
}

function validHistoricalPatch(patch: string) {
  let hunks = 0, changed = false, oldRem = 0, newRem = 0;
  for (const line of patch.split('\n')) {
    const header = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?:.*)$/.exec(line);
    if (header) { if (oldRem || newRem) return false; hunks++; oldRem = header[1] === undefined ? 1 : Number(header[1]); newRem = header[2] === undefined ? 1 : Number(header[2]); }
    else if (oldRem || newRem) {
      if (line.startsWith(' ')) { oldRem--; newRem--; } else if (line.startsWith('-')) { oldRem--; changed = true; } else if (line.startsWith('+')) { newRem--; changed = true; }
      else if (!line.startsWith('\\ No newline at end of file')) return false;
      if (oldRem < 0 || newRem < 0) return false;
    } else if (hunks && /^[ +\-]/.test(line) && !/^(--- |\+\+\+ )/.test(line)) return false;
  }
  return hunks > 0 && changed && oldRem === 0 && newRem === 0;
}

function historicalBody(file: HistoricalChange): HistoricalChange | null {
  if (file.isBinary === true) return file;
  if (typeof file.patch === 'string' && file.patch.length) {
    requireBoundedDiff(false, file.patch);
    if (/^(Binary files .+ differ|GIT binary patch)$/m.test(file.patch)) return { ...file, isBinary: true };
    if (validHistoricalPatch(file.patch)) return file;
  }
  if (typeof file.before === 'string' && typeof file.after === 'string') {
    requireBoundedDiff(isImageFile(file.path), file.before, file.after);
    // An invalid patch must not outrank a complete text pair in DiffView.
    const { patch: _patch, ...pair } = file;
    return pair;
  }
  return null;
}

async function historicalFile(source: Extract<ChangesSource, { kind: 'turn' }>, path: string, read: ChangesRead, current: () => boolean): Promise<HistoricalChange> {
  const query = `directory=${enc(source.directory)}&messageID=${enc(source.messageID)}`;
  let body: Record<string, unknown> = {};
  try { body = record(await read(`/api/yuri/sessions/${enc(source.sessionID)}/changes?${query}&file=${enc(path)}`)); }
  catch (cause) { if (![404, 405, 501].includes(Number(record(cause).status))) throw cause; }
  let diff = record(body.diff);
  if (!current()) throw new Error('Historical read superseded');
  // Same narrow legacy Host fallback as sessionTurnChangesQueries, never Git.
  if (!body.diff || typeof body.diff !== 'object') {
    const legacy = record(await read(`/api/session/${enc(source.sessionID)}/diff?${query}`));
    diff = record(Array.isArray(legacy.data) ? legacy.data.find(v => record(v).file === path) : undefined);
  }
  if (diff.file !== path) throw new HistoricalDiffUnavailable('Historical diff body unavailable');
  const status = diff.status === 'added' || diff.status === 'deleted' || diff.status === 'modified' || diff.status === 'renamed' ? diff.status : undefined;
  return { path, ...(typeof diff.patch === 'string' ? { patch: diff.patch } : {}), ...(typeof diff.before === 'string' ? { before: diff.before } : {}), ...(typeof diff.after === 'string' ? { after: diff.after } : {}), ...(typeof diff.isBinary === 'boolean' ? { isBinary: diff.isBinary } : {}), ...(status ? { status } : {}) };
}

export function changesSnapshot(value: unknown): ChangesSnapshot {
  const body = record(value);
  if (typeof body.isClean !== 'boolean' || !Array.isArray(body.files)) throw new Error('Invalid Git status');
  const files = body.files.map(entry => {
    const f = record(entry);
    if (typeof f.path !== 'string' || typeof f.index !== 'string' || typeof f.working_dir !== 'string') throw new Error('Invalid Git file');
    return { path: f.path, index: f.index, working_dir: f.working_dir };
  });
  let diffStats: ChangesSnapshot['diffStats'];
  if (body.diffStats !== undefined) {
    diffStats = {};
    for (const [path, entry] of Object.entries(record(body.diffStats))) {
      const s = record(entry);
      if (typeof s.insertions !== 'number' || typeof s.deletions !== 'number' || !Number.isFinite(s.insertions) || !Number.isFinite(s.deletions)) throw new Error('Invalid Git statistics');
      diffStats[path] = { insertions: s.insertions, deletions: s.deletions };
    }
  }
  return { isClean: body.isClean, files, diffStats, ...(typeof body.current === 'string' ? { current: body.current } : {}), ...(typeof body.tracking === 'string' || body.tracking === null ? { tracking: body.tracking } : {}), ...(typeof body.ahead === 'number' ? { ahead: body.ahead } : {}), ...(typeof body.behind === 'number' ? { behind: body.behind } : {}), ...(typeof body.oversized === 'boolean' ? { oversized: body.oversized } : {}), ...(typeof body.revision === 'string' && body.revision ? { revision: body.revision } : {}) };
}

export function sameChangesSnapshot(prev: ChangesSnapshot | null | undefined, next: ChangesSnapshot | null): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  if (prev.revision && next.revision && prev.revision === next.revision) return true;
  if (
    prev.isClean !== next.isClean ||
    prev.current !== next.current ||
    prev.tracking !== next.tracking ||
    prev.ahead !== next.ahead ||
    prev.behind !== next.behind ||
    prev.oversized !== next.oversized ||
    prev.files.length !== next.files.length
  ) {
    return false;
  }
  for (let i = 0; i < prev.files.length; i++) {
    const a = prev.files[i]!;
    const b = next.files[i]!;
    if (a.path !== b.path || a.index !== b.index || a.working_dir !== b.working_dir) return false;
    const sa = prev.diffStats?.[a.path];
    const sb = next.diffStats?.[b.path];
    if ((sa?.insertions ?? 0) !== (sb?.insertions ?? 0) || (sa?.deletions ?? 0) !== (sb?.deletions ?? 0)) {
      return false;
    }
  }
  return true;
}

export function changeGroups(snapshot: ChangesSnapshot | null) {
  if (!snapshot || snapshot.isClean) return [];
  const files = [...new Map(snapshot.files.map(f => [f.path, f])).values()].sort((a, b) => a.path.localeCompare(b.path));
  return [true, false].map(staged => ({ staged, files: files.filter(f => { const idx = f.index.trim(), work = f.working_dir.trim(); return staged ? !!idx && idx !== '?' && idx !== '!' : (!!work && work !== '!') || idx === '?'; }) })).filter(g => g.files.length > 0);
}

export function patchLines(patch: string): PatchLine[] {
  let oldLine = 0, newLine = 0, hunk = false;
  return patch.split('\n').map(text => {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (header) { oldLine = Number(header[1]); newLine = Number(header[2]); hunk = true; } else if (text.startsWith('diff --git ')) hunk = false;
    if (!hunk || header || !/^[ +\-]/.test(text)) return { text, kind: 'meta', oldLine: null, newLine: null };
    return text.startsWith('+') ? { text, kind: 'added', oldLine: null, newLine: newLine++ } : text.startsWith('-') ? { text, kind: 'removed', oldLine: oldLine++, newLine: null } : { text, kind: 'context', oldLine: oldLine++, newLine: newLine++ };
  });
}

type ChangesState = { snapshot: ChangesSnapshot | null; statusAuthorityRevision: number; gitRepository: boolean | null; subRepositories: readonly string[]; loading: boolean; error: string; path: string; staged: boolean; diff: HistoricalChange | null; diffLoading: boolean; diffError: string; diffUnavailable: boolean; diffTooLarge: boolean };
const emptyDiff = { diff: null as HistoricalChange | null, diffLoading: false, diffError: '', diffUnavailable: false, diffTooLarge: false };
function parseSubRepositories(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0).map(entry => entry.trim()))];
}
/** A page-owned reader, not a second cache: close/Host/selection fences all awaits. */
export function createChangesReader(source: ChangesSource, read: ChangesRead, current: () => boolean = () => true, notify: () => void = () => {}) {
  let state: ChangesState = { snapshot: null, statusAuthorityRevision: 0, gitRepository: null, subRepositories: [], loading: false, error: '', path: '', staged: false, ...emptyDiff };
  let statusSerial = 0, diffSerial = 0;
  const update = (next: Partial<ChangesState>) => { state = { ...state, ...next }; notify(); };
  // A Host that rejects the historical request (400) or no longer has it (404) answers the same on retry.
  const unavailable = (cause: unknown) => source.kind === 'turn' && (cause instanceof HistoricalDiffUnavailable || [400, 404].includes(Number(record(cause).status)));
  async function refresh(options?: { silent?: boolean }): Promise<boolean> {
    if (!current() || source.kind === 'turn') return false;
    const silent = options?.silent === true && state.snapshot !== null && state.gitRepository !== false;
    if (silent && state.loading) return false;
    const serial = ++statusSerial, readRevision = nextChangesAuthorityRevision(), valid = () => current() && serial === statusSerial;
    const previous = state.snapshot;
    const since = silent && previous?.revision ? `&since=${enc(previous.revision)}` : '';
    if (!silent) update({ loading: true });
    try {
      const raw = await read(`/api/git/status?directory=${enc(source.directory)}${since}`);
      if (!valid()) return false;
      const body = record(raw);
      if (since && body.unchanged === true) {
        // Authoritative unchanged check: advance revision without replacing snapshot or re-rendering rows.
        if (state.error) update({ statusAuthorityRevision: readRevision, error: '' });
        else state = { ...state, statusAuthorityRevision: readRevision };
        return false;
      }
      if (body.isGitRepository === false && typeof body.isClean !== 'boolean') {
        const subRepositories = parseSubRepositories(body.subRepositories);
        if (subRepositories.length > 0) {
          update({ snapshot: null, statusAuthorityRevision: readRevision, gitRepository: false, subRepositories, error: '' });
          return false;
        }
      }
      const snapshot = changesSnapshot(raw);
      const changed = !sameChangesSnapshot(previous, snapshot);
      if (silent && !changed) {
        const synced = snapshot.revision && snapshot.revision !== previous?.revision
          ? { ...previous!, revision: snapshot.revision }
          : previous!;
        if (state.error) update({ snapshot: synced, statusAuthorityRevision: readRevision, gitRepository: true, subRepositories: [], error: '' });
        else state = { ...state, snapshot: synced, statusAuthorityRevision: readRevision, gitRepository: true, subRepositories: [] };
        return false;
      }
      update({ snapshot, statusAuthorityRevision: readRevision, gitRepository: true, subRepositories: [], error: '' });
      return changed;
    } catch (cause) {
      if (valid() && !silent) {
        update({ error: errMsg(cause) });
        // A status error alone never means "not Git" or an empty working tree.
        try { if (record(await read(`/api/git/check?directory=${enc(source.directory)}`)).isGitRepository === false && valid()) update({ gitRepository: false, subRepositories: [], snapshot: null, error: '' }); } catch { /* Preserve the original failed status and its prior snapshot. */ }
      }
      return false;
    } finally { if (valid() && !silent) update({ loading: false }); }
  }
  async function select(path: string, staged = false) {
    if (!current()) return;
    const serial = ++diffSerial, valid = () => current() && serial === diffSerial;
    update({ ...emptyDiff, path, staged, diff: state.path === path && state.staged === staged ? state.diff : null, diffLoading: true });
    try {
      let diff: HistoricalChange;
      if (source.kind === 'workspace') {
        const body = record(await read(`/api/git/file-diff?directory=${enc(source.directory)}&path=${enc(path)}&staged=${staged}`));
        if (typeof body.original !== 'string' || typeof body.modified !== 'string') throw new Error('Invalid Git file diff');
        if (body.isBinary !== true) requireBoundedDiff(false, body.original, body.modified);
        diff = { path, before: body.original, after: body.modified, isBinary: body.isBinary === true };
      } else {
        const file = source.files.find(f => f.path === path);
        if (!file) throw new HistoricalDiffUnavailable('Historical file unavailable');
        const available = historicalBody(file);
        if (available) {
          diff = available;
        } else {
          const queryPath = file.repoRelativePath ?? relativeDiffPath(path, source.directory);
          let hydrated: HistoricalChange | null = null;
          try {
            const loaded = await source.loadFile?.(path);
            hydrated = historicalBody(loaded ?? await historicalFile(source, queryPath, read, valid).then(d => ({ ...d, path })));
          } catch (cause) {
            if (!unavailable(cause)) throw cause;
          }
          const fallback = hydrated ? null : historicalWriteFallback(file);
          const body = hydrated ?? (fallback ? historicalBody(fallback) : null);
          if (!body || body.path !== path) throw new HistoricalDiffUnavailable('Historical diff body unavailable');
          diff = body;
        }
      }
      if (valid()) update({ diff, diffError: '' });
    } catch (cause) { if (valid()) update(cause instanceof DiffTooLarge ? { diff: null, diffTooLarge: true } : { diffError: errMsg(cause), diffUnavailable: unavailable(cause) }); }
    finally { if (valid()) update({ diffLoading: false }); }
  }
  return { source, current, state: () => state, refresh, select, retryDiff: () => select(state.path, state.staged), back: () => { diffSerial++; update({ path: '', ...emptyDiff }); }, cancel: () => { statusSerial++; diffSerial++; update({ loading: false, diffLoading: false }); } };
}
export type ChangesReader = ReturnType<typeof createChangesReader>;

/** NSH 0.4 patch refs index reconstructed side texts, while gutters retain source numbers. */
export function nativeSourceHunks<T extends { oldStart: number; newStart: number }>(hunks: readonly T[], patch?: string): T[] {
  if (!patch) return [...hunks];
  const lines = patchLines(patch), old = lines.flatMap(l => l.oldLine === null ? [] : [l.oldLine]), next = lines.flatMap(l => l.newLine === null ? [] : [l.newLine]);
  return hunks.map(h => ({ ...h, oldStart: old[h.oldStart] === undefined ? h.oldStart : old[h.oldStart] - 1, newStart: next[h.newStart] === undefined ? h.newStart : next[h.newStart] - 1 }));
}

/** NSH uses zero-based side lines; previews use one-based source lines. */
export function nativeChangeLocation(hunks: ReadonlyArray<{ index: number; oldStart: number; oldLines: number; newStart: number; newLines: number }>, targetLine?: number) {
  if (!hunks.length) return undefined;
  const line = targetLine === undefined ? undefined : Math.max(0, Math.trunc(targetLine) - 1);
  const hunk = line === undefined ? hunks[0] : hunks.find(h => (line >= h.newStart && line < h.newStart + h.newLines) || (line >= h.oldStart && line < h.oldStart + h.oldLines)) ?? hunks.reduce((a, b) => Math.abs(b.newStart - line) < Math.abs(a.newStart - line) ? b : a);
  return { index: hunk.index, line: (hunk.newLines > 0 ? hunk.newStart : hunk.oldStart) + 1 };
}
