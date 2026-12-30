import { record, text, type CompiledSubmission, type Project, type Session } from './model';
import { createSessionOwnershipIndex } from '../ui/src/components/session/sidebar/sessionOwnership';
import { buildSessionMentionInstruction, type SessionMentionContext } from '../ui/src/composer/session-mention-instruction';
import { buildMentionRows } from '../ui/src/lib/composer-autocomplete/rows';
import { isVisibleGlobalSession } from '../ui/src/lib/session-retention-policy';
import type { ComposerAutocompleteListRow } from '../ui/src/lib/composer-autocomplete/types';
import { DRAFT_COMPOSER_REFERENCE_LIMITS } from '../ui/src/sync/input-draft-types';
import { rankFileMentionSearch, resolveFileMentionSearchQuery } from '../ui/src/lib/search/fileMentionSearch';
import { getWorkspacePaths, isBlankWorkspace, readSessionWorkspaceId } from '../ui/src/lib/workspacePaths';

export type ReferenceKind = 'file' | 'directory' | 'agent' | 'skill' | 'session' | 'paste';
export type ReferenceScope = { host: string; draft: string; directory: string };
export type ReferenceCandidate = {
  kind: ReferenceKind;
  value: string;
  label: string;
  directory?: string;
  workspaceId?: string;
  workspaceName?: string;
  workspacePaths?: string[];
  description?: string;
  scope?: ReferenceScope;
};
export type NativeReference = ReferenceCandidate & { start: number; end: number; display: string };
export type ReferenceDocument = { text: string; references: NativeReference[] };
export type ScopedReferenceDocument = ReferenceDocument & { scope: ReferenceScope };
export type ReferenceSearchState = { rows: ReferenceCandidate[]; busy: boolean; failed: boolean };
export type MixedReferenceRow = { candidate: ReferenceCandidate; presentation: ComposerAutocompleteListRow };
export type MixedReferenceSearchState = { rows: MixedReferenceRow[]; busy: boolean; failed: boolean };

export const referenceKinds: ReferenceKind[] = ['file', 'directory', 'agent', 'skill', 'session', 'paste'];
const limit = 12, normSlash = (p: string) => p.replace(/\\/g, '/'), isPathKind = (k: ReferenceKind) => k === 'file' || k === 'directory';
export const sameReferenceScope = (a: ReferenceScope, b: ReferenceScope) => a.host === b.host && a.draft === b.draft && a.directory === b.directory;
const isScopeValid = (s: ReferenceScope, requireDirectory = true) => !!(s.host && s.draft && (!requireDirectory || s.directory)), stampScope = (rows: ReferenceCandidate[], scope: ReferenceScope) => rows.map(c => ({ ...c, scope: { ...scope } }));

