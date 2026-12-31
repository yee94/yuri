import { parseDeepLink, type DeepLinkIntent } from '../ui/src/apps/deepLinks';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { arePathsEquivalent, normalizePath } from '../ui/src/lib/pathNormalization';
import { list, record, text, unwrap, type ChatTarget, type Row, type Session } from './model';
import { notificationSessionLookup } from './notification-session-live';
import { normalizeSettingsPage, SETTINGS_ENTRIES, type SettingsPageID } from './settings-entries';

export type NavigationLink = Exclude<DeepLinkIntent, { type: 'connect' }>;

export function parseNativeDeepLink(url: string) {
  if (url.length > 16384) return null;
  return parseDeepLink(url);
}

export function nativePairingLink(url: string): string | undefined {
  if (parseNativeDeepLink(url)?.type !== 'connect') return undefined;
  return url.replace(/^[^:]+:\/\/connect\/?\?/i, 'yuri://connect?');
}

export function deepLinkSettingsPage(section?: string): SettingsPageID | undefined {
  if (!section) return undefined;
  if (section === 'global-config' || section === 'mcp') return 'opencode';
  if (section === 'appearance' || section === 'chat') return 'general';
  if (section === 'sessions') return 'summary-ai';
  const page = section === 'skills' ? 'skills.installed' : section;
  const matched = SETTINGS_ENTRIES.find(entry => entry.page === page)?.page;
  return matched ? normalizeSettingsPage(matched) : undefined;
}

type LinkScope = {
  current: () => boolean;
  request: (path: string) => Promise<unknown>;
};

export async function findDeepLinkSession(
  link: Extract<NavigationLink, { type: 'session' }>, scope: LinkScope, sessions: readonly Session[],
) {
  if (!scope.current()) return undefined;
  const cached = sessions.find(session => session.id === link.sessionId && (!link.directory || session.directory === link.directory));
  return cached ?? (await notificationSessionLookup(scope.request)(link.sessionId, link.directory ?? null, scope.current))[0];
}

export async function resolveDeepLinkTarget(
  link: Extract<NavigationLink, { type: 'session' | 'assistant' }>,
  scope: LinkScope,
  sessions: readonly Session[],
  assistants: readonly Row[],
  open: { session: (session: Session) => void; assistant: (assistant: Row) => void },
) {
  if (!scope.current()) return;
  if (link.type === 'session') {
    const session = await findDeepLinkSession(link, scope, sessions);
    if (session && scope.current()) open.session(session);
  } else {
    const assistant = assistants.find(row => row.id === link.assistantId)
      ?? list(record(unwrap(await scope.request('/api/yuri/assistants/snapshot'))).assistants).find(row => row.id === link.assistantId);
    if (assistant && scope.current()) open.assistant(assistant);
  }
}

export type ChatSessionLinkIntent = {
  sessionId: string;
  directory?: string;
};

export type ChatSessionLinkFailureReason =
  | 'invalid'
  | 'not-found'
  | 'directory-mismatch'
  | 'ambiguous'
  | 'unavailable';

export type ChatSessionLinkResolution =
  | { status: 'resolved'; session: Session }
  | { status: 'stale' }
  | { status: 'failed'; reason: ChatSessionLinkFailureReason };

export type ChatSessionLinkLane = {
  current: () => boolean;
  request: (path: string) => Promise<unknown>;
};

const isValidChatSessionId = (value: string): boolean =>
  value.length > 0
  && value.length <= 256
  && value !== '.'
  && value !== '..'
  && value !== 'active'
  && !/[\s/\\\u0000-\u001f\u007f]/.test(value)
  && !value.includes('..');

const isSessionNotFoundError = (error: unknown): boolean => {
  const obj = record(error);
  if (obj.status === 404) return true;
  const code = text(obj.code);
  if (code === 'session_not_found') return true;
  const msg = error instanceof Error ? error.message : text(obj.message);
  return /\b404\b/.test(msg) || /session_not_found/i.test(msg);
};

export function chatSessionLinkFailureMessage(
  reason: ChatSessionLinkFailureReason,
  sessionId: string,
): { key: I18nKey; params?: Record<string, string> } {
  const trimmedId = sessionId.trim();
  switch (reason) {
    case 'not-found':
      return { key: 'sessions.toast.linkNotFound', params: { sessionId: trimmedId || sessionId } };
    case 'directory-mismatch':
      return { key: 'sessions.toast.linkDirectoryMismatch', params: { sessionId: trimmedId || sessionId } };
    case 'ambiguous':
      return { key: 'sessions.toast.linkAmbiguous', params: { sessionId: trimmedId || sessionId } };
    case 'unavailable':
      return { key: 'native.feedback.connection' };
    case 'invalid':
      return trimmedId
        ? { key: 'sessions.toast.openFailed', params: { sessionId: trimmedId } }
        : { key: 'sessions.toast.openFailedMissingSessionId' };
  }
}

export function buildChatSessionLinkTarget(currentTarget: ChatTarget, session: Session): ChatTarget {
  const base = {
    kind: 'session' as const,
    id: session.id,
    title: session.title || session.id,
    directory: session.directory,
  };
  if (currentTarget.kind !== 'session' || !currentTarget.remote) return base;
  const remoteProject = currentTarget.remoteProject;
  const sameRemoteProject = !!remoteProject && [
    remoteProject.directory,
    remoteProject.project.path,
    ...(remoteProject.project.paths ?? []),
  ].some(candidate => arePathsEquivalent(candidate, session.directory));
  return {
    ...base,
    remote: currentTarget.remote,
    ...(sameRemoteProject && remoteProject
      ? { remoteProject: { ...remoteProject, directory: session.directory } }
      : {}),
  };
}

