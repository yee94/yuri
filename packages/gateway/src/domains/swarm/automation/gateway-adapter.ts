import crypto from 'node:crypto';
import type { ScheduledTaskSwarmCoordinator } from '../../automation/scheduled-tasks.ts';
import type { CanonicalEventBusService } from '../../../core/event-bus.ts';
import type { LlmGatewayServiceShape, LlmModelRef } from '../../llm/index.ts';
import { localProjects, projectRoots, type Settings } from '../../config/settings-store.ts';
import type { RemoteDelegationRecord } from '../../remote-delegation/types.ts';
import { isSettled, projectSessionMessages, type MessageRecord } from '../../sessions/message-projection.ts';
import { isVisibleSession } from '../../sessions/session-index.ts';
import { isPlainObject, type Json, type SessionUpstreamService } from '../../sessions/shared.ts';
import type {
  AutomationAuthPolicy,
  AutomationFeature,
  AutomationOptions,
  ConsumerKind,
  ExistingTaskDedupPort,
  ExternalCallProbeResult,
  InputFragment,
  InputRef,
  MatterStatus,
  ModelInvoker,
  ModelInvokeRequest,
  ModelInvokeResponse,
  NativeSourceDataPort,
  ProposedChanges,
  ProposedMatterChange,
  ProposedMemoryChange,
  SettledTurnSnapshot,
  SourceEventOrigin,
  SourceSessionPage,
  SourceSessionPageItem,
  SourceTurnPage,
  SwarmContext,
  TurnRange,
  WorkerOptions,
} from './contracts.ts';
import { createAutomation } from './index.ts';
import type { SmallModelService } from '../../ops/small-model.ts';
import { memoryModel, recordsMemory } from './memory-policy.ts';

export type MaybeLazy<T> = T | (() => T | null | undefined);

function resolveLazy<T>(value: MaybeLazy<T> | undefined): T | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'function') {
    return (value as () => T | null | undefined)() ?? null;
  }
  return value;
}

/** Structural subset of YU `SwarmUsageFeature` (`domains/swarm/usage/types.ts`) for background task metering. */
export interface AutomationUsageLedgerPort {
  beginCall(input: {
    readonly requestId: string;
    readonly attemptId: string;
    readonly projectId?: string;
    readonly sid?: string;
    readonly turnId?: string;
    readonly provider: string;
    readonly model: string;
    readonly agent?: string;
    readonly purpose?: string;
    readonly executorDeviceId?: string;
    readonly exitDeviceId?: string;
    readonly observedAt?: number;
    readonly currency?: string;
    readonly priceVersion?: string;
  }): Promise<unknown> | unknown;
  settleCall(input: {
    readonly requestId: string;
    readonly attemptId: string;
    readonly providerRequestId?: string;
    readonly status: 'settled' | 'failed_unsent' | 'failed_error' | 'unresolved';
    readonly tokens?: {
      readonly input?: number;
      readonly output?: number;
      readonly reasoning?: number;
      readonly cacheRead?: number;
      readonly cacheWrite?: number;
    };
    readonly costMicros?: number;
    readonly costUsd?: number;
    readonly currency?: string;
    readonly priceVersion?: string;
    readonly settledAt?: number;
    readonly errorCode?: string;
  }): Promise<unknown> | unknown;
  recordTurn?(input: {
    readonly sid: string;
    readonly turnId: string;
    readonly writerEpoch?: number;
    readonly projectId?: string;
    readonly provider: string;
    readonly model: string;
    readonly agent?: string;
    readonly purpose?: string;
    readonly observedAt?: number;
  }): Promise<unknown> | unknown;
}

export interface GatewayScheduledTaskRunLike {
  readonly id: string;
  readonly projectId?: string;
  readonly taskId: string;
  readonly trigger?: string;
  readonly status: string;
  readonly sessionId?: string | null;
  readonly startedAt: number;
  readonly finishedAt?: number | null;
  readonly slotAt?: number | null;
  readonly event?: unknown;
}

export interface GatewayScheduledTaskRunPageLike {
  readonly runs: ReadonlyArray<GatewayScheduledTaskRunLike>;
  readonly nextCursor: string | null;
  readonly complete: boolean;
}

/** Structural subset of `ScheduledTasksServiceShape` (`domains/automation/scheduled-tasks.ts`). */
export interface GatewayScheduledTasksLike {
  readonly sessionTaskKeys?: (sessionIds: readonly string[]) => Map<string, string>;
  readonly listRuns?: (query?: {
    readonly before?: string | null;
    readonly limit?: string | number | null;
    readonly projectId?: string | null;
    readonly taskId?: string | null;
  }) => GatewayScheduledTaskRunPageLike;
  readonly runNow?: (taskId: string, projectId?: string | null) => Promise<unknown>;
  readonly setSwarmCoordinator?: (coordinator: ScheduledTaskSwarmCoordinator | null) => void;
  readonly getSwarmCoordinator?: () => ScheduledTaskSwarmCoordinator | null;
}

/** Structural subset of `RemoteDelegationService` for Fleet launchKey dedup & status probes. */
export interface GatewayRemoteDelegationLike {
  readonly get?: (id: string) => RemoteDelegationRecord | null | undefined;
  readonly list?: (filter?: { readonly limit?: number }) => ReadonlyArray<RemoteDelegationRecord>;
}

/** Structural subset of `workspace.ops.smallModel`. */
export type GatewaySmallModelLike = Pick<SmallModelService, 'generate'>;

/** Structural subset of `workspace.settings`. */
export interface GatewaySettingsReaderLike {
  readonly read: () => Promise<Record<string, unknown>>;
}

export interface GatewayAutomationDeps {
  readonly beforeHistoryScan?: () => Promise<void>;
  readonly resolveKnowledgeSource?: AutomationOptions['resolveKnowledgeSource'];
  /** Existing Gateway `CanonicalEventBusService` (`services.eventBus`). */
  readonly eventBus?: CanonicalEventBusService;
  /** Existing Gateway `SessionUpstreamService` (`services.sessions.upstream`). */
  readonly upstream?: SessionUpstreamService;
  /** Returns local runtime instance ID(s) that emit local events (e.g. `() => services.supervisor.defaultInstanceId()`). */
  readonly defaultInstanceId?: () => string;
  /** Additional local runtime instance IDs whose events belong to this host. */
  readonly localInstanceIds?: () => readonly string[];
  /** Existing Gateway Clean LLM Gateway (`services.llm`). */
  readonly llm?: MaybeLazy<LlmGatewayServiceShape>;
  /** Shared summary and small model service (`workspaceReg.ops.smallModel` or getter). */
  readonly smallModel?: MaybeLazy<GatewaySmallModelLike>;
  /** Workspace settings store (`workspaceReg.settings` or getter) for project verification. */
  readonly settings?: MaybeLazy<GatewaySettingsReaderLike>;
  /** Existing Scheduled Tasks service (`services.assistants.scheduledTasks`) for dedup & internal session guard. */
  readonly scheduledTasks?: MaybeLazy<GatewayScheduledTasksLike>;
  /** Existing Fleet Remote Delegation service (`() => remoteDelegationRef`) for launchKey dedup & external probes. */
  readonly remoteDelegation?: MaybeLazy<GatewayRemoteDelegationLike>;
  /** YU Swarm Usage Ledger (`usage`) for task model call metering. */
  readonly usage?: MaybeLazy<AutomationUsageLedgerPort>;
  /** Optional explicit model override for background automation inference. */
  readonly model?: LlmModelRef;
  /** Optional custom model invoker override (useful in tests or specialized runtimes). */
  readonly invokeModel?: ModelInvoker;
  /** Optional custom sourceData override. */
  readonly sourceData?: NativeSourceDataPort;
  /** Optional authorization & project policy. */
  readonly authPolicy?: AutomationAuthPolicy;
  /** Worker options (`isMobile: true` suppresses `'worker'` service publishing by default). */
  readonly worker?: WorkerOptions;
  readonly consumers?: ReadonlyArray<ConsumerKind>;
  readonly recipeVersions?: Readonly<Partial<Record<ConsumerKind, string>>>;
  readonly spaceId?: string;
  readonly writerEpoch?: number;
  readonly dbPath?: string;
  readonly clock?: () => number;
  readonly autoRecover?: boolean;
  readonly autoDispatch?: boolean;
  readonly offlineDevicesCount?: () => number;
}

