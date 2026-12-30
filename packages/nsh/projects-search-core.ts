import { scoreByFuzzyQuery } from '../ui/src/lib/search/fuzzySearch';
import { isVisibleGlobalSession } from '../ui/src/lib/session-retention-policy';
import { readSessionWorktreeMetadata } from '../ui/src/lib/worktrees/sessionWorktreeMetadata';
import { nameOf, record, text, unwrap, type Project } from './model';

export type ProjectSearchCommand = { id: string; title: string; keywords?: string; group: 'commands' | 'settings'; onSelect: () => void };
export type SearchSession = {
  id: string;
  title: string;
  directory: string;
  updated: number;
  projectID?: string;
  branch?: string;
  worktreeProjectId?: string;
  worktreeProjectDirectory?: string;
};
export type SearchMessage = { sessionID: string; messageID: string; title: string; directory: string; snippet: string; role: 'user' | 'assistant'; createdAt: number };
export type SearchFile = { path: string; directory: string };
export type SearchGroup = 'sessions' | 'commands' | 'settings' | 'projects' | 'files';
export type SearchConversation = { session: SearchSession; hit?: SearchMessage };

export function searchSessionsFrom(payload: unknown): SearchSession[] {
  const { data } = record(payload);
  if (!Array.isArray(data)) throw new Error('Invalid session search response');
  return data.flatMap(raw => {
    const row = record(raw), id = text(row.id), directory = text(record(row.location).directory) || text(row.directory);
    const metadata = record(row.metadata);
    if (!isVisibleGlobalSession({ title: text(row.title), parentID: text(row.parentID), metadata, fork: row.fork })) return [];
    if (!id || !directory) throw new Error('Invalid session search identity');
    const projectID = text(row.projectID).trim() || undefined;
    const worktree = readSessionWorktreeMetadata({ metadata });
    return [{
      id,
      directory,
      title: text(row.title),
      updated: Number(record(row.time).updated) || Number(record(row.time).created) || 0,
      ...(projectID ? { projectID } : {}),
      ...(worktree?.branch ? { branch: worktree.branch } : {}),
      ...(worktree?.projectId ? { worktreeProjectId: worktree.projectId } : {}),
      ...(worktree?.projectDirectory ? { worktreeProjectDirectory: worktree.projectDirectory } : {}),
    }];
  });
}
export type SearchSessionPage = Readonly<{
  sessions: SearchSession[];
  rawCount: number;
  nextCursor: string | null;
  hasMore: boolean;
}>;

export function searchSessionsPageFrom(payload: unknown, limit = 30): SearchSessionPage {
  const rec = record(payload);
  const { data } = rec;
  if (!Array.isArray(data)) throw new Error('Invalid session search response');
  const sessions = searchSessionsFrom(payload);
  const rawNext = text(record(rec.cursor).next).trim();
  const nextCursor = rawNext || null;
  // OpenCode emits an anchor cursor whenever data.length > 0, even on the final partial page.
  // Only treat the page as truncated when the raw upstream page hit the requested limit.
  const hasMore = data.length >= limit && nextCursor !== null;
  return { sessions, rawCount: data.length, nextCursor: hasMore ? nextCursor : null, hasMore };
}

export function mergeUniqueSearchSessions(
  primary: readonly SearchSession[],
  secondary: readonly SearchSession[],
): SearchSession[] {
  if (!secondary.length) return [...primary];
  const seen = new Set(primary.map(item => item.id));
  const merged = [...primary];
  for (const item of secondary) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      merged.push(item);
    }
  }
  return merged;
}

export function mergeUniqueSearchMessages(
  primary: readonly SearchMessage[],
  secondary: readonly SearchMessage[],
): SearchMessage[] {
  if (!secondary.length) return [...primary];
  const seen = new Set(primary.map(item => `${item.sessionID}\0${item.messageID}`));
  const merged = [...primary];
  for (const item of secondary) {
    const key = `${item.sessionID}\0${item.messageID}`;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(item);
    }
  }
  return merged;
}

