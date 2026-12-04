import { getWorkspacePaths, normalizeWorkspacePath } from '../ui/src/lib/workspacePaths';
import { text, type Row } from './model';
import { settingsObject, settingsRows, type SettingsRequestLane } from './settings-protocol';

export function workspaceDirectoryPath(input: string): string {
  const value = input.trim().replace(/\\/g, '/');
  if (!value || value.includes('\0') || !/^(?:\/|[a-z]:\/)/i.test(value)) return '';
  const path = normalizeWorkspacePath(value);
  if (/^[a-z]:$/i.test(path)) return `${path}/`;
  return path;
}

export function projectWorkspacePaths(row: Row): string[] | null {
  if (row.hostId != null || !text(row.id) || !workspaceDirectoryPath(text(row.path))) return null;
  if (row.paths !== undefined && (!Array.isArray(row.paths) || row.paths.some(path => typeof path !== 'string' || !workspaceDirectoryPath(path)))) return null;
  const paths = getWorkspacePaths({ path: text(row.path), paths: Array.isArray(row.paths) ? row.paths : undefined });
  if (paths.length && paths[0] !== normalizeWorkspacePath(text(row.path))) return null;
  return paths.map(path => /^[a-z]:$/i.test(path) ? `${path}/` : path);
}

export function sameWorkspacePaths(left: readonly string[] | null, right: readonly string[]): boolean {
  return left?.length === right.length && left.every((path, index) => path === right[index]);
}

function targetProject(value: unknown, id: string): Row {
  const settings = settingsObject(value);
  const matches = settingsRows(settings.projects).filter(row => row.id === id);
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
  const entries = settingsRows(result.entries).filter(row => row.isDirectory === true).map(row => ({ name: text(row.name), path: workspaceDirectoryPath(text(row.path)) }));
  if (entries.some(row => !row.name || !row.path)) throw new Error('Invalid directory entry');
  return { path: canonical, entries };
}

export async function patchProjectWorkspace(lane: SettingsRequestLane, id: string, paths: string[]): Promise<Row> {
  if (!id || paths.some(path => workspaceDirectoryPath(path) !== path) || new Set(paths).size !== paths.length || !lane.current()) throw new Error('Invalid workspace update');
  const result = settingsObject(await lane.request(`/api/yuri/workspaces/${encodeURIComponent(id)}`, 'PATCH', { paths }));
  if (!lane.current()) throw new Error('Runtime changed');
  const project = settingsObject(result.project);
  const saved = targetProject(result.settings, id);
  if (project.id !== id || project.path !== saved.path || !sameWorkspacePaths(projectWorkspacePaths(project), paths) || !sameWorkspacePaths(projectWorkspacePaths(saved), paths)) throw new Error('Workspace update was not confirmed');
  return saved;
}
