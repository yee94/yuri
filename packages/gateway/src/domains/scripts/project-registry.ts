import crypto from 'node:crypto';

export interface ProjectSettingsStore {
  readonly read: () => Promise<unknown>;
  readonly persist: (changes: Record<string, unknown>) => Promise<unknown>;
}

export interface ProjectSummary {
  readonly id: string;
  readonly path: string;
  readonly paths?: string[];
  readonly label?: string;
}

/** Local project registry over the Host settings file; shared by the Skill project routes and `yuri.projects.*`. */
export function makeProjectRegistry(settings: () => ProjectSettingsStore) {
  const readProjects = async (): Promise<Array<Record<string, unknown>>> => {
    const saved = (await settings().read()) as { projects?: Array<Record<string, unknown>> };
    return Array.isArray(saved.projects) ? [...saved.projects] : [];
  };

  const registerProject = async (
    input: Record<string, unknown>,
  ): Promise<{ project: ProjectSummary; created: boolean }> => {
    const current = await readProjects();
    const rawPaths = Array.isArray(input.paths)
      ? (input.paths as string[]).map((p) => String(p).trim()).filter(Boolean)
      : [];
    const primary =
      typeof input.primaryPath === 'string' && input.primaryPath.trim()
        ? input.primaryPath.trim()
        : typeof input.path === 'string' && input.path.trim()
          ? input.path.trim()
          : rawPaths[0] ?? '';
    const allPaths = Array.isArray(input.paths)
      ? Array.from(new Set([primary, ...rawPaths].filter(Boolean)))
      : undefined;
    const existing = primary
      ? current.find((p) => p && typeof p === 'object' && p.path === primary)
      : undefined;
    if (existing) {
      return {
        project: {
          id: String(existing.id ?? ''),
          path: String(existing.path ?? primary),
          ...(Array.isArray(existing.paths) ? { paths: existing.paths as string[] } : {}),
          ...(typeof existing.label === 'string' ? { label: existing.label } : {}),
        },
        created: false,
      };
    }
    const project = {
      id: `prj_${crypto.randomBytes(6).toString('hex')}`,
      path: primary,
      ...(allPaths !== undefined ? { paths: allPaths } : {}),
      ...(typeof input.label === 'string' && input.label.trim() ? { label: input.label.trim() } : {}),
    };
    await settings().persist({ projects: [...current, project] });
    return { project, created: true };
  };

  const updateProject = async (input: Record<string, unknown>): Promise<{ project: ProjectSummary }> => {
    const current = await readProjects();
    const id =
      typeof input.projectId === 'string'
        ? input.projectId
        : typeof input.id === 'string'
          ? input.id
          : '';
    const idx = current.findIndex((p) => p && typeof p === 'object' && p.id === id);
    if (idx === -1) {
      throw Object.assign(new Error('Project not found'), { code: 'not_found', status: 404 });
    }
    const prev = current[idx]!;
    const prevPrimary = typeof prev.path === 'string' ? prev.path.trim() : '';
    let workingPaths = Array.isArray(prev.paths)
      ? (prev.paths as string[]).map((p) => String(p).trim()).filter(Boolean)
      : prevPrimary
        ? [prevPrimary]
        : [];
    const hadExplicitPaths =
      Array.isArray(prev.paths) ||
      Array.isArray(input.paths) ||
      input.addPath !== undefined ||
      input.removePath !== undefined;

    if (Array.isArray(input.paths)) {
      workingPaths = (input.paths as string[]).map((p) => String(p).trim()).filter(Boolean);
    }
    if (typeof input.addPath === 'string' && input.addPath.trim()) {
      const added = input.addPath.trim();
      if (!workingPaths.includes(added)) workingPaths = [...workingPaths, added];
    }
    if (typeof input.removePath === 'string' && input.removePath.trim()) {
      const removed = input.removePath.trim();
      workingPaths = workingPaths.filter((p) => p !== removed);
    }

    let nextPrimary =
      typeof input.primaryPath === 'string' && input.primaryPath.trim()
        ? input.primaryPath.trim()
        : typeof input.path === 'string' && input.path.trim()
          ? input.path.trim()
          : prevPrimary;
    if (typeof input.removePath === 'string' && input.removePath.trim() === nextPrimary) {
      nextPrimary = workingPaths[0] ?? '';
    } else if (Array.isArray(input.paths) && !input.primaryPath && !input.path && !workingPaths.includes(nextPrimary)) {
      nextPrimary = workingPaths[0] ?? '';
    } else if (!nextPrimary && workingPaths.length > 0) {
      nextPrimary = workingPaths[0]!;
    }
    const dedupedPaths = nextPrimary
      ? Array.from(new Set([nextPrimary, ...workingPaths]))
      : Array.from(new Set(workingPaths));
    const nextLabel =
      input.label === null
        ? undefined
        : typeof input.label === 'string' && input.label.trim()
          ? input.label.trim()
          : typeof prev.label === 'string'
            ? prev.label
            : undefined;
    const updated: Record<string, unknown> = {
      ...prev,
      id,
      path: nextPrimary,
      ...(hadExplicitPaths ? { paths: dedupedPaths } : {}),
      ...(nextLabel !== undefined ? { label: nextLabel } : {}),
    };
    if (input.label === null) delete updated.label;
    const nextList = [...current];
    nextList[idx] = updated;
    await settings().persist({ projects: nextList });
    return {
      project: {
        id,
        path: nextPrimary,
        ...(Array.isArray(updated.paths) ? { paths: updated.paths as string[] } : {}),
        ...(typeof updated.label === 'string' ? { label: updated.label } : {}),
      },
    };
  };

  const removeProject = async (input: Record<string, unknown>): Promise<{ removed: boolean; id: string }> => {
    const current = await readProjects();
    const id =
      typeof input.projectId === 'string'
        ? input.projectId
        : typeof input.id === 'string'
          ? input.id
          : '';
    const next = current.filter((p) => !(p && typeof p === 'object' && p.id === id));
    if (next.length === current.length) {
      throw Object.assign(new Error('Project not found'), { code: 'not_found', status: 404 });
    }
    await settings().persist({ projects: next });
    return { removed: true, id };
  };

  return { registerProject, updateProject, removeProject };
}
