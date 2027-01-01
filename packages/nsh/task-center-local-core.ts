import { record } from './model';
import type { Task } from './task-center-core';
import type { VoiceModelStatus } from './settings-voice-models-core';

export type IndexCounts = { active: boolean; completed: number; total: number; pending: number; failed: number };
export type DownloadSnapshot = { phase: string; version: string; percent?: number; retry?: boolean };
type Sources = {
  client?: DownloadSnapshot | null;
  host?: DownloadSnapshot | null;
  index?: IndexCounts | null;
  voice?: readonly VoiceModelStatus[];
  offline?: boolean;
  voiceStale?: boolean;
};

export function indexCounts(value: unknown): IndexCounts | null {
  const { active, completed, total, pendingDirectories, failedDirectories } = record(value);
  if (typeof active !== 'boolean' || typeof completed !== 'number' || typeof total !== 'number' ||
    !Number.isSafeInteger(completed) || !Number.isSafeInteger(total) || completed < 0 || completed > total ||
    !Array.isArray(pendingDirectories) || !Array.isArray(failedDirectories)) return null;
  return { active, completed, total, pending: pendingDirectories.length, failed: failedDirectories.length };
}

type Projection = Omit<Task, 'sourceInstance' | 'revision' | 'updatedAt'>;
function percent(value: number | null | undefined): Task['progress'] {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return { unit: 'percent', completed: Math.max(0, Math.min(100, Math.round(value))), total: 100 };
}

/** Only project bounded, non-sensitive metadata. A byte count can never complete an install. */
export function createLocalProjection(clock: () => number = Date.now) {
  let rows: readonly Task[] = [];
  let revision = 0;
  const previous = new Map<string, { key: string; task: Task }>();
  return ({ client, host, index, voice, offline, voiceStale }: Sources): readonly Task[] => {
    const next: Task[] = [];
    const add = (item: Projection) => {
      const old = previous.get(item.id);
      const key = JSON.stringify(item);
      if (old?.key === key) { next.push(old.task); return; }
      const updatedAt = clock();
      revision = Math.max(updatedAt, revision + 1);
      const task: Task = { ...item, sourceInstance: 'local', revision, updatedAt };
      previous.set(item.id, { key, task });
      next.push(task);
    };
    function download(kind: 'client-update' | 'host-update', info?: DownloadSnapshot | null) {
      if (!info || !['downloading', 'ready', 'downloadFailed'].includes(info.phase)) return;
      const failed = info.phase === 'downloadFailed';
      add({ kind, id: `${kind}:${info.version}`, phase: info.phase,
        state: failed ? 'failed' : info.phase === 'ready' ? 'completed' : 'running',
        actions: failed && info.retry ? ['retry'] : [], progress: info.phase === 'downloading' ? percent(info.percent) : undefined });
    }
    download('client-update', client);
    download('host-update', host);
    if (index && (index.active || index.failed || previous.has('session-index'))) {
      const state = index.active ? (offline ? 'unknown' : 'running') : index.failed ? 'failed'
        : index.pending || index.completed !== index.total ? (offline ? 'unknown' : 'waiting') : 'completed';
      add({ id: 'session-index', kind: 'session-index', state, actions: [],
        progress: { completed: index.completed, total: index.total || undefined, unit: 'directories' },
        detail: { pendingDirectories: index.pending, failedDirectories: index.failed } });
    }
    for (const model of voice ?? []) {
      const id = `voice-download:${model.id}`;
      if (!model.downloading && !model.downloadError && !(model.installed && previous.has(id))) continue;
      const state = model.downloading ? (offline || voiceStale ? 'unknown' : 'running') : model.installed ? 'completed' : 'failed';
      add({ id, kind: 'voice-download', state, detail: { modelID: model.id },
        actions: state === 'failed' && !offline && !voiceStale ? ['retry'] : [], progress: model.downloading ? percent(model.downloadProgress) : undefined });
    }
    for (const id of previous.keys()) if (!next.some(t => t.id === id)) previous.delete(id);
    if (next.length !== rows.length || next.some((row, i) => row !== rows[i])) rows = next;
    return rows;
  };
}
