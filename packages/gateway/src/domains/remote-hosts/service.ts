import crypto from 'node:crypto';
import { shake } from 'radashi';
import type { GatewayConfigData } from '../../core/config.ts';
import { isSessionGenerateRequest, type GatewayRouter, type GatewayWebSocket, type RouteContext } from '../../core/router.ts';
import type { SqliteDb } from '../../core/sqlite.ts';
import { dialUpstreamSocket, type DialUpstreamSocket, type UpstreamSocket } from '../realtime/upstream-ws.ts';
import type { SwarmPreview } from '../swarm/preview.ts';
import { body, fail, isRecord, json, required, route, text, type Body } from '../workspace/http.ts';
import {
  AGENT_HOST_ACCESS_VALUES,
  defaultHostAnnotations,
  formatFleetContext as formatFleetContextXml,
  mergeHostAnnotations,
  normalizeHostAnnotationsPatch,
  sanitizeFleetCapabilities,
  sanitizeMachineProfile,
  type AgentHostAccess,
  type FleetHostNode,
  type FleetSnapshot,
  type HostAnnotations,
  type HostFleetCapabilities,
  type MachineProfile,
} from './fleet-types.ts';
import { registerHostExecRoute } from './host-exec.ts';
import { fileTools, runHostFile } from './host-files.ts';
import { createMachineProfileProvider, type MachineProfileProvider, type SelfOverlay } from './machine-profile.ts';

const REQUEST_TIMEOUT_MS = 15_000;
const OPERATION_TIMEOUT_MS = 5 * 60 * 1000;
const ATTACHMENT_UPLOAD_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_CONTENT_LEASES = 8;
const MAX_MODEL_FAVORITES = 64;
const MAX_PENDING_WS_FRAMES = 256;
const MAX_PENDING_WS_BYTES = 1024 * 1024;
const CATALOG_READ_PATHS = new Set(['/api/git/worktrees', '/api/yuri/session-index', '/api/yuri/session-unread', '/api/session-folders/order', '/api/session']);

/** Connection material returned by the process-local adapter. Never serialized to a client. */
export interface PreparedHost {
  readonly baseUrl: string;
  readonly token?: string;
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
  readonly dial?: DialUpstreamSocket;
}

export type RegisterRemoteProjectInput =
  | { readonly remoteProjectId: string }
  | { readonly path: string; readonly label?: string }
  | {
      readonly paths: ReadonlyArray<string>;
      readonly label: string;
      readonly primaryPath?: string;
      readonly workspaceRequestId?: string;
    };

export interface RemoteHostCatalogProject {
  readonly remoteProjectId: string;
  readonly path: string;
  readonly paths?: ReadonlyArray<string>;
  readonly label?: string;
  readonly alreadyAdded: boolean;
  readonly hubProjectId?: string;
}

export interface RemoteHostsDeps {
  readonly config: GatewayConfigData;
  readonly db: SqliteDb;
  readonly fetchImpl?: typeof fetch;
  readonly dialImpl?: DialUpstreamSocket;
  /** Returns the owning client id, or null to reject. Defaults to requiring an identified, authenticated client. */
  readonly authorize?: (ctx: RouteContext) => string | null;
  readonly isOwner?: (ctx: RouteContext) => boolean | Promise<boolean>;
  readonly publishEvent?: (event: {
    readonly type: string;
    readonly targetHostId: string;
    readonly directory?: string;
    readonly properties: Record<string, unknown>;
    readonly persist?: boolean;
  }) => void;
  readonly version?: string;
  /** Replaceable machine probe; defaults to the real local probe. */
  readonly machineProfile?: MachineProfileProvider;
  /** Projects of the hub's own machine, shown on the `self` fleet node. */
  readonly listLocalProjects?: () => Promise<Array<{ id: string; path: string; label?: string }>>;
  readonly selfName?: string;
}

export interface TaskLease {
  readonly hostId: string;
  readonly instanceId: string;
  readonly target: { readonly hubId: string; readonly hostId: string; readonly instanceId: string };
  readonly request: (path: string, init?: RequestInit) => Promise<Response>;
  readonly json: <T = unknown>(path: string, init?: RequestInit) => Promise<T>;
  readonly release: () => void;
}

interface Connection {
  readonly transport: PreparedHost;
  readonly instanceId: string;
  readonly fingerprint: string;
  readonly scopeGeneration: string;
  readonly generation: string;
  summaryRevision: number;
}

interface ContentChannel {
  readonly key: string;
  readonly channelId: string;
  readonly hostId: string;
  readonly directory: string;
  readonly sessionId?: string;
  readonly connection: Connection;
  readonly abort: AbortController;
  readonly leases: Set<string>;
  readyGeneration: string | null;
  readyPromise: Promise<string>;
}

interface HostEventStream {
  readonly hostId: string;
  readonly connection: Connection;
  readonly abort: AbortController;
  retryTimer: ReturnType<typeof setTimeout> | null;
}

const REMOTE_STREAM_CONTROL_TYPES = new Set([
  'ready',
  'server.heartbeat',
  'yuri:heartbeat',
  'yuri:host-status',
  'yuri:host-event',
]);
const HOST_EVENT_STREAM_SKIP_TYPES = new Set([
  'message.part.delta',
  'message.part.updated',
  'message.part.removed',
  'session.text.delta',
  'session.reasoning.delta',
  'session.next.reasoning.delta',
  'session.tool.input.delta',
  'session.compaction.delta',
]);
const HOST_EVENT_RETRY_BASE_MS = 2_000;
const HOST_EVENT_RETRY_MAX_MS = 30_000;

const unavailable = (code = 'host_unavailable', status = 503) => fail(status, code, code);

const ALLOWED = /^\/api\/(info|fs|git|terminal|shell|preview|session|sessions|session-folders|session-order|permission|permission-auto-accept|question|question-auto-delegate|form|command|agent|provider|config|plugin|skill|mcp|find|file|vcs|path|project|projects|experimental|location|session-activity)(\/|$)|^\/api\/yuri\/(session|session-index|session-unread|session-folders|session-order|message-queue|content-search|events)(\/|$)/;
const READ_ONLY = /^\/api\/(magic-prompts|github\/(auth\/status|issues\/(list|get|comments)|pulls\/(list|context))|quota\/(?!credentials)[^/]+)$/;

/** Client capability allowlist: machine-level configuration and recursive host APIs never cross the boundary. */
export function isAllowedRemoteRoute(pathname: string, method: string): boolean {
  const read = method === 'GET' || method === 'HEAD';
  if (/[\\\r\n]|%2f|%5c|%2e%2e/i.test(pathname) || pathname.split('/').includes('..')) return false;
  if (READ_ONLY.test(pathname)) return read;
  if (pathname === '/api/voice/settings' || /^\/api\/voice\/asr-plugins\/[^/]+\/driver$/.test(pathname)) return method === 'GET';
  if (['/api/voice/session', '/api/stt/transcribe', '/api/tts/speak', '/api/tts/say/speak', '/api/dictation/tts/speak'].includes(pathname)) return method === 'POST';
  if (/^\/api\/yuri\/sessions\/[^/]+\/(archive|metadata)$/.test(pathname)) return method === 'PUT';
  if (/^\/api\/yuri\/sessions\/[^/]+\/changes$/.test(pathname)) return read;
  if (/^\/api\/yuri\/content-search/.test(pathname)) return read;
  if (/^\/api\/rpc\/[^/]+\/[^/]+$/.test(pathname)) return method === 'POST';
  if (/^\/api\/config\/(settings|global|.*\/file)(\/|$)/.test(pathname)) return false;
  if (/^\/api\/experimental(\/|$)/.test(pathname) && !/^\/api\/experimental\/worktree(\/|$)/.test(pathname)) return false;
  if (!read && /^\/api\/(config|provider|plugin|mcp|agent|command|skill)(\/|$)/.test(pathname)) return false;
  return ALLOWED.test(pathname);
}

