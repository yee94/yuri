import { openDraft } from './drafts';
import { record, text, type Row } from './model';

export type FeatureOperation = { action: 'save' | 'delete' | 'run' | 'toggle'; path: string; method: 'POST' | 'PUT' | 'PATCH' | 'DELETE'; resourceID: string; body?: Row; expectedRevision?: number; beforeIDs?: string[] };
export type FeatureReceipt = { version: 1; phase: 'unknown' | 'acknowledged'; operation: FeatureOperation; draft: Row; ack?: Row };
type Durable = Pick<ReturnType<typeof openDraft>, 'ready' | 'draft' | 'flush' | 'close' | 'status' | 'retry'>;
const owners = new Map<string, symbol>();
const cloneSafe = <T>(v: T): T => JSON.parse(JSON.stringify(v, (k, entry: unknown) => {
  if (/^(authorization|password|clientToken|accessToken|apiKey|secret|bearerToken)$/i.test(k)) throw new Error('feature-receipt-credentials-forbidden');
  return entry;
}));

function decode(raw: string): FeatureReceipt | null {
  if (!raw) return null;
  const row = record(JSON.parse(raw)), op = record(row.operation);
  if (row.version !== 1 || !['unknown', 'acknowledged'].includes(text(row.phase)) || !['save', 'delete', 'run', 'toggle'].includes(text(op.action))
    || !['POST', 'PUT', 'PATCH', 'DELETE'].includes(text(op.method)) || !/^\/api\/(?:yuri\/assistants(?:\/[^/?#]+)?|(?:yuri|projects\/[^/?#]+)\/scheduled-tasks(?:\/[^/?#]+(?:\/run)?)?(?:\?projectId=)?)$/.test(text(op.path))
    || typeof op.resourceID !== 'string' || !row.draft || typeof row.draft !== 'object' || Array.isArray(row.draft)
    || op.beforeIDs !== undefined && (!Array.isArray(op.beforeIDs) || op.beforeIDs.some(v => typeof v !== 'string'))
    || op.expectedRevision !== undefined && !Number.isSafeInteger(op.expectedRevision)) throw new Error('invalid-feature-receipt');
  return { version: 1, phase: row.phase as FeatureReceipt['phase'], operation: op as FeatureOperation, draft: record(row.draft), ...(row.ack !== undefined ? { ack: record(row.ack) } : {}) };
}

/** Uses openDraft's actual per-key serialized Storage/CAS and owner transfer, not a second journal store. */
export function createFeatureReceipt(durable: Durable, current: () => boolean = () => true) {
  let value: FeatureReceipt | null = null, active = true, currentWrite = Promise.resolve();
  let restoration = durable.ready.then(() => { value = decode(durable.draft()); });
  const ready = restoration; void ready.catch(() => {});
  const write = (next: FeatureReceipt | null) => currentWrite = currentWrite.catch(() => {}).then(async () => {
    await restoration;
    if (!active || !current()) throw new Error('feature-receipt-retired');
    durable.draft.set(next ? JSON.stringify(cloneSafe(next)) : '');
    await durable.flush();
    if (!current()) throw new Error('feature-receipt-retired');
    if (durable.status() !== 'ready') throw new Error('feature-receipt-not-stored');
    value = next;
  });
  return {
    ready, value: () => value, clear: () => write(null),
    prepare: (operation: FeatureOperation, draft: Row) => write({ version: 1, phase: 'unknown', operation: cloneSafe(operation), draft: cloneSafe(draft) }),
    confirm: (ack: Row = {}) => {
      if (!value) return Promise.reject(new Error('feature-receipt-missing'));
      const safe: Row = {};
      for (const k of ['id', 'revision', 'task', 'schedulerSynced']) if (ack[k] !== undefined) safe[k] = ack[k];
      return write({ ...value, phase: 'acknowledged', ack: cloneSafe(safe) });
    },
    async retry() { if (!active || !current()) throw new Error('feature-receipt-retired'); restoration = durable.retry().then(() => { value = decode(durable.draft()); }); await restoration; },
    async close() { await currentWrite.catch(() => {}); active = false; await durable.close(); },
  };
}

export function openFeatureReceipt(hostID: string, identity: string) {
  const key = JSON.stringify([hostID, identity]), owner = Symbol(); owners.set(key, owner);
  const journal = createFeatureReceipt(openDraft(hostID, { kind: 'session', id: `feature-editor:${identity}`, directory: '', title: '' }), () => owners.get(key) === owner);
  return { ...journal, async close() { try { await journal.close(); } finally { if (owners.get(key) === owner) owners.delete(key); } } };
}
