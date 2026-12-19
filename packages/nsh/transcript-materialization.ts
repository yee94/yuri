import { messageFrom, record, type Message, type Row } from './model';
import { isSlimActivityPart } from '../ui/src/lib/slimActivityPart';

export type ActivityFillStatus = 'idle' | 'loading' | 'ready' | 'error';
export type ActivityFillOptions = { automatic?: boolean; retryErrorsOnly?: boolean };
export type ActivityMaterialization = { state: (ids: readonly string[]) => { loading: boolean; failed: boolean; empty: boolean }; request: (ids: readonly string[], options?: ActivityFillOptions) => Promise<void>; hasFailed?: () => boolean; retryFailed?: () => Promise<void> };

const slim = (part: Row) => isSlimActivityPart({ type: String(part.type || ''), slim: part.slim });
// Native v2 user records carry attachments in `files` (untyped entries), not in `content`.
const slimFile = (file: Row) => file.slim === true;
export const hasSlimActivity = (message: Message) => message.content?.some(slim) === true || message.files?.some(slimFile) === true;
const present = (v: unknown) => typeof v === 'string' ? v.trim().length > 0 : v != null;
const hasFileOutput = (file: Row) => present(file.url || file.uri || file.data || record(file.source).uri);
const hasActivityOutput = (message: Message): boolean => message.content?.some(p => p.type === 'reasoning' ? present(p.text) : p.type === 'file' ? hasFileOutput(p) : p.type === 'tool' && (present(record(p.state).output) || present(record(p.state).error) || Array.isArray(record(p.state).content) && (record(p.state).content as unknown[]).length > 0)) === true || message.files?.some(f => !slimFile(f) && hasFileOutput(f)) === true;

/** Exact Host reads accept native v2 records and the legacy info/parts envelope. */
export function materializedActivityMessage(payload: unknown, expected: Message, sessionID: string): Message {
  const body = record(record(payload).data ?? payload), info = record(body.info ?? body), parts = body.parts ?? body.content;
  if (info.id !== expected.id || info.sessionID && info.sessionID !== sessionID || !Array.isArray(parts)) throw new Error('Invalid exact activity message');
  const files = Array.isArray(body.files) ? body.files : [];
  if (parts.some(v => slim(record(v))) || files.some(v => slimFile(record(v)))) throw new Error('Exact activity message is still slim');
  const full = messageFrom({ ...info, parts }); if (!full) throw new Error('Invalid exact activity message');
  // Exact-fill owns bodies only. Existing ordered metadata and turn authority do not change.
  return { ...expected, text: full.text, reasoning: full.reasoning, content: full.content, tools: full.tools, files: full.files, cards: full.cards };
}
/** Session-owned two-read queue. Failed IDs survive row remounts; only explicit actions retry. */
export function createActivityMaterializer(deps: { current: () => boolean; message: (id: string) => Message | undefined; read: (id: string, expected: Message) => Promise<Message>; apply: (message: Message, expected: Message) => boolean; changed: () => void }) {
  type Job = { id: string; source: Message; epoch: number; resolve: () => void; promise: Promise<void> };
  const states = new Map<string, { status: ActivityFillStatus; empty?: boolean }>(), flights = new Map<string, Job>();
  let queue: Job[] = [], active = 0, epoch = 0;
  const publish = (id: string, status: ActivityFillStatus, empty = false) => { states.set(id, { status, empty }); deps.changed(); };
  function pump() {
    while (active < 2 && queue.length && deps.current()) {
      const job = queue.shift()!; if (job.epoch !== epoch) { job.resolve(); continue; }
      active++;
      void Promise.resolve().then(() => job.epoch === epoch && deps.current() ? deps.read(job.id, job.source) : undefined).then(full => {
        if (!full || job.epoch !== epoch || !deps.current()) return;
        if (!deps.apply(full, job.source)) { const cur = deps.message(job.id); publish(job.id, cur && !hasSlimActivity(cur) ? 'ready' : 'error'); return; }
        publish(job.id, 'ready', !hasActivityOutput(full));
      }).catch(() => { if (job.epoch === epoch && deps.current()) publish(job.id, 'error'); }).finally(() => { active--; if (flights.get(job.id) === job) flights.delete(job.id); job.resolve(); pump(); });
    }
  }
  function request(ids: readonly string[], options: ActivityFillOptions = {}): Promise<void> {
    if (!deps.current()) return Promise.resolve();
    const waiting: Promise<void>[] = [], added: Job[] = [], queued = options.automatic ? undefined : new Set(queue);
    for (const id of new Set(ids)) {
      const status = states.get(id)?.status, source = deps.message(id); if (!source) continue;
      if (!hasSlimActivity(source)) { const empty = !hasActivityOutput(source); if (status && (status !== 'ready' || states.get(id)?.empty !== empty)) publish(id, 'ready', empty); continue; }
      if (options.automatic && status === 'error' || options.retryErrorsOnly && status !== 'error') continue;
      const existing = flights.get(id); if (existing) { waiting.push(existing.promise); if (queued?.has(existing)) added.push(existing); continue; }
      let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }), job = { id, source, epoch, resolve, promise };
      flights.set(id, job); publish(id, 'loading'); added.push(job); waiting.push(promise);
    }
    const promoted = new Set(added); queue = options.automatic ? [...queue, ...added] : [...added, ...queue.filter(j => !promoted.has(j))];
    pump(); return Promise.all(waiting).then(() => {});
  }
  const failedIDs = (prune = false) => [...states].flatMap(([id, v]) => { if (v.status !== 'error') return []; const s = deps.message(id); if (s && hasSlimActivity(s)) return [id]; if (prune) states.delete(id); return []; });
  return {
    request, hasFailed: () => failedIDs(false).length > 0,
    retryFailed: () => { const ids = deps.current() ? failedIDs(true) : []; return ids.length ? request(ids, { retryErrorsOnly: true }) : Promise.resolve(); },
    cancel(clear = false) { epoch++; for (const j of flights.values()) { if (states.get(j.id)?.status === 'loading') states.delete(j.id); j.resolve(); } flights.clear(); queue = []; if (clear) states.clear(); deps.changed(); },
    state(ids: readonly string[]) { const v = ids.map(id => states.get(id)); return { loading: v.some(x => x?.status === 'loading'), failed: v.some(x => x?.status === 'error'), empty: v.length > 0 && v.every(x => x?.status === 'ready' && x.empty) }; },
  };
}
