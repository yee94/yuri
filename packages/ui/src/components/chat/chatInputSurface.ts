import React from 'react';
import type { DraftKey, DraftRecord } from '@/sync/input-draft-types';
import type { CommandInfo } from './CommandAutocomplete';
import type { AttachedFile } from '@/stores/types/sessionTypes';
import type { InlineCommentDraft } from '@/stores/useInlineCommentDraftStore';
import type { SyntheticContextPart } from '@/sync/input-store';
import type { OptimisticSendTicket } from '@/sync/session-actions';
import type { Agent } from '@/lib/opencode/v2-types';

export type ChatInputDeliveryTarget = { kind: 'primary' } | { kind: 'assistant'; assistantID: string };

export type ChatInputModelFavorites = {
  models: ReadonlyArray<{ providerID: string; modelID: string; variant?: string }>;
  toggle: (providerID: string, modelID: string, variant?: string) => void;
  reorder: (activeProviderID: string, activeModelID: string, overProviderID: string, overModelID: string) => void;
};

export type ChatInputSelection = {
  requestCatalog?: (open: boolean) => void;
  value: { providerID?: string; modelID?: string; agent?: string; variant?: string };
  /** Surface-owned favorites; absent surfaces use the local favorites in the UI store. */
  favorites?: ChatInputModelFavorites;
  catalog?: {
    providers: Array<{ id: string; name?: string; models: Array<Record<string, unknown> & { id: string; name?: string }> }>;
    agents: Agent[];
    /** Variants for the selection value's provider/model pair. */
    variants?: readonly string[];
    /** False while the surface is resolving the selected model's variants. */
    variantsReady?: boolean;
    ready: boolean;
    /** Resource readiness overrides the combined gate when catalogs load independently. */
    modelsReady?: boolean;
    agentsReady?: boolean;
    loading?: boolean;
    error?: boolean;
  };
  change?: (selection: { providerID?: string; modelID?: string; agent?: string; variant?: string }) => Promise<void> | void;
  flush: () => Promise<void>;
};

export const resolveChatInputCatalogReadiness = (
  catalog: ChatInputSelection['catalog'],
  fallback: { modelsReady: boolean; agentsReady: boolean },
): { modelsReady: boolean; agentsReady: boolean } => {
  if (!catalog) return fallback;
  const ready = catalog.ready && !catalog.loading;
  return {
    modelsReady: !catalog.error && (catalog.modelsReady ?? ready),
    agentsReady: !catalog.error && (catalog.agentsReady ?? ready),
  };
};

/** Provider catalogs expose variants as a Record. v2 ModelInfo uses `{ id }[]`; older callers may pass string[]. */
export const resolveModelVariantKeys = (model: { variants?: unknown } | undefined | null): string[] => {
  const variants = model?.variants;
  if (!variants) {
    return [];
  }
  if (Array.isArray(variants)) {
    const keys: string[] = [];
    const seen = new Set<string>();
    for (const variant of variants) {
      const id = typeof variant === 'string'
        ? variant
        : variant && typeof variant === 'object' && !Array.isArray(variant) && typeof (variant as { id?: unknown }).id === 'string'
          ? (variant as { id: string }).id
          : '';
      if (!id || seen.has(id)) continue;
      seen.add(id);
      keys.push(id);
    }
    return keys;
  }
  if (typeof variants === 'object') {
    return Object.keys(variants);
  }
  return [];
};

export const resolveChatInputSelectionVariantOptions = (
  selection: Pick<ChatInputSelection['value'], 'providerID' | 'modelID'>,
  catalog: ChatInputSelection['catalog'] | undefined,
  providerID: string,
  modelID: string,
): string[] => {
  if (
    selection.providerID !== providerID
    || selection.modelID !== modelID
    || catalog?.variantsReady === false
  ) {
    return [];
  }
  if (catalog?.variants) {
    return [...catalog.variants];
  }
  // Surfaces may omit an explicit variants array and only ship providers.
  const provider = catalog?.providers?.find((entry) => entry.id === providerID);
  const model = provider?.models?.find((entry) => entry.id === modelID) as { variants?: unknown } | undefined;
  return resolveModelVariantKeys(model);
};

/**
 * Queue scope/delivery target supplied to the queue chips. Surfaces own this
 * scope end-to-end so the chips never read primary session/directory stores to
 * construct a bound scope. Draft CAS revision is passed separately as draftTarget.
 */
export type ChatInputQueueChips = {
  scope: ChatInputQueueScope | null;
};

/**
 * Explicit command availability context for CommandAutocomplete. Surfaces
 * supply sessionID plus message/new-draft availability so the autocomplete
 * never reads the primary session store or messages to decide which commands
 * are eligible.
 */
export type ChatInputCommandContext = {
  sessionID: string | null;
  hasMessages: boolean;
  hasNewDraft: boolean;
};

