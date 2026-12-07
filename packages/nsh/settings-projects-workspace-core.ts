import { getWorkspacePaths, normalizeWorkspacePath } from '../ui/src/lib/workspacePaths';
import { text, type Row } from './model';
import { settingsObject, settingsRows, type SettingsRequestLane } from './settings-protocol';

export function workspaceDirectoryPath(input: string): string {
  const value = input.trim().replace(/\\/g, '/');
  if (!value || value.includes('\0') || !/^(?:\/|[a-z]:\/)/i.test(value)) return '';
  const path = normalizeWorkspacePath(value);
  return /^[a-z]:$/i.test(path) ? `${path}/` : path;
}

export function projectWorkspacePaths(row: Row): string[] | null {
  if (row.hostId != null || !text(row.id) || !workspaceDirectoryPath(text(row.path))) return null;
  if (row.paths !== undefined && (!Array.isArray(row.paths) || row.paths.some(p => typeof p !== 'string' || !workspaceDirectoryPath(p)))) return null;
  const paths = getWorkspacePaths({ path: text(row.path), paths: Array.isArray(row.paths) ? row.paths : undefined });
  return paths.length && paths[0] !== normalizeWorkspacePath(text(row.path)) ? null : paths.map(p => /^[a-z]:$/i.test(p) ? `${p}/` : p);
}

export const sameWorkspacePaths = (left: readonly string[] | null, right: readonly string[]): boolean =>
  left?.length === right.length && left.every((path, index) => path === right[index]);

function targetProject(value: unknown, id: string): Row {
  const settings = settingsObject(value), matches = settingsRows(settings.projects).filter(row => row.id === id);
  if (!id || settings.partial === true || settings.complete === false || matches.length !== 1 || !projectWorkspacePaths(matches[0])) throw new Error('Invalid workspace catalog');
  return matches[0];
}

export async function readProjectWorkspace(lane: SettingsRequestLane, id: string): Promise<Row> {
  if (!lane.current()) throw new Error('Runtime changed');
  const settings = await lane.request('/api/config/settings');
  if (!lane.current()) throw new Error('Runtime changed');
  return targetProject(settings, id);
}

export async function listWorkspaceDirectory(lane: SettingsRequestLane, input?: string) {
  const path = input === undefined ? '' : workspaceDirectoryPath(input);
  if ((input !== undefined && !path) || !lane.current()) throw new Error('Invalid workspace directory');
  const result = settingsObject(await lane.request(path ? `/api/fs/list?path=${encodeURIComponent(path)}` : '/api/fs/list'));
  if (!lane.current()) throw new Error('Runtime changed');
  const canonical = workspaceDirectoryPath(text(result.path));
  if (!canonical) throw new Error('Invalid directory listing');
  const entries = settingsRows(result.entries).filter(r => r.isDirectory === true).map(r => ({ name: text(r.name), path: workspaceDirectoryPath(text(r.path)) }));
  if (entries.some(r => !r.name || !r.path)) throw new Error('Invalid directory entry');
  return { path: canonical, entries };
}

export async function patchProjectWorkspace(lane: SettingsRequestLane, id: string, paths: string[]): Promise<Row> {
  if (!id || paths.some(p => workspaceDirectoryPath(p) !== p) || new Set(paths).size !== paths.length || !lane.current()) throw new Error('Invalid workspace update');
  const result = settingsObject(await lane.request(`/api/yuri/workspaces/${encodeURIComponent(id)}`, 'PATCH', { paths }));
  if (!lane.current()) throw new Error('Runtime changed');
  const project = settingsObject(result.project), saved = targetProject(result.settings, id);
  if (project.id !== id || project.path !== saved.path || !sameWorkspacePaths(projectWorkspacePaths(project), paths) || !sameWorkspacePaths(projectWorkspacePaths(saved), paths)) throw new Error('Workspace update was not confirmed');
  return saved;
}
