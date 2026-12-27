import { shake } from "radashi";
import { ClientError, isPermissionNotFoundError, OpenCode } from "@opencode/client";
import type { OpenCodeClient as RawOpenCodeClient } from "@opencode/client";
import type { FilesAPI } from "../api/types";
import type { ProjectFileSearchHit } from "../search/projectFileSearchTypes";
export type { ProjectFileSearchHit } from "../search/projectFileSearchTypes";
// OpenCodeClient from v2-types is the shimmed callable-session.message surface.
import { getDesktopHomeDirectory } from "../desktop";
import { readInstanceScopedItem } from "../instanceScopedStorage";
import type {
  Agent,
  Config,
  FilePartInput,
  Message,
  ModelRef,
  OpenCodeClient,
  Part,
  PermissionV2Effect,
  PermissionV2Request,
  PermissionV2Source,
  ProjectedSessionMessage,
  Provider,
  Session,
  SnapshotFileDiff,
  TextPartInput,
} from "./v2-types";
import { projectAgent } from "./agent-identity";
import { isDelegationPrompt, terminalForProvider } from './terminal-model';
import { isBlockedProviderId } from "./blockedProviders";
import { skillAttachmentsFromText } from "@/composer/skill-attachments";
import { mergeConfigDocuments, projectSession } from "./v2-types";
import {
  patchLocalSessionSelection,
  toOfficialModelRef,
  type OfficialModelRef,
} from "@/sync/session-send-selection";
import type { PermissionRequest } from "@/types/permission";
import type { QuestionRequest } from "@/types/question";
import { convertHeicToJpegViaNative } from "../native-image-transcode";
import { expandImageAttachmentCitations } from "@/components/chat/attachmentCitations";
import { wrapSystemReminder } from "../systemReminder";
import { blobFromDataUrl, needsPromptAttachmentUpload, pathFromPromptAttachmentFileUrl, uploadPromptAttachmentBytes } from "../prompt-attachment-upload";
import { hostApiPath, locationCachePartition, locationKey, type HostLocation } from '@/lib/remote-projects/location';
import type { HostRuntimeEntry } from '@/lib/remote-projects/registry';

/**
 * Tagged result of `OpencodeService.fetchPermission()`. The caller can
 * distinguish a server-confirmed "no longer pending" permission (HTTP
 * 404) from a fetch failure (network error, malformed response, or a
 * pre-v1.17.12 server without the V2 endpoint).
 */
export type FetchPermissionResult =
  | { state: "ok"; permission: PermissionV2Request }
  | { state: "resolved" }
  | { state: "unknown" };

/**
 * Tagged result of `OpencodeService.getSessionActive()` for OpenCode 1.18+
 * `v2.session.active`. Membership is process-global; sessions absent from a
 * successful map are authoritatively inactive for this OpenCode process.
 *
 * - `supported`: HTTP 200 with a validated membership map
 * - `unsupported`: HTTP 404 / 405 / 501 (endpoint not present)
 * - `unknown`: 401, 5xx, network failure, or malformed body — do not treat as empty success
 */
export type SessionActiveMembership = Record<string, { type: "running" }>;

export type SessionActiveResult =
  | { state: "supported"; membership: SessionActiveMembership }
  | { state: "unsupported" }
  | { state: "unknown" };
import { getRuntimeUrlResolver } from "@/lib/runtime-url";
import { runtimeFetch, type RuntimeFetchOptions } from "@/lib/runtime-fetch";
import { getRuntimeGeneration, getRuntimeKey, getRuntimeTransportIdentity } from "@/lib/runtime-switch";
import { getRegisteredRuntimeAPIs } from "@/contexts/runtimeAPIRegistry";
import { markStartupTrace } from "@/lib/startupTrace";
import { ascendingId } from "@/sync/message-id";
import {
  capturePromptCommitScope,
  isCurrentPromptCommitScope,
  isPromptAdmissionRejected,
  postSessionInterrupt,
  postSessionPrompt,
  reconcilePromptAdmission,
  type PromptCommitScope,
} from "@/sync/session-prompt-api";
import { fetchSessionProjectionPage } from "@/sync/session-projection-api";
import { postSessionCompact } from "@/sync/session-compaction-api";
import { postSessionRevertClear, postSessionRevertStage } from "@/sync/session-revert-api";
import { postSessionPermissionReply } from "@/sync/session-permission-api";
import { answersToFormAnswer, isQuestionFormMetadata, mapV2QuestionRequest } from "@/sync/v2-runtime";
import {
  assertProviderCircuitClosed,
  recordProviderSuccess,
  recordProviderError,
} from "./provider-tracker";

// Use relative path by default (works with both dev and nginx proxy server)
// Can be overridden with VITE_OPENCODE_URL for absolute URLs in special deployments
const DEFAULT_BASE_URL = import.meta.env.VITE_OPENCODE_URL || "/api";
const CONFIG_CACHE_TTL_MS = 10_000;
const OPENCODE_HEALTH_TIMEOUT_MS = 4_000;
const OPENCODE_HEALTH_CACHE_TTL_MS = 3_000;
const OPENCODE_HEALTH_FAILURE_CACHE_TTL_MS = 1_000;
const LIVE_LOCATIONS_TTL_MS = 1_500;
const LIST_AGENTS_TIMEOUT_MS = 12_000;

/**
 * Render an SDK error payload into a short string for Error messages.
 * The SDK returns `{data, error}` shape without throwing on non-2xx; methods
 * that need to signal failure (so callers can preserve state instead of
 * conflating failure with an empty success) wrap the error with this helper.
 */
function formatSdkError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && "message" in error && typeof (error as { message: unknown }).message === "string") {
    return (error as { message: string }).message;
  }
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

/**
 * Fail closed when v2 has no client method and no Host shallow-proxy module.
 * Callers must treat this as an observable error, not an empty success.
 */
function v2CapabilityUnavailable(capability: string): Error {
  const error = new Error(`${capability} is not available on OpenCode v2`);
  error.name = "V2CapabilityUnavailableError";
  return error;
}

function clientErrorStatus(error: unknown): number | undefined {
  if (error instanceof ClientError && error.reason === "UnexpectedStatus") {
    const cause = error.cause;
    if (cause && typeof cause === "object" && "status" in cause) {
      const status = (cause as { status?: unknown }).status;
      if (typeof status === "number") return status;
    }
  }
  if (error && typeof error === "object" && "status" in error) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === "number") return status;
  }
  return undefined;
}

function isUnsupportedStatus(status: number | undefined): boolean {
  return status === 404 || status === 405 || status === 501;
}

function locationOf(directory?: string | null): { location: { directory: string } } | undefined {
  if (typeof directory !== "string") return undefined;
  const trimmed = directory.trim();
  if (!trimmed) return undefined;
  return { location: { directory: trimmed } };
}

function resolveV2ClientBaseUrl(hostApiBase: string): string {
  const trimmed = hostApiBase.replace(/\/+$/, "");
  if (trimmed.endsWith("/api")) {
    const origin = trimmed.slice(0, -4);
    if (origin.length > 0) return origin;
  }
  const runtimeV2 = resolveRuntimeV2BaseUrl();
  if (runtimeV2) return ensureAbsoluteBaseUrl(runtimeV2);
  return ensureAbsoluteBaseUrl("/");
}

function toLocalPermission(item: PermissionV2Request): PermissionRequest | null {
  if (!item || typeof item.id !== "string" || item.id.length === 0) return null;
  if (typeof item.sessionID !== "string" || item.sessionID.length === 0) return null;
  return {
    id: item.id,
    sessionID: item.sessionID,
    permission: item.action,
    patterns: Array.isArray(item.resources) ? item.resources : [],
    metadata: (item.metadata as Record<string, unknown> | undefined) ?? {},
    always: Array.isArray(item.save) ? item.save : [],
    ...(item.source
      ? { tool: { messageID: item.source.messageID, callID: item.source.id } }
      : {}),
  };
}

const ABSOLUTE_URL_PATTERN = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//;

const ensureAbsoluteBaseUrl = (candidate: string): string => {
  const normalized = typeof candidate === "string" && candidate.trim().length > 0 ? candidate.trim() : "/api";

  if (ABSOLUTE_URL_PATTERN.test(normalized)) {
    return normalized;
  }

  if (typeof window === "undefined") {
    return normalized;
  }

  const baseReference = window.location?.href || window.location?.origin;
  if (!baseReference) {
    return normalized;
  }

  try {
    return new URL(normalized, baseReference).toString();
  } catch (error) {
    console.warn("Failed to normalize OpenCode base URL:", error);
    return normalized;
  }
};

const resolveRuntimeBaseUrl = (): string | null => {
  try {
    return getRuntimeUrlResolver().api('/api');
  } catch {
    return null;
  }
};

/** V2 SDK endpoints include their own `/api` prefix. */
const resolveRuntimeV2BaseUrl = (): string | null => {
  try {
    return getRuntimeUrlResolver().api('/');
  } catch {
    return null;
  }
};

type AbortSignalConstructorWithTimeout = typeof AbortSignal & {
  timeout?: (milliseconds: number) => AbortSignal;
  any?: (signals: AbortSignal[]) => AbortSignal;
};

const createTimeoutSignal = (timeoutMs: number): { signal: AbortSignal; cleanup: () => void } => {
  const abortSignal = typeof AbortSignal !== 'undefined'
    ? AbortSignal as AbortSignalConstructorWithTimeout
    : undefined;
  if (typeof abortSignal?.timeout === 'function') {
    return { signal: abortSignal.timeout(timeoutMs), cleanup: () => undefined };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => clearTimeout(timeoutId),
  };
};

const mergeAbortSignals = (signals: AbortSignal[]): { signal: AbortSignal; cleanup: () => void } => {
  const live = signals.filter((signal) => signal != null);
  if (live.length === 0) {
    return { signal: new AbortController().signal, cleanup: () => undefined };
  }
  if (live.length === 1) {
    return { signal: live[0], cleanup: () => undefined };
  }
  const abortSignal = typeof AbortSignal !== 'undefined'
    ? AbortSignal as AbortSignalConstructorWithTimeout
    : undefined;
  if (typeof abortSignal?.any === 'function') {
    return { signal: abortSignal.any(live), cleanup: () => undefined };
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  for (const signal of live) {
    if (signal.aborted) {
      controller.abort();
      break;
    }
    signal.addEventListener('abort', onAbort);
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      for (const signal of live) {
        signal.removeEventListener('abort', onAbort);
      }
    },
  };
};

/**
 * Official 2.x nests exact message lookup under `session.message.get`.
 * Yuri callers still use `session.message(input)`.
 */
const withSessionMessageCompat = (client: RawOpenCodeClient): OpenCodeClient => {
  const messageApi = client.session?.message;
  const messageGet = messageApi && typeof messageApi === 'object' && typeof messageApi.get === 'function'
    ? messageApi.get.bind(messageApi)
    : null;
  if (!messageGet) {
    return client as OpenCodeClient;
  }
  const messageCompat = Object.assign(
    (input: Parameters<typeof messageGet>[0], requestOptions?: Parameters<typeof messageGet>[1]) =>
      messageGet(input, requestOptions),
    messageApi,
  );
  return {
    ...client,
    session: {
      ...client.session,
      message: messageCompat as OpenCodeClient['session']['message'],
    },
  };
};

const createRuntimeOpencodeClient = (config: { baseUrl: string; headers?: HeadersInit; hostId?: string; instanceId?: string; isCurrentHost?: () => boolean }): OpenCodeClient => {
  const runtimeKey = config.hostId ? getRuntimeKey() : undefined;
  const generation = config.hostId ? getRuntimeGeneration() : undefined;
  return withSessionMessageCompat(OpenCode.make({
    baseUrl: config.baseUrl,
    ...(config.headers ? { headers: config.headers } : {}),
    fetch: (input, init) => {
      if (config.hostId && (runtimeKey !== getRuntimeKey() || generation !== getRuntimeGeneration() || config.isCurrentHost?.() === false)) {
        return Promise.reject(new Error('Remote Host client belongs to an inactive Hub transport'));
      }
      // SDK clients can outlive a Host/transport switch. Their absolute URLs
      // still name the old Host; only the SDK owns the route, not its origin.
      // Resolve at dispatch so these calls cannot bypass the active relay.
      const url = new URL(input instanceof Request ? input.url : input.toString());
      const path = hostApiPath(config.hostId, `${url.pathname}${url.search}`);
      if (config.hostId && config.instanceId) {
        const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
        headers.set('x-yuri-target-instance', config.instanceId);
        init = { ...init, headers };
      }
      let pending: Promise<Response>;
      if (input instanceof Request) {
        const target = ensureAbsoluteBaseUrl(getRuntimeUrlResolver().api(path));
        pending = runtimeFetch(new Request(target, input), init);
      } else {
        pending = runtimeFetch(path, init);
      }
      if (!config.hostId) return pending;
      return pending.then((response) => {
        if (runtimeKey !== getRuntimeKey() || generation !== getRuntimeGeneration() || config.isCurrentHost?.() === false) {
          throw new Error('Remote Host connection changed during SDK request');
        }
        return response;
      });
    },
  }));
};

