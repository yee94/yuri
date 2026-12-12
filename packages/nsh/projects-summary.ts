import { createSessionOwnershipIndex, type SessionOwnershipIndex } from '../ui/src/components/session/sidebar/sessionOwnership';
import { getWorkspacePaths } from '../ui/src/lib/workspacePaths';
import { normalizePath } from '../ui/src/lib/pathNormalization';

type Project = { id: string; path: string; paths?: string[] };
type Session = { id: string; directory: string; updated: number; activity?: number };
export type ProjectHomeSummary = { count: number; latest: number; partial: boolean };

/** Visible root catalog only; paging completeness stays with each directory's original owner. */
export function nativeProjectHomeSummaries(projects: readonly Project[], sessions: Session[], worktrees: Readonly<Record<string, readonly { path: string }[]>>, buckets: Readonly<Record<string, { hasMore: boolean }>>, issues?: { failedDirectories: readonly string[]; pendingDirectories: readonly string[] }, projection?: SessionOwnershipIndex<Session>): Map<string, ProjectHomeSummary> {
  const trees = new Map(Object.entries(worktrees).map(([root, rows]) => [root, [...rows]]));
  const pathsByRoot = new Map([...trees].map(([root, rows]) => [normalizePath(root), rows.map(tree => tree.path)]));
  const ownership = projection ?? createSessionOwnershipIndex(sessions, projects.map(p => ({ id: p.id, normalizedPath: p.path, paths: p.paths })), trees, false);
  const pages = new Map(Object.entries(buckets).map(([d, v]) => [normalizePath(d), v]));
  const incomplete = new Set([...(issues?.failedDirectories ?? []), ...(issues?.pendingDirectories ?? [])].map(normalizePath));
  return new Map(projects.map(project => {
    const rows = ownership.sessionsByProject.get(project.id) ?? [];
    const latest = rows.reduce((max, r) => {
      const stamp = typeof r.activity === 'number' && Number.isFinite(r.activity) && r.activity > 0 ? r.activity : r.updated;
      return Number.isFinite(stamp) && stamp > max ? stamp : max;
    }, 0);
    const paths = [...getWorkspacePaths(project), ...(pathsByRoot.get(normalizePath(project.path)) ?? []), ...rows.map(r => r.directory)];
    return [project.id, { count: rows.length, latest, partial: paths.some(p => pages.get(normalizePath(p))?.hasMore === true || incomplete.has(normalizePath(p))) }];
  }));
}
