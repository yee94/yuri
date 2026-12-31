import type { ProviderTrafficQuery, ProviderTrafficRecord } from './types.ts';

export class ProviderTrafficStore {
  private readonly records: ProviderTrafficRecord[] = [];
  private readonly disconnectedProjects = new Set<string>();
  private readonly maxRecords: number;

  constructor(maxRecords = 500) {
    this.maxRecords = Math.max(1, maxRecords);
  }

  upsert(record: ProviderTrafficRecord): void {
    const idx = this.records.findIndex(
      (item) => item.requestId === record.requestId && item.attemptId === record.attemptId,
    );
    if (idx >= 0) {
      this.records[idx] = record;
      return;
    }
    this.records.push(record);
    if (this.records.length > this.maxRecords) {
      this.records.splice(0, this.records.length - this.maxRecords);
    }
  }

  disconnectProject(projectId: string): void {
    if (projectId.trim()) this.disconnectedProjects.add(projectId.trim());
  }

  isProjectDisconnected(projectId: string | undefined): boolean {
    return Boolean(projectId && this.disconnectedProjects.has(projectId));
  }

  query(filter: ProviderTrafficQuery = {}): readonly ProviderTrafficRecord[] {
    const requestedProject = filter.projectId?.trim() || undefined;
    const requestedId = filter.requestId?.trim() || undefined;
    const requestedCallId = filter.callId?.trim() || undefined;
    const limit =
      typeof filter.limit === 'number' && Number.isFinite(filter.limit) && filter.limit > 0
        ? Math.floor(filter.limit)
        : this.maxRecords;

    if (requestedProject && this.disconnectedProjects.has(requestedProject)) {
      return [];
    }

    const filtered: ProviderTrafficRecord[] = [];
    for (let i = this.records.length - 1; i >= 0 && filtered.length < limit; i -= 1) {
      const entry = this.records[i]!;
      // Disconnected projects can never be viewed from other projects or global traffic queries.
      if (entry.projectId && this.disconnectedProjects.has(entry.projectId)) continue;
      // Project isolation: when querying under a specific project, never expose another project's records.
      if (requestedProject && entry.projectId !== requestedProject) continue;
      if (requestedId && entry.requestId !== requestedId) continue;
      if (requestedCallId && entry.callId !== requestedCallId) continue;
      filtered.push(entry);
    }
    return filtered;
  }
}