interface App {
  version?: string;
  [key: string]: unknown;
}

type FilesystemEntry = {
  name: string;
  path: string;
  isDirectory: boolean;
  isFile: boolean;
  isSymbolicLink?: boolean;
};

type AgentPartInputLite = {
  type: 'agent';
  name: string;
  source?: {
    value: string;
    start: number;
    end: number;
  };
};

type FileInputLite = {
  id?: string;
  type: 'file';
  mime: string;
  filename?: string;
  url: string;
};

type NormalizedPromptFile = FilePartInput & { referenceOnly?: boolean };
const MAX_INLINE_IMAGE_BYTES = 20 * 1024 * 1024;

const promptFilePart = (file: NormalizedPromptFile): TextPartInput | FilePartInput => {
  const { referenceOnly, ...part } = file;
  if (isImagePromptFile(file) && !referenceOnly) return part;
  return {
    type: 'text',
    synthetic: true,
    text: wrapSystemReminder(
      `Attachment ${JSON.stringify(file.filename || 'file')}: ${JSON.stringify(pathFromPromptAttachmentFileUrl(file.url))}\nRead or process this file with tools as needed; its contents are not included in the message.`.replace(/</g, '\\u003c'),
    ),
  };
};

/**
 * Internal parts builder — shared between instance method and tests.
 * File normalization is injected so the instance method uses OpencodeService's
 * toNormalizedFilePartInput while tests can supply a passthrough.
 */
const isImagePromptFile = (file: { mime?: string; filename?: string }): boolean => {
  if (typeof file.mime === 'string' && file.mime.startsWith('image/')) return true;
  return typeof file.filename === 'string' && /\.(?:png|jpe?g|gif|webp|svg|avif|bmp|heic|heif|tiff?)$/i.test(file.filename);
};

const imageCitationPathsFromFiles = (files: readonly FilePartInput[]): Array<{ filename: string; path: string }> => {
  const paths: Array<{ filename: string; path: string }> = [];
  for (const file of files) {
    if (!isImagePromptFile(file)) continue;
    const filename = typeof file.filename === 'string' ? file.filename.trim() : '';
    const url = typeof file.url === 'string' ? file.url : '';
    if (!filename || !url.toLowerCase().startsWith('file://')) continue;
    const path = pathFromPromptAttachmentFileUrl(url).trim();
    if (path) paths.push({ filename, path });
  }
  return paths;
};

const _buildPromptParts = async (params: {
  text: string;
  prefaceText?: string;
  prefaceTextSynthetic?: boolean;
  files?: Array<FileInputLite>;
  additionalParts?: Array<{
    text: string;
    synthetic?: boolean;
    files?: Array<FileInputLite>;
  }>;
  agentMentions?: Array<{ name: string; source?: { value: string; start: number; end: number } }>;
}, normalizeFile: (file: FileInputLite) => Promise<NormalizedPromptFile>): Promise<Array<TextPartInput | FilePartInput | AgentPartInputLite>> => {
  const parts: Array<TextPartInput | FilePartInput | AgentPartInputLite> = [];
  const normalizedFiles = params.files?.length
    ? await Promise.all(params.files.map((file) => normalizeFile(file)))
    : [];
  const additionalNormalized = params.additionalParts?.length
    ? await Promise.all(params.additionalParts.map(async (additional) => ({
      text: additional.text,
      synthetic: additional.synthetic,
      files: additional.files?.length
        ? await Promise.all(additional.files.map((file) => normalizeFile(file)))
        : [],
    })))
    : [];
  const expandText = (text: string): string => expandImageAttachmentCitations(
    text,
    imageCitationPathsFromFiles([
      ...normalizedFiles,
      ...additionalNormalized.flatMap((additional) => additional.files),
    ]),
  );

  if (params.prefaceText && params.prefaceText.trim()) {
    parts.push({
      type: 'text',
      text: expandText(params.prefaceText),
      synthetic: params.prefaceTextSynthetic !== false,
    });
  }

  if (params.text && params.text.trim()) {
    parts.push({
      type: 'text',
      text: expandText(params.text),
    });
  }

  parts.push(...normalizedFiles.map(promptFilePart));

  if (additionalNormalized.length > 0) {
    for (const additional of additionalNormalized) {
      if (additional.text && additional.text.trim()) {
        const tp: TextPartInput = { type: 'text', text: expandText(additional.text) };
        if (additional.synthetic) (tp as Record<string, unknown>).synthetic = true;
        parts.push(tp);
      }
      parts.push(...additional.files.map(promptFilePart));
    }
  }

  if (params.agentMentions && params.agentMentions.length > 0) {
    for (const mention of params.agentMentions) {
      if (!mention?.name) continue;
      const ap: AgentPartInputLite = { type: 'agent', name: mention.name };
      if (mention.source) ap.source = mention.source;
      parts.push(ap);
    }
  }

  if (parts.length === 0) {
    throw new Error('Message must have at least one part (text or file)');
  }

  return parts;
};

type DirectorySwitchResult = {
  success: boolean;
  restarted: boolean;
  path: string;
  agents?: Agent[];
  providers?: Provider[];
  models?: unknown[];
};

const normalizeFsPath = (path: string): string => path.replace(/\\/g, "/");
const FS_LIST_CACHE_TTL_MS = 400;

const getDesktopFilesApi = (): FilesAPI | null => {
  const apis = getRegisteredRuntimeAPIs();
  if (apis && apis.runtime?.isDesktop && apis.files) {
    return apis.files;
  }
  return null;
};

class OpencodeService {
  private client: OpenCodeClient;
  private baseUrl: string;
  private scopedClients: Map<string, OpenCodeClient> = new Map();
  private currentDirectory: string | undefined = undefined;
  private directoryContextQueue: Promise<void> = Promise.resolve();
  private listDirectoryInFlight: Map<string, Promise<FilesystemEntry[]>> = new Map();
  private configProvidersInFlight: Map<string, Promise<{ providers: Provider[]; default: { [key: string]: string } }>> = new Map();
  private listAgentsInFlight: Map<string, Promise<Agent[]>> = new Map();
  private configInFlight: Map<string, Promise<Config>> = new Map();
  private configCache: Map<string, { config: Config; expiresAt: number }> = new Map();
  private configCacheGeneration = 0;
  private listDirectoryCache: Map<string, { entries: FilesystemEntry[]; expiresAt: number }> = new Map();
  private healthInFlight: Map<string, Promise<boolean>> = new Map();
  private healthCache: Map<string, { healthy: boolean; expiresAt: number }> = new Map();
  private healthCacheGeneration = 0;
  private liveLocationsFlight: { promise: Promise<Set<string> | null>; expiresAt: number } | null = null;
  /**
   * Per-session serial boundary for switchModel/switchAgent + prompt.
   * Same-session concurrent sends must not interleave switches (wrong model).
   */
  private sessionBoundaryQueues: Map<string, Promise<void>> = new Map();
  private readonly hostScope?: Readonly<HostLocation>;
  private readonly hostRuntimeKey?: string;
  private readonly hostRuntimeGeneration?: number;
  private readonly isCurrentHost?: () => boolean;
  private readonly hostEntry?: HostRuntimeEntry;

  constructor(baseUrl: string = DEFAULT_BASE_URL, location?: HostLocation, isCurrentHost?: () => boolean, hostEntry?: HostRuntimeEntry) {
    const runtimeBase = resolveRuntimeBaseUrl();
    const requestedBaseUrl = runtimeBase || baseUrl;
    this.baseUrl = ensureAbsoluteBaseUrl(requestedBaseUrl);
    this.hostScope = location?.hostId ? Object.freeze({ ...location }) : undefined;
    this.hostRuntimeKey = this.hostScope ? getRuntimeKey() : undefined;
    this.hostRuntimeGeneration = this.hostScope ? getRuntimeGeneration() : undefined;
    this.isCurrentHost = isCurrentHost;
    this.hostEntry = hostEntry;
    this.currentDirectory = location?.directory;
    this.client = createRuntimeOpencodeClient({ baseUrl: resolveV2ClientBaseUrl(this.baseUrl), hostId: this.hostScope?.hostId, instanceId: this.hostScope?.instanceId, isCurrentHost });
    if (this.hostScope && !this.hostEntry) {
      const scope = this.hostScope;
      const key = locationKey(scope);
      this.hostEntry = Object.freeze({
        location: scope, key, cachePartition: locationCachePartition(scope), connectionGeneration: 0,
        queryScope: Object.freeze([getRuntimeTransportIdentity(), scope.hubId, scope.hostId!, key, 0] as const),
        sdk: () => { this.assertHostScopeCurrent(); return this.client; },
        service: () => { this.assertHostScopeCurrent(); return this; },
        fetch: (path: string, init?: RuntimeFetchOptions) => this.runtimeFetch(path, init),
      });
    }
  }

  getHostRuntimeEntry(): HostRuntimeEntry | undefined {
    this.assertHostScopeCurrent();
    return this.hostEntry;
  }

  private assertHostScopeCurrent(): void {
    if (this.hostScope && (this.hostRuntimeKey !== getRuntimeKey() || this.hostRuntimeGeneration !== getRuntimeGeneration() || this.isCurrentHost?.() === false)) {
      throw new Error('Remote Host service belongs to an inactive Hub transport');
    }
  }

  /** Yuri-owned requests keep the same captured host as official SDK requests. */
  private async runtimeFetch(input: string, init?: RuntimeFetchOptions): Promise<Response> {
    this.assertHostScopeCurrent();
    let path = input;
    if (this.hostScope?.hostId && ABSOLUTE_URL_PATTERN.test(path)) {
      const url = new URL(path);
      path = `${url.pathname}${url.search}`;
    }
    const headers = new Headers(init?.headers);
    if (this.hostScope?.instanceId) headers.set('x-yuri-target-instance', this.hostScope.instanceId);
    const response = await runtimeFetch(hostApiPath(this.hostScope?.hostId, path), this.hostScope?.instanceId ? { ...init, headers } : init);
    this.assertHostScopeCurrent();
    return response;
  }

  getBaseUrl(): string {
    return ensureAbsoluteBaseUrl(resolveRuntimeBaseUrl() || this.baseUrl);
  }

  reconnectToRuntimeBaseUrl(): void {
    this.assertHostScopeCurrent();
    const runtimeBase = resolveRuntimeBaseUrl();
    const nextBaseUrl = ensureAbsoluteBaseUrl(runtimeBase || DEFAULT_BASE_URL);
    if (nextBaseUrl === this.baseUrl) {
      return;
    }
    this.baseUrl = nextBaseUrl;
    this.client = createRuntimeOpencodeClient({ baseUrl: resolveV2ClientBaseUrl(this.baseUrl), hostId: this.hostScope?.hostId, instanceId: this.hostScope?.instanceId, isCurrentHost: this.isCurrentHost });
    this.scopedClients.clear();
    this.listDirectoryInFlight.clear();
    this.configProvidersInFlight.clear();
    this.listAgentsInFlight.clear();
    this.clearConfigCache();
    this.listDirectoryCache.clear();
    this.clearHealthCache();
    this.liveLocationsFlight = null;
  }

  /** Expose the raw SDK client for direct use (e.g., SyncProvider) */
  getSdkClient(): OpenCodeClient {
    return this.client;
  }

  /** Get a scoped SDK client for a specific directory */
  getScopedSdkClient(directory: string): OpenCodeClient {
    return this.getScopedApiClient(directory);
  }

  /** Explicit remote scope: never infer the target machine from a filesystem path. */
  getLocationSdkClient(location: HostLocation): OpenCodeClient {
    if (!location.hostId) return this.getScopedSdkClient(location.directory);
    const key = JSON.stringify([getRuntimeKey(), getRuntimeGeneration(), locationKey(location), location.instanceId ?? null]);
    const existing = this.scopedClients.get(key);
    if (existing) return existing;
    const client = createRuntimeOpencodeClient({
      baseUrl: resolveV2ClientBaseUrl(this.baseUrl),
      hostId: location.hostId,
      instanceId: location.instanceId,
    });
    this.scopedClients.set(key, client);
    return client;
  }

  async checkLocationReleaseUse(directory: string, signal: AbortSignal): Promise<'free' | 'busy'> {
    const normalized = this.normalizeCandidatePath(directory);
    const live = await this.listLiveLocationDirectories();
    if (!live) throw new Error('Live Location inventory unavailable');
    // Probing a Location that is not booted would boot it just to evict it.
    if (live && normalized && !live.has(normalized)) return 'free';
    const client = this.getScopedSdkClient(directory);
    const input = { location: { directory } };
    const [shells, forms] = await Promise.all([
      client.shell.list(input, { signal }),
      client.form.list(input, { signal }),
    ]);
    return shells.data.some((shell) => shell.status === 'running') || forms.data.length > 0 ? 'busy' : 'free';
  }

