import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { shake, sleep } from 'radashi';
import { Context, Effect, Layer } from 'effect';
import { GatewayConfig, type GatewayConfigData } from '../../core/config.ts';
import { CanonicalEventBus, observeCanonicalEvents, type CanonicalEventBusService } from '../../core/event-bus.ts';
import type { CanonicalEvent } from '../../core/types.ts';
import { createSettingsStore } from '../config/settings-store.ts';
import { invalid, isPlainObject, requireText } from '../assistants/support.ts';
import { AutomationPorts, type AutomationPortsData, type UpstreamResult } from './ports.ts';
import { AutomationOwner, AutomationOwnerLive, createAutoPolicyOwnerLock, type AutoPolicyOwner } from './owner.ts';
export { createAutoPolicyOwnerLock, type AutoPolicyOwner } from './owner.ts';

const PERMISSION_KEY = 'permissionAutoAccept';
const QUESTION_KEY = 'questionAutoDelegateEnabled';
const RETRY_DELAYS_MS = [0, 250, 1000];
const SESSION_CACHE_LIMIT = 10_000;
const REQUEST_CACHE_LIMIT = 1000;
const STALE_PAUSE_MARKER_MS = 24 * 60 * 60 * 1000;

export const QUESTION_AUTO_DELEGATE_DELAY_MS = 30_000;
export const QUESTION_AUTO_DELEGATE_ANSWER = '当前用户暂未响应，请根据任务目标和已有上下文自行判断，选择合理方案并继续执行。';
export const QUESTION_SUBMISSION_CLAIMED_CODE = 'question_submission_claimed';

const str = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : '');
const record = (value: unknown): Record<string, any> => (isPlainObject(value) ? value : {});
const trim = <T>(map: Map<string, T>, limit: number) => {
  if (map.size > limit) map.delete(map.keys().next().value!);
};

interface AutoPolicyOptions {
  config: GatewayConfigData;
  bus: CanonicalEventBusService;
  ports?: AutomationPortsData;
  owner?: AutoPolicyOwner;
}

