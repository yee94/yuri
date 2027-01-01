import { cleanup, computed, effect, lifecycle, signal, untracked } from 'nsh';
import { app, captureHostOperation, epoch, resolveActiveHostRuntime, sessionIndexSnapshot } from './state';
import { record } from './model';
import { sameRuntimeScope, type RuntimeScope } from './runtime-scope';
import { clientDownloadSnapshot, retryClientDownload } from './settings-client-update';
import { hostDownloadSnapshot } from './desktop-host-update';
import { observeModelDownloads, publishModelDownloads, voiceLocalModels, voiceModelSnapshot, type VoiceModelStatus } from './settings-voice-models-core';
import { createLocalProjection, indexCounts } from './task-center-local-core';
import type { Task, TaskAction } from './task-center-core';

/** All sources already have an owner. No task-center refresh should re-read the session catalog. */
export function createLocalTasks() {
  const runtime = resolveActiveHostRuntime();
  const scope = () => runtime ? runtime.runtimeScope() : app.runtimeScope();
  const online = () => runtime ? runtime.online() : app.online();
  const operation = () => runtime ? runtime.captureHostOperation() : captureHostOperation();
  const voice = signal<{ scope: RuntimeScope; models: readonly VoiceModelStatus[]; stale?: boolean } | null>(null);
  const currentVoice = () => {
    const value = voice();
    return value && sameRuntimeScope(value.scope, scope()) ? value : null;
  };
  cleanup(observeModelDownloads((source, models) => {
    if (!sameRuntimeScope(untracked(scope), source)) return;
    if (!untracked(currentVoice) && !models.some(m => m.downloading || m.downloadError)) return;
    voice.set({ scope: source, models: models.filter(m => voiceLocalModels.some(local => local.id === m.id)) });
  }));
  // The settings manager normally publishes every 2 s. Take over only when its view goes away.
  const refreshVoice = async (op: ReturnType<typeof operation>) => {
    const source = op.scope;
    if (!source || !op.current()) return;
    const models = voiceModelSnapshot(await op.request('/api/dictation/status?provider=local'));
    if (op.current()) publishModelDownloads(source, models);
  };
  effect(() => {
    const last = currentVoice();
    if (!last || !online() || lifecycle() !== 'active' || !last.models.some(m => m.downloading)) return;
    const timer = setTimeout(() => {
      if (currentVoice() !== last) return;
      void refreshVoice(operation()).catch(() => {
        if (currentVoice() === last) voice.set({ ...last, stale: true });
      });
    }, last.stale ? 15000 : 3200);
    return () => clearTimeout(timer);
  });

  let project = createLocalProjection();
  let previous: RuntimeScope | null = null;
  const tasks = computed(() => {
    const owner = scope();
    if (!sameRuntimeScope(owner, previous)) { previous = owner; project = createLocalProjection(); }
    const snapshot = runtime ? null : sessionIndexSnapshot();
    const index = runtime ? runtime.indexProgress?.() : snapshot && snapshot.hostID === owner?.hostID && snapshot.generation === epoch()
      ? indexCounts(record(snapshot.payload).sync) : null;
    const models = currentVoice();
    return project({ client: clientDownloadSnapshot(), host: hostDownloadSnapshot(), index, voice: models?.models, offline: !online(), voiceStale: models?.stale });
  });
  const submitting = new Set<string>();
  async function command(task: Task, action: TaskAction): Promise<boolean> {
    if (action !== 'retry' || task.sourceInstance !== 'local' || submitting.has(task.id)) return false;
    const current = tasks().find(item => item.id === task.id && item.revision === task.revision);
    if (!current?.actions.includes(action)) return false;
    if (current.kind === 'client-update') return retryClientDownload(current.id.slice('client-update:'.length));
    const id = current.detail?.modelID;
    if (!id || current.kind !== 'voice-download' || !voiceLocalModels.some(model => id === model.id)) return false;
    const op = operation();
    if (!op.current() || !op.scope || !sameRuntimeScope(scope(), op.scope)) return false;
    submitting.add(task.id);
    try {
      await refreshVoice(op);
      if (!op.current() || !tasks().some(t => t.id === task.id && t.revision === task.revision && t.actions.includes(action))) return false;
      const reply = record(await op.request(`/api/dictation/models/${encodeURIComponent(id)}/download`, 'POST'));
      return reply.ok === true;
    } finally {
      try { await refreshVoice(op); } finally { submitting.delete(task.id); }
    }
  }
  return { tasks, command };
}