  /**
   * Directories whose upstream Location is already booted. Pending forms and
   * permissions live in Location memory, so other directories cannot hold any;
   * a scoped list there would boot a full Location that upstream never evicts.
   * Listing reads the Location map without booting. A reconnect burst across
   * many child stores shares one short-lived flight. Null when unreadable.
   */
  private listLiveLocationDirectories(): Promise<Set<string> | null> {
    const now = Date.now();
    if (this.liveLocationsFlight && this.liveLocationsFlight.expiresAt > now) {
      return this.liveLocationsFlight.promise;
    }
    const promise = this.client.debug.location.list()
      .then((entries) => {
        if (!Array.isArray(entries)) return null;
        const live = new Set<string>();
        for (const entry of entries) {
          const normalized = this.normalizeCandidatePath(entry?.directory ?? null);
          if (normalized) live.add(normalized);
        }
        return live;
      })
      .catch(() => null);
    this.liveLocationsFlight = { promise, expiresAt: now + LIVE_LOCATIONS_TTL_MS };
    return promise;
  }

  /** Normalized candidate directories, reduced to live Locations when that set is readable. */
  private async resolveBlockingRequestDirectories(directories?: Array<string | null | undefined>): Promise<string[]> {
    const unique = new Set<string>();
    for (const entry of directories ?? []) {
      const normalized = this.normalizeCandidatePath(entry ?? null);
      if (normalized) unique.add(normalized);
    }
    if (unique.size === 0) return [];
    const live = await this.listLiveLocationDirectories();
    // Failure must preserve the caller's snapshot, never boot historical scopes.
    if (!live) throw new Error('Live Location inventory unavailable');
    return Array.from(unique).filter((directory) => live.has(directory));
  }

  async releaseLocation(directory: string, signal: AbortSignal): Promise<void> {
    await this.getScopedSdkClient(directory).debug.location.evict({ location: { directory } }, { signal });
  }

  /**
   * Returns an SDK client scoped to a project directory.
   * Needed for worktree APIs where backend ignores per-call directory.
   */
  getScopedApiClient(directory: string): OpenCodeClient {
    this.assertHostScopeCurrent();
    const normalized = this.normalizeCandidatePath(directory) ?? directory;
    const key = normalized || '';
    const existing = this.scopedClients.get(key);
    if (existing) {
      return existing;
    }
    const scoped = createRuntimeOpencodeClient({ baseUrl: resolveV2ClientBaseUrl(this.baseUrl), hostId: this.hostScope?.hostId, instanceId: this.hostScope?.instanceId, isCurrentHost: this.isCurrentHost });
    this.scopedClients.set(key, scoped);
    return scoped;
  }

  private normalizeCandidatePath(path?: string | null): string | null {
    if (typeof path !== 'string') {
      return null;
    }

    const trimmed = path.trim();
    if (!trimmed) {
      return null;
    }

    // Normalize backslashes and uppercase the Windows drive letter so that
    // d:\MyProject and D:\MyProject resolve to the same canonical form.
    const normalized = trimmed
      .replace(/\\/g, '/')
      .replace(/^([a-z]):/, (_, letter: string) => letter.toUpperCase() + ':');
    const withoutTrailingSlash = normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;

    return withoutTrailingSlash || null;
  }

  private deriveHomeDirectory(path: string): { homeDirectory: string; username?: string } {
    const windowsMatch = path.match(/^([A-Za-z]:)(?:\/|$)/);
    if (windowsMatch) {
      const drive = windowsMatch[1];
      const remainder = path.slice(drive.length + (path.charAt(drive.length) === '/' ? 1 : 0));
      const segments = remainder.split('/').filter(Boolean);

      if (segments.length >= 2) {
        const homeDirectory = `${drive}/${segments[0]}/${segments[1]}`;
        return { homeDirectory, username: segments[1] };
      }

      if (segments.length === 1) {
        const homeDirectory = `${drive}/${segments[0]}`;
        return { homeDirectory, username: segments[0] };
      }

      return { homeDirectory: drive, username: undefined };
    }

    const absolute = path.startsWith('/');
    const segments = path.split('/').filter(Boolean);

    if (segments.length >= 2 && (segments[0] === 'Users' || segments[0] === 'home')) {
      const homeDirectory = `${absolute ? '/' : ''}${segments[0]}/${segments[1]}`;
      return { homeDirectory, username: segments[1] };
    }

    if (absolute) {
      if (segments.length === 0) {
        return { homeDirectory: '/', username: undefined };
      }
      const homeDirectory = `/${segments.join('/')}`;
      return { homeDirectory, username: segments[segments.length - 1] };
    }

    if (segments.length > 0) {
      const homeDirectory = `/${segments.join('/')}`;
      return { homeDirectory, username: segments[segments.length - 1] };
    }

    return { homeDirectory: '/', username: undefined };
  }

  // Set the current working directory for all API calls
  setDirectory(directory: string | undefined) {
    const normalized = this.normalizeCandidatePath(directory) ?? directory;
    if (this.currentDirectory !== normalized) {
      markStartupTrace('opencodeClient:setDirectory', {
        previous: this.currentDirectory ?? null,
        next: normalized ?? null,
      });
    }
    this.currentDirectory = normalized;
  }

  getDirectory(): string | undefined {
    return this.currentDirectory;
  }

  /**
   * Run work on the session serial boundary (switch then prompt). Failures of
   * prior tasks do not block the next; order is preserved per sessionID.
   */
  private runSessionBoundary<T>(sessionID: string, task: () => Promise<T>): Promise<T> {
    const key = sessionID.trim()
    if (!key) return task()
    const previous = this.sessionBoundaryQueues.get(key) ?? Promise.resolve()
    let settle!: (value: T) => void
    let fail!: (reason: unknown) => void
    const result = new Promise<T>((resolve, reject) => {
      settle = resolve
      fail = reject
    })
    const run = () => task().then(settle, fail)
    const chained = previous.then(run, run)
    this.sessionBoundaryQueues.set(
      key,
      chained.then(
        () => undefined,
        () => undefined,
      ),
    )
    return result
  }

  /**
   * Official 2.0.12: POST /api/session/:id/model
   * body `{ model: { id, providerID, variant? } }` — field is `id`, not modelID.
   */
  private assertCapturedRuntime(generation: number, runtimeKey: string, label: string): void {
    this.assertHostScopeCurrent();
    if (getRuntimeGeneration() !== generation || getRuntimeKey() !== runtimeKey) {
      const error = new Error(`${label}: runtime switched`)
      error.name = "RuntimeGenerationMismatchError"
      throw error
    }
  }

  async switchSessionModel(
    sessionID: string,
    model: OfficialModelRef | ModelRef,
    directory?: string | null,
  ): Promise<void> {
    const generation = getRuntimeGeneration()
    const runtimeKey = getRuntimeKey()
    const id = "id" in model && typeof model.id === "string" && model.id
      ? model.id
      : (model as { modelID?: string }).modelID
    const providerID = model.providerID
    if (!sessionID || !id || !providerID) {
      throw new Error("switchSessionModel requires sessionID, model.id, and providerID")
    }
    const variant = terminalForProvider(providerID) === 'opencode' && typeof model.variant === "string" && model.variant.trim()
      ? model.variant.trim()
      : undefined
    const body: OfficialModelRef = {
      id,
      providerID,
      ...(variant ? { variant } : {}),
    }
    // Directory + scoped client captured at entry — never re-read after await.
    const scopedDir = this.normalizeCandidatePath(directory) ?? this.currentDirectory ?? ""
    const client = this.getScopedSdkClient(scopedDir)
    this.assertCapturedRuntime(generation, runtimeKey, "session model switch")
    await client.session.switchModel({
      sessionID,
      model: body,
    })
    this.assertCapturedRuntime(generation, runtimeKey, "session model switch")
    patchLocalSessionSelection(sessionID, this.hostEntry?.key ?? (scopedDir || directory), { model: body })
  }

  async switchSessionAgent(
    sessionID: string,
    agent: string,
    directory?: string | null,
  ): Promise<void> {
    const generation = getRuntimeGeneration()
    const runtimeKey = getRuntimeKey()
    const name = typeof agent === "string" ? agent.trim() : ""
    if (!sessionID || !name) {
      throw new Error("switchSessionAgent requires sessionID and agent")
    }
    const scopedDir = this.normalizeCandidatePath(directory) ?? this.currentDirectory ?? ""
    const client = this.getScopedSdkClient(scopedDir)
    this.assertCapturedRuntime(generation, runtimeKey, "session agent switch")
    await client.session.switchAgent({
      sessionID,
      agent: name,
    })
    this.assertCapturedRuntime(generation, runtimeKey, "session agent switch")
    patchLocalSessionSelection(sessionID, this.hostEntry?.key ?? (scopedDir || directory), { agent: name })
  }

  /**
   * Official 2.0.12: session.generate — one-shot side answer (no tool loop).
   * Used by /btw. Captures scopedDir at call time and uses getScopedSdkClient
   * only — never withDirectory / directoryContextQueue, and never mutates
   * currentDirectory. v2 generate is sessionID-owned (no location param);
   * AbortSignal is passed through request options.
   */
  async generateSessionAside(params: {
    sessionId: string
    directory?: string | null
    prompt: string
    signal?: AbortSignal
  }): Promise<{ text: string }> {
    const sessionID = typeof params.sessionId === "string" ? params.sessionId.trim() : ""
    if (!sessionID) {
      throw new Error("generateSessionAside requires sessionId")
    }
    const prompt = typeof params.prompt === "string" ? params.prompt : ""
    const scopedDir = this.normalizeCandidatePath(params.directory) ?? this.currentDirectory ?? ""
    const client = this.getScopedSdkClient(scopedDir)
    const result = await client.session.generate(
      { sessionID, prompt },
      params.signal ? { signal: params.signal } : undefined,
    )
    if (!result || typeof result.text !== "string") {
      throw new Error("session.generate returned invalid payload")
    }
    return { text: result.text }
  }

  /**
   * Apply desired model/agent on the session before prompt. OpenCode 2.x runs
   * the next turn from session.model / session.agent; prompt metadata does not
   * change them. Failure must not continue to prompt (wrong-model send).
   */
  async applySendSelection(
    sessionID: string,
    selection: { model?: OfficialModelRef | ModelRef; agent?: string },
    directory?: string | null,
  ): Promise<void> {
    if (selection.agent && terminalForProvider(selection.model?.providerID) === 'opencode') {
      await this.switchSessionAgent(sessionID, selection.agent, directory)
    }
    if (selection.model) {
      await this.switchSessionModel(sessionID, selection.model, directory)
    }
  }

  async withDirectory<T>(directory: string | undefined | null, fn: () => Promise<T>): Promise<T> {
    const runWithContext = async (): Promise<T> => {
      if (directory === undefined || directory === null) {
        return fn();
      }

      const previousDirectory = this.currentDirectory;
      const scopedDirectory = this.normalizeCandidatePath(directory) ?? directory;
      this.currentDirectory = scopedDirectory;
      try {
        return await fn();
      } finally {
        if (this.currentDirectory === scopedDirectory) {
          this.currentDirectory = previousDirectory;
        }
      }
    };

    const queuedRun = this.directoryContextQueue.then(runWithContext, runWithContext);
    this.directoryContextQueue = queuedRun.then(
      () => undefined,
      () => undefined,
    );

    return queuedRun;
  }

  // Get the raw API client for direct access
  getApiClient(): OpenCodeClient {
    return this.client;
  }

  // Get system information including home directory
  async getSystemInfo(): Promise<{ homeDirectory: string; username?: string }> {
    const candidates = new Set<string>();
    const addCandidate = (value?: string | null) => {
      const normalized = this.normalizeCandidatePath(value);
      if (normalized) {
        candidates.add(normalized);
      }
    };

    try {
      const info = await this.client.location.get(locationOf(this.currentDirectory));
      if (info) {
        addCandidate(info.directory);
        addCandidate(info.project?.directory);
        addCandidate(info.project?.canonical);
      }
    } catch (error) {
      console.debug('Failed to load path info:', error);
    }

    if (!candidates.size) {
      try {
        // Official 2.x dropped project.current; location.get carries project id/paths.
        const location = await this.client.location.get(locationOf(this.currentDirectory));
        addCandidate(location?.project?.directory);
        addCandidate(location?.project?.canonical);
      } catch (error) {
        console.debug('Failed to load project info:', error);
      }
    }

    if (!candidates.size) {
      try {
        const sessions = await this.listSessions();
        sessions.forEach((session) => addCandidate(session.directory));
      } catch (error) {
        console.debug('Failed to inspect sessions for system info:', error);
      }
    }

    addCandidate(this.currentDirectory);

    if (typeof window !== 'undefined') {
      try {
        addCandidate(readInstanceScopedItem('lastDirectory'));
        addCandidate(readInstanceScopedItem('homeDirectory'));
      } catch {
        // Access to storage failed (e.g. privacy mode)
      }
    }

    if (!candidates.size && typeof process !== 'undefined' && typeof process.cwd === 'function') {
      addCandidate(process.cwd());
    }

    if (!candidates.size) {
      return { homeDirectory: '/', username: undefined };
    }

    const [primary] = Array.from(candidates);
    return this.deriveHomeDirectory(primary);
  }

