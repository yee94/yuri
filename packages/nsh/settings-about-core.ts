/** About uses the serving Host's validated update plans; never commands or artifact URLs. */
import { strictRecord } from './model';
const aboutManagement = ['manual-global', 'manual-external', 'bundled', 'in-app', 'none'] as const;
const aboutOperationStates = ['checking', 'downloading', 'installing', 'restarting', 'succeeded', 'failed'] as const;
const resourceKeys = ['client', 'host', 'opencode', 'hostUpdate', 'diagnostics'] as const;
type AboutManagement = typeof aboutManagement[number];
type UpdateChannel = 'stable' | 'beta';
export type AboutClient = { version: string | null; build: string | null; update: 'supported' | 'unsupported' };
export type AboutHost = { version: string | null };
export type AboutOpenCode = { version: string | null; management: AboutManagement | null; canManage: boolean | null };
type AboutUpdatePlan = { version: string; kind: 'ota' | 'installer' | 'cli-package'; planId: string; rollback: boolean; restartRequired: boolean; releaseNotes: string | null };
type AboutUpdateOperation = { id: string; status: typeof aboutOperationStates[number]; version: string; channel: UpdateChannel; kind: AboutUpdatePlan['kind']; progress: number | null; releaseNotes?: string | null };
export type AboutHostUpdate = { supported: boolean; currentVersion: string | null; available: boolean | null; availableVersion: string | null; operation: typeof aboutOperationStates[number] | null; checkFailed: boolean; serverId?: string; channel?: UpdateChannel; plan?: AboutUpdatePlan | null; task?: AboutUpdateOperation | null };
type AboutDiagnostics = { enabled: boolean; mode: 'event-recorder' };
export type AboutResource<T> = { value: T | null; status: 'unknown' | 'ready' | 'failed'; refreshing: boolean };
export type AboutState = {
  client: AboutResource<AboutClient>; host: AboutResource<AboutHost>; opencode: AboutResource<AboutOpenCode>;
  hostUpdate: AboutResource<AboutHostUpdate>; diagnostics: AboutResource<AboutDiagnostics>;
  exporting: boolean; diagnosticsBusy: boolean; exportOutcome: 'shared' | 'cancelled' | 'failed' | null;
  diagnosticsFailed: boolean; exportEventCount: number | null;
  updateBusy: boolean; updateConfirm: AboutHostUpdate | null; updateFailed: boolean; updateUncertain: boolean;
};

