export type RemoteProjectGroup = {
  id: string;
  name: string;
  unavailable: boolean;
  projects: { id: string; name: string; paths: string[]; unavailable: boolean }[];
};

export type RemoteProjectCatalog = {
  hubId: string;
  supported: boolean;
  incomplete: boolean;
  groups: RemoteProjectGroup[];
};

const fields = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

function field(value: unknown, max = 512): string | undefined {
  return typeof value === 'string' && value.trim() && value.length <= max && !/[\x00-\x1f\x7f]/.test(value) ? value : undefined;
}

const states = new Set(['idle', 'connecting', 'connected', 'degraded', 'offline', 'unauthorized', 'incompatible']);

/** Directories are display strings, not paths we can send to the current connection. */
export function remoteProjectCatalogFrom(input: unknown): RemoteProjectCatalog {
  const value = fields(input), hubId = field(value.hubId);
  if (!hubId || typeof value.supported !== 'boolean' || !Array.isArray(value.hosts) || !Array.isArray(value.projects)
    || value.hosts.length > 1_000 || value.projects.length > 10_000) throw new Error('invalid_remote_project_catalog');
  if (!value.supported) return { hubId, supported: false, incomplete: false, groups: [] };
  const groups = new Map<string, { group: RemoteProjectGroup; instance: string | undefined }>();
  const rejectedHosts = new Set<string>();
  let incomplete = false;
  for (const entry of value.hosts) {
    const host = fields(entry), id = field(host.id), name = field(host.name);
    const instance = field(host.instanceId);
    if (!id || !name || typeof host.state !== 'string' || !states.has(host.state) || (host.instanceId !== undefined && !instance) || groups.has(id)) {
      incomplete = true;
      if (id) { groups.delete(id); rejectedHosts.add(id); }
      continue;
    }
    if (rejectedHosts.has(id)) continue;
    const unavailable = host.available === false || ['offline', 'unauthorized', 'incompatible', 'degraded'].includes(host.state);
    groups.set(id, { instance, group: { id, name, unavailable, projects: [] } });
  }
  const projects = new Set<string>();
  for (const entry of value.projects) {
    const project = fields(entry), id = field(project.id), hostId = field(project.hostId);
    const host = hostId ? groups.get(hostId) : undefined;
    const instance = field(project.instanceId), path = field(project.path, 4096);
    const members = project.paths === undefined ? [] : Array.isArray(project.paths) && project.paths.length <= 24 ? project.paths.map(value => field(value, 4096)) : null;
    const validState = typeof project.remoteState === 'string' && ['ok', 'remote-removed', 'host-unavailable'].includes(project.remoteState);
    if (!host || !id || !field(project.remoteProjectId) || projects.has(id) || !path || !members || members.some(value => value === undefined)
      || !validState || (project.instanceId !== undefined && !instance) || instance !== host.instance) {
      incomplete = true;
      if (host) host.group.unavailable = true;
      continue;
    }
    projects.add(id);
    const paths = [...new Set([path, ...members.filter((value): value is string => value !== undefined)])];
    const name = field(project.label) ?? path.replace(/[/\\]+$/, '').split(/[/\\]/).at(-1) ?? path;
    host.group.projects.push({ id, name: name || path, paths, unavailable: project.remoteState !== 'ok' });
  }
  return { hubId, supported: true, incomplete, groups: [...groups.values()].map(({ group }) => group)
    .filter(group => group.projects.length || group.unavailable) };
}