  /**
   * Best-effort probe whether a directory is accessible to OpenCode.
   * This is intentionally NOT the same as local filesystem access in the UI runtime.
   */
  async probeDirectory(directory: string): Promise<boolean> {
    const normalized = this.normalizeCandidatePath(directory);
    if (!normalized) {
      return false;
    }
    try {
      const info = await this.client.location.get({ location: { directory: normalized } });
      const returned = typeof info?.directory === 'string' ? info.directory : null;
      return Boolean(returned && returned.trim().length > 0);
    } catch {
      return false;
    }
  }

  // Session Management
  async listSessions(): Promise<Session[]> {
    const response = await this.client.session.list(
      this.currentDirectory ? { directory: this.currentDirectory } : undefined
    );
    return Array.isArray(response.data) ? response.data.map(projectSession) : [];
  }

  /**
   * Official title search. `session.list` `search` is a SQL LIKE on
   * `session_v2.title` only — it does not search message bodies. Omit
    * directory/project so the match is instance-wide. An empty search returns
    * the latest sessions for the search page's default list. A missing payload is a
   * failure, not an empty result.
   */
  async searchSessionsByTitle(params: {
    search: string
    limit?: number
    signal?: AbortSignal
  }): Promise<Session[]> {
    const search = params.search.trim()
    const response = await this.client.session.list(
      {
        search: search || undefined,
        parentID: null,
        limit: params.limit ?? 30,
        order: "desc",
      },
      params.signal ? { signal: params.signal } : undefined,
    )
    if (!Array.isArray(response?.data)) {
      throw new Error("session.list search returned no data")
    }
    return response.data.map(projectSession)
  }

  async createSession(params?: { parentID?: string; title?: string; agent?: string; model?: OfficialModelRef; metadata?: Record<string, unknown> }, directory?: string | null): Promise<Session> {
    const requestDirectory = this.normalizeCandidatePath(directory) ?? this.currentDirectory;
    if (params?.parentID) {
      // Official 2.x SessionForkInput is { sessionID, before? } (no boundary).
      const forked = await this.client.session.fork({
        sessionID: params.parentID,
      });
      if (params.title || (params.metadata && Object.keys(params.metadata).length > 0)) {
        if (params.title) {
          await this.client.session.update({ sessionID: forked.id, title: params.title });
        }
        const projectedForked = projectSession(await this.client.session.get({ sessionID: forked.id }));
        if (params.metadata && Object.keys(params.metadata).length > 0) {
          try {
            return await this.updateSession(projectedForked.id, { metadata: params.metadata }, requestDirectory);
          } catch (error) {
            console.warn('[opencodeClient] Failed to persist initial forked session metadata:', error);
            return {
              ...projectedForked,
              metadata: {
                ...(projectedForked.metadata ?? {}),
                ...params.metadata,
              } as Session['metadata'],
            };
          }
        }
        return projectedForked;
      }
      return projectSession(forked);
    }
    const model = params?.model && toOfficialModelRef({ ...params.model, modelID: params.model.id });
    const created = await this.client.session.create({
      ...(model ? { model } : {}),
      ...(terminalForProvider(model?.providerID) === 'opencode' && params?.agent?.trim() ? { agent: params.agent.trim() } : {}),
      ...(requestDirectory ? { location: { directory: requestDirectory } } : {}),
      title: params?.title,
      ...(params?.metadata && Object.keys(params.metadata).length > 0
        ? { metadata: JSON.parse(JSON.stringify(params.metadata)) }
        : {}),
    });
    return projectSession(created);
  }

  async getSession(id: string, directory?: string | null): Promise<Session> {
    void directory;
    const info = await this.client.session.get({ sessionID: id });
    return projectSession(info);
  }

  async deleteSession(id: string, directory?: string | null): Promise<boolean> {
    void directory;
    await this.client.session.remove({ sessionID: id });
    return true;
  }

  async deleteSessionMessage(sessionId: string, messageId: string, directory?: string | null): Promise<boolean> {
    void sessionId;
    void messageId;
    void directory;
    throw v2CapabilityUnavailable('session.deleteMessage');
  }

  async updateSession(
    id: string,
    patch: { title?: string; metadata?: Record<string, unknown>; time?: { archived?: number | null } },
    directory?: string | null,
  ): Promise<Session> {
    const wantsTitle = patch.title !== undefined;
    const wantsMetadata = patch.metadata !== undefined;
    const wantsArchive = patch.time !== undefined
      && Object.prototype.hasOwnProperty.call(patch.time, 'archived');

    if (!wantsTitle && !wantsMetadata && !wantsArchive) {
      throw v2CapabilityUnavailable('session.update');
    }

    const requestDirectory = this.normalizeCandidatePath(directory) ?? this.currentDirectory;
    const generation = getRuntimeGeneration();
    const runtimeKey = getRuntimeKey();
    const assertSameRuntime = () => {
      if (getRuntimeGeneration() !== generation || getRuntimeKey() !== runtimeKey) {
        const error = new Error('session.update discarded: runtime switched');
        error.name = 'RuntimeGenerationMismatchError';
        throw error;
      }
    };

    const completed: string[] = [];
    let latest: Session | null = null;
    let returnedMetadata: Record<string, unknown> | null = null;

    const failPartial = (error: unknown): never => {
      if (completed.length === 0) throw error;
      const detail = formatSdkError(error);
      const partial = new Error(
        `session.update partial failure after ${completed.join(',')}: ${detail}`,
      ) as Error & { cause?: unknown; completed?: string[] };
      partial.name = 'SessionUpdatePartialFailureError';
      partial.cause = error;
      partial.completed = [...completed];
      throw partial;
    };

    try {
      // Title stays on official OpenCode session.update.
      if (wantsTitle) {
        await this.client.session.update({ sessionID: id, title: patch.title });
        assertSameRuntime();
        completed.push('title');
        latest = projectSession(await this.client.session.get({ sessionID: id }));
        assertSameRuntime();
      }

      // Metadata-only Host store (OpenCode accepts metadata only at create).
      if (wantsMetadata) {
        const body: Record<string, unknown> = { patch: patch.metadata };
        if (requestDirectory) body.directory = requestDirectory;
        const response = await this.runtimeFetch(
          `/api/yuri/sessions/${encodeURIComponent(id)}/metadata`,
          {
            method: 'PUT',
            headers: {
              Accept: 'application/json',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
          },
        );
        assertSameRuntime();
        if (!response.ok) {
          const error = new Error(`session.metadata update failed (${response.status})`) as Error & { status?: number };
          error.status = response.status;
          throw error;
        }
        const payload: unknown = await response.json().catch(() => null);
        assertSameRuntime();
        returnedMetadata = payload !== null
          && typeof payload === 'object'
          && !Array.isArray(payload)
          && 'metadata' in payload
          && (payload as { metadata?: unknown }).metadata !== null
          && typeof (payload as { metadata?: unknown }).metadata === 'object'
          && !Array.isArray((payload as { metadata: unknown }).metadata)
          ? (payload as { metadata: Record<string, unknown> }).metadata
          : null;
        completed.push('metadata');
      }

      // Host archive: positive archivedAt archives, 0 / null explicit unarchive.
      if (wantsArchive) {
        const rawArchived = patch.time?.archived;
        let archivedAt: number;
        if (rawArchived === null || rawArchived === undefined) {
          archivedAt = 0;
        } else if (typeof rawArchived === 'number' && Number.isFinite(rawArchived)) {
          archivedAt = rawArchived > 0 ? Math.trunc(rawArchived) : 0;
        } else {
          throw new Error('archivedAt must be a finite number or null');
        }
        const body: Record<string, unknown> = { archivedAt };
        if (requestDirectory) body.directory = requestDirectory;
        const response = await this.runtimeFetch(
          `/api/yuri/sessions/${encodeURIComponent(id)}/archive`,
          {
            method: 'PUT',
            headers: {
              Accept: 'application/json',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
          },
        );
        assertSameRuntime();
        if (!response.ok) {
          const error = new Error(`session.archive update failed (${response.status})`) as Error & { status?: number };
          error.status = response.status;
          throw error;
        }
        const payload: unknown = await response.json().catch(() => null);
        assertSameRuntime();
        const sessionPayload = payload !== null
          && typeof payload === 'object'
          && !Array.isArray(payload)
          && 'session' in payload
          ? (payload as { session?: unknown }).session
          : null;
        if (!sessionPayload || typeof sessionPayload !== 'object' || Array.isArray(sessionPayload)) {
          throw new Error('session.archive update failed: empty response');
        }
        latest = projectSession(sessionPayload as Parameters<typeof projectSession>[0]);
        completed.push('archive');
      }

      if (!latest) {
        latest = await this.getSession(id, directory);
        assertSameRuntime();
      }

      if (returnedMetadata && !wantsArchive) {
        return { ...latest, metadata: returnedMetadata as Session['metadata'] };
      }
      return latest;
    } catch (error) {
      return failPartial(error);
    }
  }

  async getSessionMessages(id: string, limit?: number): Promise<ProjectedSessionMessage[]> {
    const page = await fetchSessionProjectionPage({
      scope: this.hostEntry,
      sessionID: id,
      directory: this.currentDirectory ?? "",
      ...shake({ limit: typeof limit === "number" ? limit : undefined }),
    });
    return page.records as unknown as ProjectedSessionMessage[];
  }

  /**
   * Full turn/session file diffs including patch bodies.
   * Uses OpenCode v2 `GET /api/session/{sessionID}/diff` with `from` (optional `to`, `context`).
   * Throws on transport/SDK failure — never returns an empty list as a silent success.
   */
  async getSessionDiff(
    params: {
      sessionID: string;
      directory?: string | null;
      from?: string | null;
      to?: string | null;
      context?: number;
      /** Legacy alias for `from`. */
      messageID?: string | null;
    },
    options?: { signal?: AbortSignal },
  ): Promise<SnapshotFileDiff[]> {
    const requestDirectory = this.normalizeCandidatePath(params.directory) ?? this.currentDirectory;
    const rawFrom = params.from ?? params.messageID;
    const from = typeof rawFrom === 'string' && rawFrom.trim().length > 0
      ? rawFrom.trim()
      : undefined;
    const to = typeof params.to === 'string' && params.to.trim().length > 0
      ? params.to.trim()
      : undefined;
    const query = new URLSearchParams();
    if (requestDirectory) query.set('directory', requestDirectory);
    if (from) query.set('from', from);
    if (to) query.set('to', to);
    if (typeof params.context === 'number' && Number.isFinite(params.context) && params.context >= 0) {
      query.set('context', String(Math.trunc(params.context)));
    }
    const queryString = query.toString();
    const response = await this.runtimeFetch(
      `/api/session/${encodeURIComponent(params.sessionID)}/diff${queryString ? `?${queryString}` : ''}`,
      { method: 'GET', headers: { Accept: 'application/json' }, signal: options?.signal },
    );
    if (!response.ok) {
      const error = new Error(`session.diff failed (${response.status})`) as Error & { status?: number };
      error.status = response.status;
      throw error;
    }
    const payload: unknown = await response.json().catch(() => null);
    const data = Array.isArray(payload)
      ? (payload as SnapshotFileDiff[])
      : payload !== null && typeof payload === 'object' && Array.isArray((payload as { data?: unknown }).data)
        ? (payload as { data: SnapshotFileDiff[] }).data
        : null;
    if (!data) {
      throw new Error('session.diff failed: empty response');
    }
    return data;
  }

  async getSessionTodos(sessionId: string): Promise<Array<{ id: string; content: string; status: string; priority: string }>> {
    void sessionId;
    throw v2CapabilityUnavailable('session.todo');
  }

  /**
   * Check if MIME type needs normalization to text/plain.
   * Some text MIME types (like text/markdown) aren't supported by AI providers.
   */
  private shouldNormalizeToTextPlain(mime: string): boolean {
    if (!mime) return false;
    
    const lowerMime = mime.toLowerCase();
    
    // All text/* types except text/plain need normalization
    if (lowerMime.startsWith('text/') && lowerMime !== 'text/plain') {
      return true;
    }
    
    // Common application types that are actually text
    const textBasedTypes = [
      'application/json',
      'application/xml',
      'application/javascript',
      'application/typescript',
      'application/x-yaml',
      'application/yaml',
      'application/toml',
      'application/x-sh',
      'application/x-shellscript',
      'application/octet-stream',
      'image/svg+xml',
    ];
    
    return textBasedTypes.includes(lowerMime);
  }

  /**
   * Check if MIME type is HEIC/HEIF (iPhone photo format).
   */
  private isHeicMime(mime: string): boolean {
    if (!mime) return false;
    const lowerMime = mime.toLowerCase();
    return lowerMime === 'image/heic' || lowerMime === 'image/heif';
  }

  /**
   * Convert HEIC image to JPEG.
   * Returns the original file if conversion fails.
   */
  private async convertHeicToJpeg(file: { mime: string; filename?: string; url: string }): Promise<{ mime: string; filename?: string; url: string }> {
    try {
      const heicBlob = blobFromDataUrl(file.url, file.mime);
      if (!heicBlob) return file;

      // Native Capacitor transcode (iOS ImageIO / Android) first; null falls
      // back to the heic2any WASM path below so web/desktop keep working.
      const nativeJpegBlob = await convertHeicToJpegViaNative(heicBlob);
      const jpegBlob = nativeJpegBlob
        // Dynamic import to avoid loading heic2any unless needed
        ?? (await ((await import('heic2any')).default)({
          blob: heicBlob,
          toType: 'image/jpeg',
          quality: 0.9,
        }) as Blob);

      const jpegDataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = reject;
        reader.readAsDataURL(jpegBlob);
      });

      let newFilename = file.filename;
      if (newFilename) {
        newFilename = newFilename.replace(/\.heic$/i, '.jpg').replace(/\.heif$/i, '.jpg');
      }

      return {
        mime: 'image/jpeg',
        filename: newFilename,
        url: jpegDataUrl
      };
    } catch (error) {
      console.warn('Failed to convert HEIC to JPEG:', error);
      return file;
    }
  }