/** Explicit sidecars only: arbitrary @ text never becomes an attachment or skill. */
export function validateNativeReferences(document: ReferenceDocument): NativeReference[] {
  if (document.references.length > 64) throw new Error('native-reference-limit');
  const references = [...document.references].sort((a, b) => a.start - b.start);
  let end = 0;
  for (const r of references) {
    if (!referenceKinds.includes(r.kind) || !r.value || !Number.isInteger(r.start) || !Number.isInteger(r.end) || r.start < end || r.start < 0 || r.end <= r.start || r.end > document.text.length || document.text.slice(r.start, r.end) !== r.display || r.display !== (r.kind === 'paste' ? `[${r.label}]` : `@${r.label}`) || (r.kind !== 'paste' && /[\u0000-\u001f]/.test(r.value)) || (r.kind === 'paste' && r.value.length > DRAFT_COMPOSER_REFERENCE_LIMITS.pastePayloadLength) || (r.kind === 'skill' && /[\s\]]/.test(r.value))) throw new Error('native-reference-invalid');
    end = r.end;
  }
  return references;
}
function diffBounds(before: string, next: string) {
  let start = 0, oldEnd = before.length, newEnd = next.length;
  while (start < oldEnd && start < newEnd && before[start] === next[start]) start++;
  while (oldEnd > start && newEnd > start && before[oldEnd - 1] === next[newEnd - 1]) { oldEnd--; newEnd--; }
  return { start, oldEnd, newEnd };
}
const shiftRefs = (refs: NativeReference[], start: number, oldEnd: number, delta: number) => refs.flatMap(r => r.end <= start ? [r] : r.start >= oldEnd ? [{ ...r, start: r.start + delta, end: r.end + delta }] : []);
/** A chip survives while each neighbor is a boundary or the one it already had (restored prose may use punctuation). */
const rebaseNativeReferences = (doc: ReferenceDocument, next: string, start: number, oldEnd: number, newEnd: number): ReferenceDocument => ({ text: next, references: doc.references.flatMap(r => shiftRefs([r], start, oldEnd, newEnd - oldEnd).filter(s => (!s.start || /\s/.test(next[s.start - 1]) || next[s.start - 1] === doc.text[r.start - 1]) && (s.end === next.length || /\s/.test(next[s.end]) || next[s.end] === doc.text[r.end]))) });
/** Native Input reports the entire value. Rebase an unchanged suffix; editing a chip removes its semantics. */
export const editNativeReferences = (doc: ReferenceDocument, next: string): ReferenceDocument => { const refs = validateNativeReferences(doc), { start, oldEnd, newEnd } = diffBounds(doc.text, next); return rebaseNativeReferences({ text: doc.text, references: refs }, next, start, oldEnd, newEnd); };
export const replaceNativeReferenceText = (doc: ReferenceDocument, start: number, end: number, replacement: string): ReferenceDocument => rebaseNativeReferences(doc, doc.text.slice(0, start) + replacement + doc.text.slice(end), start, end, start + replacement.length);
/** Expand an actual Input deletion to whole referenced runs; ordinary edits remain literal. */
export function normalizeNativeReferenceDeletion(document: { text: string; references: readonly NativeReference[] }, next: string): { text: string; caret: number } | null {
  const before = document.text; if (!document.references.length || next.length >= before.length) return null;
  const { start, oldEnd, newEnd } = diffBounds(before, next); if (newEnd !== start) return null;
  let from = start, to = oldEnd;
  for (const r of document.references) if (r.start < oldEnd && r.end > start && before.slice(r.start, r.end) === r.display) { from = Math.min(from, r.start); to = Math.max(to, r.end); }
  return from === start && to === oldEnd ? null : { text: before.slice(0, from) + before.slice(to), caret: from };
}
type TextRange = { start: number; end: number };
/**
 * Keeps the caret out of chip interiors. A collapsed caret jumps to the chip edge in its travel
 * direction (nearest edge when the previous caret is unknown); range endpoints widen to whole chips.
 * Returns `null` when `next` is already valid.
 */
