import { unique } from 'radashi';
import { record, rowsFrom, text, type RuntimeEvent } from './model';

type Domain = 'questions' | 'permissions';
export type ProjectsBlockingDomain = { known: boolean; unknownSessions: ReadonlySet<string>; bySession: Readonly<Record<string, readonly string[]>> };
type ProjectsBlockingDirectory = Record<Domain, ProjectsBlockingDomain>;
export type ProjectsBlockingSnapshot = Readonly<Record<string, ProjectsBlockingDirectory>>;
export type ProjectsAttentionRequest = (path: string) => Promise<unknown>;

const unknownDomain: ProjectsBlockingDomain = { known: false, unknownSessions: new Set(), bySession: {} }, emptyDir: ProjectsBlockingDirectory = { questions: unknownDomain, permissions: unknownDomain };
const domains: Domain[] = ['questions', 'permissions'], normDir = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
const blockingEvents = new Set(['form.created', 'form.replied', 'form.cancelled', 'question.asked', 'question.replied', 'question.rejected', 'permission.asked', 'permission.replied', 'session.moved', 'location.shutdown', 'server.instance.disposed']);
export const isProjectsBlockingEvent = (e: RuntimeEvent) => e.key === 'global' && blockingEvents.has(e.type);
export const isProjectsBlockingRefreshEvent = (e: RuntimeEvent) => e.key === 'global' && ['reconnected', 'server.connected', 'global.disposed'].includes(e.type);
export const projectsBlockingSessionID = (e: RuntimeEvent) => text(record(e.body.form ?? e.body).sessionID) || text(record(e.body.form ?? e.body).sessionId);
export function readProjectsBlocking(snapshot: ProjectsBlockingSnapshot, directory: string, sessionID: string) {
  const { questions, permissions } = snapshot[normDir(directory)] ?? emptyDir;
  return { hasPendingQuestion: (questions.bySession[sessionID]?.length ?? 0) > 0, hasPendingPermission: (permissions.bySession[sessionID]?.length ?? 0) > 0, questionsKnown: questions.known && !questions.unknownSessions.has(sessionID), permissionsKnown: permissions.known && !permissions.unknownSessions.has(sessionID) };
}