  /**
   * Normalize file part for sending to AI providers.
   * - Converts unsupported text MIME types to text/plain
   * - Converts HEIC/HEIF images to JPEG
   */
  private async normalizeFilePart(file: { mime: string; filename?: string; url: string }): Promise<{ mime: string; filename?: string; url: string }> {
    // Handle HEIC conversion
    if (this.isHeicMime(file.mime)) {
      return this.convertHeicToJpeg(file);
    }

    // Handle text MIME normalization
    if (!this.shouldNormalizeToTextPlain(file.mime)) {
      return file;
    }

    let normalizedUrl = file.url;
    
    // Update MIME type in data URL if present
    // Format: data:<mime>;base64,<content> or data:<mime>,<content>
    if (file.url.startsWith('data:')) {
      const commaIndex = file.url.indexOf(',');
      if (commaIndex !== -1) {
        const meta = file.url.substring(5, commaIndex); // after "data:"
        const content = file.url.substring(commaIndex); // includes comma
        
        // Replace the MIME type in meta, preserving ;base64 if present
        const newMeta = meta.replace(/^[^;,]+/, 'text/plain');
        normalizedUrl = `data:${newMeta}${content}`;
      }
    }

    return {
      mime: 'text/plain',
      filename: file.filename,
      url: normalizedUrl
    };
  }

  private async toNormalizedFilePartInput(
    file: FileInputLite,
    runtime?: { generation: number; runtimeKey: string },
  ): Promise<NormalizedPromptFile> {
    const generation = runtime?.generation ?? getRuntimeGeneration();
    const runtimeKey = runtime?.runtimeKey ?? getRuntimeKey();
    const normalized = isImagePromptFile(file) ? await this.normalizeFilePart(file) : file;
    this.assertCapturedRuntime(generation, runtimeKey, "prompt attachment normalize");
    let url = normalized.url;
    let size: number | undefined;
    // Inline data/blob URLs must leave the prompt JSON before promptAsync /
    // createWithPrompt. Upload the bytes first and keep only a host file://
    // reference so the shared relay tunnel is not head-of-line blocked.
    if (needsPromptAttachmentUpload(url)) {
      const body = url.startsWith('blob:')
        ? await fetch(url).then((response) => response.blob())
        : blobFromDataUrl(url, normalized.mime);
      if (!body) {
        throw new Error(`Failed to materialize attachment bytes for ${normalized.filename ?? 'file'}`);
      }
      this.assertCapturedRuntime(generation, runtimeKey, "prompt attachment upload");
      const uploaded = await uploadPromptAttachmentBytes({
        scope: this.hostEntry,
        body,
        mime: normalized.mime,
        filename: normalized.filename,
      });
      // Stale runtime must not keep the uploaded host path for a new target.
      this.assertCapturedRuntime(generation, runtimeKey, "prompt attachment upload");
      url = uploaded.url;
      size = uploaded.size;
    }
    if (isImagePromptFile(normalized) && size === undefined && url.toLowerCase().startsWith('file://')) {
      const path = pathFromPromptAttachmentFileUrl(url);
      const files = this.hostScope ? undefined : getRegisteredRuntimeAPIs()?.files;
      if (files?.statFile) {
        size = (await files.statFile(path)).size;
      } else {
        const response = await this.runtimeFetch('/api/fs/stat', { query: { path } });
        if (!response.ok) throw new Error('Failed to inspect prompt attachment');
        const stat = await response.json() as { size?: number };
        size = stat.size;
      }
      this.assertCapturedRuntime(generation, runtimeKey, 'prompt attachment stat');
    }
    return shake({
      id: file.id || undefined,
      type: 'file' as const,
      mime: normalized.mime,
      filename: normalized.filename,
      url,
      referenceOnly: isImagePromptFile(normalized) && (size === undefined || !Number.isSafeInteger(size) || size < 0 || size > MAX_INLINE_IMAGE_BYTES)
        ? true as const : undefined,
    });
  }

  /**
   * Build prompt parts using the instance's file normalizer.
   * Shared by sendMessage and combined createWithPrompt flows so file
   * normalization (MIME correction, HEIC conversion, inline blob handling)
   * stays consistent across both paths.
   */
  async buildMessageParts(
    params: Omit<Parameters<typeof _buildPromptParts>[0], never>,
    runtime?: { generation: number; runtimeKey: string },
  ): Promise<Array<TextPartInput | FilePartInput | AgentPartInputLite>> {
    const generation = runtime?.generation ?? getRuntimeGeneration();
    const runtimeKey = runtime?.runtimeKey ?? getRuntimeKey();
    return _buildPromptParts(params, (file) => this.toNormalizedFilePartInput(file, { generation, runtimeKey }));
  }