export type ChatInputDeliveryRequest = {
  references?: readonly import('@/composer/extensions').ComposerReferenceSemantic[];
  operation: 'send' | 'create' | 'compact' | 'abort';
  surfaceID: string;
  transportIdentity: string;
  runtimeGeneration: number;
  sessionID: string | null;
  directory: string;
  draftKey: DraftKey;
  /** Transfer failed-send body recovery when a new session takes ownership of the draft. */
  onDraftMoved?: (destination: DraftKey) => void;
  deliveryTarget: ChatInputDeliveryTarget;
  providerID?: string;
  modelID?: string;
  agent?: string;
  variant?: string;
  text?: string;
  attachments?: readonly AttachedFile[];
  agentMention?: string;
  parts?: readonly { text: string; attachments?: readonly AttachedFile[]; synthetic?: boolean }[];
  systemContext?: readonly { text: string; synthetic?: boolean }[];
  inputMode?: 'normal' | 'shell';
  options?: {
    delivery?: string;
    commitStagedMessageEdit?: boolean;
    /** First-submit pin; preferred over live surface session when present. */
    sessionId?: string;
    directoryHint?: string | null;
    draftSubmission?: import('@/sync/session-ui-store').DraftSubmissionClaim;
    onDraftSessionSent?: (sessionId: string, directory: string | null) => void;
    messageID?: string;
    /** Pre-begun optimistic send ticket — primary backend reuses messageID. */
    ticket?: OptimisticSendTicket;
    /** Pre-hide handle for staged message-edit commit. */
  };
  queueScope?: ChatInputQueueScope;
};

export type ChatInputBackend = {
  send: (request: ChatInputDeliveryRequest & { operation: 'send' }) => Promise<unknown>;
  sendQueued: (request: ChatInputDeliveryRequest & { operation: 'send' } & { queueItemID: string; manual?: boolean }) => Promise<unknown>;
  create: (request: ChatInputDeliveryRequest & { operation: 'create' }) => Promise<unknown>;
  compact: (request: ChatInputDeliveryRequest & { operation: 'compact' }) => Promise<unknown>;
  abort: (request: ChatInputDeliveryRequest & { operation: 'abort' }) => Promise<unknown>;
};

/**
 * Composer-owned values supplied by an embedded surface.  A secondary surface
 * owns these resources and never needs the primary input-store bucket.
 */
export type ChatInputSurfaceResources = {
  /** Explicit durable composer owner; remote surfaces never use the Hub singleton. */
  inputStore?: typeof import('@/sync/input-store').useInputStore;
  /** Explicit busy state for a secondary surface's send and input controls. */
  busy?: boolean;
  attachments: readonly AttachedFile[];
  addAttachment: (file: File) => Promise<void>;
  /**
   * Removes one attachment by ID. True when the live draft no longer holds it
   * (memory-first remove that already cleared memory counts as consumed).
   */
  removeAttachment: (id: string) => Promise<boolean>;
  /**
   * Clears root attachments for send/queue consumption.
   * The DraftKey adapter clears memory first so sent chips disappear immediately.
   */
  clearAttachments: () => Promise<boolean>;
  /**
   * Restores failed-send root attachments via restoreDraftRootAttachments CAS
   * (failed first + live metadata extras, including missing-view rows).
   * True only when restore CAS is committed+current.
   */
  restoreAttachments: (attachments: readonly AttachedFile[]) => Promise<boolean>;
  pendingInput: { text: string; mode: 'replace' | 'append' | 'append-inline' } | null;
  consumePendingInput: () => { text: string; mode: 'replace' | 'append' | 'append-inline' } | null;
  pendingPreset: string | null;
  consumePendingPreset: () => string | null;
  consumeSyntheticParts: () => SyntheticContextPart[] | null;
  restoreSyntheticParts: (parts: readonly SyntheticContextPart[]) => void;
  inlineDrafts: readonly InlineCommentDraft[];
  removeInlineDraft: (id: string) => void;
  restoreInlineDrafts: (drafts: readonly InlineCommentDraft[]) => void;
  history: readonly string[];
  captureRuntime: () => { transportIdentity: string; generation: number };
  getDraft: (key: DraftKey) => DraftRecord | undefined;
  /** Abort-prompt state belongs to the composer surface that owns the operation. */
  abortPrompt: { sessionID: string | null; clear: () => void };
};

export type ChatInputQueueScope = {
  deliveryTarget: ChatInputDeliveryTarget;
  sessionID: string;
  directory: string;
  transportIdentity: string;
  runtimeGeneration: number;
};