const object = (value: unknown) => strictRecord(value, 'about_invalid_snapshot');
/** Opaque strings (URLs, paths, exception messages) never become diagnostic versions. */
export const aboutVersion = (v: unknown): string | null => typeof v === 'string' && v.trim().length <= 96 && /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(v.trim()) ? v.trim() : null;
export const aboutBuild = (v: unknown): string | null => typeof v === 'string' && v.trim() === v && /^\d{1,18}(?:\.\d{1,6}){0,2}$/.test(v) ? v : null;
export const parseAboutHost = (value: unknown): AboutHost => ({ version: aboutVersion(object(value).yuriVersion) });
export const parseAboutClient = (value: unknown): AboutClient => { const r = object(value), update = object(r.updates).status; if (r.schemaVersion !== 1 || (update !== 'supported' && update !== 'unsupported')) throw new Error('about_invalid_metadata'); return { version: aboutVersion(r.version), build: aboutBuild(r.build), update }; };
export const parseAboutOpenCode = (value: unknown): AboutOpenCode => { const r = object(value); return { version: aboutVersion(r.serveVersion) ?? aboutVersion(r.currentVersion), management: aboutManagement.find(e => e === r.management) ?? null, canManage: typeof r.canManage === 'boolean' ? r.canManage : null }; };
const parseAboutUpdateOperation = (value: unknown): AboutUpdateOperation => {
  const r = object(value), status = aboutOperationStates.find(s => s === r.status), version = aboutVersion(r.version);
  if (!status || !version || typeof r.id !== 'string' || !r.id || r.id.length > 512 || !['stable', 'beta'].includes(String(r.channel)) || !['ota', 'installer', 'cli-package'].includes(String(r.kind))) throw new Error('about_invalid_operation');
  return { id: r.id, status, version, channel: r.channel as UpdateChannel, kind: r.kind as AboutUpdatePlan['kind'], progress: typeof r.progress === 'number' && Number.isFinite(r.progress) && r.progress >= 0 && r.progress <= 100 ? r.progress : null };
};
export function parseAboutHostUpdate(value: unknown): AboutHostUpdate {
  const r = object(value);
  if (typeof r.supported !== 'boolean' || !['cli', 'electron', 'nsh'].includes(String(r.host)) || typeof r.serverId !== 'string' || !r.serverId || r.serverId.length > 512) throw new Error('about_invalid_host_update');
  if (!Object.hasOwn(r, 'update') || !Object.hasOwn(r, 'operation') || !Object.hasOwn(r, 'checkError')) throw new Error('about_incomplete_host_update');
  const u = r.update == null ? null : object(r.update), op = r.operation == null ? null : object(r.operation), status = op ? aboutOperationStates.find(e => e === op.status) : null;
  if (op && !status) throw new Error('about_invalid_operation');
  const channel = r.channel === 'stable' || r.channel === 'beta' ? r.channel : undefined;
  const plan = u && channel && aboutVersion(u.version) && ['ota', 'installer', 'cli-package'].includes(String(u.kind)) && typeof u.planId === 'string' && u.planId.length > 0 && u.planId.length <= 512 && typeof u.rollback === 'boolean' && typeof u.restartRequired === 'boolean'
    ? { version: aboutVersion(u.version)!, kind: u.kind as AboutUpdatePlan['kind'], planId: u.planId, rollback: u.rollback, restartRequired: u.restartRequired, releaseNotes: typeof u.releaseNotes === 'string' ? u.releaseNotes.slice(0, 16_384) : null } : null;
  return { supported: r.supported, currentVersion: aboutVersion(r.currentVersion), availableVersion: r.supported ? aboutVersion(u?.version) : null, serverId: r.serverId, channel, plan, task: op ? parseAboutUpdateOperation(op) : null, available: typeof r.available === 'boolean' ? r.available : null, operation: status ?? null, checkFailed: r.checkFailed === true || (r.checkError != null && r.checkError !== '') || (r.available === true && !aboutVersion(u?.version) && !op) };
}
export const aboutUpdateActive = (v: AboutHostUpdate | null) => !!v?.operation && !['succeeded', 'failed'].includes(v.operation);
export function aboutReadResponse(path: string, value: unknown): unknown {
  const r = object(value), s = r.status;
  if (typeof s !== 'number' || !Number.isInteger(s)) throw new Error('about_invalid_response');
  if (s === 502 && (path === '/api/system/update' || path.startsWith('/api/system/update?'))) return { ...object(r.body), checkFailed: true };
  if (s < 200 || s >= 300) throw Object.assign(new Error('about_read_failed'), { status: s });
  return r.body;
}
export const aboutSubmitResponse = (value: unknown): unknown => { const r = object(value); if (typeof r.status !== 'number' || !Number.isInteger(r.status) || r.status < 200 || r.status >= 300) throw new Error('about_update_not_accepted'); return r.body; };
const aboutDeadline = async <T,>(work: () => Promise<T>): Promise<T> => { let t: ReturnType<typeof setTimeout> | undefined; try { return await Promise.race([work(), new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error('about_update_timeout')), 8_000); })]); } finally { if (t) clearTimeout(t); } };
const parseAboutDiagnostics = (v: unknown): AboutDiagnostics => { const r = object(v); if (r.schemaVersion !== 2 || r.mode !== 'event-recorder' || typeof r.enabled !== 'boolean') throw new Error('about_invalid_diagnostics'); return { enabled: r.enabled, mode: 'event-recorder' }; };
/** Closed projection, never a recursive redactor over private server objects. */
export const aboutSafeSnapshot = (state: AboutState) => ({
  schemaVersion: 1, host: { version: aboutVersion(state.host.value?.version), status: state.host.status },
  opencode: { version: aboutVersion(state.opencode.value?.version), status: state.opencode.status, management: aboutManagement.find(e => e === state.opencode.value?.management) ?? null, canManage: state.opencode.value?.canManage ?? null },
  hostUpdate: { status: state.hostUpdate.status, supported: state.hostUpdate.value?.supported ?? null, operation: state.hostUpdate.value?.operation ?? null, checkFailed: state.hostUpdate.value?.checkFailed ?? null },
});