export function snapSelectionToChips(chips: readonly TextRange[], next: TextRange, previous?: TextRange | null): TextRange | null {
  const inside = (p: number) => chips.find(c => p > c.start && p < c.end);
  if (next.start === next.end) {
    const chip = inside(next.start); if (!chip) return null;
    const from = previous && previous.start === previous.end ? previous.start : undefined;
    const pos = from !== undefined && from <= chip.start ? chip.end : from !== undefined && from >= chip.end ? chip.start : next.start - chip.start <= chip.end - next.start ? chip.start : chip.end;
    return { start: pos, end: pos };
  }
  const head = inside(next.start), tail = inside(next.end);
  return head || tail ? { start: head ? head.start : next.start, end: tail ? tail.end : next.end } : null;
}
export function insertNativeReference(document: ReferenceDocument, candidate: ReferenceCandidate, start = document.text.length, end = start): ReferenceDocument {
  validateNativeReferences(document);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > document.text.length) throw new Error('native-reference-range');
  const display = `@${candidate.label}`, lead = start && !/\s/.test(document.text[start - 1]) ? ' ' : '', trail = end === document.text.length || !/\s/.test(document.text[end]) ? ' ' : '', replacement = lead + display + trail;
  const result = { text: document.text.slice(0, start) + replacement + document.text.slice(end), references: [...shiftRefs(document.references, start, end, replacement.length - (end - start)), { ...candidate, start: start + lead.length, end: start + lead.length + display.length, display }] };
  validateNativeReferences(result); return result;
}
export const nativeReferenceTrigger = (value: string): { start: number; end: number; query: string } | null => { const m = /(?:^|\s)@([^\s@]*)$/.exec(value); return m ? { start: value.length - m[1].length - 1, end: value.length, query: m[1] } : null; };
export const referenceRoute = (kind: ReferenceKind, directory: string, query: string, max = limit): string => {
  const loc = `location%5Bdirectory%5D=${encodeURIComponent(directory)}`;
  return isPathKind(kind) ? `/api/fs/find?${loc}&query=${encodeURIComponent(query)}&type=${kind}&limit=${max}` : kind === 'session' ? `/api/session?search=${encodeURIComponent(query)}&limit=${max}&order=desc&archived=false` : `/api/${kind}?${loc}`;
};
export function referenceCandidates(kind: ReferenceKind, response: unknown, query: string, directory: string, max = limit): ReferenceCandidate[] {
  const payload = record(response).data ?? response;
  // Session.list returns {items,next}; fs/agent/skill use {location,data}.
  const rows = Array.isArray(payload) ? payload : record(payload).items;
  if (!Array.isArray(rows)) throw new Error('native-reference-catalog-invalid');
  const result: ReferenceCandidate[] = [], needle = query.toLowerCase();
  for (const entry of rows) {
    const row = record(entry);
    if (kind === 'agent' && (row.hidden === true || row.mode === 'primary') || isPathKind(kind) && row.type !== kind) continue;
    if (kind === 'session' && !isVisibleGlobalSession({ title: text(row.title), metadata: record(row.metadata), fork: row.fork }, { includeChildren: true })) continue;
    const value = text(isPathKind(kind) ? row.path : kind === 'agent' ? row.name : row.id), label = kind === 'session' ? text(row.title) || value : kind === 'skill' ? text(row.name) || value : value;
    if (!value || (!`${value} ${label}`.toLowerCase().includes(needle) && !isPathKind(kind) && kind !== 'session')) continue;
    const workspaceId = kind === 'session' ? readSessionWorkspaceId({ metadata: row.metadata }) ?? undefined : undefined;
    result.push({
      kind,
      value,
      label,
      ...(kind === 'session'
        ? {
            directory: text(record(row.location).directory) || text(row.directory) || directory,
            ...(workspaceId ? { workspaceId } : {}),
          }
        : {}),
      description: text(row.description),
    });
    if (result.length === max) break;
  }
  return result;
}

/** Build local session reference candidates enriched with authoritative Yuri project/workspace ownership. */
export function localSessionReferenceCandidates(
  sessions: readonly Session[],
  projects: readonly Project[],
  currentSessionID?: string,
): ReferenceCandidate[] {
  const visible = sessions.filter(s => s.id && s.id !== currentSessionID);
  if (!visible.length) return [];
  const projectById = new Map(projects.map(p => [p.id, p]));
  const registry = projects.map(p => ({ id: p.id, normalizedPath: p.path, paths: p.paths }));
  const ownership = createSessionOwnershipIndex(visible, registry, new Map(), false);
  return visible.map(s => {
    const owner = ownership.bySessionId.get(s.id);
    const project = owner ? projectById.get(owner.projectId) : undefined;
    const workspaceId = project?.id ?? readSessionWorkspaceId(s) ?? undefined;
    const workspaceName = project?.name?.trim() || project?.label?.trim() || undefined;
    const attached = project ? getWorkspacePaths(project) : [];
    const workspacePaths = project && (attached.length > 1 || isBlankWorkspace(project)) ? attached : undefined;
    return {
      kind: 'session' as const,
      value: s.id,
      label: s.title || s.id,
      directory: s.directory,
      ...(workspaceId ? { workspaceId } : {}),
      ...(workspaceName ? { workspaceName } : {}),
      ...(workspacePaths ? { workspacePaths } : {}),
    };
  });
}
const createSearchDebounce = (delay: number) => {
  let generation = 0, timer: ReturnType<typeof setTimeout> | undefined;
  return { cancel: () => { generation++; clearTimeout(timer); timer = undefined; }, schedule: (fn: (v: number) => void) => { const v = generation; timer = setTimeout(() => fn(v), delay); return v; }, current: (v: number) => v === generation };
};