export function makePermissionAutoAccept(options: AutoPolicyOptions & { retryDelaysMs?: number[] }) {
  const { config, bus, ports = {}, retryDelaysMs = RETRY_DELAYS_MS } = options;
  const ownsLock = !options.owner;
  const owner = options.owner ?? createAutoPolicyOwnerLock(config);
  owner.tryClaim();
  const settings = createSettingsStore(config);
  const lineage = new Map<string, { parentID: string | null; directory?: string }>();
  const inFlight = new Map<string, Promise<boolean>>();

  /** Read on every decision: a failed read throws, so nothing is approved from a guessed policy. */
  const policy = async (): Promise<Record<string, boolean>> => {
    const stored = record(record((await settings.read())[PERMISSION_KEY]).sessions);
    return shake(stored, (value) => typeof value !== 'boolean') as Record<string, boolean>;
  };

  const remember = (info: unknown, directory?: string) => {
    const value = record(info);
    if (!str(value.id)) return;
    lineage.set(value.id, { parentID: str(value.parentID) || null, directory: str(value.directory) || directory });
    trim(lineage, SESSION_CACHE_LIMIT);
  };

  /** The nearest explicit value on the parent chain wins; the default is allow. */
  const isAutoAccepting = async (sessionID: string, directory?: string) => {
    const sessions = await policy();
    const seen = new Set<string>();
    let current: string | null = sessionID;
    while (current && !seen.has(current)) {
      if (Object.hasOwn(sessions, current)) return sessions[current] === true;
      seen.add(current);
      if (!lineage.has(current) && ports.upstream) {
        const result = await ports.upstream(`/session/${encodeURIComponent(current)}`, { directory }).catch(() => null);
        if (result?.ok) remember(record(result.body).data ?? result.body, directory);
      }
      const info: { parentID: string | null; directory?: string } | undefined = lineage.get(current);
      current = info?.parentID ?? null;
      directory = info?.directory ?? directory;
    }
    return true;
  };

  const process = (permission: Record<string, any>, directory?: string): Promise<boolean> => {
    if (permission.action === 'yuri.plugin' || permission.payload?.action === 'yuri.plugin') return Promise.resolve(false);
    const id = str(permission.id) || str(permission.requestID);
    const sessionID = str(permission.sessionID);
    const upstream = ports.upstream;
    if (!id || !sessionID || !upstream) return Promise.resolve(false);
    if (!owner.tryClaim()) return Promise.resolve(false);
    const existing = inFlight.get(id);
    if (existing) return existing;
    const work = (async () => {
      for (const delay of retryDelaysMs) {
        if (delay > 0) await sleep(delay);
        try {
          if (!owner.holdsClaim()) return false;
          if (!(await isAutoAccepting(sessionID, directory))) return false;
          const result = await upstream(
            `/session/${encodeURIComponent(sessionID)}/permission/${encodeURIComponent(id)}/reply`,
            { directory, method: 'POST', body: { decision: 'always' } },
          );
          if (result.ok || result.status === 404) return true;
        } catch {
          // retried below
        }
      }
      return false;
    })().finally(() => inFlight.delete(id));
    inFlight.set(id, work);
    return work;
  };

  const reconcilePending = async (directory?: string) => {
    if (!ports.upstream || !owner.tryClaim()) return;
    for (const scope of new Set([undefined, directory])) {
      const result = await ports.upstream('/permission/request', { directory: scope }).catch(() => null);
      if (!result?.ok) continue;
      const pending = record(result.body).data ?? result.body;
      if (!Array.isArray(pending)) continue;
      await Promise.all(pending.map((item) => process(record(item), str(record(item).directory) || scope)));
    }
  };

  const snapshot = async () => ({ sessions: await policy() });

  const setSessionPolicy = async (sessionID: string, enabled: unknown, directory?: string) => {
    const id = requireText(sessionID, 'sessionID');
    if (typeof enabled !== 'boolean') throw invalid('enabled must be a boolean', 'enabled');
    await settings.persist((current) => ({
      [PERMISSION_KEY]: {
        ...record(current[PERMISSION_KEY]),
        sessions: { ...record(record(current[PERMISSION_KEY]).sessions), [id]: enabled },
      },
    }));
    const next = await snapshot();
    await Effect.runPromise(
      bus.publish({ type: 'yuri:permission-auto-accept.updated', properties: next, persist: false }),
    );
    if (enabled && owner.tryClaim()) await reconcilePending(directory);
    return next;
  };

  const handleEvent = async (event: CanonicalEvent) => {
    const directory = event.directory && event.directory !== 'global' ? event.directory : undefined;
    const properties = event.properties;
    if (event.type === 'session.created' || event.type === 'session.updated') {
      remember(properties.info, directory);
      return;
    }
    if (
      event.type === 'permission.asked' ||
      (event.type === 'runtime.request.created' && properties.kind === 'permission')
    ) {
      if (!owner.tryClaim()) return;
      await process({ sessionID: event.sessionId, ...properties }, directory);
    }
  };

  return {
    snapshot,
    setSessionPolicy,
    isAutoAccepting,
    reconcilePending,
    handleEvent,
    dispose: () => {
      if (ownsLock) owner.release();
    },
  };
}

type QuestionState = 'counting' | 'paused' | 'disabled' | 'submitting' | 'uncertain' | 'settled';
type QuestionPauseReason = 'interaction' | 'user' | 'goal' | null;
type QuestionResolution = 'replied' | 'rejected' | 'external' | null;

