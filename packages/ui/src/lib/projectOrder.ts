import type { ProjectEntry } from '@/lib/api/types';

export type ProjectSortOrder = 'manual' | 'a-z' | 'z-a' | 'date-added' | 'recent';

/** Apply the Hub's ID order, retaining registry order for entries it does not rank. */
export function orderProjectsById<T extends { id: string }>(projects: T[], ids: readonly string[] | undefined): T[] {
  if (!ids?.length) return projects;
  const remaining = new Map(projects.map(project => [project.id, project]));
  const ordered: T[] = [];
  for (const id of ids) {
    const project = remaining.get(id);
    if (project) { ordered.push(project); remaining.delete(id); }
  }
  ordered.push(...remaining.values());
  return ordered.every((project, index) => project === projects[index]) && ordered.length === projects.length ? projects : ordered;
}

/** Shared desktop/mobile projection; ties retain authoritative registry order. */
export function sortProjectEntries<T extends ProjectEntry>(projects: T[], mode: ProjectSortOrder | undefined): T[] {
  if (!mode || mode === 'manual') return projects;
  return [...projects].sort((a, b) => {
    switch (mode) {
      case 'a-z':
      case 'z-a': {
        const comparison = (a.label || a.path).toLowerCase().localeCompare((b.label || b.path).toLowerCase(), 'en');
        return mode === 'z-a' ? -comparison : comparison;
      }
      case 'date-added': return (b.addedAt ?? 0) - (a.addedAt ?? 0);
      case 'recent': return (b.lastOpenedAt ?? 0) - (a.lastOpenedAt ?? 0);
      default: return 0;
    }
  });
}