/** One mounted picker, one active domain, one debounced request. close/update fence every stale completion. */
export function createReferenceSearch(send: (path: string) => Promise<unknown>, publish: (state: ReferenceSearchState) => void, delay = 250) {
  const gate = createSearchDebounce(delay);
  let active: { scope: ReferenceScope; kind: ReferenceKind; query: string } | undefined, catalog: { scope: ReferenceScope; kind: ReferenceKind; data: unknown } | undefined;
  const reset = (emit: boolean) => { gate.cancel(); active = catalog = undefined; if (emit) publish({ rows: [], busy: false, failed: false }); };
  function update(scope: ReferenceScope, kind: ReferenceKind, query: string, open: boolean) {
    gate.cancel(); if (!open || !isScopeValid(scope)) { reset(true); return; }
    if (!active || !sameReferenceScope(active.scope, scope) || active.kind !== kind) catalog = undefined;
    active = { scope: { ...scope }, kind, query }; publish({ rows: [], busy: true, failed: false });
    gate.schedule(version => { void (async () => {
      try {
        const data = catalog?.data ?? await send(referenceRoute(kind, scope.directory, query)); if (!gate.current(version)) return;
        const rows = stampScope(referenceCandidates(kind, data, query, scope.directory), scope);
        if (kind === 'agent' || kind === 'skill') {
          const payload = record(data).data ?? data;
          // Skill.list includes entire SKILL.md bodies; the picker never retains them.
          catalog = { scope: { ...scope }, kind, data: { data: Array.isArray(payload) ? payload.map(e => { const r = record(e); return { id: r.id, name: r.name, description: r.description, hidden: r.hidden, mode: r.mode }; }) : payload } };
        }
        publish({ rows, busy: false, failed: false });
      } catch { if (gate.current(version)) publish({ rows: [], busy: false, failed: true }); }
    })(); });
  }
  return { update, close: () => reset(true), dispose: () => reset(false) };
}

/** Web's exact joint title/description tiers, ten non-chat slots and flat path order. No React/DOM imports. */
export function mixedReferenceRows(
  candidates: readonly ReferenceCandidate[],
  query: string,
  options?: { recentFiles?: readonly ReferenceCandidate[] },
): MixedReferenceRow[] {
  const byRow = new Map<string, ReferenceCandidate>(), skills: Array<{ name: string; scope: string; description?: string }> = [], agents: Array<{ name: string; description?: string }> = [], sessions: Array<{ id: string; title: string; directory?: string }> = [], paths: Array<{ path: string; name: string; relativePath: string; extension?: string; isDirectory: boolean }> = [];
  const rawRecent: Array<{ path: string; name: string; relativePath: string; extension?: string; isDirectory: boolean; candidate: ReferenceCandidate }> = [];
  const seenRecent = new Set<string>();
  for (const c of options?.recentFiles ?? []) {
    if (!isPathKind(c.kind) || !c.value) continue;
    const path = normSlash(c.value);
    if (seenRecent.has(path)) continue;
    seenRecent.add(path);
    const root = c.scope ? normSlash(c.scope.directory).replace(/\/$/, '') : undefined;
    const relativePath = root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
    const name = path.replace(/\/$/, '').split('/').pop() || path;
    rawRecent.push({ path, name, relativePath, extension: name.includes('.') ? name.split('.').pop()?.toLowerCase() : undefined, isDirectory: c.kind === 'directory', candidate: c });
  }
  const rankedRecent = rankFileMentionSearch(rawRecent, query, { limit: 6 });
  const recentPaths = new Set<string>();
  for (const item of rankedRecent) {
    recentPaths.add(item.path);
    recentPaths.add(item.relativePath);
    byRow.set(`recent:${item.path}`, item.candidate);
  }
  for (const c of candidates) {
    if (c.kind === 'skill') { byRow.set(`skill:${c.value}-native`, c); skills.push({ name: c.value, scope: 'native', description: c.description }); }
    else if (c.kind === 'agent') { byRow.set(`agent:${c.value}`, c); agents.push({ name: c.value, description: c.description }); }
    else if (c.kind === 'session') { byRow.set(`session:${c.value}`, c); sessions.push({ id: c.value, title: c.label, directory: c.directory }); }
    else {
      const path = normSlash(c.value), root = c.scope ? normSlash(c.scope.directory).replace(/\/$/, '') : undefined, relativePath = root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path, name = path.replace(/\/$/, '').split('/').pop() || path, rowID = `file:${path}`, existing = byRow.get(rowID);
      if (recentPaths.has(path) || recentPaths.has(relativePath)) continue;
      // One physical path is one row; a directory result wins a duplicate file result, as on Web.
      if (existing && (existing.kind === 'directory' || c.kind !== 'directory')) continue;
      if (existing) paths.splice(paths.findIndex(item => item.path === path), 1);
      byRow.set(rowID, c); paths.push({ path, name, relativePath, extension: name.includes('.') ? name.split('.').pop()?.toLowerCase() : undefined, isDirectory: c.kind === 'directory' });
    }
  }
  return buildMentionRows({ skills, agents, sessions, recentFiles: rankedRecent, pathHits: rankFileMentionSearch(paths, query, { limit: 20 }), searchQuery: query, untitledSession: '', skillBadge: '', sessionBadge: '' }).flatMap(presentation => { const candidate = byRow.get(presentation.id); return candidate ? [{ candidate, presentation }] : []; });
}