const MAX_EXCERPT_CHARS = 16_000;
const MAX_MESSAGE_PAGES_PER_SCAN = 50;
const SESSION_SCAN_CURSOR_PREFIX = 'ybf1.';
const RUNNING_TOOL_STATES = new Set(['running', 'pending', 'in_progress', 'queued']);

function isAsciiHeaderValue(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

interface SessionScanCursorState {
  readonly dirs: readonly (string | null)[];
  readonly dirIndex: number;
  readonly rawCursor: string | null;
}

function encodeSessionScanCursor(state: SessionScanCursorState): string {
  return `${SESSION_SCAN_CURSOR_PREFIX}${Buffer.from(JSON.stringify(state), 'utf8').toString('base64url')}`;
}

function decodeSessionScanCursor(cursor: string): SessionScanCursorState {
  if (!cursor.startsWith(SESSION_SCAN_CURSOR_PREFIX)) {
    throw new Error('Invalid session scan cursor');
  }
  const parsed = JSON.parse(
    Buffer.from(cursor.slice(SESSION_SCAN_CURSOR_PREFIX.length), 'base64url').toString('utf8'),
  ) as unknown;
  if (
    !isPlainObject(parsed) ||
    !Array.isArray(parsed.dirs) ||
    typeof parsed.dirIndex !== 'number' ||
    !Number.isInteger(parsed.dirIndex) ||
    parsed.dirIndex < 0 ||
    parsed.dirIndex >= parsed.dirs.length ||
    (parsed.rawCursor !== null && typeof parsed.rawCursor !== 'string')
  ) {
    throw new Error('Invalid session scan cursor');
  }
  const dirs = parsed.dirs.map((d) => (typeof d === 'string' && d.trim() ? d.trim() : null));
  return { dirs, dirIndex: parsed.dirIndex, rawCursor: parsed.rawCursor };
}
const SCHEDULED_RUNS_PAGE_SIZE = 200;
const IGNORED_SOURCE_ORIGINS = new Set<SourceEventOrigin>([
  'catalog_sync',
  'history_import',
  'system_aux',
  'task_replay',
  'automation_job',
]);

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function redactSensitiveSnippet(raw: string): string {
  return raw
    .replace(/\bBearer\s+[^\s"',;]+/gi, 'Bearer [REDACTED]')
    .replace(/((?:api[_-]?key|api[_-]?token|access[_-]?token|authorization|password|secret)["']?\s*[:=]\s*["']?)[^\s"'&,;}]+/gi, '$1[REDACTED]')
    .replace(/\bsk-[a-zA-Z0-9_-]+/g, '[REDACTED]')
    .replace(/data:[^;]+;base64,[A-Za-z0-9+/=]{64,}/g, '[BINARY_ATTACHMENT_OMITTED]');
}

interface ParsedTurn {
  readonly turnId: string;
  readonly turnOrder: number;
  readonly messages: readonly MessageRecord[];
  readonly persisted: boolean;
  readonly inputRevision: string;
  readonly messageIds: readonly string[];
  readonly excerpt: string;
  readonly provider?: string;
  readonly model?: string;
  readonly agent?: string;
  readonly observedAt?: number;
}

function isUserAuthoredMessage(msg: MessageRecord): boolean {
  const role = str(msg.info.clientRole) ?? str(msg.info.role);
  if (role !== 'user') return false;
  if (msg.parts.length === 0) return true;
  if (msg.parts.some((p) => p?.type === 'subtask' || p?.type === 'compaction')) return false;
  return !msg.parts.every((p) => p?.synthetic === true);
}

function hasPendingToolPart(msg: MessageRecord): boolean {
  for (const part of msg.parts) {
    if (part?.type !== 'tool') continue;
    const state = isPlainObject(part.state) ? part.state : {};
    const status = str(state.status)?.toLowerCase();
    if (status && RUNNING_TOOL_STATES.has(status)) return true;
  }
  return false;
}

function renderMessageText(msg: MessageRecord): string {
  const role = str(msg.info.role) ?? 'unknown';
  const chunks: string[] = [];
  for (const part of msg.parts) {
    if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
      chunks.push(part.text.trim());
    } else if (part?.type === 'tool') {
      const toolName = str(part.tool) ?? str(part.name) ?? 'tool';
      const state = isPlainObject(part.state) ? part.state : {};
      const status = str(state.status) ?? 'unknown';
      const output = typeof state.output === 'string' ? state.output.slice(0, 400) : '';
      chunks.push(`[tool:${toolName} status=${status}${output ? ` output=${output}` : ''}]`);
    }
  }
  return `${role}: ${redactSensitiveSnippet(chunks.join('\n'))}`;
}

function extractTurnModelMeta(msgs: readonly MessageRecord[]): {
  provider?: string;
  model?: string;
  agent?: string;
  observedAt?: number;
} {
  // Inspect newest assistant messages first, then fall back to other messages in the turn; never fabricate values.
  const ordered = [
    ...msgs.filter((m) => str(m.info.role) === 'assistant').reverse(),
    ...msgs.filter((m) => str(m.info.role) !== 'assistant').reverse(),
  ];
  let provider: string | undefined;
  let model: string | undefined;
  let agent: string | undefined;
  let observedAt: number | undefined;
  for (const msg of ordered) {
    const modelObj = isPlainObject(msg.info.model) ? msg.info.model : null;
    if (!provider) provider = str(modelObj?.providerID) ?? str(msg.info.providerID);
    if (!model) model = str(modelObj?.modelID) ?? str(modelObj?.id) ?? str(msg.info.modelID);
    if (!agent) agent = str(msg.info.agent);
    if (observedAt === undefined) {
      const completed = Number(msg.info.time?.completed ?? msg.info.time?.created ?? 0);
      if (Number.isFinite(completed) && completed > 0) observedAt = completed;
    }
  }
  return {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(agent ? { agent } : {}),
    ...(observedAt !== undefined ? { observedAt } : {}),
  };
}

function groupMessagesIntoTurns(rawRecords: readonly MessageRecord[]): ParsedTurn[] {
  const ordered = [...rawRecords].sort((a, b) => {
    const ta = Number(a.info.time?.created ?? 0);
    const tb = Number(b.info.time?.created ?? 0);
    return ta - tb;
  });

  const groups: MessageRecord[][] = [];
  let current: MessageRecord[] | null = null;

  for (const msg of ordered) {
    if (isUserAuthoredMessage(msg)) {
      current = [msg];
      groups.push(current);
    } else if (current) {
      current.push(msg);
    }
  }

  return groups.map((msgs, idx) => {
    const userMsg = msgs[0]!;
    const turnId = str(userMsg.info.id) ?? `turn_${idx + 1}`;
    const assistantMsgs = msgs.filter((m) => str(m.info.role) === 'assistant');
    const persisted =
      assistantMsgs.length > 0 &&
      assistantMsgs.every((m) => isSettled(m) && !hasPendingToolPart(m));
    const messageIds = msgs.map((m) => str(m.info.id) ?? '').filter(Boolean);
    const digestSeed = msgs.map((m) => ({
      id: str(m.info.id) ?? '',
      role: str(m.info.role) ?? '',
      completed: Number(m.info.time?.completed ?? 0),
      parts: m.parts.map((p) => ({
        type: p?.type ?? '',
        text: typeof p?.text === 'string' ? p.text : undefined,
        toolStatus: isPlainObject(p?.state) ? str(p.state.status) : undefined,
      })),
    }));
    const inputRevision = crypto
      .createHash('sha256')
      .update(JSON.stringify(digestSeed))
      .digest('hex')
      .slice(0, 24);
    const excerpt = msgs.map(renderMessageText).join('\n');
    const modelMeta = extractTurnModelMeta(msgs);
    return {
      turnId,
      turnOrder: idx + 1,
      messages: msgs,
      persisted,
      inputRevision,
      messageIds,
      excerpt,
      ...modelMeta,
    };
  });
}

function isAuxiliaryUpstreamSession(session: Json): boolean {
  if (str(session.parentID)) return true;
  if (isPlainObject(session.time) && session.time.archived) return true;
  if (!isVisibleSession(session)) return true;
  const yuriMeta = isPlainObject(session.metadata) && isPlainObject(session.metadata.yuri) ? session.metadata.yuri : null;
  if (yuriMeta) {
    if (yuriMeta.scheduledTask || yuriMeta.assistantTrigger || yuriMeta.assistant || yuriMeta.automationJob) {
      return true;
    }
    if (isPlainObject(yuriMeta.script) && yuriMeta.script.visible !== true) {
      return true;
    }
  }
  return false;
}

export function createGatewaySourceDataPort(deps: {
  readonly beforeHistoryScan?: () => Promise<void>;
  readonly upstream: SessionUpstreamService;
  readonly settings?: MaybeLazy<GatewaySettingsReaderLike>;
  readonly scheduledTasks?: MaybeLazy<GatewayScheduledTasksLike>;
  readonly remoteDelegation?: MaybeLazy<GatewayRemoteDelegationLike>;
  readonly usage?: MaybeLazy<AutomationUsageLedgerPort>;
}): NativeSourceDataPort {
  const { upstream } = deps;
  const base = () => upstream.apiBaseUrl() ?? 'http://opencode.internal';

  const buildUpstreamUrlAndHeaders = (
    pathname: string,
    directory?: string | null,
    extraHeaders?: Record<string, string>,
  ): { readonly url: URL; readonly headers: Headers } => {
    const url = new URL(pathname, base());
    const headers = new Headers(extraHeaders);
    if (directory && directory.trim()) {
      const cleanDir = directory.trim();
      url.searchParams.set('directory', cleanDir);
      if (isAsciiHeaderValue(cleanDir)) {
        headers.set('x-opencode-directory', cleanDir);
      } else {
        headers.set('x-opencode-directory', encodeURIComponent(cleanDir));
        headers.set('x-opencode-directory-encoding', 'uri');
      }
    }
    return { url, headers };
  };

  const resolveLocalScanDirectories = async (): Promise<readonly (string | null)[]> => {
    const settings = resolveLazy(deps.settings);
    if (!settings) return [null];
    const data = await settings.read();
    if (!isPlainObject(data)) {
      throw new Error('Invalid workspace settings payload for session scan');
    }
    if (data.projects !== undefined && !Array.isArray(data.projects)) {
      throw new Error('Invalid workspace settings projects payload for session scan');
    }
    const dirs = new Set<string>();
    for (const proj of localProjects(data as Settings)) {
      for (const root of projectRoots(proj)) {
        const clean = root.trim();
        if (clean) dirs.add(clean);
      }
    }
    return dirs.size > 0 ? [...dirs] : [null];
  };

  const fetchSessionMeta = async (sid: string): Promise<Json | null> => {
    const res = await upstream.fetch(new URL(`/api/session/${encodeURIComponent(sid)}`, base()), {
      headers: { Accept: 'application/json' },
    });
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`Upstream session read failed (${res.status}) for ${sid}`);
    }
    const body = (await res.json()) as unknown;
    if (!isPlainObject(body)) {
      throw new Error(`Invalid upstream session payload for ${sid}`);
    }
    const data = isPlainObject(body.data) ? body.data : body;
    if (!isPlainObject(data)) {
      throw new Error(`Invalid upstream session data for ${sid}`);
    }
    return data;
  };

  const fetchMessagePage = async (
    sid: string,
    cursor: string | null,
    limit: number,
  ): Promise<{ records: MessageRecord[]; next: string | null; rawCount: number } | null> => {
    const effectiveLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    const url = new URL(`/api/session/${encodeURIComponent(sid)}/message`, base());
    // Upstream rejects `order` together with `cursor`.
    if (cursor) {
      url.searchParams.set('cursor', cursor);
    } else {
      url.searchParams.set('order', 'desc');
    }
    url.searchParams.set('limit', String(effectiveLimit));
    const res = await upstream.fetch(url, { headers: { Accept: 'application/json' } });
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`Upstream message read failed (${res.status}) for ${sid}`);
    }
    const body = (await res.json()) as unknown;
    const rawList = Array.isArray(body) ? body : isPlainObject(body) && Array.isArray(body.data) ? body.data : null;
    if (!rawList) {
      throw new Error(`Invalid upstream message payload for ${sid}`);
    }
    const hasCursorMeta = isPlainObject(body) && isPlainObject(body.cursor);
    if (isPlainObject(body) && (body.truncated === true || body.partial === true)) {
      throw new Error(`Upstream message list truncated for ${sid}`);
    }
    const rawNext =
      hasCursorMeta && typeof body.cursor.next === 'string' && body.cursor.next ? body.cursor.next : null;
    if (rawNext && rawNext === cursor) {
      throw new Error(`Repeated upstream message cursor for ${sid}`);
    }
    if (rawList.length === 0 && rawNext) {
      throw new Error(`Empty upstream message page with cursor for ${sid}`);
    }
    // A full page with no pagination cursor metadata is a suspected silent truncation.
    if (!rawNext && !hasCursorMeta && rawList.length >= effectiveLimit) {
      throw new Error(`Upstream message list truncated without pagination cursor for ${sid}`);
    }
    return {
      records: projectSessionMessages((rawList as unknown[]).slice().reverse()),
      next: rawNext,
      rawCount: rawList.length,
    };
  };

  const fetchSessionTurns = async (sid: string): Promise<ParsedTurn[] | null> => {
    const page = await fetchMessagePage(sid, null, 100);
    if (!page) return null;
    return groupMessagesIntoTurns(page.records);
  };

  const readSessionTimestamp = (value: unknown): number | undefined => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  };

  const readSessionOrigin = (session: Json): SourceEventOrigin | undefined => {
    const yuriMeta =
      isPlainObject(session.metadata) && isPlainObject(session.metadata.yuri) ? session.metadata.yuri : null;
    return str(session.origin) ?? str(yuriMeta?.origin);
  };

  const isSyncReplicaSession = (session: Json): boolean => {
    const yuriMeta =
      isPlainObject(session.metadata) && isPlainObject(session.metadata.yuri) ? session.metadata.yuri : null;
    return yuriMeta?.syncReplica === true || yuriMeta?.isSyncReplica === true;
  };

  const resolveProjectId = (session: Json): string =>
    str(session.projectID) ?? str(session.projectId) ?? str(session.directory) ?? 'default';

  const isLegacyScheduledSession = (sid: string): boolean => {
    const sched = resolveLazy(deps.scheduledTasks);
    if (!sched?.sessionTaskKeys) return false;
    return sched.sessionTaskKeys([sid]).has(sid);
  };

  return {
    getSettledTurnState: async (sid, turnId): Promise<SettledTurnSnapshot | null> => {
      const session = await fetchSessionMeta(sid);
      if (!session) return null;
      const auxiliary = isAuxiliaryUpstreamSession(session) || isLegacyScheduledSession(sid);
      const turns = await fetchSessionTurns(sid);
      if (!turns || turns.length === 0) return null;

      // Explicit turnId MUST match; never silently fall back to latest
      const matched =
        turnId === 'latest'
          ? turns[turns.length - 1]!
          : turns.find((t) => t.turnId === turnId || t.messageIds.includes(turnId)) ?? null;
      if (!matched) return null;

      const projectId = resolveProjectId(session);
      // Only record turn when original turn supplies real provider and model; never fabricate values
      if (matched.persisted && !auxiliary && matched.provider && matched.model) {
        const usage = resolveLazy(deps.usage);
        if (usage?.recordTurn) {
          await Promise.resolve(
            usage.recordTurn({
              sid,
              turnId: matched.turnId,
              projectId,
              provider: matched.provider,
              model: matched.model,
              ...(matched.agent ? { agent: matched.agent } : {}),
              purpose: 'chat',
              ...(matched.observedAt !== undefined ? { observedAt: matched.observedAt } : {}),
            }),
          );
        }
      }

      return {
        sid,
        projectId,
        turnId: matched.turnId,
        turnOrder: matched.turnOrder,
        observedAt: matched.observedAt,
        inputRevision: matched.inputRevision,
        persisted: matched.persisted,
        messageIds: matched.messageIds,
        isAuxiliary: auxiliary,
      };
    },

    listSettledTurns: async (sid?: string): Promise<readonly SettledTurnSnapshot[]> => {
      const sids: string[] = [];
      if (sid) {
        sids.push(sid);
      } else {
        const url = new URL('/api/session', base());
        url.searchParams.set('limit', '50');
        const res = await upstream.fetch(url, { headers: { Accept: 'application/json' } });
        if (!res.ok) {
          throw new Error(`Upstream session list failed (${res.status})`);
        }
        const body = (await res.json()) as unknown;
        const rows = Array.isArray(body) ? body : isPlainObject(body) && Array.isArray(body.data) ? body.data : null;
        if (!rows) {
          throw new Error('Invalid upstream session list payload');
        }
        for (const row of rows) {
          if (isPlainObject(row) && str(row.id) && !isAuxiliaryUpstreamSession(row)) {
            sids.push(str(row.id)!);
          }
        }
      }

      const out: SettledTurnSnapshot[] = [];
      for (const id of sids) {
        if (isLegacyScheduledSession(id)) continue;
        const session = await fetchSessionMeta(id);
        if (!session || isAuxiliaryUpstreamSession(session)) continue;
        const projectId = resolveProjectId(session);
        const turns = await fetchSessionTurns(id);
        if (!turns) continue;
        for (const t of turns) {
          if (!t.persisted) continue;
          out.push({
            sid: id,
            projectId,
            turnId: t.turnId,
            turnOrder: t.turnOrder,
            observedAt: t.observedAt,
            inputRevision: t.inputRevision,
            persisted: true,
            messageIds: t.messageIds,
            isAuxiliary: false,
          });
        }
      }
      return out;
    },

    listSourceSessionsPage: async (input): Promise<SourceSessionPage> => {
      if (!input.cursor) await deps.beforeHistoryScan?.();
      const scanState: SessionScanCursorState = input.cursor
        ? decodeSessionScanCursor(input.cursor)
        : { dirs: await resolveLocalScanDirectories(), dirIndex: 0, rawCursor: null };
      const activeDir = scanState.dirs[scanState.dirIndex] ?? null;
      const effectiveLimit = Math.max(1, Math.min(200, Math.trunc(input.limit)));
      const { url, headers } = buildUpstreamUrlAndHeaders('/api/session', activeDir, { Accept: 'application/json' });
      url.searchParams.set('parentID', 'null');
      url.searchParams.set('limit', String(effectiveLimit));
      if (scanState.rawCursor) {
        url.searchParams.set('cursor', scanState.rawCursor);
      } else {
        url.searchParams.set('order', 'desc');
      }
      const res = await upstream.fetch(url, { headers });
      if (!res.ok) {
        throw new Error(`Upstream session list failed (${res.status})`);
      }
      const body = (await res.json()) as unknown;
      const rows = Array.isArray(body) ? body : isPlainObject(body) && Array.isArray(body.data) ? body.data : null;
      if (!rows) {
        throw new Error('Invalid upstream session list payload');
      }
      const hasCursorMeta = isPlainObject(body) && isPlainObject(body.cursor);
      if (isPlainObject(body) && (body.truncated === true || body.partial === true)) {
        throw new Error('Upstream session list truncated');
      }
      const rawNext =
        hasCursorMeta && typeof body.cursor.next === 'string' && body.cursor.next ? body.cursor.next : null;
      if (rawNext && rawNext === scanState.rawCursor) {
        throw new Error('Repeated upstream session cursor');
      }
      if (rows.length === 0 && rawNext) {
        throw new Error('Empty upstream session page with cursor');
      }
      // A full page with no pagination cursor metadata is a suspected silent truncation.
      if (!rawNext && !hasCursorMeta && rows.length >= effectiveLimit) {
        throw new Error('Upstream session list truncated without pagination cursor');
      }

      const nextCursor = rawNext
        ? encodeSessionScanCursor({ dirs: scanState.dirs, dirIndex: scanState.dirIndex, rawCursor: rawNext })
        : scanState.dirIndex + 1 < scanState.dirs.length
          ? encodeSessionScanCursor({ dirs: scanState.dirs, dirIndex: scanState.dirIndex + 1, rawCursor: null })
          : null;

      const sessions: SourceSessionPageItem[] = [];
      for (const row of rows) {
        if (!isPlainObject(row)) continue;
        const id = str(row.id);
        if (!id) continue;
        if (isAuxiliaryUpstreamSession(row) || isLegacyScheduledSession(id) || isSyncReplicaSession(row)) continue;
        const origin = readSessionOrigin(row);
        if (origin && IGNORED_SOURCE_ORIGINS.has(origin)) continue;
        const time = isPlainObject(row.time) ? row.time : null;
        const createdAt = readSessionTimestamp(time?.created);
        const updatedAt = readSessionTimestamp(time?.updated ?? time?.created);
        if (input.until !== undefined && createdAt !== undefined && createdAt >= input.until) continue;
        if (input.since !== undefined && updatedAt !== undefined && updatedAt < input.since) continue;
        sessions.push({
          sid: id,
          projectId: resolveProjectId(row),
          ...(updatedAt !== undefined ? { updatedAt } : {}),
          ...(createdAt !== undefined ? { createdAt } : {}),
          isAuxiliary: false,
          ...(origin ? { origin } : {}),
        });
      }
      return { sessions, nextCursor };
    },

    listSessionTurnsPage: async (input): Promise<SourceTurnPage> => {
      if (isLegacyScheduledSession(input.sid)) return { turns: [], nextCursor: null };
      const session = await fetchSessionMeta(input.sid);
      if (!session || isAuxiliaryUpstreamSession(session) || isSyncReplicaSession(session)) {
        return { turns: [], nextCursor: null };
      }
      const origin = readSessionOrigin(session);
      if (origin && IGNORED_SOURCE_ORIGINS.has(origin)) {
        return { turns: [], nextCursor: null };
      }

      const projectId = resolveProjectId(session);
      const seenIds = new Set<string>();
      const seenPageCursors = new Set<string>(input.cursor ? [input.cursor] : []);
      let accumulated: MessageRecord[] = [];
      let cursor: string | null = input.cursor ?? null;
      let nextCursor: string | null = null;
      let pagesFetched = 0;

      // Fetch at least one page; if the oldest message is not a user boundary, pull prior page(s) to close the split turn.
      while (pagesFetched < MAX_MESSAGE_PAGES_PER_SCAN) {
        const page = await fetchMessagePage(input.sid, cursor, input.limit);
        if (!page) return { turns: [], nextCursor: null };
        pagesFetched += 1;
        const fresh = page.records.filter((m) => {
          const mid = str(m.info.id);
          if (!mid) return true;
          if (seenIds.has(mid)) return false;
          seenIds.add(mid);
          return true;
        });
        accumulated = [...fresh, ...accumulated];
        nextCursor = page.next;
        if (!nextCursor || accumulated.length === 0 || isUserAuthoredMessage(accumulated[0]!)) {
          break;
        }
        if (seenPageCursors.has(nextCursor)) {
          throw new Error(`Duplicate upstream message cursor for ${input.sid}`);
        }
        seenPageCursors.add(nextCursor);
        cursor = nextCursor;
      }

      if (nextCursor && accumulated.length > 0 && !isUserAuthoredMessage(accumulated[0]!)) {
        throw new Error(`Session turn spans more than ${MAX_MESSAGE_PAGES_PER_SCAN} pages for ${input.sid}`);
      }

      const parsedTurns = groupMessagesIntoTurns(accumulated);
      const isMultiPage = Boolean(input.cursor || nextCursor);

      let oldestObservedAt: number | undefined;
      const out: SettledTurnSnapshot[] = [];
      for (let i = 0; i < parsedTurns.length; i += 1) {
        const t = parsedTurns[i]!;
        if (t.observedAt !== undefined) {
          oldestObservedAt = oldestObservedAt === undefined ? t.observedAt : Math.min(oldestObservedAt, t.observedAt);
        }
        if (!t.persisted) continue;
        if (input.until !== undefined && t.observedAt !== undefined && t.observedAt >= input.until) continue;
        if (input.since !== undefined && (t.observedAt === undefined || t.observedAt < input.since)) continue;

        const userCreated = readSessionTimestamp(t.messages[0]?.info.time?.created) ?? t.observedAt;
        const turnOrder = isMultiPage && userCreated !== undefined ? Math.trunc(userCreated) * 1000 + i : t.turnOrder;
        out.push({
          sid: input.sid,
          projectId,
          turnId: t.turnId,
          turnOrder,
          observedAt: t.observedAt,
          inputRevision: t.inputRevision,
          persisted: true,
          messageIds: t.messageIds,
          isAuxiliary: false,
          ...(origin ? { origin } : {}),
        });
      }

      // Stop scanning older pages once the oldest complete turn on this page predates `since`.
      const effectiveNext =
        input.since !== undefined && oldestObservedAt !== undefined && oldestObservedAt < input.since
          ? null
          : nextCursor;

      return { turns: out, nextCursor: effectiveNext };
    },

    readInputFragment: async (
      inputRef: InputRef,
      range: TurnRange,
      inputRevision: string,
    ): Promise<InputFragment | null> => {
      const session = await fetchSessionMeta(inputRef.sid);
      if (!session || isAuxiliaryUpstreamSession(session)) return null;

      const seenIds = new Set<string>();
      const seenPageCursors = new Set<string>();
      let accumulated: MessageRecord[] = [];
      let cursor: string | null = null;
      let selected: ParsedTurn[] = [];
      let matchedOrExhausted = false;

      for (let pageIndex = 0; pageIndex < MAX_MESSAGE_PAGES_PER_SCAN; pageIndex += 1) {
        const page = await fetchMessagePage(inputRef.sid, cursor, 100);
        if (!page) return null;
        const fresh = page.records.filter((m) => {
          const mid = str(m.info.id);
          if (!mid) return true;
          if (seenIds.has(mid)) return false;
          seenIds.add(mid);
          return true;
        });
        accumulated = [...fresh, ...accumulated];

        const turns = groupMessagesIntoTurns(accumulated);
        const fromIdx = turns.findIndex((t) => t.turnId === range.from);
        const toIdx = turns.findIndex((t) => t.turnId === range.to);
        if (fromIdx >= 0 && toIdx >= fromIdx) {
          selected = turns.slice(fromIdx, toIdx + 1).filter((t) => t.persisted);
          matchedOrExhausted = true;
          break;
        }
        if (!page.next) {
          // Single-page / order-based fallback for legacy turnRange callers
          selected = turns.filter(
            (t) => t.persisted && t.turnOrder >= range.fromOrder && t.turnOrder <= range.toOrder,
          );
          matchedOrExhausted = true;
          break;
        }
        if (seenPageCursors.has(page.next)) {
          throw new Error(`Duplicate upstream message cursor for ${inputRef.sid}`);
        }
        seenPageCursors.add(page.next);
        cursor = page.next;
      }
      if (!matchedOrExhausted) {
        throw new Error(`Input turn range not found within ${MAX_MESSAGE_PAGES_PER_SCAN} message pages for ${inputRef.sid}`);
      }
      if (selected.length === 0) return null;

      // Verify the latest turn revision matches requested inputRevision
      const latestTurn = selected[selected.length - 1]!;
      if (latestTurn.inputRevision !== inputRevision) return null;

      const excerpt = selected
        .map((t) => `[turn:${t.turnId}]\n${t.excerpt}`)
        .join('\n---\n')
        .slice(0, MAX_EXCERPT_CHARS);
      const messageIds = selected.flatMap((t) => t.messageIds);

      return {
        sid: inputRef.sid,
        inputRevision,
        range,
        excerpt,
        messageIds,
        metadata: { projectId: inputRef.projectId },
      };
    },

    checkExternalCallStatus: async (modelRequestId: string): Promise<ExternalCallProbeResult> => {
      const del = resolveLazy(deps.remoteDelegation);
      if (!del) return { status: 'unknown', reason: 'no_external_probe' };
      const record =
        del.get?.(modelRequestId) ??
        del.list?.().find((r) => r.id === modelRequestId || r.launchKey === modelRequestId);
      if (!record) return { status: 'unknown', reason: 'delegation_not_found' };
      if (record.status === 'pending') return { status: 'not_started' };
      if (record.status === 'running' || record.status === 'waiting_input') return { status: 'running' };
      if (record.status === 'failed' || record.status === 'cancelled') return { status: 'failed' };
      return { status: 'unknown', reason: `delegation_status:${record.status}` };
    },

    verifyProjectExists: async (projectId: string): Promise<boolean> => {
      const settings = resolveLazy(deps.settings);
      if (!settings) {
        throw new Error('Workspace settings store is unavailable for project verification');
      }
      const data = await settings.read();
      if (!isPlainObject(data) || !Array.isArray(data.projects)) {
        throw new Error('Invalid workspace settings payload for project verification');
      }
      return data.projects.some(
        (p) => isPlainObject(p) && (str(p.id) === projectId || str(p.path) === projectId),
      );
    },
  };
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  try {
    const parsed = JSON.parse(candidate);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    const first = candidate.indexOf('{');
    const last = candidate.lastIndexOf('}');
    if (first >= 0 && last > first) {
      try {
        const sliced = JSON.parse(candidate.slice(first, last + 1));
        return isPlainObject(sliced) ? sliced : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function buildSystemPrompt(consumer: ConsumerKind): string {
  switch (consumer) {
    case 'summary':
      return 'Summarize the settled conversation turns into strict JSON: {"summary":{"conclusions":["..."],"remaining":["..."]}}. Be concise and factual.';
    case 'memory':
      return 'Extract only explicitly shareable long-term project or user facts into strict JSON: {"memories":[{"id":"stable-slug","scope":"projectId|account","kind":"fact|preference|decision","body":"...","shared":true}]}. Omit private/sensitive secrets.';
    case 'matter':
      return 'Extract tracked work matters into strict JSON: {"matters":[{"id":"stable-slug","projectId":"...","title":"...","progress":"...","status":"open|in_progress|blocked|done"}]}.';
    case 'suggestion':
      return 'Return strict JSON {"suggestion":{"text":"one short next prompt"}}.';
    case 'notification':
      return 'Return strict JSON {"notification":{"title":"...","body":"..."}}.';
  }
}

function normalizeProposedChanges(
  req: ModelInvokeRequest,
  rawText: string,
): ProposedChanges {
  const projectId = str(req.input.metadata?.projectId) ?? 'default';
  const parsed = extractJsonObject(rawText);
  if (!parsed) {
    if (req.consumer === 'summary') {
      return {
        summary: {
          sid: req.input.sid,
          projectId,
          range: req.input.range,
          conclusions: rawText.trim() ? [rawText.trim().slice(0, 600)] : [],
          remaining: [],
          evidenceRefs: [
            {
              sid: req.input.sid,
              turnId: req.input.range.from,
              ...(req.input.messageIds[0] ? { messageId: req.input.messageIds[0] } : {}),
            },
          ],
        },
      };
    }
    return {};
  }

  const out: {
    summary?: ProposedChanges['summary'];
    memories?: ProposedMemoryChange[];
    matters?: ProposedMatterChange[];
    suggestion?: ProposedChanges['suggestion'];
    notification?: ProposedChanges['notification'];
  } = {};

  if (isPlainObject(parsed.summary)) {
    const s = parsed.summary;
    out.summary = {
      ...(str(s.id) ? { id: str(s.id) } : {}),
      sid: str(s.sid) ?? req.input.sid,
      projectId: str(s.projectId) ?? projectId,
      range: req.input.range,
      conclusions: Array.isArray(s.conclusions) ? s.conclusions.filter((x): x is string => typeof x === 'string') : [],
      remaining: Array.isArray(s.remaining) ? s.remaining.filter((x): x is string => typeof x === 'string') : [],
      evidenceRefs: req.input.messageIds.length
        ? [{ sid: req.input.sid, turnId: req.input.range.from, messageId: req.input.messageIds[0]! }]
        : [{ sid: req.input.sid, turnId: req.input.range.from }],
    };
  }

  if (Array.isArray(parsed.memories)) {
    const memories: ProposedMemoryChange[] = [];
    for (const item of parsed.memories) {
      if (!isPlainObject(item) || !str(item.body)) continue;
      memories.push({
        id: str(item.id) ?? `mem_${crypto.createHash('sha256').update(`${projectId}:${item.body}`).digest('hex').slice(0, 12)}`,
        scope: str(item.scope) ?? projectId,
        ...(str(item.agentKey) ? { agentKey: str(item.agentKey) } : {}),
        kind: str(item.kind) ?? 'fact',
        body: str(item.body)!,
        shared: item.shared !== false,
        sources: req.input.messageIds.length
          ? [{ sid: req.input.sid, messageId: req.input.messageIds[0]!, inputRevision: req.input.inputRevision }]
          : [{ sid: req.input.sid, messageId: req.input.range.from, inputRevision: req.input.inputRevision }],
      });
    }
    if (memories.length > 0) out.memories = memories;
  }

  if (Array.isArray(parsed.matters)) {
    const matters: ProposedMatterChange[] = [];
    for (const item of parsed.matters) {
      if (!isPlainObject(item) || (!str(item.title) && typeof item.progress !== 'string')) continue;
      matters.push({
        id: str(item.id) ?? `mat_${crypto.createHash('sha256').update(`${projectId}:${item.title ?? item.progress}`).digest('hex').slice(0, 12)}`,
        projectId: str(item.projectId) ?? projectId,
        ...(str(item.title) ? { title: str(item.title) } : {}),
        ...(typeof item.progress === 'string' ? { progress: item.progress } : {}),
        ...(str(item.status) ? { status: str(item.status) as MatterStatus } : {}),
        links: [{ sid: req.input.sid, turnId: req.input.range.from, inputRevision: req.input.inputRevision }],
      });
    }
    if (matters.length > 0) out.matters = matters;
  }

  if (isPlainObject(parsed.suggestion) && str(parsed.suggestion.text)) {
    out.suggestion = { sid: req.input.sid, text: str(parsed.suggestion.text)! };
  }

  if (isPlainObject(parsed.notification) && str(parsed.notification.title)) {
    out.notification = {
      title: str(parsed.notification.title)!,
      body: str(parsed.notification.body) ?? '',
      sid: req.input.sid,
    };
  }

  return out;
}

async function connectedModels(llm: LlmGatewayServiceShape, signal: AbortSignal) {
  const catalog = await llm.delegate.catalog(signal);
  if (!Array.isArray(catalog?.models)) throw new Error('catalog_unavailable');
  const connected = new Set(Array.isArray(catalog.connected) ? catalog.connected : []);
  return catalog.models.flatMap(m => {
    if (!isPlainObject(m)) return [];
    const model = memoryModel({ providerID: m.providerID, modelID: m.modelID ?? m.id });
    if (!model || (connected.size && !connected.has(model.providerID))) return [];
    return [{ ...model, label: str(m.name) ?? model.modelID }];
  });
}

export function createGatewayModelInvoker(deps: {
  readonly selfDeviceId: string;
  readonly llm?: MaybeLazy<LlmGatewayServiceShape>;
  readonly smallModel?: MaybeLazy<GatewaySmallModelLike>;
  readonly usage?: MaybeLazy<AutomationUsageLedgerPort>;
  readonly model?: LlmModelRef;
  readonly clock?: () => number;
}): ModelInvoker {
  const clock = deps.clock ?? Date.now;

  return async (req: ModelInvokeRequest): Promise<ModelInvokeResponse> => {
    const requestId = `auto:${req.jobId}`;
    const attemptId = `att:${req.attempt}`;
    const projectId = str(req.input.metadata?.projectId) ?? 'default';
    const purpose = `automation:${req.consumer}`;
    const usage = resolveLazy(deps.usage);
    const llm = resolveLazy(deps.llm);
    const smallModel = resolveLazy(deps.smallModel);

    let started = false;
    let providerRequestId: string | undefined;
    let u: Record<string, unknown> = {};
    const begin = async (modelRef: LlmModelRef) => {
      if (usage) {
        await Promise.resolve(
          usage.beginCall({
            requestId,
            attemptId,
            projectId,
            sid: req.input.sid,
            turnId: req.input.range.from,
            provider: modelRef.providerID,
            model: modelRef.modelID,
            agent: 'yuri-automation',
            purpose,
            executorDeviceId: deps.selfDeviceId,
            exitDeviceId: deps.selfDeviceId,
            observedAt: clock(),
          }),
        );
      }
      started = true;
    };
    const receipt = (meta: { id?: unknown; usage?: unknown }) => {
      providerRequestId = str(meta.id);
      u = isPlainObject(meta.usage) ? meta.usage : {};
    };
    try {
      let result: LlmModelRef & { text: string };
      const selected = req.model ?? deps.model;
      if (smallModel && (recordsMemory(req.consumer) || !llm)) {
        result = await smallModel.generate({
          system: buildSystemPrompt(req.consumer),
          prompt: req.input.excerpt,
          purpose,
          model: selected ? `${selected.providerID}/${selected.modelID}` : undefined,
        }, req.signal, { begin, receipt });
      } else if (llm && !recordsMemory(req.consumer)) {
        const modelRef = selected ?? (await connectedModels(llm, req.signal))[0];
        if (!modelRef) throw new Error('no_connected_model_available');
        await begin(modelRef);
        const res = await llm.delegate.complete(
          {
            providerID: modelRef.providerID,
            modelID: modelRef.modelID,
            purpose,
            system: buildSystemPrompt(req.consumer),
            messages: [{ role: 'user', content: req.input.excerpt }],
            prompt: req.input.excerpt,
          },
          req.signal,
        );
        receipt({ id: res.id ?? res.requestId, usage: res.usage });
        result = { ...modelRef, text: str(res.text) ?? str(res.content) ?? '' };
      } else {
        throw new Error('small_model_unavailable');
      }
      const costUsd = typeof u.costUsd === 'number' ? u.costUsd : 0;

      if (usage && started) {
        await Promise.resolve(
          usage.settleCall({
            requestId,
            attemptId,
            status: 'settled',
            ...(providerRequestId ? { providerRequestId } : {}),
            tokens: {
              input: Number(u.inputTokens ?? u.prompt_tokens ?? 0),
              output: Number(u.outputTokens ?? u.completion_tokens ?? 0),
              reasoning: Number(u.reasoningTokens ?? 0),
              cacheRead: Number(u.cacheReadTokens ?? 0),
              cacheWrite: Number(u.cacheWriteTokens ?? 0),
            },
            costMicros: Math.round(costUsd * 1_000_000),
            currency: 'USD',
            settledAt: clock(),
          }),
        );
      }

      return {
        model: { providerID: result.providerID, modelID: result.modelID },
        ...(providerRequestId ? { modelRequestId: providerRequestId } : {}),
        proposedChanges: normalizeProposedChanges(req, result.text),
        externalEffect: 'paid_inference',
      };
    } catch (error) {
      if (usage && started) {
        const code = isPlainObject(error) ? str(error.code) : undefined;
        const status =
          req.signal.aborted
            ? 'unresolved'
            : code === 'no_provider' || code === 'validation_error'
              ? 'failed_unsent'
              : 'failed_error';
        await Promise.resolve(
          usage.settleCall({
            requestId,
            attemptId,
            status,
            settledAt: clock(),
            ...(code ? { errorCode: code } : {}),
          }),
        ).catch(() => undefined);
      }
      throw error;
    }
  };
}

function matchesExactScheduledRun(
  run: GatewayScheduledTaskRunLike,
  runKey: string,
  taskId: string,
  scheduleRevision: string,
  scheduledInstant: string,
  targetSlotTs: number,
): boolean {
  if (run.id === runKey) return true;
  if (typeof run.slotAt === 'number' && Number.isFinite(targetSlotTs) && run.slotAt === targetSlotTs) {
    return true;
  }
  if (isPlainObject(run.event)) {
    const ev = run.event;
    if (
      str(ev.taskId) === taskId &&
      str(ev.scheduleRevision) === scheduleRevision &&
      str(ev.scheduledInstant) === scheduledInstant
    ) {
      return true;
    }
  }
  return false;
}

export function createGatewayExistingTaskDedup(deps: {
  readonly selfInstanceId: string;
  readonly scheduledTasks?: MaybeLazy<GatewayScheduledTasksLike>;
  readonly remoteDelegation?: MaybeLazy<GatewayRemoteDelegationLike>;
}): ExistingTaskDedupPort {
  return {
    isInternalTaskSession: (sid) => {
      const sched = resolveLazy(deps.scheduledTasks);
      if (!sched?.sessionTaskKeys) return false;
      return sched.sessionTaskKeys([sid]).has(sid);
    },

    hasExistingScheduledRun: async (input) => {
      const sched = resolveLazy(deps.scheduledTasks);
      if (!sched?.listRuns) return { exists: false };

      const runKey = `${input.taskId}::${input.scheduleRevision}::${input.scheduledInstant}`;
      const targetSlotTs = Date.parse(input.scheduledInstant);
      const seenCursors = new Set<string>();
      let cursor: string | null = null;

      // Full cursor pagination: never truncate to first 20 items, never approximate by startedAt
      for (;;) {
        const page = sched.listRuns({
          taskId: input.taskId,
          ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
          limit: SCHEDULED_RUNS_PAGE_SIZE,
          ...(cursor ? { before: cursor } : {}),
        });
        for (const run of page.runs) {
          if (run.taskId !== input.taskId) continue;
          if (run.status === 'running') {
            return { exists: true, acceptedByInstanceId: deps.selfInstanceId, status: 'accepted' };
          }
          if (
            matchesExactScheduledRun(
              run,
              runKey,
              input.taskId,
              input.scheduleRevision,
              input.scheduledInstant,
              targetSlotTs,
            )
          ) {
            return {
              exists: true,
              acceptedByInstanceId: deps.selfInstanceId,
              status: run.status === 'success' ? 'completed' : run.status === 'error' ? 'failed' : 'accepted',
            };
          }
        }
        if (page.complete || !page.nextCursor || seenCursors.has(page.nextCursor)) {
          break;
        }
        seenCursors.add(page.nextCursor);
        cursor = page.nextCursor;
      }

      return { exists: false };
    },

    hasDelegationLaunchKey: (launchKey) => {
      const del = resolveLazy(deps.remoteDelegation);
      if (!del?.list) return false;
      return del
        .list()
        .some((r) => r.launchKey === launchKey && r.status !== 'cancelled' && r.status !== 'failed');
    },
  };
}

/**
 * Production Gateway adapter for Y7/Y8 Swarm Automation.
 * Bridges real CanonicalEventBus, SessionUpstream, LlmGateway/SmallModel,
 * YU Usage Ledger, ScheduledTasks, and RemoteDelegation into `createAutomation`.
 */
export function createGatewayAutomation(
  context: SwarmContext,
  deps: GatewayAutomationDeps = {},
): AutomationFeature {
  const sourceData: NativeSourceDataPort | undefined =
    deps.sourceData ??
    (deps.upstream
      ? createGatewaySourceDataPort({
          beforeHistoryScan: deps.beforeHistoryScan,
          upstream: deps.upstream,
          settings: deps.settings,
          scheduledTasks: deps.scheduledTasks,
          remoteDelegation: deps.remoteDelegation,
          usage: deps.usage,
        })
      : undefined);

  const invokeModel: ModelInvoker | undefined =
    deps.invokeModel ??
    (deps.llm || deps.smallModel
      ? createGatewayModelInvoker({
          selfDeviceId: context.network.self.deviceId,
          llm: deps.llm,
          smallModel: deps.smallModel,
          usage: deps.usage,
          model: deps.model,
          clock: deps.clock,
        })
      : undefined);

  const existingTaskDedup = createGatewayExistingTaskDedup({
    selfInstanceId: context.network.self.instanceId,
    scheduledTasks: deps.scheduledTasks,
    remoteDelegation: deps.remoteDelegation,
  });

  const localInstanceIds = () => {
    const ids = new Set<string>([context.network.self.instanceId]);
    const defId = deps.defaultInstanceId?.();
    if (defId) ids.add(defId);
    for (const extra of deps.localInstanceIds?.() ?? []) {
      if (extra) ids.add(extra);
    }
    return [...ids];
  };

  let featureRef: AutomationFeature | null = null;

  const options: AutomationOptions = {
    memoryModels: async signal => {
      const llm = resolveLazy(deps.llm);
      return llm ? connectedModels(llm, signal) : [];
    },
    resolveKnowledgeSource: deps.resolveKnowledgeSource,
    ...(deps.eventBus ? { eventBus: deps.eventBus } : {}),
    ...(sourceData ? { sourceData } : {}),
    ...(invokeModel ? { invokeModel } : {}),
    ...(deps.authPolicy ? { authPolicy: deps.authPolicy } : {}),
    existingTaskDedup,
    localInstanceIds,
    onAuthorityScheduledAccepted: async (input) => {
      const sched = resolveLazy(deps.scheduledTasks);
      if (!sched?.runNow) return;
      try {
        await sched.runNow(input.taskId, input.projectId ?? null);
        await featureRef?.reportScheduledRunOutcome({
          taskId: input.taskId,
          scheduleRevision: input.scheduleRevision,
          scheduledInstant: input.scheduledInstant,
          status: 'completed',
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'scheduled_run_failed';
        await featureRef?.reportScheduledRunOutcome({
          taskId: input.taskId,
          scheduleRevision: input.scheduleRevision,
          scheduledInstant: input.scheduledInstant,
          status: 'failed',
          error: msg.slice(0, 500),
        });
      }
    },
    ...(deps.worker ? { worker: deps.worker } : {}),
    ...(deps.consumers ? { consumers: deps.consumers } : {}),
    ...(deps.recipeVersions ? { recipeVersions: deps.recipeVersions } : {}),
    ...(deps.spaceId ? { spaceId: deps.spaceId } : {}),
    ...(deps.writerEpoch !== undefined ? { writerEpoch: deps.writerEpoch } : {}),
    ...(deps.dbPath ? { dbPath: deps.dbPath } : {}),
    ...(deps.clock ? { clock: deps.clock } : {}),
    ...(deps.autoRecover !== undefined ? { autoRecover: deps.autoRecover } : {}),
    ...(deps.autoDispatch !== undefined ? { autoDispatch: deps.autoDispatch } : {}),
    ...(deps.offlineDevicesCount ? { offlineDevicesCount: deps.offlineDevicesCount } : {}),
  };

  const feature = createAutomation(context, options);
  featureRef = feature;

  const coordinator: ScheduledTaskSwarmCoordinator = {
    claimScheduledSlot: async (slotInput) => {
      const existingDef = await feature.getScheduleDefinition(slotInput.projectId, slotInput.taskId);
      const authority =
        slotInput.ownerInstanceId ??
        existingDef?.ownerInstanceId ??
        context.network.self.instanceId;
      const outcome = await feature.triggerScheduledRun(
        { principal: context.network.self, signal: new AbortController().signal },
        {
          projectId: slotInput.projectId,
          taskId: slotInput.taskId,
          scheduleRevision: slotInput.scheduleRevision,
          scheduledInstant: slotInput.scheduledInstant,
          authorityInstanceId: authority,
        },
      );
      if (authority === context.network.self.instanceId) {
        if (outcome.accepted) {
          return { action: 'run_local', acceptedByInstanceId: context.network.self.instanceId };
        }
        if (outcome.unknown) {
          return { action: 'defer_unknown', reason: outcome.reason };
        }
        return { action: 'skip_deduplicated', acceptedByInstanceId: outcome.record.acceptedByInstanceId };
      }
      // Non-authority peers NEVER execute locally; they delegate or defer on unknown
      if (outcome.unknown) {
        return { action: 'defer_unknown', reason: outcome.reason };
      }
      return { action: 'skip_deduplicated', acceptedByInstanceId: outcome.record.acceptedByInstanceId };
    },
    onTaskUpserted: async (info) => {
      await feature.publishScheduleDefinition({
        projectId: info.projectId,
        taskId: info.taskId,
        ownerInstanceId: info.ownerInstanceId ?? context.network.self.instanceId,
        scheduleRevision: String(info.updatedAt),
        enabled: info.enabled,
        name: info.name,
        schedule: info.schedule as unknown as Record<string, unknown>,
        updatedAt: info.updatedAt,
      });
    },
    onRunSettled: async (info) => {
      await feature.reportScheduledRunOutcome({
        taskId: info.taskId,
        scheduleRevision: info.scheduleRevision,
        scheduledInstant: info.scheduledInstant,
        status: info.status,
        ...(info.runId ? { result: { runId: info.runId } } : {}),
        ...(info.error ? { error: info.error } : {}),
      });
    },
  };

  const boundScheduledTasks = resolveLazy(deps.scheduledTasks);
  const attachReady = feature.ready.then(() => {
    const sched = resolveLazy(deps.scheduledTasks) ?? boundScheduledTasks;
    sched?.setSwarmCoordinator?.(coordinator);
  });

  return {
    ...feature,
    ready: attachReady,
    close: async () => {
      const sched = resolveLazy(deps.scheduledTasks) ?? boundScheduledTasks;
      if (sched?.getSwarmCoordinator?.() === coordinator) {
        sched.setSwarmCoordinator?.(null);
      }
      await feature.close();
    },
  };
}