  async sendMessage(params: {
    id: string;
    providerID: string;
    modelID: string;
    text: string;
    prefaceText?: string;
    prefaceTextSynthetic?: boolean;
    agent?: string;
    variant?: string;
    /**
     * Switch session.model before prompt when it differs (official wire
     * `{ id, providerID, variant? }`). Omit when resolveSendSelection found no change.
     */
    switchModel?: OfficialModelRef | ModelRef;
    /** Switch session.agent before prompt when it differs; omit when unchanged. */
    switchAgent?: string;
    files?: Array<FileInputLite>;
    /** Additional text/file parts to include (for batch sending queued messages) */
    additionalParts?: Array<{
      text: string;
      synthetic?: boolean;
      files?: Array<FileInputLite>;
    }>;
    messageId?: string;
    agentMentions?: Array<{ name: string; source?: { value: string; start: number; end: number } }>;
    delivery?: 'steer' | 'queue';
    format?: {
      type: 'json_schema';
      schema: Record<string, unknown>;
      retryCount?: number;
    };
    directory?: string | null;
  }): Promise<string> {
    // Earliest entry: pin runtime + directory before any async upload / boundary /
    // selection / prompt so a mid-flight runtime switch cannot retarget the send.
    const runtimeGeneration = getRuntimeGeneration();
    const runtimeKey = getRuntimeKey();
    const assertSameRuntime = () => {
      this.assertCapturedRuntime(runtimeGeneration, runtimeKey, "session prompt discarded");
    };
    assertSameRuntime();

    // Use the optimistic/client-generated ID as the real user message ID so SSE
    // can reconcile the echoed server message in-place.
    const messageId = params.messageId ?? ascendingId("msg");
    const requestDirectory = this.normalizeCandidatePath(params.directory ?? null) ?? this.currentDirectory;
    const commit: PromptCommitScope = capturePromptCommitScope(requestDirectory ?? "", this.hostEntry);
    const delegated = isDelegationPrompt(params.text);
    const external = terminalForProvider(params.switchModel?.providerID ?? params.providerID) !== 'opencode';
    const providerID = delegated || external ? '' : params.providerID;

    // Build parts using the shared builder (uploads check the same capture).
    const parts = await this.buildMessageParts({
      text: delegated ? params.text.replace(/^\s*\/\u2003?delegate/u, '/delegate') : params.text,
      prefaceText: delegated ? undefined : params.prefaceText,
      prefaceTextSynthetic: params.prefaceTextSynthetic,
      files: params.files,
      additionalParts: delegated && params.prefaceText
        ? [{ text: params.prefaceText, synthetic: params.prefaceTextSynthetic !== false }, ...params.additionalParts ?? []]
        : params.additionalParts,
      agentMentions: params.agentMentions,
    }, { generation: runtimeGeneration, runtimeKey });
    assertSameRuntime();
    if (!isCurrentPromptCommitScope(commit)) {
      this.assertCapturedRuntime(runtimeGeneration, runtimeKey, "session prompt discarded");
    }

    if (params.format) {
      console.info('[git-generation][browser] send structured message', {
        sessionId: params.id,
        providerID: params.providerID,
        modelID: params.modelID,
        agent: params.agent,
        variant: params.variant,
        directory: requestDirectory,
        baseUrl: this.baseUrl,
        formatType: params.format.type,
      });
    }

    const providerScope = this.hostScope ? locationCachePartition(this.hostScope) : undefined;
    assertProviderCircuitClosed(providerID, providerScope);

    const text = parts
      .flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : []))
      .join("\n") || params.text;
    const files = parts.flatMap((part) => {
      if (part.type !== "file" || typeof part.url !== "string") return [];
      return [{ uri: part.url, ...(part.filename ? { name: part.filename } : {}) }];
    });
    const agents = parts.flatMap((part) => (
      part.type === "agent" && typeof part.name === "string" ? [{ name: part.name }] : []
    ));
    const skills = skillAttachmentsFromText(parts.flatMap((part) =>
      part.type === 'text' && !part.synthetic ? [part.text] : [],
    ).join('\n'));

    try {
      // Serial session boundary: switch model/agent when needed, then prompt.
      // OpenCode 2.x runs the turn from session.model — metadata.model alone
      // does not change the runner (MODEL-SWITCH-DIAGNOSIS).
      //
      // Ticket 01: native queue delivery must NOT apply composer selection —
      // runner re-reads session.model/agent at consumption time. Steer (and
      // default idle) still apply selection before prompt.
      return await this.runSessionBoundary(params.id, async () => {
        assertSameRuntime()
        const delivery = params.delivery === "queue" ? "queue" : "steer"
        const applySelection = delivery !== "queue"
        if (applySelection) {
          await this.applySendSelection(
            params.id,
            {
              model: delegated ? undefined : params.switchModel,
              agent: delegated || external ? undefined : params.switchAgent,
            },
            requestDirectory,
          )
          assertSameRuntime()
        }

        // Ticket 02: stable input id + captured prompt payload. Lost responses
        // reconcile by fixed id (inbox pending or already projected), then at
        // most one prompt-only retry — never re-run model/agent switch.
        const promptInput = {
          scope: this.hostEntry,
          sessionID: params.id,
          directory: commit.directory,
          messageID: messageId,
          text,
          delivery,
          commit,
          ...shake({
            files: files.length > 0 ? files : undefined,
            agents: agents.length > 0 ? agents : undefined,
            skills: skills.length > 0 ? skills : undefined,
          }),
          ...(params.agent || params.variant || params.format || params.providerID
            ? {
                metadata: {
                  ...(!delegated && !external ? shake({ agent: params.agent || undefined, variant: params.variant || undefined }) : {}),
                  // Observability / diagnostic only — runner uses session.model
                  // after steer switch; queue inherits session config at consume.
                  ...(delegated ? {} : { model: { providerID: params.providerID, modelID: params.modelID } }),
                  ...shake({ format: params.format || undefined }),
                },
              }
            : {}),
        } as const

        const admitOnce = async () => {
          assertSameRuntime()
          const inbox = await postSessionPrompt(promptInput)
          assertSameRuntime()
          return inbox.id
        }

        try {
          const admittedID = await admitOnce()
          recordProviderSuccess(providerID, providerScope)
          return admittedID
        } catch (error) {
          assertSameRuntime()
          if (isPromptAdmissionRejected(error)) {
            throw error
          }
          if ((error as { name?: string } | null)?.name === "RuntimeGenerationMismatchError") {
            throw error
          }
          // Ambiguous transport / 5xx: fixed-id reconcile first (2.0.12 inbox
          // admit is idempotent on matching session+id).
          const reconciled = await reconcilePromptAdmission({
            sessionID: params.id,
            directory: commit.directory,
            inputID: messageId,
            commit,
          })
          assertSameRuntime()
          if (reconciled.status === "pending" || reconciled.status === "promoted") {
            recordProviderSuccess(providerID, providerScope)
            return messageId
          }
          // unknown: do not mint a new draft identity — same id/payload retry only.
          // One bounded prompt-only retry with the same id + payload.
          try {
            const admittedID = await admitOnce()
            recordProviderSuccess(providerID, providerScope)
            return admittedID
          } catch (retryError) {
            assertSameRuntime()
            if (isPromptAdmissionRejected(retryError)) {
              throw retryError
            }
            if ((retryError as { name?: string } | null)?.name === "RuntimeGenerationMismatchError") {
              throw retryError
            }
            const again = await reconcilePromptAdmission({
              sessionID: params.id,
              directory: commit.directory,
              inputID: messageId,
              commit,
            })
            assertSameRuntime()
            if (again.status === "pending" || again.status === "promoted") {
              recordProviderSuccess(providerID, providerScope)
              return messageId
            }
            throw retryError
          }
        }
      })
    } catch (error) {
      recordProviderError(providerID, (error as Error & { status?: number }).status, providerScope);
      throw error;
    }
  }

  async sendCommand(params: {
    id: string;
    providerID: string;
    modelID: string;
    command: string;
    arguments?: string;
    agent?: string;
    variant?: string;
    files?: Array<FileInputLite>;
    messageId?: string;
    directory?: string | null;
    delivery?: 'steer' | 'queue';
  }): Promise<string> {
    if (params.command === 'delegate') {
      return this.sendMessage({ ...params, text: params.arguments ? `/delegate ${params.arguments}` : '/delegate' });
    }
    const generation = getRuntimeGeneration();
    const runtimeKey = getRuntimeKey();
    const client = params.directory ? this.getScopedSdkClient(params.directory) : this.client;
    const tempMessageId = params.messageId ?? ascendingId("msg");

    const parts = params.arguments?.trim() || params.files?.length
      ? await this.buildMessageParts({ text: params.arguments ?? '', files: params.files })
      : [];
    const files = parts.flatMap((part) => part.type === 'file'
      ? [{ uri: part.url, ...(part.filename ? { name: part.filename } : {}) }] : []);
    const text = parts.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n');

    // SessionCommandInput is { sessionID, name, text, files?, agents?, skills? }.
    // model/agent/command/arguments/id are not on the 2.0.12 surface; command() returns void.
    void params.providerID;
    void params.modelID;
    void params.agent;
    void params.variant;
    if (generation !== getRuntimeGeneration() || runtimeKey !== getRuntimeKey()) throw new Error('Runtime changed while preparing command');
    await client.session.command({
      sessionID: params.id,
      name: params.command,
      text,
      ...shake({ delivery: params.delivery || undefined, files: files.length > 0 ? files : undefined }),
    });
    return tempMessageId;
  }

  async abortSession(id: string): Promise<boolean> {
    await postSessionInterrupt({
      scope: this.hostEntry,
      sessionID: id,
      directory: this.currentDirectory,
      resume: true,
    });
    return true;
  }

  async shellSession(params: {
    sessionId: string;
    command: string;
    agent: string;
    model: { providerID: string; modelID: string };
    messageId?: string;
    directory?: string | null;
  }): Promise<{ info: Message; parts: Part[] }> {
    void params.directory;
    await this.client.session.shell({
      sessionID: params.sessionId,
      command: params.command,
      ...shake({ id: params.messageId || undefined }),
    });
    return {
      info: {
        id: params.messageId ?? "",
        sessionID: params.sessionId,
        role: "assistant",
        time: { created: Date.now() },
        clientRole: "shell",
        agent: params.agent,
        modelID: params.model.modelID,
        providerID: params.model.providerID,
      },
      parts: [],
    };
  }

  async revertSession(sessionId: string, messageId: string, partId?: string, directory?: string | null): Promise<Session> {
    const requestDirectory = this.normalizeCandidatePath(directory) ?? this.currentDirectory;
    void partId;
    const revert = await postSessionRevertStage({
      scope: this.hostEntry,
      sessionID: sessionId,
      directory: requestDirectory,
      messageID: messageId,
      files: true,
    });
    return {
      id: sessionId,
      time: { created: 0, updated: Date.now() },
      revert,
    } as Session;
  }

  async summarizeSession(sessionId: string, providerId: string, modelId: string, directory?: string | null): Promise<boolean> {
    const requestDirectory = this.normalizeCandidatePath(directory) ?? this.currentDirectory;
    void providerId;
    void modelId;
    await postSessionCompact({
      scope: this.hostEntry,
      sessionID: sessionId,
      directory: requestDirectory ?? "",
    });
    return true;
  }

  async unrevertSession(sessionId: string, directory?: string | null): Promise<Session> {
    const requestDirectory = this.normalizeCandidatePath(directory) ?? this.currentDirectory;
    await postSessionRevertClear({
      scope: this.hostEntry,
      sessionID: sessionId,
      directory: requestDirectory,
    });
    return {
      id: sessionId,
      time: { created: 0, updated: Date.now() },
    } as Session;
  }

  async forkSession(sessionId: string, messageId?: string, directory?: string | null): Promise<Session> {
    void directory;
    console.info('[session-fork] SDK request starting', {
      sessionId,
      messageId: messageId ?? null,
      hasDirectory: Boolean(this.normalizeCandidatePath(directory) ?? this.currentDirectory),
    });
    // Official 2.x SessionForkInput: { sessionID, before? } (before = messageID).
    const forkedSession = await this.client.session.fork({
      sessionID: sessionId,
      ...shake({ before: messageId || undefined }),
    });
    console.info('[session-fork] SDK request completed', {
      sessionId,
      messageId: messageId ?? null,
      forkedSessionId: forkedSession.id,
    });
    return projectSession(forkedSession);
  }

  async getSessionStatus(): Promise<
    Record<string, { type: "idle" | "busy" | "retry"; attempt?: number; message?: string; next?: number }>
  > {
    return (await this.getSessionStatusForDirectory(this.currentDirectory ?? null)) ?? {};
  }

  /**
   * Returns the upstream `/session/status` map, or `null` if the fetch failed.
   *
   * `null` vs `{}` matters for reconnect resync: the server omits idle sessions
   * from the response, so an empty `{}` means "everything is idle" and a candidate
   * missing from the response is authoritatively idle. A network/HTTP failure must
   * not be conflated with that — return `null` so the caller can preserve state.
   */
  async getSessionStatusForDirectory(
    directory: string | null | undefined,
    signal?: AbortSignal,
  ): Promise<Record<string, { type: "idle" | "busy" | "retry"; attempt?: number; message?: string; next?: number }> | null> {
    void directory;
    void signal;
    return null;
  }

  /**
   * Narrow wrapper around `v2.session.active` (OpenCode 1.18+).
   *
   * Three-state capability probe driven by the real HTTP response:
   * - `supported`: HTTP 200 with a validated membership map (sessionID → { type: "running" }).
   *   Absence from the map is authoritative inactive for this process.
   * - `unsupported`: HTTP 404 / 405 / 501 (older OpenCode without the endpoint).
   * - `unknown`: 401, 5xx, network failure, or malformed 200 body — caller must not
   *   treat this as empty success and should fall back to legacy `/session/status`.
   */
  async getSessionActive(signal?: AbortSignal): Promise<SessionActiveResult> {
    try {
      const rawMap = await this.client.session.active(signal ? { signal } : undefined);
      // HeyApi may nest the 200 payload as `{ data: map }` or return the map directly.
      const membershipSource =
        rawMap && typeof rawMap === "object" && "data" in rawMap && (rawMap as { data?: unknown }).data !== undefined
          ? (rawMap as { data: unknown }).data
          : rawMap;

      if (!membershipSource || typeof membershipSource !== "object" || Array.isArray(membershipSource)) {
        return { state: "unknown" };
      }

      const membership: SessionActiveMembership = {};
      for (const [sessionID, entry] of Object.entries(membershipSource as Record<string, unknown>)) {
        if (typeof sessionID !== "string" || sessionID.length === 0) {
          return { state: "unknown" };
        }
        if (!entry || typeof entry !== "object") {
          return { state: "unknown" };
        }
        const type = (entry as { type?: unknown }).type;
        if (type !== "running") {
          return { state: "unknown" };
        }
        membership[sessionID] = { type: "running" };
      }

      return { state: "supported", membership };
    } catch (error) {
      if (isUnsupportedStatus(clientErrorStatus(error))) {
        return { state: "unsupported" };
      }
      return { state: "unknown" };
    }
  }

  async getGlobalSessionStatus(): Promise<
    Record<string, { type: "idle" | "busy" | "retry"; attempt?: number; message?: string; next?: number }>
  > {
    return (await this.getSessionStatusForDirectory(null)) ?? {};
  }

  /**
   * Get session activity from web server's in-memory tracking.
   * This is more reliable than getGlobalSessionStatus on visibility restore
   * because the web server tracks activity even when UI is not listening to SSE.
   */
  async getWebServerSessionActivity(): Promise<
    Record<string, { type: string }> | null
  > {
    try {
      const response = await this.runtimeFetch('/api/session-activity', {
        method: 'GET',
        headers: {
          Accept: 'application/json',
        },
      });

      if (!response.ok) {
        return null;
      }

      const data = await response.json().catch(() => null);
      if (!data || typeof data !== 'object') {
        return null;
      }

      return data as Record<string, { type: string }>;
    } catch {
      return null;
    }
  }

  // Tools
  async listToolIds(options?: { directory?: string | null }): Promise<string[]> {
    void options;
    throw v2CapabilityUnavailable('tool.ids');
  }

  // Permissions
  async replyToPermission(
    requestId: string,
    reply: 'once' | 'always' | 'reject',
    options?: { message?: string; directory?: string | null; sessionID?: string }
  ): Promise<boolean> {
    const requestDirectory = this.normalizeCandidatePath(options?.directory ?? null) ?? this.currentDirectory;
    if (!options?.sessionID) {
      throw v2CapabilityUnavailable('permission.reply (sessionID required)');
    }
    await postSessionPermissionReply({
      scope: this.hostEntry,
      sessionID: options.sessionID,
      requestID: requestId,
      reply,
      ...shake({ message: options.message || undefined }),
      directory: requestDirectory,
    });
    return true;
  }

  /**
   * Programmatically evaluate and (when approval is required) create a
   * permission request for a session via the V2 endpoint introduced in
   * OpenCode SDK v1.17.12. Wraps `session.permission.create`.
   *
   * Returns `{ id, effect }` on success, or `null` on any failure
   * (network error, 4xx/5xx response, malformed payload, or pre-v1.17.12
   * server without the V2 endpoint). Callers driving authoritative state
   * must treat `null` as "unknown — do not act" rather than "permission
   * allowed."
   *
   * Thin wrapper for future programmatic permission creation. The V1
   * `permission.list` / `permission.reply` flow used by the auto-accept
   * path is unchanged.
   */
  async createPermission(
    sessionID: string,
    action: string,
    resources: string[],
    options?: {
      id?: string;
      save?: string[];
      metadata?: Record<string, unknown>;
      source?: PermissionV2Source;
      agent?: string;
    }
  ): Promise<{ id: string; effect: PermissionV2Effect } | null> {
    try {
      const payload = await this.client.permission.create({
        sessionID,
        action,
        resources,
        ...shake({
          id: options?.id || undefined,
          save: options?.save || undefined,
          metadata: options?.metadata ? (options.metadata as PermissionV2Request["metadata"]) : undefined,
          source: options?.source || undefined,
          agent: options?.agent || undefined,
        }),
      });
      // Discriminated union narrowing on `error` (see fetchPermission).
      if (!payload || typeof payload.id !== "string") return null;
      return { id: payload.id, effect: payload.effect };
    } catch {
      return null;
    }
  }

  /**
   * Fetch a pending permission request owned by a session via the V2
   * endpoint introduced in OpenCode SDK v1.17.12. Wraps
   * `session.permission.get`.
   *
   * Returns a tagged `FetchPermissionResult` so the caller can distinguish
   * a confirmed-resolved permission (HTTP 404) from a fetch failure
   * (network error, malformed response, or pre-v1.17.12 server without
   * the V2 endpoint). The auto-accept flow uses this distinction to drop
   * resolved permissions from the resync output, preventing stale
   * `permission.list` entries from sticking around in the UI.
   */
  async fetchPermission(
    sessionID: string,
    requestID: string,
  ): Promise<FetchPermissionResult> {
    try {
      // The V2 path is session-scoped and does not require a `directory`
      // parameter. The client-scoped directory (set via setDirectory) is
      // honored by the underlying SDK client when the call is routed.
      const payload = await this.client.permission.get({
        sessionID,
        requestID,
      });
      // The SDK returns a discriminated union on `error`/`data` (HeyApi
      // `RequestResult` with `ThrowOnError = false`). The error branch
      // collapses `data` to `undefined`; the data branch returns the
      // 200-response payload as `{ data: PermissionV2Request }`. Narrow
      // via `error` first, then unwrap the inner `data` field.
      if (payload !== undefined) {
        return { state: "ok", permission: payload };
      }
      // On the error branch the server has answered but the request was
      // not found. V2SessionPermissionGetErrors maps 404 to
      // `PermissionNotFoundError`, so the only server-confirmed
      // "no longer pending" signal we have is HTTP 404.
      return { state: "unknown" };
    } catch (error) {
      // Network failure, pre-v1.17.12 server, or runtimeFetch throwing.
      // Treat as "unknown" — caller must decide what to do (auto-accept
      // fails closed, but the permission stays in the resync output so
      // the user can still act on it).
      if (isPermissionNotFoundError(error) || clientErrorStatus(error) === 404) {
        return { state: "resolved" };
      }
      return { state: "unknown" };
    }
  }

  /**
   * Throws on fetch/SDK failure. Callers that drive authoritative state from
   * the result (e.g. reconnect resync) must let the throw propagate so they
   * can preserve existing state instead of conflating "fetch failed" with
   * "server returned no pending permissions".
   */
  async listPendingPermissions(options?: { directories?: Array<string | null | undefined> }): Promise<PermissionRequest[]> {
    const fetchForDirectory = async (directory?: string | null): Promise<PermissionRequest[]> => {
      const result = await this.client.permission.request.list(locationOf(directory));
      if (!result || !Array.isArray(result.data)) {
        throw new Error(`permission.list failed: ${formatSdkError(result)}`);
      }
      return result.data.flatMap((item) => {
        const mapped = toLocalPermission(item);
        return mapped ? [mapped] : [];
      });
    };

    // V2 lists are Location-scoped. An explicit scope must not also read the
    // default Location once for every directory participating in recovery.
    const directories = options?.directories === undefined
      ? [null]
      : await this.resolveBlockingRequestDirectories(options.directories);
    const results = await Promise.all(directories.map(fetchForDirectory));
    const merged: PermissionRequest[] = [];
    const seenIds = new Set<string>();

    for (const list of results) {
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const id = (item as { id?: unknown }).id;
        if (typeof id !== 'string' || id.length === 0) continue;
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        merged.push(item);
      }
    }

    return merged;
  }

  // Questions UI contract — backed by official 2.0.12 forms (client.question is gone).
  async replyToQuestion(requestId: string, answers: string[] | string[][], directory?: string | null, sessionID?: string): Promise<boolean> {
    const normalizedAnswers: string[][] = (() => {
      if (!Array.isArray(answers) || answers.length === 0) {
        return [];
      }
      if (Array.isArray(answers[0])) {
        return answers as string[][];
      }
      return [answers as string[]];
    })();

    void directory;
    if (!sessionID) {
      throw v2CapabilityUnavailable('session.form.reply (sessionID required)');
    }
    const client = this.client;
    const form = await client.session.form.get({ sessionID, formID: requestId });
    await client.session.form.reply({
      sessionID,
      formID: requestId,
      answer: answersToFormAnswer(normalizedAnswers, form.fields),
    });
    return true;
  }

  async rejectQuestion(requestId: string, sessionID?: string): Promise<boolean> {
    if (!sessionID) {
      throw v2CapabilityUnavailable('session.form.cancel (sessionID required)');
    }
    await this.client.session.form.cancel({
      sessionID,
      formID: requestId,
    });
    return true;
  }

  /**
   * Throws on fetch/SDK failure. See {@link listPendingPermissions} for
   * rationale — resync paths preserve state on throw via outer try/catch
   * instead of conflating failure with an empty server response.
   *
   * Official 2.0.12: the question tool is a form with `metadata.kind === "question"`.
   * Only those rows map onto QuestionRequest. Other forms stay on FormCard.
   */
  async listPendingQuestions(options?: { directories?: Array<string | null | undefined> }): Promise<QuestionRequest[]> {
    const fetchForDirectory = async (directory?: string | null): Promise<QuestionRequest[]> => {
      const result = await this.client.form.list(locationOf(directory));
      if (!result || !Array.isArray(result.data)) {
        throw new Error(`form.list failed: ${formatSdkError(result)}`);
      }
      return result.data.flatMap((form) => {
        if (!isQuestionFormMetadata(form.metadata)) return [];
        return [mapV2QuestionRequest({
          id: form.id,
          sessionID: form.sessionID,
          title: form.title,
          fields: form.fields,
          ...(form.metadata ? { metadata: form.metadata as Record<string, unknown> } : {}),
        })];
      });
    };

    const directories = options?.directories === undefined
      ? [null]
      : await this.resolveBlockingRequestDirectories(options.directories);
    const results = await Promise.all(directories.map(fetchForDirectory));
    const merged: QuestionRequest[] = [];
    const seenIds = new Set<string>();

    for (const list of results) {
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const id = (item as { id?: unknown }).id;
        if (typeof id !== 'string' || id.length === 0) continue;
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        merged.push(item);
      }
    }

    return merged;
  }

  // Configuration
  clearConfigCache(): void {
    this.configCacheGeneration += 1;
    this.configInFlight.clear();
    this.configCache.clear();
  }

  private clearHealthCache(): void {
    this.healthCacheGeneration += 1;
    this.healthInFlight.clear();
    this.healthCache.clear();
  }

  async getConfig(directory?: string | null): Promise<Config> {
    const effectiveDirectory = this.normalizeCandidatePath(directory) ?? directory ?? this.currentDirectory ?? undefined;
    const key = effectiveDirectory ?? '';
    const cached = this.configCache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      markStartupTrace('opencodeClient.getConfig:cacheHit', { directory: effectiveDirectory ?? null });
      return cached.config;
    }

    const existing = this.configInFlight.get(key);
    if (existing) {
      markStartupTrace('opencodeClient.getConfig:deduped', { directory: effectiveDirectory ?? null });
      return existing;
    }

    const generation = this.configCacheGeneration;
    const request = (async () => {
      markStartupTrace('opencodeClient.getConfig:start', { directory: effectiveDirectory ?? null });
      const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const entries = await this.client.config.get(locationOf(effectiveDirectory));
      if (!Array.isArray(entries)) throw new Error('Failed to get config');
      const config = mergeConfigDocuments(entries);
      const ended = typeof performance !== 'undefined' ? performance.now() : Date.now();
      markStartupTrace('opencodeClient.getConfig:end', {
        directory: effectiveDirectory ?? null,
        durationMs: Math.round(ended - started),
      });
      if (generation === this.configCacheGeneration) {
        this.configCache.set(key, { config, expiresAt: Date.now() + CONFIG_CACHE_TTL_MS });
      }
      return config;
    })();

    this.configInFlight.set(key, request);
    try {
      return await request;
    } finally {
      if (this.configInFlight.get(key) === request) {
        this.configInFlight.delete(key);
      }
    }
  }

  async updateConfig(config: Record<string, unknown>): Promise<Config> {
    // IMPORTANT: Do NOT pass directory parameter for config updates
    // The config should be global, not directory-specific
    void config;
    throw v2CapabilityUnavailable('config.update');
  }

  /**
   * Update config with a partial modification function.
   * This handles the GET-modify-PATCH pattern required by the upstream API.
   *
   * NOTE: This method is deprecated for agent configuration.
   * Use backend endpoints at /api/config/agents/* instead, which write directly to files.
   *
   * @param modifier Function that receives current config and returns modified config
   * @returns Updated config from server
   */
  async updateConfigPartial(modifier: (config: Config) => Config): Promise<Config> {
    const currentConfig = await this.getConfig();
    const updatedConfig = modifier(currentConfig);
    const result = await this.updateConfig(updatedConfig);
    return result;
  }

  async openTerminalPicker(input: import('@/queries/terminalModels').PickerInput) {
    const generation = getRuntimeGeneration();
    const runtimeKey = getRuntimeKey();
    const { openTerminalPicker } = await import('@/queries/terminalModels');
    this.assertCapturedRuntime(generation, runtimeKey, 'terminal catalog');
    return openTerminalPicker(this, input);
  }

  async getProviders(): Promise<{
    providers: Provider[];
    default: { [key: string]: string };
  }> {
    return this.getProvidersForConfig(this.currentDirectory);
  }

  async getProvidersForConfig(directory?: string | null): Promise<{
    providers: Provider[];
    default: { [key: string]: string };
  }> {
    const effectiveDirectory = directory === undefined
      ? this.currentDirectory ?? undefined
      : this.normalizeCandidatePath(directory) ?? undefined;
    const key = effectiveDirectory ?? '';

    const existing = this.configProvidersInFlight.get(key);
    if (existing) {
      return existing;
    }

    const request = (async () => {
      const response = await this.client.provider.list(locationOf(effectiveDirectory));
      if (!response || !Array.isArray(response.data)) {
        throw new Error(`config.providers failed: ${formatSdkError(response)}`);
      }
      const defaults: { [key: string]: string } = {};
      try {
        const modelDefault = await this.client.model.default(locationOf(effectiveDirectory));
        if (modelDefault?.data && !isBlockedProviderId(modelDefault.data.providerID)) {
          defaults[modelDefault.data.providerID] = modelDefault.data.modelID;
        }
      } catch {
        // default model is optional; keep providers observable
      }
      return {
        providers: response.data.filter((provider) => !isBlockedProviderId(provider?.id)),
        default: defaults,
      };
    })();

    this.configProvidersInFlight.set(key, request);
    try {
      return await request;
    } finally {
      this.configProvidersInFlight.delete(key);
    }
  }

  // App Management - using config endpoint since /app doesn't exist in this version
  async getApp(): Promise<App> {
    // Return basic app info from config
    const config = await this.getConfig();
    return {
      version: "0.0.3", // from the OpenAPI spec
      config
    };
  }

  async initApp(): Promise<boolean> {
    try {
      // Just check if we can connect since there's no init endpoint
      return await this.checkHealth();
    } catch {
      return false;
    }
  }

  // Agent Management
  /**
   * Throws on fetch/SDK failure so caller-side retry loops (see
   * useAgentsStore) can observe failure and retry; silently returning an
   * empty list would defeat retries and clear the cached agent list.
   */
  async listAgents(directory?: string | null, signal?: AbortSignal): Promise<Agent[]> {
    // Pass the directory explicitly so we don't depend on (and serialize behind)
    // withDirectory's shared context queue. Concurrent callers for the same
    // directory (e.g. config store + agents store at startup) share one request.
    const effectiveDirectory = directory === undefined
      ? this.currentDirectory ?? undefined
      : this.normalizeCandidatePath(directory) ?? undefined;
    const key = effectiveDirectory ?? '';

    if (!signal) {
      const existing = this.listAgentsInFlight.get(key);
      if (existing) return existing;
    }

    const request: Promise<Agent[]> = (async (): Promise<Agent[]> => {
      const timeout = createTimeoutSignal(LIST_AGENTS_TIMEOUT_MS);
      const merged = mergeAbortSignals(signal ? [signal, timeout.signal] : [timeout.signal]);
      try {
        const params = locationOf(effectiveDirectory);
        const response = await this.client.agent.list(params, { signal: merged.signal });
        if (!response || !Array.isArray(response.data)) {
          throw new Error(`app.agents failed: ${formatSdkError(response)}`);
        }
        // SDK gap / endpoint drift: current OpenCode exposes the authoritative
        // agent list at /agent, while app.agents can be empty on some runtimes.
        // Project wire id→domain name so prompts send the server key, not the
        // display label (e.g. id `build` / name `Build`).
        return response.data.map((row) => projectAgent(row));
      } finally {
        timeout.cleanup();
        merged.cleanup();
      }
    })();

    if (signal) return request;
    this.listAgentsInFlight.set(key, request);
    try {
      return await request;
    } finally {
      this.listAgentsInFlight.delete(key);
    }
  }

  // SSE infrastructure removed — EventPipeline in sync/event-pipeline.ts handles
  // all SSE event ingestion via the SDK's global.event() async iterator.

  // File Operations
  async readFile(path: string): Promise<string> {
    try {
      const bytes = await this.client.file.read({
        path,
        ...locationOf(this.currentDirectory),
      });
      return new TextDecoder().decode(bytes);
    } catch {
      // Return placeholder for development
      return `// Content of ${path}\n// This would be loaded from the server`;
    }
  }

  async listFiles(directory?: string): Promise<Record<string, unknown>[]> {
    try {
      const targetDir = directory || this.currentDirectory || '/';
      const response = await this.client.file.list({
        path: targetDir,
        ...locationOf(this.currentDirectory),
      });
      const data = response.data;
      return Array.isArray(data) ? data as Record<string, unknown>[] : [];
    } catch {
      // Return mock data for development
      return [];
    }
  }

  private async composerCommands() {
    const response = await this.client.command.list(locationOf(this.currentDirectory));
    const commands = response.data;
    if (!Array.isArray(commands)) {
      throw new Error(`command.list failed: ${formatSdkError(response)}`);
    }
    if (commands.some(command => command.name === 'delegate')) return commands;
    return [...commands, { name: 'delegate', description: '/delegate codex … · /delegate claude-code,antigravity …' }];
  }

  // Command Management — CommandInfo is only { name, description? } on 2.0.12.
  async listCommands(): Promise<Array<{ name: string; description?: string; agent?: string; model?: string; source?: string }>> {
    const commands = await this.composerCommands();
    // Return only lightweight info for autocomplete; agent/model stay optional undefined.
    return commands.map((cmd) => ({
      name: cmd.name,
      description: cmd.description,
      agent: undefined,
      model: undefined,
      source: undefined,
      // Intentionally excluding template to keep memory usage low
    }));
  }

  async listCommandsWithDetails(): Promise<Array<{ name: string; description?: string; agent?: string; model?: string; source?: string; template?: string }>> {
    const commands = await this.composerCommands();
    // UI contract keeps optional agent/model/template; 2.0.12 CommandInfo has neither.
    return commands.map((cmd) => ({
      name: cmd.name,
      description: cmd.description,
      agent: undefined,
      model: undefined,
      source: undefined,
      template: '',
    }));
  }

  async listSkillsWithDetails(): Promise<Array<{ name: string; description?: string; location: string; content?: string }>> {
    try {
      const response = await this.client.skill.list(locationOf(this.currentDirectory));
      const data = response.data;
      if (!Array.isArray(data)) {
        return [];
      }

      const skills: Array<{ name: string; description?: string; location: string; content?: string }> = [];
      for (const item of data) {
          const name = typeof item.id === 'string' ? item.id : '';
          // SkillInfo uses `path`, not `location`.
          const location = typeof item.path === 'string' ? item.path : '';
          if (!name || !location) {
            continue;
          }
          const skill: { name: string; description?: string; location: string; content?: string } = { name, location };
          if (typeof item.description === 'string') skill.description = item.description;
          if (typeof item.content === 'string') skill.content = item.content;
          skills.push(skill);
      }
      return skills;
    } catch {
      return [];
    }
  }

  async getCommandDetails(name: string): Promise<{ name: string; template: string; description?: string; agent?: string; model?: string } | null> {
    try {
      const response = await this.client.command.list(locationOf(this.currentDirectory));

      if (response.data) {
        const command = response.data.find((cmd) => cmd.name === name);
        if (command) {
          return {
            name: command.name,
            template: '',
            description: command.description,
            agent: undefined,
            model: undefined,
          };
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  // Lightweight readiness check. Full diagnostics still live at /health.
  async checkHealth(): Promise<boolean> {
    const runtimeKey = getRuntimeKey();
    const cached = this.healthCache.get(runtimeKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.healthy;
    }

    const existing = this.healthInFlight.get(runtimeKey);
    if (existing) {
      return existing;
    }

    const generation = this.healthCacheGeneration;
    const request = (async () => {
      let healthy = false;
      try {
        const healthUrl = '/api/opencode/health';
        markStartupTrace('opencodeClient.checkHealth:url', { baseUrl: this.baseUrl, healthUrl });
        const timeout = createTimeoutSignal(OPENCODE_HEALTH_TIMEOUT_MS);
        const response = await this.runtimeFetch(healthUrl, { signal: timeout.signal }).finally(timeout.cleanup);
        markStartupTrace('opencodeClient.checkHealth:response', { status: response.status });
        if (response.ok) {
          const healthData = await response.json();
          markStartupTrace('opencodeClient.checkHealth:result', { healthy: healthData?.healthy });
          healthy = healthData?.healthy === true;
        }
      } catch {
        healthy = false;
      }

      const isCurrentRuntime = generation === this.healthCacheGeneration && runtimeKey === getRuntimeKey();
      if (!isCurrentRuntime) return false;

      this.healthCache.set(runtimeKey, {
        healthy,
        expiresAt: Date.now() + (healthy ? OPENCODE_HEALTH_CACHE_TTL_MS : OPENCODE_HEALTH_FAILURE_CACHE_TTL_MS),
      });
      return healthy;
    })();

    this.healthInFlight.set(runtimeKey, request);
    try {
      return await request;
    } finally {
      if (this.healthInFlight.get(runtimeKey) === request) {
        this.healthInFlight.delete(runtimeKey);
      }
    }
  }

  // File System Operations
  async createDirectory(
    dirPath: string,
    options?: { allowOutsideWorkspace?: boolean }
  ): Promise<{ success: boolean; path: string }> {
    const desktopFiles = this.hostScope ? null : getDesktopFilesApi();
    if (desktopFiles?.createDirectory) {
      try {
        return await desktopFiles.createDirectory(dirPath);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(message || 'Failed to create directory');
      }
    }

    const payload = {
      path: dirPath,
      ...(options?.allowOutsideWorkspace ? { allowOutsideWorkspace: true } : {}),
    };

    const response = await this.runtimeFetch('/api/fs/mkdir', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: 'Failed to create directory' }));
      throw new Error(error.error || 'Failed to create directory');
    }

    const result = await response.json();
    return result;
  }

  async cloneRepository(input: { remoteUrl: string; destinationPath: string; gitIdentityId?: string | null }): Promise<{ success: boolean; path: string; output?: string }> {
    const response = await this.runtimeFetch('/api/fs/clone', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(input),
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: 'Failed to clone repository' }));
      throw new Error(error.error || 'Failed to clone repository');
    }

    return await response.json();
  }

  async listLocalDirectory(directoryPath: string | null | undefined, options?: { respectGitignore?: boolean }): Promise<FilesystemEntry[]> {
    const normalizedDirectoryPath = typeof directoryPath === 'string' ? normalizeFsPath(directoryPath.trim()) : '';
    const cacheKey = `${normalizedDirectoryPath}|${options?.respectGitignore ? '1' : '0'}`;
    const now = Date.now();
    const cached = this.listDirectoryCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.entries;
    }

    const inFlight = this.listDirectoryInFlight.get(cacheKey);
    if (inFlight) {
      return inFlight;
    }

    const task = (async () => {
    const desktopFiles = this.hostScope ? null : getDesktopFilesApi();
    if (desktopFiles) {
      try {
        const result = await desktopFiles.listDirectory(directoryPath || '', options);
        if (!result || !Array.isArray(result.entries)) {
          return [];
        }
        const entries = result.entries.map<FilesystemEntry>((entry) => ({
          name: entry.name,
          path: normalizeFsPath(entry.path),
          isDirectory: !!entry.isDirectory,
          isFile: !entry.isDirectory,
          isSymbolicLink: false,
        }));
        this.listDirectoryCache.set(cacheKey, {
          entries,
          expiresAt: Date.now() + FS_LIST_CACHE_TTL_MS,
        });
        return entries;
      } catch (error) {
        console.error('Failed to list directory contents:', error);
        throw error;
      }
    }

    try {
      const params = new URLSearchParams();
      if (directoryPath && directoryPath.trim().length > 0) {
        params.set('path', directoryPath);
      }
      if (options?.respectGitignore) {
        params.set('respectGitignore', 'true');
      }
      const query = params.toString();
      const response = await this.runtimeFetch(`/api/fs/list${query ? `?${query}` : ''}`);
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        const message = typeof error.error === 'string' ? error.error : 'Failed to list directory';
        throw new Error(message);
      }

      const result = await response.json();
      if (!result || !Array.isArray(result.entries)) {
        return [];
      }

      const entries = result.entries as FilesystemEntry[];
      this.listDirectoryCache.set(cacheKey, {
        entries,
        expiresAt: Date.now() + FS_LIST_CACHE_TTL_MS,
      });
      return entries;
    } catch (error) {
      console.error('Failed to list directory contents:', error);
      throw error;
    }
    })();

    const trackedTask = task.finally(() => {
      if (this.listDirectoryInFlight.get(cacheKey) === trackedTask) {
        this.listDirectoryInFlight.delete(cacheKey);
      }
    });
    this.listDirectoryInFlight.set(cacheKey, trackedTask);
    return trackedTask;
  }

  async searchFiles(
    query: string,
    options?: {
      directory?: string | null;
      limit?: number;
      includeHidden?: boolean;
      respectGitignore?: boolean;
      dirs?: boolean;
      type?: 'file' | 'directory';
      signal?: AbortSignal;
    }
  ): Promise<ProjectFileSearchHit[]> {
    const directory = typeof options?.directory === 'string' && options.directory.trim().length > 0
      ? options.directory.trim()
      : this.currentDirectory;
    const normalizedDirectory = directory ? normalizeFsPath(directory) : null;

    options?.signal?.throwIfAborted();
    try {
      const response = await this.client.file.find({
        query,
        ...locationOf(directory),
        limit: typeof options?.limit === 'number' && Number.isFinite(options.limit) ? options.limit : undefined,
        type: options?.type,
      }, { signal: options?.signal });
      options?.signal?.throwIfAborted();

      const items = Array.isArray(response?.data) ? response.data : [];
      return items.map<ProjectFileSearchHit>((item) => {
        const normalizedRelativePath = normalizeFsPath(item.path);
        const name = normalizedRelativePath.split('/').filter(Boolean).pop() || normalizedRelativePath;
        const normalizedPath = normalizedDirectory
          ? normalizeFsPath(`${normalizedDirectory}/${normalizedRelativePath}`)
          : normalizeFsPath(normalizedRelativePath);

        return {
          name,
          path: normalizedPath,
          relativePath: normalizedRelativePath,
          extension: name.includes('.') ? name.split('.').pop()?.toLowerCase() : undefined,
          isDirectory: item.type === 'directory',
        };
      });
    } catch (error) {
      if (!options?.signal?.aborted) console.error('Failed to search files:', error);
      throw error;
    }
  }

  async getFilesystemHome(): Promise<string | null> {
    // The injected desktop home describes the LOCAL machine. It is only a
    // valid answer while the active runtime is the local one — after an
    // in-place switch to a remote host the home must come from that host's
    // /api/fs/home, not from the local Electron global.
    const runtimeKey = getRuntimeKey();
    if (!runtimeKey || runtimeKey === 'local') {
      const desktopHome = this.hostScope ? null : await getDesktopHomeDirectory();
      if (desktopHome) {
        return desktopHome;
      }
    }

    try {
      const response = await this.runtimeFetch('/api/fs/home', {
        method: 'GET',
        headers: {
          Accept: 'application/json'
        }
      });

      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        const message =
          typeof error.error === 'string' && error.error.length > 0
            ? error.error
            : 'Failed to resolve home directory';
        throw new Error(message);
      }

      const payload = await response.json();
      if (payload && typeof payload.home === 'string' && payload.home.length > 0) {
        return payload.home;
      }
      return null;
    } catch (error) {
      console.warn('Failed to resolve filesystem home directory:', error);
      return null;
    }
  }

  async setOpenCodeWorkingDirectory(directoryPath: string | null | undefined): Promise<DirectorySwitchResult | null> {
    if (!directoryPath || typeof directoryPath !== 'string' || !directoryPath.trim()) {
      console.warn('[OpencodeClient] setOpenCodeWorkingDirectory: invalid path', directoryPath);
      return null;
    }

    const url = '/api/opencode/directory';
    console.log('[OpencodeClient] POST', url, 'with path:', directoryPath);

    try {
      const response = await this.runtimeFetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ path: directoryPath })
      });

      const payload = await response.json().catch(() => null);

      if (!response.ok) {
        const error = payload ?? {};
        const message =
          typeof error.error === 'string' && error.error.length > 0
            ? error.error
            : 'Failed to update OpenCode working directory';
        throw new Error(message);
      }

      if (payload && typeof payload === 'object') {
        return payload as DirectorySwitchResult;
      }

      return {
        success: true,
        restarted: false,
        path: directoryPath
      };
    } catch (error) {
      console.warn('Failed to update OpenCode working directory:', error);
      throw error;
    }
  }
}

// Exported singleton instance
export const opencodeClient = new OpencodeService();

export type LocationOpencodeService = OpencodeService;
const locationServices = new Map<string, OpencodeService>();

/** One service/cache/serial-send boundary per Hub + host + Location, never global switching. */
export const getLocationOpencodeClient = (location: HostLocation, fence?: { generation: number; isCurrent(): boolean }, scope?: HostRuntimeEntry): LocationOpencodeService => {
  if (!location.hostId) return opencodeClient;
  const key = JSON.stringify([getRuntimeKey(), getRuntimeGeneration(), locationKey(location), location.instanceId ?? null, fence?.generation ?? null, Boolean(scope)]);
  const existing = locationServices.get(key);
  if (existing) {
    locationServices.delete(key);
    locationServices.set(key, existing);
    return existing;
  }
  const service = new OpencodeService(DEFAULT_BASE_URL, location, fence?.isCurrent, scope);
  locationServices.set(key, service);
  // Eviction drops only this lookup. Captured active services remain valid for their consumers.
  if (locationServices.size > 32) locationServices.delete(locationServices.keys().next().value!);
  return service;
};

// Exported types