export type MixedReferenceSearchExtras = {
  recentFiles?: (scope: ReferenceScope) => readonly ReferenceCandidate[];
  localSessions?: (scope: ReferenceScope, currentSessionID?: string) => readonly ReferenceCandidate[];
  /** Restrict `@` search strictly to sessions (used by Assistant contact mode). */
  sessionOnly?: boolean;
};

/** A single mounted mixed surface. Catalogs are metadata-only, one scope, at most two bounded entries. */
export function createMixedReferenceSearch(
  send: (path: string) => Promise<unknown>,
  publish: (state: MixedReferenceSearchState) => void,
  delay = 180,
  extras?: MixedReferenceSearchExtras,
) {
  const sessionOnly = extras?.sessionOnly === true;
  const gate = createSearchDebounce(delay), catalogs: Partial<Record<'agent' | 'skill', { entries?: ReferenceCandidate[]; flight?: Promise<unknown> }>> = {};
  let scope: ReferenceScope | undefined, scopeVersion = 0, opened = false, disposed = false;
  const valid = (v: number) => !disposed && opened && gate.current(v);
  async function catalog(kind: 'agent' | 'skill', at: ReferenceScope, epoch: number): Promise<ReferenceCandidate[] | null> {
    const entry = catalogs[kind] ?? (catalogs[kind] = {}); if (entry.entries) return entry.entries;
    const response = await (entry.flight ??= send(referenceRoute(kind, at.directory, '')));
    // A closed surface never even enumerates a late catalog response.
    if (disposed || !opened || epoch !== scopeVersion) return null;
    if (!entry.entries) {
      const payload = record(response).data ?? response;
      if (!Array.isArray(payload) || payload.length > 2048) throw new Error('native-reference-catalog-limit');
      entry.entries = stampScope(referenceCandidates(kind, response, '', at.directory, 2048).map(c => ({ ...c, description: c.description?.slice(0, 2048) })), at); entry.flight = undefined;
    }
    return entry.entries;
  }
  function close() {
    gate.cancel(); opened = false; scopeVersion++;
    // Retain only successful compact catalogs while mounted; never hold raw SKILL.md bodies after dismissal.
    if (!catalogs.agent?.entries) delete catalogs.agent; if (!catalogs.skill?.entries) delete catalogs.skill;
    publish({ rows: [], busy: false, failed: false });
  }
  function update(at: ReferenceScope, query: string, open: boolean, currentSessionID?: string) {
    gate.cancel(); if (disposed) return; if (!open || !isScopeValid(at, !sessionOnly)) { close(); return; }
    if (!scope || !sameReferenceScope(scope, at)) { scopeVersion++; delete catalogs.agent; delete catalogs.skill; scope = { ...at }; }
    opened = true; const epoch = scopeVersion, captured = { ...at }, needle = query.trim(); publish({ rows: [], busy: true, failed: false });
    gate.schedule(version => {
      if (!valid(version)) return;
      const buckets: Partial<Record<ReferenceKind, ReferenceCandidate[]>> = {}, pathQuery = sessionOnly ? '' : resolveFileMentionSearchQuery(needle);
      let failed = false;
      const jobs: Array<{ kind: ReferenceKind; run: () => Promise<ReferenceCandidate[] | null> }> = [
        ...(sessionOnly ? [] : [{ kind: 'agent' as const, run: () => catalog('agent', captured, epoch) }, { kind: 'skill' as const, run: () => catalog('skill', captured, epoch) }]),
        { kind: 'session', run: async () => { const res = await send(referenceRoute('session', captured.directory, needle, needle ? 12 : 6)); return valid(version) ? referenceCandidates('session', res, '', captured.directory).filter(r => r.value !== currentSessionID).slice(0, needle ? 12 : 5) : null; } },
        ...(pathQuery ? (['file', 'directory'] as const).map(kind => ({ kind, run: async () => { const max = kind === 'file' ? 80 : 40, res = await send(referenceRoute(kind, captured.directory, pathQuery, max)); return valid(version) ? referenceCandidates(kind, res, '', captured.directory, max) : null; } })) : []),
      ];
      let pending = jobs.length;
      const emit = () => {
        if (!valid(version)) return;
        const recentFiles = sessionOnly ? [] : stampScope([...(extras?.recentFiles?.(captured) ?? [])], captured);
        const extraSessions = stampScope([...(extras?.localSessions?.(captured, currentSessionID) ?? [])], captured).filter(r => r.kind === 'session' && r.value && r.value !== currentSessionID);
        const extraByID = new Map(extraSessions.map(r => [r.value, r]));
        const mergedSessions: ReferenceCandidate[] = [];
        const seenSession = new Set<string>();
        for (const row of [...(buckets.session ?? []), ...extraSessions]) {
          if (seenSession.has(row.value)) continue;
          seenSession.add(row.value);
          const extra = extraByID.get(row.value);
          if (extra && extra !== row) {
            mergedSessions.push({
              ...row,
              ...(row.workspaceId || extra.workspaceId ? { workspaceId: row.workspaceId ?? extra.workspaceId } : {}),
              ...(row.workspaceName || extra.workspaceName ? { workspaceName: row.workspaceName ?? extra.workspaceName } : {}),
              ...(row.workspacePaths || extra.workspacePaths ? { workspacePaths: row.workspacePaths ?? extra.workspacePaths } : {}),
            });
          } else {
            mergedSessions.push(row);
          }
        }
        const sessionList = needle ? mergedSessions : mergedSessions.slice(0, 5);
        /* Match Web source order before shared ranking; async response order never becomes a rank signal. */
        publish({
          rows: mixedReferenceRows(
            sessionOnly
              ? sessionList
              : [
                  ...(buckets.skill ?? []),
                  ...(buckets.agent ?? []),
                  ...sessionList,
                  ...(buckets.directory ?? []),
                  ...(buckets.file ?? []),
                ],
            needle,
            recentFiles.length ? { recentFiles } : undefined,
          ),
          busy: pending > 0,
          failed,
        });
      };
      for (const job of jobs) void job.run().then(rows => { if (valid(version) && rows) buckets[job.kind] = stampScope(rows, captured); }).catch(() => { if (valid(version)) { failed = true; if (job.kind === 'agent' || job.kind === 'skill') delete catalogs[job.kind]; } }).finally(() => { if (valid(version)) { pending--; emit(); } });
    });
  }
  return { update, close, dispose() { gate.cancel(); disposed = true; opened = false; scopeVersion++; delete catalogs.agent; delete catalogs.skill; scope = undefined; } };
}