type ChatInputSurfaceBase = {
  /** Presentation role is independent of local vs explicitly scoped resource ownership. */
  composerPresentation?: 'primary' | 'panel';
  /** A co-mounted panel does not participate in the main composer's global controls. */
  isolatedControls?: boolean;
  includeSubagents?: boolean;
  openTimeline?: () => void;
  nativeInbox?: React.ReactNode;
  permissionPolicy?: { enabled: boolean; saving: boolean; change: (enabled: boolean) => Promise<void> };
  surfaceID: string;
  active: boolean;
  selection: ChatInputSelection;
  queue?: ChatInputQueueChips;
  commands?: ChatInputCommandContext;
  backend: ChatInputBackend;
  /** Retain the clicked first send through preparation and navigation. */
  retainDraftSend?: () => { send: ChatInputBackend['send']; release: () => void };
  /** Present a direct send during surface-owned preparation. Returns per-message cleanup. */
  presentSend?: (message: Pick<ChatInputDeliveryRequest, 'sessionID' | 'text' | 'attachments' | 'providerID' | 'modelID' | 'agent'> & { messageID: string }) => () => void;
  commandPolicy?: (command: Pick<CommandInfo, 'name' | 'source' | 'isBuiltIn' | 'isSkill'>) => boolean;
  activity?: { phase: 'idle' | 'busy' | 'retry' | 'unknown'; canAbort?: boolean };
  /** Required for secondary surfaces so every mutable composer resource is scoped. */
  resources?: ChatInputSurfaceResources;
  shortcuts?: {
    cycle: (direction: 1 | -1) => void | Promise<void>;
    new: () => void | Promise<void>;
    abort: () => void | Promise<void>;
    submit: () => void | Promise<void>;
  };
  deliveryTarget: ChatInputDeliveryTarget;
  /** Optional stable queue identity when delivery is not owned by the live Session. */
  queueSessionID?: string;
};

export type ChatInputPrimarySurface = ChatInputSurfaceBase & {
  kind: 'primary';
  sessionID: string | null;
  directory: string | null;
  draftKey: DraftKey | null;
  transportIdentity: string;
  runtimeGeneration: number;
};

export type ChatInputSecondarySurface = ChatInputSurfaceBase & {
  kind: 'secondary';
  sessionID: string;
  directory: string;
  draftKey: DraftKey;
  transportIdentity: string;
  runtimeGeneration: number;
};

export type ChatInputSurface = ChatInputPrimarySurface | ChatInputSecondarySurface;

export const allowChatInputCommand = (): boolean => true;

export const isChatInputCommandAllowed = (
  surface: Pick<ChatInputSurface, 'commandPolicy'>,
  command: Pick<CommandInfo, 'name' | 'source' | 'isBuiltIn' | 'isSkill'>,
): boolean => (surface.commandPolicy ?? allowChatInputCommand)(command);

export const ChatInputSurfaceContext = React.createContext<ChatInputSurface | null>(null);

export const useChatInputSurfaceContext = (): ChatInputSurface | null => React.useContext(ChatInputSurfaceContext);

/** Maps the established primary stores/actions into the shared surface contract. */
export const usePrimaryChatInputSurface = (surface: ChatInputPrimarySurface): ChatInputPrimarySurface => surface;

export const resolveChatInputSurface = (
  primary: ChatInputPrimarySurface,
  surface?: ChatInputSurface | null,
): ChatInputSurface => surface ?? primary;

/** Secondary surfaces have no primary-store recovery path. */
export const assertChatInputSurfaceReady = (surface: ChatInputSurface): void => {
  if (surface.kind === 'primary') return;
  if (!surface.sessionID || !surface.directory || !surface.draftKey || !surface.transportIdentity || !Number.isSafeInteger(surface.runtimeGeneration) || !surface.resources || typeof surface.resources.busy !== 'boolean' || !surface.activity || !surface.commands || !surface.shortcuts) {
    throw new Error('chat-input-secondary-surface-incomplete');
  }
};

export const resolveChatInputDraftBusy = (
  surface: ChatInputSurface,
  primaryDraftBusy: boolean,
): boolean => surface.kind === 'secondary' ? surface.resources?.busy ?? false : primaryDraftBusy;

export const chatInputQueueScope = (surface: Pick<ChatInputSurface, 'deliveryTarget' | 'sessionID' | 'directory' | 'transportIdentity' | 'runtimeGeneration' | 'queueSessionID'>): ChatInputQueueScope | null => {
  if (!surface.sessionID || !surface.directory) return null;
  return {
    deliveryTarget: surface.deliveryTarget,
    sessionID: surface.queueSessionID ?? surface.sessionID,
    directory: surface.directory,
    transportIdentity: surface.transportIdentity,
    runtimeGeneration: surface.runtimeGeneration,
  };
};

/** Resolves the command availability context from a surface, defaulting to primary semantics. */
export const resolveChatInputCommandContext = (surface: ChatInputSurface, primaryHasMessages: boolean, primaryHasNewDraft: boolean): ChatInputCommandContext => {
  if (surface.kind === 'secondary') {
    if (!surface.commands) throw new Error('chat-input-secondary-commands-incomplete');
    return surface.commands;
  }
  if (surface.commands) return surface.commands;
  return {
    sessionID: surface.sessionID,
    hasMessages: primaryHasMessages,
    hasNewDraft: primaryHasNewDraft,
  };
};
