import { parseDeepLink, type DeepLinkIntent } from '../ui/src/apps/deepLinks';
import type { TandemLogin } from '../ui/src/lib/tandemLogin';
import { list, record, unwrap, type Row, type Session } from './model';
import { notificationSessionLookup } from './notification-session-live';
import { normalizeSettingsPage, SETTINGS_ENTRIES, type SettingsPageID } from './settings-entries';

export type NavigationLink = Exclude<DeepLinkIntent, { type: 'login' }>;
export type SessionLink = Extract<NavigationLink, { type: 'session' }>;

export function markdownSessionLink(href: string) {
  if (!/^yuri:\/\/session\//i.test(href)) return null;
  const link = parseNativeDeepLink(href);
  return link?.type === 'session' ? link : null;
}

export function parseNativeDeepLink(url: string) {
  if (url.length > 16384) return null;
  const intent = parseDeepLink(url);
  if ((intent?.type === 'view' && intent.target === 'instances') || (intent?.type === 'settings' && intent.section === 'instances')) return null;
  return intent;
}

export function nativeLoginLink(url: string): TandemLogin | null {
  const intent = parseNativeDeepLink(url);
  return intent?.type === 'login' ? intent.login : null;
}

export function deepLinkSettingsPage(section?: string): SettingsPageID | undefined {
  if (!section) return undefined;
  if (section === 'global-config' || section === 'opencode' || section === 'mcp') return 'global-config';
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
  link: SessionLink, scope: LinkScope, sessions: readonly Session[] = [],
) {
  if (!scope.current()) return undefined;
  const cached = sessions.find(session => session.id === link.sessionId && (!link.directory || session.directory === link.directory));
  return cached ?? (await notificationSessionLookup(scope.request)(link.sessionId, link.directory ?? null, scope.current))[0];
}

export async function openScopedSessionLink(link: SessionLink, scope: LinkScope, open: (session: Session) => void, unavailable: () => void) {
  const session = await findDeepLinkSession(link, scope).catch(() => undefined);
  if (!scope.current()) return;
  if (session) open(session);
  else unavailable();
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