function fileUri(path: string, directory: string): string {
  const norm = normSlash(path), abs = /^(?:\/|[a-zA-Z]:\/)/.test(norm) ? norm : `${normSlash(directory).replace(/\/$/, '')}/${norm}`, root = abs.startsWith('//') ? '//' : abs.startsWith('/') ? '/' : '', parts: string[] = [];
  for (const p of abs.slice(root.length).split('/')) { if (!p || p === '.') continue; if (p === '..') { if (parts.length && !/^[A-Za-z]:$/.test(parts.at(-1)!)) parts.pop(); } else parts.push(p); }
  const encoded = root + parts.map(p => /^[A-Za-z]:$/.test(p) ? p : encodeURIComponent(p)).join('/');
  return `file://${/^[A-Za-z]:/.test(encoded) ? '/' : ''}${encoded}`;
}
export function compileNativeReferences(document: ScopedReferenceDocument, scope: ReferenceScope, compiledText?: string): CompiledSubmission {
  if (!isScopeValid(scope)) throw new Error('native-reference-scope-invalid');
  const references = validateNativeReferences(document);
  if (!sameReferenceScope(document.scope, scope) || references.some(r => r.scope && !sameReferenceScope(r.scope, scope))) throw new Error('native-reference-scope-mismatch');
  const files: NonNullable<CompiledSubmission['files']> = [], agents: NonNullable<CompiledSubmission['agents']> = [], skills: NonNullable<CompiledSubmission['skills']> = [], sessions: SessionMentionContext[] = [], seen = new Set<string>();
  let cursor = 0, authored = '';
  for (const r of references) {
    authored += document.text.slice(cursor, r.start) + (r.kind === 'skill' ? `[skill:${r.value}]` : r.kind === 'agent' ? `@${r.value}` : r.kind === 'paste' ? r.value : r.display); cursor = r.end;
    if (r.kind === 'paste') continue;
    const key = `${r.kind}:${r.value}`; if (seen.has(key)) continue; seen.add(key);
    if (isPathKind(r.kind)) { const uri = fileUri(r.value, scope.directory); if (!files.some(f => f.kind !== 'contact' && f.uri === uri)) files.push({ uri, name: normSlash(r.value).replace(/\/$/, '').split('/').pop() }); }
    else if (r.kind === 'agent') agents.push({ name: r.value }); else if (r.kind === 'skill') skills.push({ id: r.value });
    else sessions.push({
      id: r.value,
      title: r.label,
      directory: r.directory || scope.directory,
      ...(r.workspaceId ? { workspaceId: r.workspaceId } : {}),
      ...(r.workspaceName ? { workspaceName: r.workspaceName } : {}),
      ...(r.workspacePaths ? { workspacePaths: r.workspacePaths } : {}),
      messages: [],
    });
  }
  authored = compiledText ?? (authored + document.text.slice(cursor));
  const instruction = buildSessionMentionInstruction(sessions);
  return { text: instruction ? `${authored}\n${instruction}` : authored, ...(files.length ? { files } : {}), ...(agents.length ? { agents } : {}), ...(skills.length ? { skills } : {}) };
}

/**
 * Assistant contact protocol (`contact-protocol.ts`): serialize confirmed session reference chips
 * as `@session:{"sessionID":...,"directory":...}` (or `@session:<id>` when directory is unknown).
 * Rejects every non-session reference kind.
 */
export function compileAssistantSessionReferences(document: ScopedReferenceDocument, scope: ReferenceScope): CompiledSubmission {
  if (!isScopeValid(scope, false)) throw new Error('native-reference-scope-invalid');
  const references = validateNativeReferences(document);
  if (!sameReferenceScope(document.scope, scope) || references.some(r => r.scope && !sameReferenceScope(r.scope, scope))) throw new Error('native-reference-scope-mismatch');
  let cursor = 0, rendered = '';
  for (const r of references) {
    if (r.kind !== 'session') throw new Error('Assistant references are not supported by this client');
    const dir = r.directory?.trim();
    const token = dir
      ? `@session:${JSON.stringify({ sessionID: r.value, directory: dir })}`
      : `@session:${r.value}`;
    rendered += document.text.slice(cursor, r.start) + token;
    cursor = r.end;
  }
  rendered += document.text.slice(cursor);
  return { text: rendered };
}