/**
 * Resolve a `yuri://session/...` Markdown link within the current Host scope.
 * Never guesses another machine and never creates projects or sessions.
 */
export async function resolveChatSessionLink(
  link: ChatSessionLinkIntent,
  scope: LinkScope,
  sessions: readonly Session[],
): Promise<ChatSessionLinkResolution> {
  if (!scope.current()) return { status: 'stale' };
  const sessionId = link.sessionId.trim();
  if (!isValidChatSessionId(sessionId)) return { status: 'failed', reason: 'invalid' };
  const hasRequestedDir = link.directory !== undefined;
  const requestedDir = hasRequestedDir ? normalizePath(link.directory) : null;
  if (hasRequestedDir && requestedDir === null) return { status: 'failed', reason: 'invalid' };

  const idMatches = sessions.filter(session => session.id === sessionId);
  if (!hasRequestedDir) {
    const validCached = idMatches.filter(session => normalizePath(session.directory) !== null);
    if (validCached.length > 0) {
      const distinctDirs = new Set(validCached.map(session => normalizePath(session.directory)!));
      if (distinctDirs.size > 1) return { status: 'failed', reason: 'ambiguous' };
      return { status: 'resolved', session: validCached[0]! };
    }
  } else if (requestedDir !== null) {
    const exactCached = idMatches.find(session => arePathsEquivalent(session.directory, requestedDir));
    if (exactCached) return { status: 'resolved', session: exactCached };
  }

  const readSession = async (
    path: string,
  ): Promise<ChatSessionLinkResolution | { status: 'http-not-found' }> => {
    let payload: unknown;
    try {
      payload = await scope.request(path);
    } catch (error) {
      if (!scope.current()) return { status: 'stale' };
      if (isSessionNotFoundError(error)) return { status: 'http-not-found' };
      return { status: 'failed', reason: 'unavailable' };
    }
    if (!scope.current()) return { status: 'stale' };
    const raw = record(unwrap(payload));
    const actualId = text(raw.id);
    const actualDir = text(raw.directory) || text(record(raw.location).directory);
    if (actualId !== sessionId || normalizePath(actualDir) === null) {
      return { status: 'failed', reason: 'not-found' };
    }
    if (requestedDir !== null && !arePathsEquivalent(actualDir, requestedDir)) {
      return { status: 'failed', reason: 'directory-mismatch' };
    }
    const actualTitle = text(raw.title) || actualId;
    const parentID = text(raw.parentID) || undefined;
    return {
      status: 'resolved',
      session: {
        id: actualId,
        directory: actualDir,
        title: actualTitle,
        updated: 0,
        ...(parentID ? { parentID } : {}),
      },
    };
  };

  const encodedId = encodeURIComponent(sessionId);
  const primaryPath = requestedDir !== null
    ? `/api/session/${encodedId}?directory=${encodeURIComponent(requestedDir)}`
    : `/api/session/${encodedId}`;
  const first = await readSession(primaryPath);
  if (first.status !== 'http-not-found') return first;
  if (requestedDir === null) return { status: 'failed', reason: 'not-found' };
  const fallback = await readSession(`/api/session/${encodedId}`);
  if (fallback.status === 'http-not-found') return { status: 'failed', reason: 'not-found' };
  return fallback;
}

/** Shared opener for `yuri://session/...` Markdown links across desktop, mobile, and BTW chats. */
export function createChatSessionLinkOpener(options: {
  currentTarget: () => ChatTarget;
  pageCurrent: () => boolean;
  lane: () => ChatSessionLinkLane | null | undefined;
  sessions: () => readonly Session[];
  openSession: (target: ChatTarget) => void;
  notifyError: (key: I18nKey, params?: Record<string, string>) => void;
}) {
  let seq = 0;
  return async (link: ChatSessionLinkIntent): Promise<boolean> => {
    if (!options.pageCurrent()) return false;
    const ticket = ++seq;
    const stillActive = () => ticket === seq && options.pageCurrent();
    const activeLane = options.lane();
    if (!activeLane?.current()) {
      const failure = chatSessionLinkFailureMessage('unavailable', link.sessionId);
      options.notifyError(failure.key, failure.params);
      return false;
    }
    const target = options.currentTarget();
    const scopedSessions = target.kind === 'session' && target.remote ? [] : options.sessions();
    const result = await resolveChatSessionLink(
      link,
      { current: () => stillActive() && activeLane.current(), request: activeLane.request },
      scopedSessions,
    );
    if (!stillActive()) return false;
    if (result.status === 'stale') {
      if (!activeLane.current()) {
        const failure = chatSessionLinkFailureMessage('unavailable', link.sessionId);
        options.notifyError(failure.key, failure.params);
      }
      return false;
    }
    if (result.status === 'failed') {
      const failure = chatSessionLinkFailureMessage(result.reason, link.sessionId);
      options.notifyError(failure.key, failure.params);
      return false;
    }
    if (!activeLane.current()) {
      const failure = chatSessionLinkFailureMessage('unavailable', link.sessionId);
      options.notifyError(failure.key, failure.params);
      return false;
    }
    options.openSession(buildChatSessionLinkTarget(target, result.session));
    return true;
  };
}