export function searchMessagesFrom(payload: unknown): SearchMessage[] {
  const { hits } = record(payload);
  if (!Array.isArray(hits)) throw new Error('Invalid content search response');
  return hits.map(raw => {
    const r = record(raw), sessionID = text(r.sessionID), messageID = text(r.messageID), directory = text(r.directory);
    if (!sessionID || !messageID || !directory || (r.role !== 'user' && r.role !== 'assistant') || typeof r.snippet !== 'string' || typeof r.createdAt !== 'number' || !Number.isFinite(r.createdAt)) throw new Error('Invalid content search identity');
    return { sessionID, messageID, directory, title: text(r.title), snippet: r.snippet, role: r.role, createdAt: r.createdAt };
  });
}
export function searchFilesFrom(payload: unknown, directory: string): SearchFile[] {
  const row = record(payload);
  const value = Array.isArray(row.data) ? row.data : Array.isArray(row.files) ? row.files : unwrap(payload);
  if (!Array.isArray(value)) throw new Error('Invalid file search response');
  return [
    ...new Set(
      value.map(r => {
        if (typeof r === 'string') {
          if (!r) throw new Error('Invalid file search hit');
          return r;
        }
        const entry = record(r);
        const p = text(entry.relativePath) || text(entry.path);
        if (!p) throw new Error('Invalid file search hit');
        return p;
      }),
    ),
  ].map(path => ({ path, directory }));
}
export function mergeSearchConversations(sessions: SearchSession[], messages: SearchMessage[]): SearchConversation[] {
  const hits = new Map<string, SearchMessage>(), rows: SearchConversation[] = [], seen = new Set<string>();
  for (const h of messages) { const p = hits.get(h.sessionID); if (!p || h.createdAt > p.createdAt || (h.createdAt === p.createdAt && h.messageID > p.messageID)) hits.set(h.sessionID, h); }
  for (const s of sessions) if (!seen.has(s.id)) { seen.add(s.id); rows.push({ session: s, hit: hits.get(s.id) }); hits.delete(s.id); }
  for (const hit of hits.values()) rows.push({ session: { id: hit.sessionID, title: hit.title, directory: hit.directory, updated: hit.createdAt }, hit });
  return rows;
}
export function projectSearchGroups(input: { query: string; commands: ProjectSearchCommand[]; projects: Project[]; sessions: SearchSession[]; messages: SearchMessage[]; files: SearchFile[] }) {
  const query = input.query.trim(), hasQuery = !!query, byGroup = (g: 'commands' | 'settings') => scoreByFuzzyQuery(input.commands.filter(r => r.group === g), query, r => `${r.title} ${r.keywords ?? ''}`, { limit: 7, noFuzzy: true });
  const commands = byGroup('commands'), settings = hasQuery ? byGroup('settings') : [];
  const projects = hasQuery ? scoreByFuzzyQuery(input.projects, query, r => `${r.name} ${r.path}`, { limit: 7, threshold: 0.4 }) : [];
  const files = hasQuery ? scoreByFuzzyQuery(input.files, query, r => `${nameOf(r.path)} ${r.path}`, { limit: 10, threshold: 0.4 }) : [];
  const scores = { commands, settings, projects, files };
  const order: SearchGroup[] = hasQuery ? ['sessions', ...(['commands', 'settings', 'files', 'projects'] as const).slice().sort((a, b) => (scores[a][0]?.score ?? Infinity) - (scores[b][0]?.score ?? Infinity))] : ['sessions', 'commands'];
  return { order, commands: commands.map(r => r.item), settings: settings.map(r => r.item), projects: projects.map(r => r.item), files: files.map(r => r.item), sessions: mergeSearchConversations(input.sessions, input.messages) };
}
export const previewSearchGroup = <T>(rows: T[], query: string, expanded: boolean): { visible: T[]; remaining: number } => {
  const visible = query.trim() && !expanded ? rows.slice(0, 5) : rows;
  return { visible, remaining: rows.length - visible.length };
};