export function createRemoteHostsService(deps: RemoteHostsDeps) {
  let swarmPreview: SwarmPreview | undefined;
  const swarmScoped = (ctx: RouteContext) => ctx.headers.get('x-yuri-target-scope-generation')?.startsWith('swarm:');
  const { config, db } = deps;
  const adapter = config.remoteHostsAdapter;
  const fetchImpl = deps.fetchImpl ?? fetch;
  db.exec(`
    CREATE TABLE IF NOT EXISTS remote_project (id TEXT PRIMARY KEY, host_id TEXT NOT NULL, path TEXT NOT NULL,
      remote_project_id TEXT NOT NULL, metadata TEXT NOT NULL, state TEXT NOT NULL, added_at INTEGER NOT NULL, paths TEXT);
    CREATE UNIQUE INDEX IF NOT EXISTS remote_project_single_path ON remote_project(host_id, path) WHERE paths IS NULL;
    CREATE TABLE IF NOT EXISTS remote_host_authority (host_id TEXT PRIMARY KEY, instance_id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS remote_hub_identity (id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS remote_host_receipt (host_id TEXT PRIMARY KEY, connected_at INTEGER, synced_at INTEGER,
      error_code TEXT, error_message TEXT);
    CREATE TABLE IF NOT EXISTS remote_host_display (id TEXT PRIMARY KEY, name TEXT NOT NULL, source TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS remote_organization (host_id TEXT NOT NULL, kind TEXT NOT NULL, snapshot TEXT NOT NULL,
      PRIMARY KEY(host_id, kind));
    CREATE TABLE IF NOT EXISTS remote_host_profile (host_id TEXT PRIMARY KEY, profile_json TEXT, fleet_caps_json TEXT,
      version TEXT, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS remote_host_annotations (host_id TEXT PRIMARY KEY, alias TEXT, tags_json TEXT NOT NULL,
      description TEXT NOT NULL, agent_access TEXT NOT NULL, default_workdir TEXT, updated_at INTEGER NOT NULL, default_model TEXT);
  `);
  if (!db.prepare('PRAGMA table_info(remote_host_annotations)').all().some((column) => column.name === 'default_model')) {
    db.exec('ALTER TABLE remote_host_annotations ADD COLUMN default_model TEXT');
  }
  db.prepare('INSERT INTO remote_hub_identity(id) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM remote_hub_identity)').run(crypto.randomUUID());
  const hubId = db.prepare('SELECT id FROM remote_hub_identity').get<{ id: string }>()!.id;

  const connections = new Map<string, Connection>();
  const pending = new Map<string, Promise<Connection>>();
  const summaryFlights = new Map<string, Promise<Record<string, unknown>>>();
  const summaryCache = new Map<string, { at: number; aggregated: Record<string, unknown> }>();
  const SUMMARY_CACHE_TTL_MS = 1_500;
  const lastDisplayByHost = new Map<string, string>();
  const listeners = new Set<() => void>();
  const subscriptions = new Map<string, { owner: string; hostId: string; directory: string; sessionId?: string; channelKey: string }>();
  const contentChannels = new Map<string, ContentChannel>();
  const hostEventStreams = new Map<string, HostEventStream>();
  const activeWsBridges = new Set<() => void>();
  const dialImpl = deps.dialImpl ?? dialUpstreamSocket;
  let closed = false;

  const dropSummaryCacheForHost = (hostId: string) => {
    const prefix = `${hostId}\0`;
    for (const key of summaryCache.keys()) {
      if (key.startsWith(prefix)) summaryCache.delete(key);
    }
  };

  const stopHostEventStream = (hostId: string) => {
    const existing = hostEventStreams.get(hostId);
    if (!existing) return;
    hostEventStreams.delete(hostId);
    if (existing.retryTimer) {
      clearTimeout(existing.retryTimer);
      existing.retryTimer = null;
    }
    existing.abort.abort();
  };

  const dropChannelsForHost = (hostId: string) => {
    dropSummaryCacheForHost(hostId);
    stopHostEventStream(hostId);
    for (const [key, ch] of contentChannels) {
      if (ch.hostId !== hostId) continue;
      contentChannels.delete(key);
      ch.abort.abort();
    }
  };

  const emitHostEvent = (
    hostId: string,
    instanceId: string,
    generation: string,
    directory: string,
    payload: Record<string, unknown>,
  ) => {
    // Both directory and host streams can carry a peer Hub's own envelopes. Never relay a second hop.
    if (typeof payload.type !== 'string' || REMOTE_STREAM_CONTROL_TYPES.has(payload.type)) return;
    if (payload.type === 'yuri:session-work' && isRecord(payload.properties) &&
      typeof payload.properties.type === 'string' && REMOTE_STREAM_CONTROL_TYPES.has(payload.properties.type)) return;
    // Retain the last projection only for conditional revalidation on this generation.
    const live = connections.get(hostId);
    if (!live || live.generation !== generation) return;
    live.summaryRevision++;
    const key = `${hostId}\0${live.scopeGeneration}`;
    const cached = summaryCache.get(key);
    if (cached) cached.at = -Infinity;
    deps.publishEvent?.({
      type: 'yuri:host-event',
      targetHostId: hostId,
      directory: 'global',
      properties: { hubId, hostId, instanceId, generation, directory, payload },
      persist: false,
    });
  };

  const notify = () => {
    for (const listener of listeners) listener();
    if (deps.publishEvent) {
      void listHosts().then((hosts) => {
        for (const host of hosts) {
          deps.publishEvent?.({
            type: 'yuri:host-status',
            targetHostId: host.id,
            directory: 'global',
            properties: { hubId, hostId: host.id, host },
            persist: false,
          });
        }
      }).catch(() => {});
    }
  };

  const retireUnauthorized = (hostId: string, connection: Connection) => {
    if (closed || connections.get(hostId) !== connection) return;
    connections.delete(hostId);
    dropChannelsForHost(hostId);
    // An idle host is automatically admitted by the catalog. A rejected stream must not trigger another handshake.
    const code = 'remote_authorization_required';
    db.prepare('INSERT OR REPLACE INTO remote_host_receipt VALUES (?, NULL, NULL, ?, ?)').run(hostId, code, code);
    notify();
  };

  const pinned = (hostId: string) =>
    db.prepare('SELECT instance_id FROM remote_host_authority WHERE host_id = ?').get<{ instance_id: string }>(hostId)?.instance_id;

  const gatewayVersion = deps.version ?? '0.5.0-alpha.1';
  const machineProvider = deps.machineProfile ?? createMachineProfileProvider();
  const LOCAL_FLEET_CAPABILITIES: HostFleetCapabilities = { hostExec: true, hostFiles: true, sessionWait: true };
  type HostState = FleetHostNode['state'];

  const readAnnotations = (hostId: string): HostAnnotations | null => {
    const row = db.prepare('SELECT * FROM remote_host_annotations WHERE host_id = ?').get<{
      alias: string | null;
      tags_json: string;
      description: string;
      agent_access: string;
      default_workdir: string | null;
      default_model: string | null;
      updated_at: number;
    }>(hostId);
    if (!row) return null;
    let tags: string[] = [];
    try {
      const parsed: unknown = JSON.parse(row.tags_json);
      if (Array.isArray(parsed)) tags = parsed.filter((tag): tag is string => typeof tag === 'string');
    } catch {
      tags = [];
    }
    const agentAccess = AGENT_HOST_ACCESS_VALUES.includes(row.agent_access as AgentHostAccess)
      ? (row.agent_access as AgentHostAccess)
      : defaultHostAnnotations(hostId).agentAccess;
    return {
      ...(row.alias ? { alias: row.alias } : {}),
      tags,
      description: row.description,
      agentAccess,
      ...(row.default_workdir ? { defaultWorkdir: row.default_workdir } : {}),
      ...(row.default_model ? { defaultModel: row.default_model } : {}),
      updatedAt: Number(row.updated_at),
    };
  };

  const readProfile = (hostId: string): { version?: string; machine?: MachineProfile; fleetCapabilities?: HostFleetCapabilities } => {
    const row = db.prepare('SELECT * FROM remote_host_profile WHERE host_id = ?').get<{
      profile_json: string | null;
      fleet_caps_json: string | null;
      version: string | null;
    }>(hostId);
    if (!row) return {};
    const parse = (value: string | null): unknown => {
      try {
        return value ? JSON.parse(value) : undefined;
      } catch {
        return undefined;
      }
    };
    const machine = sanitizeMachineProfile(parse(row.profile_json));
    const fleetCapabilities = sanitizeFleetCapabilities(parse(row.fleet_caps_json));
    return {
      ...(row.version ? { version: row.version } : {}),
      ...(machine ? { machine } : {}),
      ...(fleetCapabilities ? { fleetCapabilities } : {}),
    };
  };

  /** Capabilities come from the remote host, so only a sanitized projection is stored. Never blocks admission. */
  const persistRemoteProfile = (hostId: string, capabilities: Record<string, unknown>) => {
    try {
      const machine = sanitizeMachineProfile(capabilities.machine);
      const fleet = sanitizeFleetCapabilities(capabilities.fleet);
      const version = typeof capabilities.version === 'string' ? capabilities.version.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 128) : '';
      db.prepare(`INSERT INTO remote_host_profile (host_id, profile_json, fleet_caps_json, version, updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(host_id) DO UPDATE SET profile_json=excluded.profile_json, fleet_caps_json=excluded.fleet_caps_json,
        version=excluded.version, updated_at=excluded.updated_at`)
        .run(hostId, machine ? JSON.stringify(machine) : null, fleet ? JSON.stringify(fleet) : null, version || null, Date.now());
    } catch {
      // Profile persistence is best effort.
    }
  };

  const selfOverlay = (): SelfOverlay => {
    const saved = readAnnotations('self');
    return { selfTags: saved?.tags, selfDescription: saved?.description };
  };
  const localMachine = (force: boolean) => machineProvider.probe(force, selfOverlay());

  const hostProfileFields = (hostId: string) => {
    const profile = readProfile(hostId);
    return {
      ...(profile.version ? { version: profile.version } : {}),
      ...(profile.machine ? { machine: profile.machine } : {}),
      ...(profile.fleetCapabilities ? { fleetCapabilities: profile.fleetCapabilities } : {}),
      annotations: mergeHostAnnotations(readAnnotations(hostId), profile.machine, hostId),
    };
  };

  /** First authenticated capabilities response pins the host; later mismatches fail before any resource access. */
  const bindInstance = (hostId: string, instanceId: unknown): string => {
    if (typeof instanceId !== 'string' || !instanceId || instanceId !== instanceId.trim() || instanceId.length > 512 || /[\x00-\x1f]/.test(instanceId)) {
      throw unavailable('remote_incompatible', 409);
    }
    db.prepare('INSERT OR IGNORE INTO remote_host_authority(host_id, instance_id) VALUES (?, ?)').run(hostId, instanceId);
    if (pinned(hostId) !== instanceId) throw unavailable('remote_instance_mismatch', 409);
    return instanceId;
  };

  const savedHost = async (hostId: string) => {
    const hosts = adapter ? await adapter.listHosts() : [];
    const host = hosts.find((entry) => entry.id === hostId && entry.source !== 'ssh');
    if (!adapter || !host) {
      connections.delete(hostId);
      dropChannelsForHost(hostId);
      throw unavailable('host_unavailable', 404);
    }
    const displayName = String(host.name ?? host.label ?? hostId);
    const displaySource = String(host.source ?? 'direct');
    const displaySig = `${displayName}\0${displaySource}`;
    if (lastDisplayByHost.get(hostId) !== displaySig) {
      lastDisplayByHost.set(hostId, displaySig);
      db.prepare(`INSERT INTO remote_host_display VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, source=excluded.source`)
        .run(hostId, displayName, displaySource);
    }
    return host;
  };

  const send = (transport: PreparedHost, requestPath: string, init: RequestInit, timeoutMs: number): Promise<Response> => {
    const headers = new Headers(init.headers);
    if (transport.token) headers.set('Authorization', `Bearer ${transport.token}`);
    const target = `${transport.baseUrl.replace(/\/+$/, '')}${requestPath}`;
    if (isSessionGenerateRequest(init.method ?? 'GET', requestPath.split('?')[0]!)) {
      const options = { ...init, headers, redirect: 'manual' as const, timeout: false as const };
      return (transport.fetch ?? fetchImpl)(target, options);
    }
    // The deadline covers response headers only, so streaming bodies stay open.
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new DOMException('Timed out', 'TimeoutError')), timeoutMs);
    const signal = init.signal ? AbortSignal.any([init.signal, deadline.signal]) : deadline.signal;
    return (transport.fetch ?? fetchImpl)(target, { ...init, headers, signal, redirect: 'manual' }).finally(() => clearTimeout(timer));
  };

  const projectAppearance = (project: Body) => Object.fromEntries(
    ['icon', 'iconImage', 'iconBackground', 'color'].filter(key => Object.hasOwn(project, key)).map(key => [key, project[key]]),
  );

  const ensureHostEventStream = (hostId: string, connection: Connection) => {
    if (closed || !deps.publishEvent) return;
    const hasProjects = Boolean(db.prepare('SELECT 1 FROM remote_project WHERE host_id = ? LIMIT 1').get(hostId));
    if (!hasProjects) {
      stopHostEventStream(hostId);
      return;
    }
    const existing = hostEventStreams.get(hostId);
    if (existing && existing.connection === connection && !existing.abort.signal.aborted) return;
    stopHostEventStream(hostId);

    const abort = new AbortController();
    const stream: HostEventStream = { hostId, connection, abort, retryTimer: null };
    hostEventStreams.set(hostId, stream);

    const stillActive = () =>
      !closed &&
      !abort.signal.aborted &&
      hostEventStreams.get(hostId) === stream &&
      connections.get(hostId) === connection;

    const scheduleRetry = (attempt: number) => {
      if (!stillActive()) return;
      const delay = Math.min(HOST_EVENT_RETRY_BASE_MS * 2 ** Math.min(attempt, 4), HOST_EVENT_RETRY_MAX_MS);
      stream.retryTimer = setTimeout(() => {
        stream.retryTimer = null;
        if (stillActive()) void run(attempt + 1);
      }, delay);
      stream.retryTimer.unref?.();
    };

    let refreshing = false, pending = false;
    const refreshAppearance = async () => {
      if (refreshing) { pending = true; return; }
      refreshing = true;
      try {
        const res = await dispatch(hostId, connection, '/api/projects', { signal: abort.signal }, REQUEST_TIMEOUT_MS, true);
        const snapshot: unknown = res.ok ? await res.json() : null;
        if (!stillActive() || pending || !isRecord(snapshot) || !Array.isArray(snapshot.projects)) return;
        const byId = new Map(snapshot.projects.filter(isRecord).map(project => [project.id, project]));
        let changed = false;
        for (const saved of projects(hostId)) {
          const project = byId.get(saved.remoteProjectId);
          if (!project || !text(project.path)) continue;
          const appearance = projectAppearance(project);
          if (JSON.stringify(appearance) === JSON.stringify(projectAppearance(saved))) continue;
          const metadata = { ...('label' in saved ? { label: saved.label } : {}), ...appearance };
          db.prepare('UPDATE remote_project SET metadata = ? WHERE host_id = ? AND id = ? AND remote_project_id = ?')
            .run(JSON.stringify(metadata), hostId, saved.id, saved.remoteProjectId);
          changed = true;
        }
        if (changed) notify();
      } catch { /* Keep the last confirmed artwork through a transient disconnect. */ }
      finally {
        refreshing = false;
        if (pending && stillActive()) { pending = false; void refreshAppearance(); }
      }
    };

    const forwardRemoteEvent = (parsed: Record<string, unknown>) => {
      const inner = isRecord(parsed.payload) ? parsed.payload : parsed;
      const outerType = typeof inner.type === 'string' ? inner.type : '';
      if (!outerType || HOST_EVENT_STREAM_SKIP_TYPES.has(outerType)) return;
      if (outerType === 'yuri:project-order-changed' || outerType === 'yuri:projects-changed') void refreshAppearance();
      const outerDir = typeof parsed.directory === 'string' && parsed.directory !== 'global' ? parsed.directory : '';
      if (outerType === 'yuri:session-work' && isRecord(inner.properties)) {
        const work = inner.properties;
        const workType = typeof work.type === 'string' ? work.type : '';
        if (!workType || HOST_EVENT_STREAM_SKIP_TYPES.has(workType)) return;
        const workProps = isRecord(work.properties) ? work.properties : {};
        const workDir = typeof work.directory === 'string' && work.directory !== 'global' ? work.directory : outerDir;
        const payload: Record<string, unknown> = {
          type: workType,
          properties: workProps,
          ...(typeof work.created === 'number' ? { created: work.created } : {}),
        };
        emitHostEvent(hostId, connection.instanceId, connection.generation, workDir, payload);
        return;
      }
      emitHostEvent(hostId, connection.instanceId, connection.generation, outerDir, inner);
    };

    const run = async (attempt: number) => {
      if (!stillActive()) return;
      let sawData = false;
      try {
        let res = await send(
          connection.transport,
          '/api/yuri/events',
          { headers: { Accept: 'text/event-stream' }, signal: abort.signal },
          REQUEST_TIMEOUT_MS,
        );
        // Legacy desktop Relay bridges only allow `/api/event*`; fall back transparently with `?scope=yuri`.
        if (res.status === 400 && stillActive()) {
          res = await send(
            connection.transport,
            '/api/event?scope=yuri&includeReasoning=false',
            { headers: { Accept: 'text/event-stream' }, signal: abort.signal },
            REQUEST_TIMEOUT_MS,
          );
        }
        if (!stillActive()) return;
        if (res.status === 401 || res.status === 403) {
          retireUnauthorized(hostId, connection);
          return;
        }
        if (!res.ok || !res.body) {
          scheduleRetry(attempt);
          return;
        }
        const reader = res.body.getReader();
        void refreshAppearance();
        const decoder = new TextDecoder();
        let buffer = '';
        while (stillActive()) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          sawData = true;
          buffer += decoder.decode(value, { stream: true });
          const blocks = buffer.split(/\r?\n\r?\n/);
          buffer = blocks.pop() ?? '';
          for (const block of blocks) {
            const dataLines: string[] = [];
            for (const line of block.split(/\r?\n/)) {
              if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
            }
            if (dataLines.length === 0) continue;
            const rawData = dataLines.join('\n').trim();
            if (!rawData) continue;
            let parsed: unknown;
            try {
              parsed = JSON.parse(rawData);
            } catch {
              continue;
            }
            if (isRecord(parsed)) forwardRemoteEvent(parsed);
          }
        }
        if (stillActive()) scheduleRetry(sawData ? 0 : attempt);
      } catch {
        if (stillActive()) scheduleRetry(sawData ? 0 : attempt);
      }
    };

    void run(0);
  };

  const admit = async (hostId: string, host: Record<string, unknown>): Promise<Connection> => {
    const fingerprint = JSON.stringify(host);
    const current = connections.get(hostId);
    if (current?.fingerprint === fingerprint) return current;
    const key = `${hostId}\0${fingerprint}`;
    let task = pending.get(key);
    if (!task) {
      task = (async () => {
        try {
          const rawPrepared = (adapter!.prepareHost ? await adapter!.prepareHost(hostId) : host) as Record<string, unknown> | null | undefined;
          const preparedBaseUrl = text(rawPrepared?.baseUrl) || text(rawPrepared?.apiUrl) || text(rawPrepared?.url);
          const preparedToken = text(rawPrepared?.token) || text(rawPrepared?.clientToken);
          const preparedFetch = typeof rawPrepared?.fetch === 'function' ? rawPrepared.fetch as PreparedHost['fetch'] : undefined;
          const preparedDial = typeof rawPrepared?.dial === 'function' ? rawPrepared.dial as PreparedHost['dial'] : undefined;
          if (!preparedBaseUrl) throw unavailable();
          const prepared: PreparedHost = {
            baseUrl: preparedBaseUrl,
            ...shake({ token: preparedToken, fetch: preparedFetch, dial: preparedDial }, (value) => !value),
          };
          const response = await send(prepared, '/api/hosts/capabilities', { headers: { Accept: 'application/json' } }, REQUEST_TIMEOUT_MS);
          if (response.status === 401 || response.status === 403) throw unavailable('remote_authorization_required', 401);
          const capabilities: unknown = response.ok ? await response.json().catch(() => null) : null;
          if (!isRecord(capabilities) || capabilities.protocol !== 1 || capabilities.remoteProjects !== true) {
            throw unavailable('remote_incompatible', 409);
          }
          const connection = {
            transport: prepared,
            instanceId: bindInstance(hostId, capabilities.instanceId),
            fingerprint,
            scopeGeneration: crypto.randomUUID(),
            generation: crypto.randomUUID(),
            summaryRevision: 0,
          };
          dropChannelsForHost(hostId);
          connections.set(hostId, connection);
          persistRemoteProfile(hostId, capabilities);
          db.prepare('INSERT OR REPLACE INTO remote_host_receipt VALUES (?, ?, NULL, NULL, NULL)').run(hostId, Date.now());
          ensureHostEventStream(hostId, connection);
          notify();
          return connection;
        } catch (error) {
          connections.delete(hostId);
          dropChannelsForHost(hostId);
          const code = isRecord(error) && typeof error.code === 'string' ? error.code : 'host_unavailable';
          const status = isRecord(error) && typeof error.status === 'number' ? error.status : 503;
          db.prepare('INSERT OR REPLACE INTO remote_host_receipt VALUES (?, NULL, NULL, ?, ?)').run(hostId, code, code);
          notify();
          // Transport errors may carry URLs or credentials; only the code crosses.
          throw isRecord(error) && error._tag === 'GatewayHttpError' ? error : unavailable(code, status);
        } finally {
          pending.delete(key);
        }
      })();
      pending.set(key, task);
    }
    return task;
  };

  const connect = async (hostId: string, instanceId?: string): Promise<Connection> => {
    const host = await savedHost(hostId);
    const expected = pinned(hostId);
    if (instanceId && expected && instanceId !== expected) throw unavailable('remote_instance_mismatch', 409);
    const connection = await admit(hostId, host);
    if (instanceId && instanceId !== connection.instanceId) throw unavailable('remote_instance_mismatch', 409);
    return connection;
  };

  /** Requests are fenced to the admitted connection; there is no local execution path. */
  const dispatch = async (hostId: string, connection: Connection, requestPath: string, init: RequestInit, timeoutMs: number, backgroundRead = false) => {
    let response: Response;
    try {
      response = await send(connection.transport, requestPath, init, timeoutMs);
    } catch (error) {
      // Client cancellation (e.g. switching chats quickly) must never evict a healthy shared host connection.
      if (init.signal?.aborted) {
        throw error;
      }
      if (!backgroundRead && connections.get(hostId) === connection) {
        connections.delete(hostId);
        dropChannelsForHost(hostId);
        notify();
      }
      throw unavailable();
    }
    if (connections.get(hostId) !== connection) throw unavailable('stale_host', 409);
    if (response.status === 401) retireUnauthorized(hostId, connection);
    return response;
  };

  const acquireTask = async (hostId: string, options: { instanceId?: string; signal?: AbortSignal } = {}): Promise<TaskLease> => {
    const connection = await connect(hostId, options.instanceId);
    let released = false;
    const request = async (requestPath: string, init: RequestInit = {}) => {
      if (released || options.signal?.aborted) throw unavailable('stale_host', 409);
      if (!requestPath.startsWith('/api/')) throw unavailable('validation_error', 400);
      if ((await connect(hostId, connection.instanceId)).scopeGeneration !== connection.scopeGeneration) {
        throw unavailable('stale_host', 409);
      }
      const read = !init.method || init.method === 'GET' || init.method === 'HEAD';
      const signal = init.signal && options.signal ? AbortSignal.any([init.signal, options.signal]) : (init.signal ?? options.signal);
      return dispatch(hostId, connection, requestPath, { ...init, signal }, read ? REQUEST_TIMEOUT_MS : OPERATION_TIMEOUT_MS);
    };
    return Object.freeze({
      hostId,
      instanceId: connection.instanceId,
      target: Object.freeze({ hubId, hostId, instanceId: connection.instanceId }),
      request,
      json: async <T>(requestPath: string, init?: RequestInit) => {
        const response = await request(requestPath, init);
        if (!response.ok) throw unavailable('remote_request_failed', response.status === 404 ? 404 : 502);
        return (await response.json()) as T;
      },
      release: () => {
        released = true;
      },
    });
  };

  const projects = (hostId?: string) => {
    const sql = `SELECT p.*, a.instance_id FROM remote_project p LEFT JOIN remote_host_authority a ON a.host_id = p.host_id
      ${hostId ? 'WHERE p.host_id = ?' : ''} ORDER BY p.added_at, p.id`;
    const statement = db.prepare(sql);
    return (hostId ? statement.all(hostId) : statement.all()).map((row) => ({
      id: String(row.id),
      hostId: String(row.host_id),
      path: String(row.path),
      ...(row.paths ? { paths: JSON.parse(String(row.paths)) as string[] } : {}),
      ...(row.instance_id ? { instanceId: String(row.instance_id) } : {}),
      remoteProjectId: String(row.remote_project_id),
      remoteState: String(row.state),
      ...(JSON.parse(String(row.metadata)) as Body),
      addedAt: Number(row.added_at),
      lastOpenedAt: Number(row.added_at),
    }));
  };

  const saveProject = (hostId: string, remote: Body) => {
    const paths = Array.isArray(remote.paths) ? remote.paths.map(text).filter(Boolean) : null;
    const remotePath = required(remote.path, 'path');
    const remoteId = required(remote.id, 'id');
    const prior = projects(hostId).find((entry) => (paths ? entry.remoteProjectId === remoteId : !entry.paths && entry.path === remotePath));
    const identity = paths ? [hubId, hostId, 'workspace', remoteId] : [hubId, hostId, remotePath];
    const id = prior?.id ?? `remote-${crypto.createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 24)}`;
    const metadata = { ...(Object.hasOwn(remote, 'label') ? { label: remote.label } : {}), ...projectAppearance(remote) };
    db.prepare(`INSERT INTO remote_project (id, host_id, path, remote_project_id, metadata, state, added_at, paths)
      VALUES (?, ?, ?, ?, ?, 'ok', ?, ?) ON CONFLICT(id) DO UPDATE SET path=excluded.path,
      remote_project_id=excluded.remote_project_id, metadata=excluded.metadata, state='ok', paths=excluded.paths`)
      .run(id, hostId, remotePath, remoteId, JSON.stringify(metadata), prior?.addedAt ?? Date.now(), paths ? JSON.stringify(paths) : null);
    const live = connections.get(hostId);
    if (live) ensureHostEventStream(hostId, live);
    notify();
    return projects(hostId).find((entry) => entry.id === id)!;
  };

  const listHosts = async () => {
    const configured = adapter ? await adapter.listHosts() : [];
    const saved = configured.filter(host => host.source !== 'ssh');
    const savedIds = new Set<string>();
    const rows = saved.map((host) => {
      const id = String(host.id);
      savedIds.add(id);
      const connection = connections.get(id);
      const live = connection?.fingerprint === JSON.stringify(host) ? connection : undefined;
      const receipt = db.prepare('SELECT * FROM remote_host_receipt WHERE host_id = ?').get<{
        error_code: string | null;
        error_message: string | null;
        connected_at: number | null;
      }>(id);
      const errorCode = !live ? receipt?.error_code ?? null : null;
      const state: HostState = live
        ? 'connected'
        : errorCode === 'remote_authorization_required'
          ? 'unauthorized'
          : errorCode === 'remote_incompatible' || errorCode === 'remote_instance_mismatch'
            ? 'incompatible'
            : errorCode
              ? 'offline'
              : 'idle';
      return {
        id,
        name: String(host.name ?? host.label ?? id),
        source: String(host.source ?? 'direct'),
        state,
        available: host.available !== false,
        ...(pinned(id) ? { instanceId: pinned(id) } : {}),
        ...(live ? { scopeGeneration: live.scopeGeneration, generation: live.generation } : {}),
        ...(typeof receipt?.connected_at === 'number' ? { lastConnectedAt: receipt.connected_at } : {}),
        ...(errorCode ? { error: errorCode, lastError: { code: errorCode, message: receipt?.error_message || errorCode } } : {}),
        ...hostProfileFields(id),
      };
    });
    const referenced = db.prepare('SELECT DISTINCT host_id FROM remote_project ORDER BY host_id').all<{ host_id: string }>();
    for (const entry of referenced) {
      const id = String(entry.host_id);
      if (savedIds.has(id)) continue;
      const display = db.prepare('SELECT name, source FROM remote_host_display WHERE id = ?').get<{ name: string; source: string }>(id);
      if (display?.source === 'ssh') continue;
      rows.push({
        id,
        name: display?.name ?? id,
        source: display?.source ?? 'direct',
        state: 'offline',
        available: false,
        ...(pinned(id) ? { instanceId: pinned(id) } : {}),
        ...hostProfileFields(id),
      });
    }
    return rows;
  };

  const authorize = (ctx: RouteContext): string => {
    const owner = deps.authorize
      ? deps.authorize(ctx)
      : ctx.auth?.authenticated && ctx.auth.clientId && ctx.auth.method !== 'cookie' && ctx.auth.method !== 'none'
        ? ctx.auth.clientId
        : null;
    if (!owner) throw unavailable('remote_authorization_required', 401);
    return owner;
  };

  const isUiAuthorized = (ctx: RouteContext): boolean => {
    if (deps.authorize?.(ctx)) return true;
    return Boolean(ctx.auth?.authenticated) && ctx.auth?.method !== 'none' && ctx.auth?.method !== 'url-token';
  };
  const requireUi = (ctx: RouteContext) => {
    if (!isUiAuthorized(ctx)) throw fail(401, 'unauthorized', 'Unauthorized');
  };

  const NODE_SOURCES: ReadonlyArray<FleetHostNode['source']> = ['local', 'ssh', 'relay', 'direct'];
  const nodeSource = (source: string): FleetHostNode['source'] =>
    NODE_SOURCES.includes(source as FleetHostNode['source']) ? (source as FleetHostNode['source']) : 'direct';

  const listLocalProjects = async (): Promise<FleetHostNode['projects']> => {
    try {
      const local = (await deps.listLocalProjects?.()) ?? [];
      return local.map((entry) => ({ id: String(entry.id), path: String(entry.path), ...(entry.label ? { label: String(entry.label) } : {}) }));
    } catch {
      return [];
    }
  };

  const getLocalFleetProfile = async () => {
    const [machine, localProjects] = await Promise.all([localMachine(false), listLocalProjects()]);
    return {
      name: deps.selfName?.trim() || machine.hostname || 'This device',
      version: gatewayVersion,
      machine,
      fleetCapabilities: LOCAL_FLEET_CAPABILITIES,
      annotations: mergeHostAnnotations(readAnnotations('self'), machine, 'self'),
      projects: localProjects,
    };
  };
  const listFleetHosts = async (): Promise<FleetHostNode[]> => {
    const hosts = await listHosts();
    return hosts.map((host) => ({
      id: host.id,
      role: 'remote',
      name: host.name,
      source: nodeSource(host.source),
      state: host.state,
      available: host.available,
      ...(host.instanceId ? { instanceId: host.instanceId } : {}),
      ...(host.version ? { version: host.version } : {}),
      ...(host.machine ? { machine: host.machine } : {}),
      ...(host.fleetCapabilities ? { fleetCapabilities: host.fleetCapabilities } : {}),
      annotations: host.annotations,
      projects: projects(host.id).map((entry) => {
        const label = (entry as { label?: unknown }).label;
        return { id: entry.id, path: entry.path, ...(typeof label === 'string' && label ? { label } : {}) };
      }),
      ...(typeof host.lastConnectedAt === 'number' ? { lastConnectedAt: host.lastConnectedAt } : {}),
      ...(host.lastError ? { lastError: host.lastError } : {}),
    }));
  };
  const getFleet = async (source?: 'local'): Promise<FleetSnapshot> => {
    const [profile, hosts] = await Promise.all([getLocalFleetProfile(), source === 'local' ? [] : listFleetHosts()]);
    const self: FleetHostNode = {
      ...profile, id: 'self', role: 'hub', source: 'local', state: 'connected', available: true, instanceId: hubId,
    };
    return { supported: Boolean(adapter), hubId, self, hosts };
  };

  const getAnnotations = async (hostId: string): Promise<HostAnnotations> => {
    const machine = hostId === 'self' ? await localMachine(false) : readProfile(hostId).machine;
    return mergeHostAnnotations(readAnnotations(hostId), machine, hostId);
  };

  const accessListeners = new Set<(access: AgentHostAccess) => void>();
  const updateAnnotations = async (hostId: string, input: unknown): Promise<HostAnnotations> => {
    const patch = normalizeHostAnnotationsPatch(input);
    if (hostId !== 'self' && !(await listHosts()).some((host) => host.id === hostId)) throw fail(404, 'host_not_found', 'Host not found');
    if (typeof patch.alias === 'string') {
      const key = patch.alias.toLowerCase();
      const taken = db.prepare('SELECT host_id FROM remote_host_annotations WHERE lower(alias) = ? AND host_id != ?').get(key, hostId);
      if (taken || (key === 'self' && hostId !== 'self')) throw fail(409, 'alias_conflict', 'Alias is already in use');
    }
    const current = readAnnotations(hostId) ?? defaultHostAnnotations(hostId);
    const alias = patch.alias === undefined ? current.alias : (patch.alias ?? undefined);
    const defaultWorkdir = patch.defaultWorkdir === undefined ? current.defaultWorkdir : (patch.defaultWorkdir ?? undefined);
    const defaultModel = patch.defaultModel === undefined ? current.defaultModel : patch.defaultModel;
    const next = {
      tags: patch.tags ?? current.tags,
      description: patch.description ?? current.description,
      agentAccess: patch.agentAccess ?? current.agentAccess,
    };
    db.prepare(`INSERT INTO remote_host_annotations (host_id, alias, tags_json, description, agent_access, default_workdir, default_model, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(host_id) DO UPDATE SET alias=excluded.alias, tags_json=excluded.tags_json,
      description=excluded.description, agent_access=excluded.agent_access, default_workdir=excluded.default_workdir,
      default_model=excluded.default_model, updated_at=excluded.updated_at`)
      .run(hostId, alias ?? null, JSON.stringify(next.tags), next.description, next.agentAccess, defaultWorkdir ?? null, defaultModel ?? null, Date.now());
    if (hostId === 'self' && current.agentAccess !== next.agentAccess) {
      for (const listener of accessListeners) listener(next.agentAccess);
    }
    const annotations = await getAnnotations(hostId);
    notify();
    deps.publishEvent?.({
      type: 'yuri:fleet-changed',
      targetHostId: hostId,
      directory: 'global',
      properties: { hubId, hostId, annotations },
      persist: false,
    });
    return annotations;
  };

  /** Re-reads `/api/hosts/capabilities` without disturbing a live connection's generation or content channels. */
  const refreshRemoteProfile = async (hostId: string) => {
    const host = await savedHost(hostId);
    const live = connections.get(hostId);
    if (!live || live.fingerprint !== JSON.stringify(host)) {
      await connect(hostId);
      return;
    }
    const response = await dispatch(hostId, live, '/api/hosts/capabilities', { headers: { Accept: 'application/json' } }, REQUEST_TIMEOUT_MS);
    if (response.status === 401 || response.status === 403) {
      retireUnauthorized(hostId, live);
      throw unavailable('remote_authorization_required', 401);
    }
    const capabilities: unknown = response.ok ? await response.json().catch(() => null) : null;
    if (!isRecord(capabilities) || capabilities.protocol !== 1 || capabilities.remoteProjects !== true) {
      throw unavailable('remote_incompatible', 409);
    }
    if (capabilities.instanceId !== live.instanceId) throw unavailable('remote_instance_mismatch', 409);
    persistRemoteProfile(hostId, capabilities);
    notify();
  };

  const probeHost = async (hostId: string): Promise<{ hostId: string; machine?: MachineProfile; fleetCapabilities?: HostFleetCapabilities }> => {
    if (hostId === 'self') {
      return { hostId, machine: await localMachine(true), fleetCapabilities: LOCAL_FLEET_CAPABILITIES };
    }
    await refreshRemoteProfile(hostId);
    const profile = readProfile(hostId);
    return {
      hostId,
      ...(profile.machine ? { machine: profile.machine } : {}),
      ...(profile.fleetCapabilities ? { fleetCapabilities: profile.fleetCapabilities } : {}),
    };
  };

  const getSelfProfile = (): Promise<MachineProfile> => localMachine(false);

  /** Resolution order: `self`, exact id, alias (case-insensitive), exact name. Any tier with several matches is ambiguous. */
  const resolveHostNode = async (ref: string, snapshot?: FleetSnapshot): Promise<FleetHostNode> => {
    const needle = ref.trim();
    if (!needle) throw fail(400, 'validation_error', 'Host reference is required');
    const fleet = snapshot ?? (await getFleet());
    if (needle.toLowerCase() === 'self') return fleet.self;
    const nodes = [fleet.self, ...fleet.hosts];
    const tiers: Array<(node: FleetHostNode) => boolean> = [
      (node) => node.id === needle,
      (node) => node.annotations.alias?.toLowerCase() === needle.toLowerCase(),
      (node) => node.name === needle,
    ];
    for (const matches of tiers) {
      const found = nodes.filter(matches);
      if (found.length > 1) throw fail(409, 'host_ambiguous', `Host reference "${needle}" matches ${found.length} hosts`);
      if (found.length === 1) return found[0]!;
    }
    throw fail(404, 'host_not_found', 'Host not found');
  };

  const formatFleetContext = async (snapshot?: FleetSnapshot): Promise<string> => formatFleetContextXml(snapshot ?? (await getFleet()));

  const proxy = async (ctx: RouteContext): Promise<Response> => {
    authorize(ctx);
    const hostId = ctx.params.hostId!;
    const method = ctx.request.method.toUpperCase();
    const prefix = `/api/hosts/${encodeURIComponent(hostId)}`;
    const raw = ctx.url.pathname.startsWith(`${prefix}/`) ? ctx.url.pathname.slice(prefix.length) : ctx.url.pathname.replace(/^\/api\/hosts\/[^/]+/, '');
    if (!isAllowedRemoteRoute(raw, method)) throw unavailable('validation_error', 403);
    if (swarmScoped(ctx)) {
      if (!swarmPreview || !await deps.isOwner?.(ctx)) throw unavailable('host_unavailable', 403);
      return swarmPreview.read(ctx, raw);
    }
    const targetInstance = ctx.headers.get('x-yuri-target-instance') ?? undefined;
    const connection = await connect(hostId, targetInstance);

    const generation = ctx.headers.get('x-yuri-target-scope-generation');
    const fenced = isSessionGenerateRequest(method, raw) || /^\/api\/fs\/(stat|raw|read|list|find)$/.test(raw) || /^\/api\/plugin(?:\/gui)?$/.test(raw) ||
      /^\/api\/projects\/[^/]+\/icon(?:\/discover)?$/.test(raw) || /^\/api\/(rpc|voice|stt|tts|dictation)\//.test(raw) ||
      raw.startsWith('/api/fs/serve/') || raw.startsWith('/api/preview/proxy/');
    if (fenced && generation && generation !== connection.scopeGeneration) throw unavailable('stale_host', 409);

    const headers = new Headers(ctx.headers);
    const isAttachmentUpload = method === 'PUT' && /^\/api\/fs\/prompt-attachments\/[^/]+$/.test(raw);
    const streamUpload = isAttachmentUpload && !connection.transport.fetch && ctx.request.body != null;
    for (const name of ['authorization', 'cookie', 'host', 'origin', 'referer', 'connection', ...(streamUpload ? [] : ['content-length']), 'accept-encoding', 'x-yuri-target-instance', 'x-yuri-target-scope-generation']) {
      headers.delete(name);
    }
    const query = new URLSearchParams(ctx.url.search);
    for (const key of ['yuri_url_token', 'yuri_client_token', 'oc_client_token']) query.delete(key);
    const read = method === 'GET' || method === 'HEAD';
    const requestInit: RequestInit = read
      ? { method, headers, signal: ctx.request.signal }
      : streamUpload
        ? ({ method, headers, signal: ctx.request.signal, body: ctx.request.body, duplex: 'half' } as RequestInit)
        : { method, headers, signal: ctx.request.signal, body: await ctx.request.arrayBuffer() };
    const upstream = await dispatch(
      hostId,
      connection,
      `${raw}${query.size ? `?${query}` : ''}`,
      requestInit,
      isAttachmentUpload
        ? ATTACHMENT_UPLOAD_TIMEOUT_MS
        : read && !/^\/api\/(fs|preview)\//.test(raw) ? REQUEST_TIMEOUT_MS : OPERATION_TIMEOUT_MS,
      read && CATALOG_READ_PATHS.has(raw),
    );
    const result = new Headers(upstream.headers);
    for (const name of ['set-cookie', 'content-encoding', 'content-length', 'transfer-encoding', 'connection', 'location']) result.delete(name);
    if (fenced) result.set('X-Yuri-Target-Scope-Generation', connection.scopeGeneration);
    return new Response(upstream.body, { status: upstream.status, headers: result });
  };

  const modelFavorites = (value: unknown): Body[] => {
    if (!Array.isArray(value) || value.length > MAX_MODEL_FAVORITES) throw unavailable('validation_error', 400);
    return value.map((entry) => {
      const providerID = isRecord(entry) ? text(entry.providerID) : '';
      const modelID = isRecord(entry) ? text(entry.modelID) : '';
      if (!providerID || !modelID || providerID.length > 256 || modelID.length > 256) throw unavailable('validation_error', 400);
      const variant = text((entry as Body).variant);
      return { providerID, modelID, ...(variant ? { variant: variant.slice(0, 256) } : {}) };
    });
  };

  const register = (router: GatewayRouter, tier?: Parameters<GatewayRouter['get']>[2]) => {
    router.get('/api/hosts', route(async () => json({
      supported: Boolean(adapter),
      hubId,
      hosts: await listHosts(),
      projects: projects(),
      ...(adapter ? {} : { reason: 'unsupported_runtime' }),
    })), tier);
    router.get('/api/hosts/capabilities', route(async (ctx) => {
      authorize(ctx);
      const supported = config.runtime === 'desktop' || config.runtime === 'ssh-remote';
      return json({
        remoteProjects: supported,
        protocol: 1,
        instanceId: hubId,
        version: gatewayVersion,
        opencode: null,
        machine: await localMachine(false),
        fleet: LOCAL_FLEET_CAPABILITIES,
      });
    }), tier);
    router.get('/api/hosts/fleet', route(async (ctx) => {
      requireUi(ctx);
      return json(await getFleet());
    }), tier);
    router.patch('/api/hosts/:hostId/metadata', route(async (ctx) => {
      requireUi(ctx);
      const hostId = ctx.params.hostId!;
      const patch = await body(ctx, 64 * 1024);
      if (hostId === 'self' && patch.agentAccess !== undefined && deps.isOwner && !await deps.isOwner(ctx)) {
        throw fail(403, 'owner_required', 'Only the host owner can change local access');
      }
      const annotations = await updateAnnotations(hostId, patch);
      return json({ hostId, annotations });
    }), tier);
    router.post('/api/hosts/:hostId/probe', route(async (ctx) => {
      requireUi(ctx);
      return json(await probeHost(ctx.params.hostId!));
    }), tier);
    const authorizeDirect = (ctx: RouteContext) => {
      if (!isUiAuthorized(ctx)) return false;
      if ((readAnnotations('self') ?? defaultHostAnnotations('self')).agentAccess !== 'full') {
        throw fail(403, 'host_access_denied', 'Local command execution is disabled');
      }
      return true;
    };
    registerHostExecRoute(router, { authorize: authorizeDirect }, tier);
    for (const tool of fileTools) router.post(`/api/yuri/host/${tool}`, route(async ctx => {
      if (!authorizeDirect(ctx)) throw fail(401, 'unauthorized', 'Unauthorized');
      const input = await body(ctx, 64 * 1024);
      return json(await runHostFile(tool, { ...input, host: 'self' }, ctx.request.signal));
    }), tier);
    router.get('/api/hosts/status-stream', route((ctx) => {
      authorize(ctx);
      const encoder = new TextEncoder();
      let cleanup = () => {};
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const emit = () => {
            void listHosts().then((hosts) => {
              for (const host of hosts) {
                const payload = { type: 'yuri:host-status', properties: { hubId, hostId: host.id, host } };
                controller.enqueue(encoder.encode(`data: ${JSON.stringify({ directory: 'global', payload })}\n\n`));
              }
            }).catch(() => {});
          };
          const heartbeat = setInterval(() => controller.enqueue(encoder.encode(': heartbeat\n\n')), 1000);
          const unsubscribeAdapter = adapter?.subscribe?.(emit);
          listeners.add(emit);
          cleanup = () => {
            cleanup = () => {};
            clearInterval(heartbeat);
            listeners.delete(emit);
            unsubscribeAdapter?.();
          };
          ctx.request.signal.addEventListener('abort', () => {
            cleanup();
            try {
              controller.close();
            } catch {
              // already closed
            }
          }, { once: true });
          emit();
        },
        cancel: () => cleanup(),
      });
      return new Response(stream, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' } });
    }), tier);
    router.get('/api/hosts/projects', route((ctx) => {
      authorize(ctx);
      return json({ projects: projects() });
    }), tier);

    router.post('/api/hosts/:hostId/connect', route(async (ctx) => {
      authorize(ctx);
      await connect(ctx.params.hostId!, ctx.headers.get('x-yuri-target-instance') ?? undefined);
      return json({ host: (await listHosts()).find((host) => host.id === ctx.params.hostId) });
    }), tier);
    router.get('/api/hosts/:hostId/summaries', route(async (ctx) => {
      authorize(ctx);
      const hostId = ctx.params.hostId!;
      const organization = Object.fromEntries(
        db.prepare('SELECT kind, snapshot FROM remote_organization WHERE host_id = ?').all<{ kind: string; snapshot: string }>(hostId)
          .map((row) => [row.kind, JSON.parse(row.snapshot)]),
      );
      const hostProjects = projects(hostId);
      const live = connections.get(hostId);
      if (!live) {
        return json({ hubId, hostId, projects: hostProjects, stale: true, ...organization });
      }
      const targetInstance = ctx.headers.get('x-yuri-target-instance') ?? undefined;
      if (targetInstance && targetInstance !== live.instanceId) {
        throw unavailable('remote_instance_mismatch', 409);
      }
      const flightKey = `${hostId}\0${live.scopeGeneration}`;
      const cachedSummary = summaryCache.get(flightKey);
      let aggregated: Record<string, unknown>;
      if (cachedSummary && Date.now() - cachedSummary.at < SUMMARY_CACHE_TTL_MS) {
        aggregated = cachedSummary.aggregated;
      } else {
        let flight = summaryFlights.get(flightKey);
        if (!flight) {
          const revision = live.summaryRevision;
          const readRemoteJson = async (requestPath: string): Promise<Record<string, unknown> | null> => {
            try {
              const res = await dispatch(hostId, live, requestPath, { method: 'GET' }, REQUEST_TIMEOUT_MS, true);
              if (!res.ok) return null;
              const parsed = await res.json().catch(() => null);
              return isRecord(parsed) ? parsed : null;
            } catch {
              return null;
            }
          };
          flight = (async () => {
            const prior = cachedSummary?.aggregated;
            const tag = prior?.indexTag;
            const [index, unread, order, folders] = await Promise.all([
              readRemoteJson(tag ? `/api/yuri/session-index?contentTag=${tag}` : '/api/yuri/session-index'),
              readRemoteJson('/api/yuri/session-unread'),
              readRemoteJson('/api/session-folders/order'),
              readRemoteJson('/api/session-folders'),
            ]);
            const next: Record<string, unknown> = {};
            if (prior && tag && index?.available === true && index.unchanged === true && index.contentTag === tag) {
              next.directories = prior.directories;
              next.pinnedSessionIds = prior.pinnedSessionIds;
              next.revision = prior.revision;
              next.indexTag = tag;
            } else if (index && index.available === true && Array.isArray(index.directories)) {
              if (typeof index.contentTag === 'string' && /^[a-f0-9]{32}$/.test(index.contentTag)) next.indexTag = index.contentTag;
              next.directories = index.directories.filter((entry) => {
                if (!isRecord(entry)) return false;
                const sessions = Array.isArray(entry.sessions) ? entry.sessions : [];
                return sessions.length > 0 || entry.hasMore === true || (typeof entry.lastSyncedAt === 'number' && entry.lastSyncedAt > 0);
              });
              next.revision = typeof index.revision === 'number' && Number.isFinite(index.revision) ? index.revision : 0;
              if (Array.isArray(index.pinnedSessionIds)) next.pinnedSessionIds = index.pinnedSessionIds;
            }
            if (unread && isRecord(unread.sessions)) {
              // Drop zero-unread, non-error entries to keep /summaries lean across Relay links.
              const compactSessions: Record<string, unknown> = {};
              for (const [sid, info] of Object.entries(unread.sessions)) {
                if (!isRecord(info)) continue;
                const count = typeof info.unreadCount === 'number' && Number.isFinite(info.unreadCount) ? info.unreadCount : 0;
                if (count > 0 || info.hasError === true) compactSessions[sid] = info;
              }
              next.unread = { ...unread, sessions: compactSessions };
            }
            if (order && isRecord(order.sessionOrderByScope) && isRecord(order.sessionOrderActivityByScope)) next.order = order;
            if (folders && isRecord(folders.foldersMap) && Array.isArray(folders.collapsedFolderIds)) next.folders = folders;
            if (next.indexTag && next.pinnedSessionIds && next.unread && next.order && next.folders) {
              const projection = [flightKey, next.indexTag, next.unread, next.order, next.folders];
              next.summaryTag = crypto.createHash('sha256').update(JSON.stringify(projection)).digest('hex').slice(0, 32);
            }
            if (!closed && connections.get(hostId) === live && next.directories && next.unread && next.order && next.folders) {
              summaryCache.set(flightKey, { at: revision === live.summaryRevision ? Date.now() : -Infinity, aggregated: next });
            }
            return next;
          })().finally(() => {
            if (summaryFlights.get(flightKey) === flight) summaryFlights.delete(flightKey);
          });
          summaryFlights.set(flightKey, flight);
        }
        aggregated = await flight;
      }
      if (connections.get(hostId) !== live) {
        if (!connections.has(hostId)) return json({ hubId, hostId, projects: hostProjects, stale: true, ...organization });
        throw unavailable('stale_host', 409);
      }
      if (aggregated.summaryTag && ctx.query.get('summaryTag') === aggregated.summaryTag) {
        return json({ hubId, hostId, projects: hostProjects, stale: false, unchanged: true, summaryTag: aggregated.summaryTag });
      }
      return json({
        hubId,
        hostId,
        projects: hostProjects,
        stale: false,
        ...organization,
        ...aggregated,
      });
    }), tier);
    router.get('/api/hosts/:hostId/projects', route((ctx) => {
      authorize(ctx);
      return json({ projects: projects(ctx.params.hostId) });
    }), tier);
    router.get('/api/hosts/:hostId/remote-projects', route(async (ctx) => {
      authorize(ctx);
      return json(await listRemoteProjects(ctx.params.hostId!, {
        instanceId: ctx.headers.get('x-yuri-target-instance') ?? undefined,
        signal: ctx.request.signal,
      }));
    }), tier);
    router.post('/api/hosts/:hostId/projects', route(async (ctx) => {
      authorize(ctx);
      const input = await body(ctx);
      const instanceId = ctx.headers.get('x-yuri-target-instance') ?? undefined;
      if (input.remoteProjectId !== undefined) {
        const remoteProjectId = text(input.remoteProjectId);
        if (!remoteProjectId || input.path !== undefined || input.paths !== undefined) {
          throw unavailable('validation_error', 400);
        }
        return json(await registerProject(ctx.params.hostId!, { remoteProjectId }, { instanceId, signal: ctx.request.signal }));
      }
      if (Array.isArray(input.paths) ? !text(input.label) || !input.paths.length || input.paths.some((entry) => !text(entry)) : !text(input.path)) {
        throw unavailable('validation_error', 400);
      }
      const lease = await acquireTask(ctx.params.hostId!, { instanceId });
      try {
        const result = await lease.json<{ project?: unknown }>('/api/projects', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
        });
        if (!isRecord(result.project)) throw unavailable('remote_request_failed', 502);
        return json({ project: saveProject(lease.hostId, result.project) });
      } finally {
        lease.release();
      }
    }), tier);
    router.patch('/api/hosts/:hostId/projects/:projectId', route(async (ctx) => {
      authorize(ctx);
      const hostId = ctx.params.hostId!;
      const linked = projects(hostId).find(p => p.id === ctx.params.projectId);
      if (!linked) throw unavailable('project_not_found', 404);
      const input = await body(ctx);
      const keys = Object.keys(input);
      if (!keys.length || keys.some(key => !['label', 'icon', 'iconImage', 'color', 'iconBackground', 'paths'].includes(key))) {
        throw unavailable('validation_error', 400);
      }
      const instance = ctx.headers.get('x-yuri-target-instance');
      const generation = ctx.headers.get('x-yuri-target-scope-generation');
      if (!instance || instance !== linked.instanceId || !generation) throw unavailable('stale_host', 409);
      const live = await connect(hostId, instance);
      if (live.scopeGeneration !== generation) throw unavailable('stale_host', 409);
      // Icon upload/discovery/removal already happened on the peer. Confirm its current receipt without replaying a stale write.
      const receipt = keys.length === 1 && keys[0] === 'iconImage';
      const response = await dispatch(hostId, live, receipt ? '/api/projects' : `/api/projects/${encodeURIComponent(linked.remoteProjectId)}`,
        receipt ? { signal: ctx.request.signal } : { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input), signal: ctx.request.signal },
        OPERATION_TIMEOUT_MS);
      if (!response.ok) throw unavailable('remote_request_failed', response.status);
      const result: unknown = await response.json();
      if (!isRecord(result)) throw unavailable('remote_response_invalid', 502);
      const project = receipt && Array.isArray(result.projects)
        ? result.projects.find((p: unknown) => isRecord(p) && p.id === linked.remoteProjectId) : result.project;
      if (!isRecord(project) || project.id !== linked.remoteProjectId) throw unavailable('remote_response_invalid', 502);
      if (connections.get(hostId) !== live || findSavedProject(hostId, project)?.id !== linked.id) throw unavailable('stale_host', 409);
      return json({ project: saveProject(hostId, project) });
    }), tier);
    router.delete('/api/hosts/:hostId/projects/:projectId', route((ctx) => {
      authorize(ctx);
      db.prepare('DELETE FROM remote_project WHERE id = ? AND host_id = ?').run(ctx.params.projectId, ctx.params.hostId);
      if (!projects(ctx.params.hostId).length) stopHostEventStream(ctx.params.hostId!);
      notify();
      return json({ success: true });
    }), tier);

    const favorites = route(async (ctx) => {
      authorize(ctx);
      const hostId = ctx.params.hostId!;
      if (!projects(hostId).length) throw unavailable('project_not_found', 404);
      const write = ctx.request.method === 'GET' ? null : modelFavorites((await body(ctx)).favoriteModels);
      const lease = await acquireTask(hostId, { instanceId: ctx.headers.get('x-yuri-target-instance') ?? undefined });
      try {
        const result = await lease.json<{ favoriteModels?: unknown }>('/api/config/settings', write
          ? { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ favoriteModels: write }) }
          : {});
        return json({ favoriteModels: Array.isArray(result.favoriteModels) ? result.favoriteModels : [] });
      } finally {
        lease.release();
      }
    });
    router.get('/api/hosts/:hostId/model-favorites', favorites, tier);
    router.put('/api/hosts/:hostId/model-favorites', favorites, tier);
    router.post('/api/hosts/:hostId/model-favorites', favorites, tier);

    const openContentChannel = (
      channelKey: string,
      hostId: string,
      directory: string,
      sessionId: string | undefined,
      connection: Connection,
    ): ContentChannel => {
      const abort = new AbortController();
      const channelId = crypto.randomUUID();
      let resolveReady!: (gen: string) => void;
      let rejectReady!: (err: unknown) => void;
      const readyPromise = new Promise<string>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
      });
      const channel: ContentChannel = {
        key: channelKey,
        channelId,
        hostId,
        directory,
        sessionId,
        connection,
        abort,
        leases: new Set(),
        readyGeneration: null,
        readyPromise,
      };
      contentChannels.set(channelKey, channel);

      void (async () => {
        try {
          const upstreamPath = `/api/event?directory=${encodeURIComponent(directory)}`;
          const res = await send(
            connection.transport,
            upstreamPath,
            { headers: { Accept: 'text/event-stream' }, signal: abort.signal },
            REQUEST_TIMEOUT_MS,
          );
          if (res.status === 401 || res.status === 403) {
            if (res.status === 401) retireUnauthorized(hostId, connection);
            throw unavailable('remote_authorization_required', 401);
          }
          if (!res.ok || !res.body) {
            throw unavailable('host_unavailable', 503);
          }
          const readyGen = crypto.randomUUID();
          channel.readyGeneration = readyGen;
          resolveReady(readyGen);

          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          while (!abort.signal.aborted) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            buffer += decoder.decode(value, { stream: true });
            const blocks = buffer.split(/\r?\n\r?\n/);
            buffer = blocks.pop() ?? '';
            for (const block of blocks) {
              const dataLines: string[] = [];
              for (const line of block.split(/\r?\n/)) {
                if (line.startsWith('data:')) {
                  dataLines.push(line.slice(5).trimStart());
                }
              }
              if (dataLines.length === 0) continue;
              const rawData = dataLines.join('\n').trim();
              if (!rawData) continue;
              let parsed: unknown;
              try {
                parsed = JSON.parse(rawData);
              } catch {
                continue;
              }
              if (!isRecord(parsed)) continue;
              const inner = isRecord(parsed.payload) ? parsed.payload : parsed;
              if (!inner.type) continue;
              const frameDirectory = typeof parsed.directory === 'string' && parsed.directory !== 'global'
                ? parsed.directory
                : directory;
              emitHostEvent(hostId, connection.instanceId, connection.generation, frameDirectory, inner);
            }
          }
        } catch (err) {
          if (channel.readyGeneration === null) {
            rejectReady(err);
          }
        } finally {
          if (contentChannels.get(channelKey) === channel) {
            contentChannels.delete(channelKey);
          }
        }
      })();

      return channel;
    };

    router.get('/api/hosts/:hostId/subscriptions', route((ctx) => {
      const owner = authorize(ctx);
      return json({ subscriptions: [...subscriptions].filter(([, entry]) => entry.owner === owner && entry.hostId === ctx.params.hostId).map(([id, entry]) => ({ id, directory: entry.directory, sessionId: entry.sessionId })) });
    }), tier);
    router.post('/api/hosts/:hostId/subscriptions', route(async (ctx) => {
      const owner = authorize(ctx);
      const input = await body(ctx);
      const hostId = ctx.params.hostId!;
      const directory = required(input.directory, 'directory');
      const sessionId = text(input.sessionId) || undefined;
      const targetInstance = ctx.headers.get('x-yuri-target-instance') ?? undefined;
      const connection = await connect(hostId, targetInstance);
      const channelKey = JSON.stringify([hostId, directory, sessionId ?? '']);
      const existingChannel = contentChannels.get(channelKey);
      const reusable = existingChannel && existingChannel.connection === connection && !existingChannel.abort.signal.aborted
        ? existingChannel
        : undefined;
      if (!reusable && contentChannels.size >= MAX_CONTENT_LEASES) throw unavailable('content_capacity', 429);
      if (existingChannel && !reusable) {
        contentChannels.delete(channelKey);
        existingChannel.abort.abort();
      }
      const channel = reusable ?? openContentChannel(channelKey, hostId, directory, sessionId, connection);
      let readyGeneration: string;
      try {
        readyGeneration = await channel.readyPromise;
      } catch (err) {
        if (channel.leases.size === 0 && contentChannels.get(channelKey) === channel) {
          contentChannels.delete(channelKey);
          channel.abort.abort();
        }
        throw isRecord(err) && err._tag === 'GatewayHttpError' ? err : unavailable();
      }
      const id = crypto.randomUUID();
      subscriptions.set(id, { owner, hostId, directory, sessionId, channelKey });
      channel.leases.add(id);
      queueMicrotask(() => {
        if (!subscriptions.has(id) || channel.abort.signal.aborted) return;
        emitHostEvent(hostId, connection.instanceId, connection.generation, directory, {
          type: 'yuri:content-ready',
          properties: {
            id,
            channelId: channel.channelId,
            ...(sessionId ? { sessionId } : {}),
            readyGeneration,
          },
        });
      });
      return json({ id, channelId: channel.channelId, readyGeneration });
    }), tier);
    router.delete('/api/hosts/:hostId/subscriptions/:id', route((ctx) => {
      const owner = authorize(ctx);
      const subId = ctx.params.id!;
      const existing = subscriptions.get(subId);
      if (existing?.owner !== owner) throw unavailable('subscription_not_found', 404);
      subscriptions.delete(subId);
      const channel = contentChannels.get(existing.channelKey);
      if (channel) {
        channel.leases.delete(subId);
        if (channel.leases.size === 0) {
          contentChannels.delete(existing.channelKey);
          channel.abort.abort();
        }
      }
      return json({ success: true });
    }), tier);

    router.all('/api/hosts/:hostId/api/*', route(proxy), tier);

    const isAuthorizedWsClient = (ctx: RouteContext): boolean => {
      if (!ctx.auth?.authenticated) return false;
      if (ctx.auth.clientId) return true;
      return ctx.auth.method === 'cookie' || ctx.auth.method === 'loopback';
    };

    const resolveRemoteWsTarget = async (
      ctx: RouteContext,
    ): Promise<{ connection: Connection } | { status: number; reason: string }> => {
      if (!isAuthorizedWsClient(ctx)) {
        return { status: 401, reason: 'Unauthorized' };
      }
      const hostId = ctx.params.hostId ?? '';
      if (!hostId) return { status: 404, reason: 'Not Found' };
      if (ctx.url.pathname.includes('/_file/')) {
        return { status: 403, reason: 'Forbidden' };
      }
      const instanceId = ctx.headers.get('x-yuri-target-instance') ?? undefined;
      const scopeGeneration = ctx.headers.get('x-yuri-target-scope-generation') ?? undefined;
      if (instanceId !== undefined || scopeGeneration !== undefined) {
        if (!instanceId || !scopeGeneration) {
          return { status: 403, reason: 'Forbidden' };
        }
      }
      const existing = connections.get(hostId);
      if (
        existing &&
        (!instanceId || existing.instanceId === instanceId) &&
        (!scopeGeneration || existing.scopeGeneration === scopeGeneration)
      ) {
        return { connection: existing };
      }
      try {
        const connection = await connect(hostId, instanceId);
        if (scopeGeneration && connection.scopeGeneration !== scopeGeneration) {
          return { status: 409, reason: 'Conflict' };
        }
        return { connection };
      } catch (err) {
        const status = isRecord(err) && typeof err.status === 'number' ? err.status : 503;
        return { status, reason: status === 404 ? 'Not Found' : status === 409 ? 'Conflict' : 'Service Unavailable' };
      }
    };

    interface RemoteWsBridge {
      clientId: string | undefined;
      upstream: UpstreamSocket | null;
      opened: boolean;
      closed: boolean;
      pendingFrames: Array<string | Uint8Array>;
      pendingBytes: number;
      teardown: (code?: number, reason?: string) => void;
    }

    const activeBridgeEntries = new Map<() => void, { clientId: string | undefined; teardown: (code?: number, reason?: string) => void }>();
    const registerRemoteWsBridge = (pattern: string, buildUpstreamPath: (ctx: RouteContext) => string) => {
      const swarmSocket = pattern.endsWith('/gui-network/ws') || pattern.endsWith('/terminal/ws');
      router.ws(pattern, {
        authorize: async (ctx) => {
          if (swarmScoped(ctx)) {
            return swarmSocket && isAuthorizedWsClient(ctx) && swarmPreview?.available(ctx) && await swarmPreview.authorizeSocket(ctx)
              ? null : { status: 403, reason: 'Forbidden' };
          }
          const resolved = await resolveRemoteWsTarget(ctx);
          return 'connection' in resolved ? null : resolved;
        },
        open(ws: GatewayWebSocket, ctx: RouteContext) {
          // Initialize bridge synchronously so frames arriving before upstream connects are buffered, never dropped.
          const bridge: RemoteWsBridge = {
            clientId: ctx.auth?.clientId,
            upstream: null,
            opened: false,
            closed: false,
            pendingFrames: [],
            pendingBytes: 0,
            teardown(code = 1000, reason = '') {
              if (bridge.closed) return;
              bridge.closed = true;
              activeWsBridges.delete(stopBridge);
              activeBridgeEntries.delete(stopBridge);
              bridge.pendingFrames = [];
              bridge.pendingBytes = 0;
              const upstream = bridge.upstream;
              bridge.upstream = null;
              try {
                upstream?.close(code, reason);
              } catch {
                // ignore
              }
              try {
                ws.close(code, reason);
              } catch {
                // ignore
              }
            },
          };
          const stopBridge = () => bridge.teardown(1001, 'server_stopping');
          activeWsBridges.add(stopBridge);
          activeBridgeEntries.set(stopBridge, { clientId: bridge.clientId, teardown: bridge.teardown });
          ws.data.remoteWsBridge = bridge;

          if (swarmScoped(ctx)) {
            try {
              if (!swarmPreview || !swarmSocket) return bridge.teardown(1008, 'stale_host');
              bridge.upstream = swarmPreview.dial(ctx, {
                open() {
                  bridge.opened = true;
                  for (const frame of bridge.pendingFrames) bridge.upstream?.send(frame);
                  bridge.pendingFrames = [];
                  bridge.pendingBytes = 0;
                },
                message(data) { if (!bridge.closed) ws.send(data); },
                close: bridge.teardown,
              });
            } catch { bridge.teardown(1011, 'preview_unavailable'); }
            return;
          }

          void (async () => {
            const resolved = await resolveRemoteWsTarget(ctx);
            if (bridge.closed) return;
            if (!('connection' in resolved)) {
              bridge.teardown(resolved.status === 401 ? 4001 : 1008, resolved.reason);
              return;
            }
            const { connection } = resolved;
            const base = new URL(connection.transport.baseUrl);
            const wsScheme = base.protocol === 'https:' ? 'wss:' : 'ws:';
            const basePath = base.pathname.replace(/\/+$/, '');
            const query = new URLSearchParams(ctx.url.search);
            query.delete('yuri_url_token');
            query.delete('oc_client_token');
            const qs = query.size ? `?${query}` : '';
            const upstreamUrl = `${wsScheme}//${base.host}${basePath}${buildUpstreamPath(ctx)}${qs}`;
            const upstreamHeaders: Record<string, string> = {
              origin: base.origin,
              ...(connection.transport.token ? { authorization: `Bearer ${connection.transport.token}` } : {}),
            };
            const rawProtocols = ctx.headers.get('sec-websocket-protocol');
            const protocols = rawProtocols
              ? rawProtocols.split(',').map((entry) => entry.trim()).filter(Boolean)
              : undefined;
            const dial = connection.transport.dial ?? dialImpl;
            try {
              bridge.upstream = dial(
                upstreamUrl,
                { headers: upstreamHeaders, protocols },
                {
                  open: () => {
                    if (bridge.closed) return;
                    bridge.opened = true;
                    const queued = bridge.pendingFrames;
                    bridge.pendingFrames = [];
                    bridge.pendingBytes = 0;
                    for (const frame of queued) {
                      if (bridge.closed || !bridge.upstream?.isOpen()) break;
                      bridge.upstream.send(frame);
                    }
                  },
                  message: (data) => {
                    if (bridge.closed) return;
                    ws.send(data);
                  },
                  close: (code, reason) => {
                    bridge.teardown(code || 1000, reason);
                  },
                },
              );
            } catch {
              bridge.teardown(1011, 'remote_ws_dial_failed');
            }
          })();
        },
        message(ws, data) {
          const bridge = ws.data.remoteWsBridge as RemoteWsBridge | undefined;
          if (!bridge || bridge.closed) return;
          if (bridge.opened && bridge.upstream?.isOpen()) {
            bridge.upstream.send(data);
            return;
          }
          const size = typeof data === 'string' ? Buffer.byteLength(data, 'utf8') : data.byteLength;
          if (bridge.pendingFrames.length >= MAX_PENDING_WS_FRAMES || bridge.pendingBytes + size > MAX_PENDING_WS_BYTES) {
            bridge.teardown(1009, 'backpressure');
            return;
          }
          bridge.pendingBytes += size;
          bridge.pendingFrames.push(typeof data === 'string' ? data : data.slice());
        },
        close(ws, code, reason) {
          const bridge = ws.data.remoteWsBridge as RemoteWsBridge | undefined;
          bridge?.teardown(code || 1000, reason);
        },
      });
    };

    registerRemoteWsBridge('/api/hosts/:hostId/api/gui-network/ws', () => '/api/gui-network/ws');
    registerRemoteWsBridge('/api/hosts/:hostId/api/terminal/ws', () => '/api/terminal/ws');
    registerRemoteWsBridge('/api/hosts/:hostId/api/preview/proxy/*', (ctx) => {
      const prefix = `/api/hosts/${encodeURIComponent(ctx.params.hostId ?? '')}`;
      return ctx.url.pathname.startsWith(prefix) ? ctx.url.pathname.slice(prefix.length) : ctx.url.pathname.replace(/^\/api\/hosts\/[^/]+/, '');
    });

    disconnectBridgeClient = (clientId: string) => {
      for (const entry of [...activeBridgeEntries.values()]) {
        if (entry.clientId === clientId) entry.teardown(4001, 'Client revoked');
      }
    };
  };

  let disconnectBridgeClient: (clientId: string) => void = () => {};
  const disconnectClient = (clientId: string) => {
    disconnectBridgeClient(clientId);
  };

  const readConnectedJson = async (hostId: string, requestPath: string): Promise<unknown> => {
    const live = connections.get(hostId);
    if (!live || closed || !requestPath.startsWith('/api/')) return null;
    try {
      const response = await dispatch(hostId, live, requestPath, { method: 'GET', headers: { Accept: 'application/json' } }, REQUEST_TIMEOUT_MS, true);
      if (!response.ok) return null;
      return await response.json().catch(() => null);
    } catch {
      return null;
    }
  };

  const close = () => {
    closed = true;
    for (const hostId of [...hostEventStreams.keys()]) {
      stopHostEventStream(hostId);
    }
    for (const stopBridge of [...activeWsBridges]) {
      stopBridge();
    }
    activeWsBridges.clear();
    for (const [key, ch] of contentChannels) {
      contentChannels.delete(key);
      ch.abort.abort();
    }
    subscriptions.clear();
    summaryCache.clear();
  };

  const list = async () => ({
    supported: Boolean(adapter),
    hubId,
    hosts: await listHosts(),
    projects: projects(),
  });

  const findSavedProject = (hostId: string, remote: Body) => {
    const hasPaths = Array.isArray(remote.paths);
    const remoteId = text(remote.id);
    const remotePath = text(remote.path);
    return projects(hostId).find((entry) =>
      hasPaths ? entry.remoteProjectId === remoteId : !entry.paths && entry.path === remotePath,
    );
  };

  const fetchRemoteCatalogProjects = async (
    lease: { readonly json: <T = Record<string, unknown>>(routePath: string, init?: RequestInit) => Promise<T> },
    signal?: AbortSignal,
  ): Promise<Body[]> => {
    const result = await lease.json<{ projects?: unknown }>('/api/projects', signal ? { signal } : {});
    if (!Array.isArray(result.projects)) throw unavailable('remote_response_invalid', 502);
    return result.projects.filter((entry): entry is Body => isRecord(entry) && Boolean(text(entry.id)) && Boolean(text(entry.path)));
  };

  const listRemoteProjects = async (
    hostId: string,
    options: { readonly instanceId?: string; readonly signal?: AbortSignal } = {},
  ): Promise<{ readonly projects: RemoteHostCatalogProject[]; readonly target: { readonly hubId: string; readonly hostId: string; readonly instanceId: string } }> => {
    const lease = await acquireTask(hostId, options);
    try {
      const remoteCatalog = await fetchRemoteCatalogProjects(lease, options.signal);
      const catalogProjects: RemoteHostCatalogProject[] = remoteCatalog.map((entry) => {
        const existing = findSavedProject(lease.hostId, entry);
        const paths = Array.isArray(entry.paths) ? entry.paths.map(text).filter(Boolean) : undefined;
        const label = typeof entry.label === 'string' && entry.label ? entry.label : undefined;
        return {
          remoteProjectId: text(entry.id),
          path: text(entry.path),
          ...(paths !== undefined ? { paths } : {}),
          ...(label ? { label } : {}),
          alreadyAdded: Boolean(existing),
          ...(existing ? { hubProjectId: existing.id } : {}),
        };
      });
      return { projects: catalogProjects, target: lease.target };
    } finally {
      lease.release();
    }
  };

  const registerProject = async (
    hostId: string,
    input: RegisterRemoteProjectInput,
    options: { readonly instanceId?: string; readonly signal?: AbortSignal } = {},
  ) => {
    const lease = await acquireTask(hostId, options);
    try {
      if ('remoteProjectId' in input) {
        const remoteProjectId = text(input.remoteProjectId);
        if (!remoteProjectId) throw unavailable('validation_error', 400);
        const remoteCatalog = await fetchRemoteCatalogProjects(lease, options.signal);
        const matched = remoteCatalog.find((entry) => text(entry.id) === remoteProjectId);
        if (!matched) throw unavailable('project_not_found', 404);
        const existing = findSavedProject(lease.hostId, matched);
        const saved = saveProject(lease.hostId, matched);
        return { project: saved, created: !existing };
      }
      const result = await lease.json<{ project?: unknown }>('/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (!isRecord(result.project)) throw unavailable('remote_request_failed', 502);
      const existing = findSavedProject(lease.hostId, result.project);
      const saved = saveProject(lease.hostId, result.project);
      return { project: saved, created: !existing };
    } finally {
      lease.release();
    }
  };

  return {
    hubId,
    supported: Boolean(adapter),
    store: { hubId },
    setSwarmPreview(value?: SwarmPreview) { swarmPreview = value; },
    list,
    listRemoteProjects,
    registerProject,
    register,
    acquireTask,
    bindInstance,
    instanceFor: pinned,
    projects,
    saveProject,
    readConnectedJson,
    disconnectClient,
    close,
    getFleet,
    getLocalFleetProfile,
    getAnnotations,
    selfAccess: {
      read: () => (readAnnotations('self') ?? defaultHostAnnotations('self')).agentAccess,
      subscribe(listener: (access: AgentHostAccess) => void) {
        accessListeners.add(listener);
        return () => accessListeners.delete(listener);
      },
    },
    updateAnnotations,
    probeHost,
    getSelfProfile,
    formatFleetContext,
    resolveHostNode,
  };
}