interface QuestionEntry {
  requestID: string;
  sessionID: string;
  directory: string;
  questionCount: number;
  state: QuestionState;
  deadlineAt: number | null;
  pauseReason: QuestionPauseReason;
  submittedBy: 'manual' | 'auto' | null;
  resolution: QuestionResolution;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface QuestionSubmission {
  readonly requestID: string;
  readonly sessionID?: string;
  readonly directory?: string;
  readonly kind: 'reply' | 'reject';
  readonly authority: 'manual' | 'auto';
  readonly answers?: unknown;
}

export interface QuestionPauseInput {
  readonly requestID: string;
  readonly sessionID?: string;
  readonly directory?: string;
  readonly reason?: unknown;
}

export function makeQuestionAutoDelegate(options: AutoPolicyOptions & { delayMs?: number; clock?: () => number }) {
  const { config, bus, ports = {}, delayMs = QUESTION_AUTO_DELEGATE_DELAY_MS, clock = Date.now } = options;
  const ownsLock = !options.owner;
  const owner = options.owner ?? createAutoPolicyOwnerLock(config);
  const pauseDir = path.join(config.autoPolicyStateDir, 'pauses');
  const settings = createSettingsStore(config);
  const requests = new Map<string, QuestionEntry>();
  const epoch = `qad-${crypto.randomUUID()}`;
  let enabled = false;
  let ready = false;
  let revision = 0;
  let disposed = false;
  let pauseWatcher: fs.FSWatcher | null = null;

  const effectiveEnabled = () => {
    if (owner.holdsClaim()) return ready && enabled;
    const ownerEnabled = owner.readOwnerQuestionEnabled();
    return ownerEnabled !== null ? ownerEnabled : ready && enabled;
  };

  const publicEntry = ({ timer: _timer, ...entry }: QuestionEntry) => entry;
  const snapshot = () => ({
    epoch,
    revision,
    serverNow: clock(),
    enabled: effectiveEnabled(),
    delayMs,
    coverage: { state: 'ready' as const, failedDirectories: [] as string[] },
    requests: [...requests.values()].map(publicEntry),
  });
  const bump = () => {
    revision += 1;
    Effect.runFork(
      bus.publish({ type: 'yuri:question-auto-delegate-changed', properties: { epoch, revision }, persist: false }),
    );
  };
  const closePauseWatcher = () => {
    if (!pauseWatcher) return;
    try {
      pauseWatcher.close();
    } catch {
      // ignore watcher close errors
    }
    pauseWatcher = null;
  };
  const disarm = (entry: QuestionEntry) => {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    entry.deadlineAt = null;
  };

  const pauseMarker = (requestID: string) =>
    path.join(pauseDir, crypto.createHash('sha256').update(requestID).digest('hex'));
  const hasPauseMarker = (requestID: string) => {
    try {
      return fs.existsSync(pauseMarker(requestID));
    } catch {
      return false;
    }
  };
  const markPaused = (requestID: string) => {
    try {
      fs.mkdirSync(pauseDir, { recursive: true });
      fs.writeFileSync(pauseMarker(requestID), '');
    } catch {
      console.warn('[question-auto-delegate] failed to share the pause with other gateways');
    }
  };
  const clearPauseMarker = (requestID: string) => {
    try {
      fs.rmSync(pauseMarker(requestID), { force: true });
    } catch {
      // ignore cleanup failure
    }
  };
  const pruneStalePauseMarkers = () => {
    try {
      if (!fs.existsSync(pauseDir)) return;
      const cutoff = Date.now() - STALE_PAUSE_MARKER_MS;
      for (const name of fs.readdirSync(pauseDir)) {
        const fullPath = path.join(pauseDir, name);
        try {
          const stat = fs.statSync(fullPath);
          if (stat.isFile() && stat.mtimeMs < cutoff) fs.rmSync(fullPath, { force: true });
        } catch {
          // ignore individual file errors
        }
      }
    } catch {
      // ignore directory errors
    }
  };

  const syncExternalPauses = () => {
    if (disposed) return;
    let changed = false;
    for (const entry of requests.values()) {
      if (entry.state === 'counting' && hasPauseMarker(entry.requestID)) {
        disarm(entry);
        entry.state = 'paused';
        entry.pauseReason = 'interaction';
        changed = true;
      }
    }
    if (changed) {
      ensurePauseWatcher();
      bump();
    }
  };

  const ensurePauseWatcher = () => {
    if (disposed) {
      closePauseWatcher();
      return;
    }
    let hasActiveTimer = false;
    for (const entry of requests.values()) {
      if (entry.timer !== null) {
        hasActiveTimer = true;
        break;
      }
    }
    if (!hasActiveTimer || !owner.holdsClaim()) {
      closePauseWatcher();
      return;
    }
    if (pauseWatcher) return;
    try {
      fs.mkdirSync(pauseDir, { recursive: true });
      pauseWatcher = fs.watch(pauseDir, { persistent: false }, () => {
        syncExternalPauses();
      });
      pauseWatcher.on('error', () => {
        closePauseWatcher();
      });
    } catch {
      pauseWatcher = null;
    }
  };

  /** A timer is armed only by the single owner for this OpenCode service with ready settings and an authoritative directory. */
  const arm = (entry: QuestionEntry) => {
    disarm(entry);
    if (entry.state !== 'counting' && entry.state !== 'disabled') {
      ensurePauseWatcher();
      return;
    }
    if (hasPauseMarker(entry.requestID)) {
      entry.state = 'paused';
      entry.pauseReason = 'interaction';
      ensurePauseWatcher();
      return;
    }
    const isOwner = owner.tryClaim(ready ? enabled : undefined);
    const activeEnabled = isOwner ? ready && enabled : effectiveEnabled();
    entry.pauseReason = null;
    entry.state = activeEnabled ? 'counting' : 'disabled';
    if (disposed || !activeEnabled || !entry.directory || !ports.upstream) {
      ensurePauseWatcher();
      return;
    }
    entry.deadlineAt = clock() + delayMs;
    if (!isOwner) {
      ensurePauseWatcher();
      return;
    }
    entry.timer = setTimeout(() => {
      entry.timer = null;
      ensurePauseWatcher();
      if (!owner.holdsClaim()) {
        entry.deadlineAt = null;
        return;
      }
      void submit({ requestID: entry.requestID, kind: 'reply', authority: 'auto' }).catch(() => {
        console.warn('[question-auto-delegate] automatic reply failed');
      });
    }, delayMs);
    entry.timer.unref?.();
    ensurePauseWatcher();
  };

  const entryFor = (requestID: string, sessionID: string, directory: string, questionCount: number) => {
    let entry = requests.get(requestID);
    if (!entry) {
      entry = {
        requestID,
        sessionID,
        directory,
        questionCount,
        state: 'counting',
        deadlineAt: null,
        pauseReason: null,
        submittedBy: null,
        resolution: null,
        timer: null,
      };
      requests.set(requestID, entry);
      if (requests.size > REQUEST_CACHE_LIMIT) {
        const stale = [...requests.values()].find((item) => item.state === 'settled');
        if (stale) requests.delete(stale.requestID);
      }
    }
    return entry;
  };

  const track = (raw: Record<string, any>, directory: string) => {
    const requestID = str(raw.id) || str(raw.requestID);
    const sessionID = str(raw.sessionID);
    if (!requestID || !sessionID || requests.has(requestID)) return;
    const questions = Array.isArray(raw.fields) ? raw.fields : Array.isArray(raw.questions) ? raw.questions : [];
    arm(entryFor(requestID, sessionID, str(raw.directory) || directory, Math.max(1, questions.length)));
    bump();
  };

  const settle = (entry: QuestionEntry, resolution: QuestionResolution) => {
    disarm(entry);
    entry.state = 'settled';
    if (!entry.resolution && resolution) entry.resolution = resolution;
    ensurePauseWatcher();
  };

  const pause = (input: QuestionPauseInput) => {
    const requestID = requireText(input.requestID, 'requestID');
    const reason: QuestionPauseReason =
      input.reason === 'user' || input.reason === 'goal' || input.reason === 'interaction'
        ? input.reason
        : 'interaction';
    // Written even when this gateway is standby or has not seen the form yet: the owner may still be counting.
    markPaused(requestID);
    const entry = requests.get(requestID);
    if (!entry) return { outcome: 'not_found' as const, snapshot: snapshot() };
    if (entry.state === 'submitting' || entry.state === 'uncertain') {
      return { outcome: 'claimed' as const, snapshot: snapshot() };
    }
    if (entry.state === 'settled') return { outcome: 'settled' as const, snapshot: snapshot() };
    if (entry.state === 'paused') return { outcome: 'paused' as const, snapshot: snapshot() };
    if (!effectiveEnabled() || entry.state === 'disabled') {
      return { outcome: 'disabled' as const, snapshot: snapshot() };
    }
    disarm(entry);
    entry.state = 'paused';
    entry.pauseReason = reason;
    ensurePauseWatcher();
    bump();
    return { outcome: 'paused' as const, snapshot: snapshot() };
  };

  const formPath = (entry: QuestionEntry) =>
    `/session/${encodeURIComponent(entry.sessionID)}/form/${encodeURIComponent(entry.requestID)}`;

  const postReply = async (entry: QuestionEntry, answers: unknown[]): Promise<UpstreamResult> => {
    const upstream = ports.upstream!;
    const directory = entry.directory || undefined;
    // A failed schema read never means the answer was dispatched.
    const read = await upstream(formPath(entry), { directory }).catch(() => ({ ok: false, status: 502, body: null }));
    if (!read.ok) return { ...read, notSent: true };
    const form = record(record(read.body).data);
    if (
      form.id !== entry.requestID ||
      form.sessionID !== entry.sessionID ||
      form.metadata?.kind !== 'question' ||
      !Array.isArray(form.fields) ||
      !form.fields.length ||
      !form.fields.every((field: any) => field?.key && (field.type === 'string' || field.type === 'multiselect'))
    ) {
      return { ok: false, status: 502, body: { error: 'Unsupported question form' }, notSent: true };
    }
    const answer = Object.fromEntries(
      form.fields.map((field: any, index: number) => {
        const raw = answers[index];
        const values = (Array.isArray(raw) ? raw : []).map(
          (value) => field.options?.find((option: any) => (option.label || option.value) === value)?.value ?? value,
        );
        return [field.key, field.type === 'multiselect' ? values : (values[0] ?? '')];
      }),
    );
    return upstream(`${formPath(entry)}/reply`, { directory, method: 'POST', body: { answer } });
  };

  /** A question asked before this process started is identified from the pending list, never guessed. */
  const recover = async (requestID: string, directory: string) => {
    const listed = await ports.upstream!('/form', { directory: directory || undefined }).catch(() => null);
    const rows = listed?.ok ? record(listed.body).data : null;
    if (!Array.isArray(rows)) return;
    const form = rows.map(record).find((row) => row.id === requestID && row.metadata?.kind === 'question');
    if (form) track(form, directory);
  };

  /** Single-flight: the first authority claims the request and every other caller gets 409. */
  const submit = async (input: QuestionSubmission): Promise<{ status: number; body: unknown }> => {
    const requestID = requireText(input.requestID, 'requestID');
    if (input.authority === 'manual' && input.kind === 'reply' && !Array.isArray(input.answers)) {
      throw invalid('answers must be an array', 'answers');
    }
    if (!ports.upstream) return { status: 503, body: { error: 'OpenCode is unavailable' } };
    const sessionID = str(input.sessionID);
    const directory = str(input.directory);
    if (input.authority === 'manual' && !sessionID && !requests.has(requestID)) await recover(requestID, directory);
    let entry = requests.get(requestID);
    if (input.authority === 'auto') {
      if (!owner.holdsClaim()) {
        if (entry) disarm(entry);
        ensurePauseWatcher();
        return { status: 409, body: { error: 'Gateway does not own automatic question replies' } };
      }
      if (!entry || entry.state !== 'counting' || !ready || !enabled || !entry.directory) {
        return { status: 409, body: { error: 'Question is not eligible for automatic reply' } };
      }
      if (hasPauseMarker(requestID)) {
        disarm(entry);
        entry.state = 'paused';
        entry.pauseReason = 'interaction';
        ensurePauseWatcher();
        bump();
        return { status: 409, body: { error: 'Question was paused by another gateway' } };
      }
    } else {
      markPaused(requestID);
    }
    if (!entry && !sessionID) return { status: 404, body: { error: 'Question not found' } };
    if (entry?.state === 'submitting' || entry?.state === 'uncertain' || entry?.state === 'settled') {
      return {
        status: 409,
        body: { error: 'Question submission already claimed', code: QUESTION_SUBMISSION_CLAIMED_CODE },
      };
    }
    if (
      entry &&
      ((sessionID && entry.sessionID !== sessionID) || (directory && entry.directory && entry.directory !== directory))
    ) {
      return { status: 409, body: { error: 'sessionID/directory conflicts with the bound request' } };
    }
    entry ??= entryFor(requestID, sessionID, directory, 1);
    entry.directory ||= directory;
    disarm(entry);
    entry.state = 'submitting';
    entry.submittedBy = input.authority;
    ensurePauseWatcher();
    bump();

    let result: UpstreamResult;
    try {
      if (input.kind === 'reject') {
        result = await ports.upstream(`${formPath(entry)}/cancel`, {
          directory: entry.directory || undefined,
          method: 'POST',
        });
      } else {
        const answers =
          input.authority === 'auto'
            ? Array.from({ length: entry.questionCount }, () => [QUESTION_AUTO_DELEGATE_ANSWER])
            : (input.answers as unknown[]);
        result = await postReply(entry, answers);
      }
    } catch {
      // The request may have reached OpenCode; never send it twice.
      result = { ok: false, status: 502, body: { error: 'Question submission uncertain' } };
    }

    // An authoritative settle event that arrived meanwhile wins over a slow POST result.
    if ((entry.state as QuestionState) !== 'settled') {
      if (result.ok) settle(entry, input.kind === 'reject' ? 'rejected' : 'replied');
      else if (result.status === 404) settle(entry, 'external');
      else if (result.notSent || [400, 409, 422].includes(result.status)) {
        entry.state = 'paused';
        entry.submittedBy = null;
      } else entry.state = 'uncertain';
    }
    bump();
    if (result.ok) return { status: result.status || 200, body: result.body ?? true };
    return { status: result.status || 502, body: result.body ?? { error: 'Question submission failed' } };
  };

  const applyEnabled = (value: boolean) => {
    enabled = value;
    ready = true;
    if (owner.tryClaim(value)) owner.updateQuestionEnabled(value);
    for (const entry of requests.values()) arm(entry);
    bump();
  };

  /** Defaults to enabled; unreadable settings leave the feature off. */
  const load = async () => {
    pruneStalePauseMarkers();
    try {
      applyEnabled((await settings.read())[QUESTION_KEY] !== false);
    } catch {
      ready = false;
    }
  };

  const setEnabled = async (value: unknown) => {
    if (typeof value !== 'boolean') throw invalid('enabled must be a boolean', 'enabled');
    await settings.persist({ [QUESTION_KEY]: value });
    applyEnabled(value);
    return snapshot();
  };

  const syncEnabled = (value: boolean) => {
    if (ready && enabled === value) return;
    applyEnabled(value);
  };

  const handleEvent = async (event: CanonicalEvent) => {
    const properties = record(event.properties);
    const directory = event.directory && event.directory !== 'global' ? event.directory : '';
    if (event.type === 'form.created') {
      const form = record(properties.form);
      if (form.metadata?.kind === 'question') track(form, directory);
      return;
    }
    const resolved =
      event.type === 'form.replied' ||
      event.type === 'form.cancelled' ||
      event.type === 'question.replied' ||
      event.type === 'question.rejected';
    if (!resolved) return;
    const requestID = str(properties.requestID) || str(properties.formID) || str(properties.id);
    if (requestID) clearPauseMarker(requestID);
    const entry = requests.get(requestID);
    if (!entry) return;
    const resolution: QuestionResolution =
      event.type === 'form.cancelled' || event.type === 'question.rejected' ? 'rejected' : 'replied';
    settle(entry, resolution);
    bump();
  };

  return {
    load,
    snapshot,
    setEnabled,
    syncEnabled,
    pause,
    submit,
    handleEvent,
    dispose: () => {
      disposed = true;
      closePauseWatcher();
      for (const entry of requests.values()) disarm(entry);
      if (ownsLock) owner.release();
    },
  };
}

export interface AutoPoliciesShape {
  readonly permission: ReturnType<typeof makePermissionAutoAccept>;
  readonly question: ReturnType<typeof makeQuestionAutoDelegate>;
}

export class AutoPoliciesService extends Context.Service<AutoPoliciesService, AutoPoliciesShape>()(
  '@yuriai/gateway/AutoPoliciesService',
) {}

export const AutoPoliciesServiceLive = Layer.effect(
  AutoPoliciesService,
  Effect.gen(function* () {
    const config = yield* GatewayConfig;
    const bus = yield* CanonicalEventBus;
    const ports = yield* AutomationPorts;
    const owner = yield* AutomationOwner;
    const permission = makePermissionAutoAccept({ config, bus, ports, owner });
    yield* observeCanonicalEvents(bus, {
      name: 'permission-auto-accept',
      types: new Set(['session.created', 'session.updated', 'permission.asked', 'runtime.request.created']),
      handle: permission.handleEvent,
    });
    const afterSeq = yield* bus.latestSeq();
    const question = yield* Effect.acquireRelease(
      Effect.sync(() => makeQuestionAutoDelegate({ config, bus, ports, owner })),
      (service) => Effect.sync(() => service.dispose()),
    );
    yield* Effect.promise(() => question.load());
    yield* observeCanonicalEvents(bus, {
      name: 'question-auto-delegate', afterSeq,
      types: new Set(['form.created', 'form.replied', 'form.cancelled', 'question.replied', 'question.rejected']),
      handle: question.handleEvent,
    });
    return { permission, question };
  }),
).pipe(Layer.provide(AutomationOwnerLive));