export type AboutDependencies = {
  read: (path: '/api/system/info' | '/api/opencode/upgrade-status' | '/api/system/update' | '/api/system/update?channel=stable' | '/api/system/update?channel=beta') => Promise<unknown>;
  /** Exact existing CGI. Injected separately so a read-only fixture cannot execute by accident. */
  submitUpdate?: (body: { version: string; channel: UpdateChannel; planId: string; allowDowngrade: boolean }) => Promise<unknown>;
  call: (name: string, input?: Record<string, unknown>) => Promise<unknown>;
  current: () => boolean; deviceCurrent?: () => boolean; hostID: string | null; changed?: (state: AboutState) => void;
};

export function createSettingsAbout(initialDeps: AboutDependencies) {
  let deps = initialDeps, laneGen = 0, alive = true, channel: UpdateChannel | undefined, channelRevision = 0;
  const empty = <T>(): AboutResource<T> => ({ value: null, status: 'unknown', refreshing: false });
  let state: AboutState = { client: empty(), host: empty(), opencode: empty(), hostUpdate: empty(), diagnostics: empty(), exporting: false, diagnosticsBusy: false, exportOutcome: null, exportEventCount: null, diagnosticsFailed: false, updateBusy: false, updateConfirm: null, updateFailed: false, updateUncertain: false };
  const laneGuard = (gen: number, device = false) => () => alive && gen === laneGen && (device ? (deps.deviceCurrent ?? deps.current)() : deps.current());
  const patch = (next: Partial<AboutState>, guard: () => boolean) => { if (guard()) { state = { ...state, ...next }; deps.changed?.(state); } };
  const canUpdate = (v: AboutHostUpdate | null) => v?.supported && v.currentVersion && v.plan && v.channel && !v.checkFailed && !aboutUpdateActive(v);
  const readUpdate = (d: AboutDependencies, selected = channel) => aboutDeadline(() => d.read(selected ? `/api/system/update?channel=${selected}` : '/api/system/update'));

  async function load<K extends typeof resourceKeys[number]>(key: K, read: (d: AboutDependencies) => Promise<unknown>, parse: (value: unknown) => NonNullable<AboutState[K]['value']>) {
    const gen = laneGen, d = deps, rev = channelRevision;
    const guard = key === 'client' || key === 'diagnostics' ? laneGuard(gen, true) : () => laneGuard(gen)() && (key !== 'hostUpdate' || rev === channelRevision);
    if (!guard() || state[key].refreshing || key === 'hostUpdate' && state.updateBusy || key === 'diagnostics' && (state.diagnosticsBusy || state.exporting)) return;
    patch({ [key]: { ...state[key], refreshing: true } } as Partial<AboutState>, guard);
    try {
      let value = parse(await read(d));
      if (key === 'hostUpdate') {
        const u = value as AboutHostUpdate, prev = state.hostUpdate.value;
        if (prev?.serverId === u.serverId && prev?.task) {
          const last = prev.task, task = u.task;
          if (u.checkFailed && !task && aboutUpdateActive(prev)) {
            value = { ...u, operation: prev.operation, task: last } as typeof value;
          } else if (task && task.id === last.id && task.version === last.version && task.channel === last.channel && task.kind === last.kind) {
            task.releaseNotes = last.releaseNotes;
            if (task.status === 'downloading' && last.status === 'downloading' && last.progress != null) {
              task.progress = Math.max(last.progress, task.progress ?? 0);
            }
          }
        }
      }
      patch({ [key]: { value, status: 'ready', refreshing: false } } as Partial<AboutState>, guard);
    } catch (failure) {
      const code = failure && typeof failure === 'object' && 'status' in failure ? failure.status : null;
      if (key === 'hostUpdate' && [404, 501].includes(Number(code)) && !aboutUpdateActive(state.hostUpdate.value) && !state.updateUncertain) patch({ hostUpdate: { value: { supported: false, currentVersion: null, available: null, availableVersion: null, operation: null, checkFailed: false }, status: 'ready', refreshing: false } }, guard);
      else patch({ [key]: { ...state[key], status: 'failed', refreshing: false } } as Partial<AboutState>, guard);
    }
  }

  const client = () => load('client', d => d.call('native.clientMetadata'), parseAboutClient);
  const host = () => load('host', d => d.read('/api/system/info'), parseAboutHost);
  const opencode = () => load('opencode', d => d.read('/api/opencode/upgrade-status'), parseAboutOpenCode);
  const hostUpdate = () => load('hostUpdate', d => readUpdate(d), parseAboutHostUpdate);
  const diagnostics = () => load('diagnostics', d => d.call('native.diagnostics.status'), parseAboutDiagnostics);

  return {
    state: () => state, client, host, opencode, hostUpdate, diagnostics,
    refresh: (includeHostUpdate = true) => Promise.all([client(), host(), opencode(), diagnostics(), ...(includeHostUpdate ? [hostUpdate()] : [])]),
    dispose: () => { alive = false; },
    replaceLane(next: AboutDependencies) {
      laneGen++; deps = next;
      const cleared = Object.fromEntries(resourceKeys.map(k => [k, { ...state[k], refreshing: false }]));
      state = { ...state, ...cleared, updateBusy: false, updateConfirm: null, diagnosticsBusy: false, exporting: false };
      next.changed?.(state);
    },
    selectUpdateChannel(next: UpdateChannel) {
      if (channel === next) return;
      channel = next; channelRevision++;
      const res = state.hostUpdate, val = res.value;
      patch({ updateConfirm: null, hostUpdate: { ...res, refreshing: false, value: val ? { ...val, available: null, availableVersion: null, plan: null } : null } }, laneGuard(laneGen, true));
      void hostUpdate();
    },
    cancelUpdate() { if (!state.updateBusy) patch({ updateConfirm: null }, laneGuard(laneGen)); },
    async prepareUpdate() {
      const gen = laneGen, d = deps, g = laneGuard(gen);
      if (!g() || state.updateBusy || state.hostUpdate.refreshing || state.updateUncertain || aboutUpdateActive(state.hostUpdate.value)) return;
      const prev = state.hostUpdate.value?.task, selected = prev?.status === 'failed' ? prev.channel : channel, rev = channelRevision;
      patch({ updateBusy: true, updateConfirm: null, updateFailed: false }, g);
      try {
        // Recheck failed tasks in their original channel. Any new plan still needs explicit confirmation.
        const next = parseAboutHostUpdate(await readUpdate(d, selected));
        if (!g() || channelRevision !== rev) return;
        patch({ hostUpdate: { value: next, status: 'ready', refreshing: false } }, g);
        if (selected && next.channel !== selected) throw new Error('about_plan_changed');
        if (next.supported && !next.checkFailed && !aboutUpdateActive(next) && next.available === false && !next.plan) return 'current' as const;
        if (!canUpdate(next)) throw new Error('about_plan_changed');
        patch({ updateConfirm: next }, g);
      } catch { if (rev === channelRevision) patch({ updateFailed: true }, g); }
      finally { patch({ updateBusy: false }, g); if (rev !== channelRevision && g()) void hostUpdate(); }
    },
    async confirmUpdate() {
      const gen = laneGen, d = deps, g = laneGuard(gen), captured = state.updateConfirm;
      if (!g() || !d.submitUpdate || state.updateBusy || state.hostUpdate.refreshing || !canUpdate(captured) || !captured?.plan || !captured.channel) return;
      // Confirmation belongs to this exact server/plan, not any later refresh.
      if (state.hostUpdate.status !== 'ready' || !canUpdate(state.hostUpdate.value) || state.hostUpdate.value?.serverId !== captured.serverId || state.hostUpdate.value?.plan?.planId !== captured.plan.planId) { patch({ updateConfirm: null, updateFailed: true }, g); return; }
      patch({ updateBusy: true, updateConfirm: null, updateFailed: false, updateUncertain: true }, g);
      try {
        const result = object(await aboutDeadline(() => d.submitUpdate!({ version: captured.plan!.version, channel: captured.channel!, planId: captured.plan!.planId, allowDowngrade: captured.plan!.rollback })));
        if (!g()) return;
        const task = parseAboutUpdateOperation(result.operation);
        if (task.version !== captured.plan.version || task.channel !== captured.channel || task.kind !== captured.plan.kind) throw new Error('about_unexpected_task');
        task.releaseNotes = captured.plan.releaseNotes;
        patch({ hostUpdate: { value: { ...captured, task, operation: task.status, plan: null }, status: 'ready', refreshing: false }, updateUncertain: false }, g);
      } catch {
        // Lost POST response may already have admitted work. Never auto-replay it.
        patch({ updateFailed: true, updateUncertain: true }, g);
      } finally { patch({ updateBusy: false }, g); }
    },
    async reconcileUpdate() {
      const gen = laneGen, g = laneGuard(gen), rev = channelRevision;
      if (state.updateBusy || state.hostUpdate.refreshing || !g()) return;
      await hostUpdate();
      if (rev === channelRevision && state.hostUpdate.status === 'ready' && !state.hostUpdate.value?.checkFailed) patch({ updateUncertain: false, updateFailed: false }, g);
    },
    async setDiagnostics(enabled: boolean) {
      const gen = laneGen, d = deps, g = laneGuard(gen, true);
      if (!g() || state.diagnosticsBusy || state.exporting || state.diagnostics.refreshing) return;
      patch({ diagnosticsBusy: true, diagnosticsFailed: false, exportOutcome: null }, g);
      try {
        const value = parseAboutDiagnostics(await d.call('native.diagnostics.setEnabled', { enabled }));
        if (value.enabled !== enabled) throw new Error('about_preference_not_saved');
        patch({ diagnostics: { value, status: 'ready', refreshing: false } }, g);
      } catch { patch({ diagnosticsFailed: true }, g); }
      finally { patch({ diagnosticsBusy: false }, g); }
    },
    async exportDiagnostics() {
      const gen = laneGen, d = deps, g = laneGuard(gen);
      if (!g() || !state.diagnostics.value?.enabled || state.diagnosticsBusy || state.exporting || !d.hostID) return;
      patch({ exporting: true, exportOutcome: null, exportEventCount: null }, g);
      try {
        const result = object(await d.call('native.diagnostics.export', { hostID: d.hostID, snapshot: aboutSafeSnapshot(state) }));
        if (!['shared', 'cancelled', 'failed'].includes(String(result.outcome))) throw new Error('about_invalid_export');
        patch({ exportOutcome: result.outcome as 'shared' | 'cancelled' | 'failed', exportEventCount: typeof result.eventCount === 'number' && Number.isInteger(result.eventCount) && result.eventCount >= 0 && result.eventCount <= 500 ? result.eventCount : null }, g);
      } catch { patch({ exportOutcome: 'failed' }, g); }
      finally { patch({ exporting: false }, g); }
    },
  };
}