/** Location-level authority, independent of the bounded session catalog and viewed/unread state. */
export function createProjectsBlocking(changed: (snapshot: ProjectsBlockingSnapshot) => void) {
  let snapshot: ProjectsBlockingSnapshot = {}, revision = 0, epoch = 0, flight: Promise<void> | undefined, again = false;
  const touched = new Map<string, number>(), sessionDirs = new Map<string, string>(), moveRevs = new Map<string, number>(), dirClocks = new Map<string, number>(), shutdownClocks = new Map<string, number>(), eventClocks = new Map<string, number>();
  const seenEvents = new Set<string>(), resolvedReqs = new Set<string>(), reqChanges = new Map<string, Map<string, { sessionID: string; id: string; pending: boolean; revision: number }>>();
  const keyOf = (...parts: unknown[]) => JSON.stringify(parts);
  const publish = (next: ProjectsBlockingSnapshot) => { if (next !== snapshot) { snapshot = next; changed(next); } };
  const touch = (d: string, dom: Domain, sid: string) => touched.set(keyOf(d, dom, sid), ++revision);
  const put = (d: string, dom: Domain, val: ProjectsBlockingDomain) => { const old = snapshot[d] ?? emptyDir; if (val !== old[dom]) publish({ ...snapshot, [d]: { ...old, [dom]: val } }); };
  const removeDir = (d: string) => { for (const dom of domains) touch(d, dom, '*'); if (snapshot[d]) { const next = { ...snapshot }; delete next[d]; publish(next); } };
  function moveSession(sid: string, dest: string) {
    sessionDirs.set(sid, dest); moveRevs.set(sid, ++revision);
    for (const [d, bucket] of Object.entries(snapshot)) if (d !== dest) for (const dom of domains) {
      touch(d, dom, sid); const ids = bucket[dom].bySession[sid]; if (!ids) continue;
      const bySession = { ...bucket[dom].bySession }; delete bySession[sid]; put(d, dom, { ...bucket[dom], bySession });
      const target = snapshot[dest]?.[dom] ?? unknownDomain;
      put(dest, dom, { ...target, bySession: { ...target.bySession, [sid]: unique([...(target.bySession[sid] ?? []), ...ids]) } }); touch(dest, dom, sid);
    }
  }
  function accept(event: RuntimeEvent, knownDirectory?: string) {
    if (!isProjectsBlockingEvent(event) || (event.id && seenEvents.has(event.id))) return;
    const remember = () => { if (event.id) { seenEvents.add(event.id); if (seenEvents.size > 1000) seenEvents.delete(seenEvents.values().next().value!); } };
    const body = record(event.body.form ?? event.body), sid = text(body.sessionID) || text(body.sessionId);
    if (event.type === 'session.moved') {
      const dest = text(record(event.body.location).directory), oldClock = eventClocks.get(`move:${sid}`);
      if (event.created !== undefined && oldClock !== undefined && event.created <= oldClock) return;
      if (sid && dest) { remember(); if (event.created !== undefined) eventClocks.set(`move:${sid}`, event.created); moveSession(sid, normDir(dest)); }
      return;
    }
    const rawDir = event.directory || text(body.directory) || knownDirectory; if (!rawDir) return;
    const dir = normDir(rawDir);
    if (event.type === 'location.shutdown' || event.type === 'server.instance.disposed') {
      if (event.created !== undefined && event.created < (dirClocks.get(dir) ?? -Infinity)) return;
      remember(); if (event.created !== undefined) shutdownClocks.set(dir, event.created); removeDir(dir); return;
    }
    if (!sid || dir !== (sessionDirs.get(sid) ?? (knownDirectory ? normDir(knownDirectory) : dir))) return;
    if (event.created !== undefined && event.created <= (shutdownClocks.get(dir) ?? -Infinity)) return;
    const dom: Domain = event.type.startsWith('permission.') ? 'permissions' : 'questions', created = event.type === 'form.created' || event.type === 'question.asked' || event.type === 'permission.asked';
    const id = created ? text(body.id) : text(body.requestID) || text(body.id);
    if (!id || (event.type === 'form.created' && record(body.metadata).kind !== 'question')) return;
    const reqKey = keyOf(dom, sid, id), clockKey = keyOf(dir, dom, sid, id);
    if ((created && resolvedReqs.has(reqKey)) || (event.created !== undefined && event.created < (eventClocks.get(clockKey) ?? -Infinity))) return;
    if (event.created !== undefined) { eventClocks.set(clockKey, event.created); dirClocks.set(dir, Math.max(event.created, dirClocks.get(dir) ?? -Infinity)); }
    const cKey = keyOf(dir, dom), changes = reqChanges.get(cKey) ?? new Map();
    if (created && changes.get(clockKey)?.pending === false) return;
    remember(); if (!created) resolvedReqs.add(reqKey); sessionDirs.set(sid, dir);
    const old = snapshot[dir]?.[dom] ?? unknownDomain, prev = old.bySession[sid] ?? [];
    touch(dir, dom, sid); changes.set(clockKey, { sessionID: sid, id, pending: created, revision }); reqChanges.set(cKey, changes);
    const ids = created ? (prev.includes(id) ? prev : [...prev, id]) : prev.filter(i => i !== id);
    if (ids === prev || (ids.length === prev.length && ids.every((i, idx) => i === prev[idx]))) return;
    const bySession = { ...old.bySession }; if (ids.length) bySession[sid] = ids; else delete bySession[sid]; put(dir, dom, { ...old, bySession });
  }
  function apply(dir: string, dom: Domain, payload: unknown, started: number) {
    if ((touched.get(keyOf(dir, dom, '*')) ?? 0) > started) return;
    const bySession: Record<string, string[]> = {}, unknownSessions = new Set<string>();
    for (const row of rowsFrom(payload)) {
      const sid = text(row.sessionID) || text(row.sessionId); if (!sid) throw new Error('Invalid pending request session');
      const rowID = text(row.id), rowDir = text(record(row.location).directory) || text(row.directory);
      if (!rowID || (rowDir && normDir(rowDir) !== dir)) { unknownSessions.add(sid); continue; }
      if ((dom === 'questions' && record(row.metadata).kind !== 'question') || resolvedReqs.has(keyOf(dom, sid, rowID))) continue;
      if (sessionDirs.has(sid) && sessionDirs.get(sid) !== dir) { if ((moveRevs.get(sid) ?? 0) > started) continue; moveSession(sid, dir); } else sessionDirs.set(sid, dir);
      const ids = bySession[sid] ??= []; if (!ids.includes(rowID)) ids.push(rowID);
    }
    const old = snapshot[dir]?.[dom] ?? unknownDomain;
    for (const sid of unknownSessions) { const prior = old.bySession[sid]; if (prior) bySession[sid] = [...prior]; else delete bySession[sid]; }
    for (const c of reqChanges.get(keyOf(dir, dom))?.values() ?? []) {
      if (c.revision <= started && !unknownSessions.has(c.sessionID) && !bySession[c.sessionID]?.includes(c.id)) { c.pending = false; if (sessionDirs.get(c.sessionID) === dir) resolvedReqs.add(keyOf(dom, c.sessionID, c.id)); }
      if ((c.pending && c.revision <= started) || unknownSessions.has(c.sessionID)) continue;
      if (sessionDirs.has(c.sessionID) && sessionDirs.get(c.sessionID) !== dir) { delete bySession[c.sessionID]; continue; }
      const ids = bySession[c.sessionID] ?? [], next = c.pending ? unique([...ids, c.id]) : ids.filter(i => i !== c.id);
      if (next.length) bySession[c.sessionID] = next; else delete bySession[c.sessionID];
    }
    const same = old.known && unknownSessions.size === old.unknownSessions.size && [...unknownSessions].every(i => old.unknownSessions.has(i)) && Object.keys(bySession).length === Object.keys(old.bySession).length && Object.entries(bySession).every(([id, ids]) => ids.length === old.bySession[id]?.length && ids.every(i => old.bySession[id]!.includes(i)));
    if (!same) put(dir, dom, { known: true, unknownSessions, bySession });
  }
  const failed = (d: string, dom: Domain, started: number) => { if ((touched.get(keyOf(d, dom, '*')) ?? 0) <= started) { const old = snapshot[d]?.[dom] ?? unknownDomain; if (old.known) put(d, dom, { ...old, known: false }); } };
  async function refresh(send: ProjectsAttentionRequest, current: () => boolean) {
    if (!current()) return; if (flight) { again = true; return flight; }
    const cap = epoch, valid = () => cap === epoch && current();
    const next = (async () => {
      // A trigger during a round makes the follow-up re-read everything, so the superseded round sends nothing more.
      // Only once per flight, so a stream of triggers cannot starve the directory reads.
      let superseded = false;
      do {
        again = false; const invStart = revision; let dirs: string[];
        try { const res = await send('/api/debug/location'); if (!valid()) return; if (!Array.isArray(res) || res.some(r => !text(record(r).directory))) throw new Error('Invalid live Location inventory'); dirs = unique(res.map(r => normDir(text(record(r).directory)))); }
        catch { if (valid()) for (const d of Object.keys(snapshot)) for (const dom of domains) failed(d, dom, invStart); return; }
        if (again && !superseded) { superseded = true; continue; }
        const live = new Set(dirs);
        for (const d of Object.keys(snapshot)) if (!live.has(d) && domains.every(dom => (touched.get(keyOf(d, dom, '*')) ?? 0) <= invStart && Object.keys(snapshot[d]![dom].bySession).every(id => (touched.get(keyOf(d, dom, id)) ?? 0) <= invStart))) removeDir(d);
        let pos = 0;
        const worker = async () => {
          while (pos < dirs.length && valid() && (superseded || !again)) {
            const d = dirs[pos++]!; if (domains.some(dom => (touched.get(keyOf(d, dom, '*')) ?? 0) > invStart)) continue;
            await Promise.all(domains.map(async dom => { const s = revision; try { const res = await send(`${dom === 'questions' ? '/api/form' : '/api/permission/request'}?location%5Bdirectory%5D=${encodeURIComponent(d)}`); if (valid()) apply(d, dom, res, s); } catch { if (valid()) failed(d, dom, s); } }));
          }
        };
        await Promise.all([worker(), worker()]);
        if (again) superseded = true;
      } while (again && valid());
    })();
    flight = next; try { await next; } finally { if (flight === next) flight = undefined; }
  }
  const pause = () => { epoch++; flight = undefined; again = false; };
  const dispose = () => { pause(); for (const c of [touched, sessionDirs, moveRevs, dirClocks, shutdownClocks, eventClocks, seenEvents, resolvedReqs, reqChanges]) c.clear(); publish({}); };
  return { snapshot: () => snapshot, accept, refresh, pause, dispose };
}
