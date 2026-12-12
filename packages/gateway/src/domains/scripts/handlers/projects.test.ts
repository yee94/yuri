import { describe, expect, it, vi } from 'vitest';
import { ScriptCallError, type JsonValue, type ScriptCallContext } from '../contract.ts';
import { makeProjectsHandlers, type ProjectsHandlerDeps } from './projects.ts';

const target = { hubId: 'hub', hostId: 'host', instanceId: 'inst' };
const ctx: ScriptCallContext = { runId: 'r', trigger: 'adhoc', caller: { kind: 'user' }, task: null, signal: new AbortController().signal };

function setup(over: Partial<ProjectsHandlerDeps> = {}) {
  const deps = {
    listProjects: vi.fn(async () => ({
      projects: [
        { id: 'p1', path: '/work/alpha', label: 'Alpha', secret: 'x' },
        { id: 'p2', path: '/work/beta' },
      ],
    })),
    registerProject: vi.fn(async (input: { path?: string }) => ({ project: { id: 'p9', path: input.path ?? '/a' }, created: true })),
    registerRemoteProject: vi.fn(async (input: { path: string }) => ({ project: { id: 'r1', path: input.path }, created: false })),
    updateProject: vi.fn(async () => ({ project: { id: 'p1', path: '/work/alpha' } })),
    removeProject: vi.fn(async () => ({ removed: true })),
    managedWorkspaceRoot: () => '/data/assistant-workspaces',
    resolveLocalDirectory: vi.fn(async (candidate: string) => {
      if (candidate.includes('nope')) throw new Error('missing');
      return candidate.replace('/link', '/real');
    }),
    ...over,
  };
  const handlers = makeProjectsHandlers(deps as unknown as ProjectsHandlerDeps);
  return { deps: deps as Record<string, any>, run: (name: string, args: JsonValue[]) => handlers[name]!(args, ctx) };
}

describe('projects.list', () => {
  it('filters by query and only exposes known fields', async () => {
    const { run } = setup();
    const out = (await run('projects.list', [{ query: 'ALPHA' }])) as { projects: Array<Record<string, unknown>>; complete: boolean };
    expect(out.projects).toEqual([{ id: 'p1', path: '/work/alpha', label: 'Alpha' }]);
    expect(out.complete).toBe(true);
  });

  it('malformed target fails closed', async () => {
    const { run, deps } = setup();
    await expect(run('projects.list', [{ target: { hubId: 'h' } }])).rejects.toMatchObject({ code: 'validation_error' });
    expect(deps.listProjects).not.toHaveBeenCalled();
  });

  it('forwards a remote target and reports partial failures', async () => {
    const { run, deps } = setup({ listProjects: vi.fn(async () => ({ projects: [], failed: [{ hostId: 'x' }] })) } as Partial<ProjectsHandlerDeps>);
    const out = (await run('projects.list', [{ target }])) as { complete: boolean };
    expect(out.complete).toBe(false);
    expect((deps.listProjects as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toEqual({ target });
  });
});

describe('projects.add', () => {
  it('registers a single path using its realpath', async () => {
    const { run, deps } = setup();
    const out = await run('projects.add', [{ path: '/link/proj', label: 'P' }]);
    expect(deps.registerProject.mock.calls[0]![0]).toEqual({ path: '/real/proj', label: 'P' });
    expect(out).toMatchObject({ created: true });
  });

  it('supports multi-path with primaryPath', async () => {
    const { run, deps } = setup();
    await run('projects.add', [{ paths: ['/a', '/b'], primaryPath: '/b' }]);
    expect(deps.registerProject.mock.calls[0]![0]).toEqual({ paths: ['/a', '/b'], primaryPath: '/b' });
    await expect(run('projects.add', [{ paths: ['/a'], primaryPath: '/z' }])).rejects.toMatchObject({ code: 'validation_error' });
  });

  it('rejects assistant workspace directories', async () => {
    const { run, deps } = setup();
    await expect(run('projects.add', [{ path: '/data/assistant-workspaces/bot' }])).rejects.toMatchObject({ code: 'workspace_forbidden' });
    expect(deps.registerProject).not.toHaveBeenCalled();
  });

  it('validates path, label length and empty paths', async () => {
    const { run } = setup();
    await expect(run('projects.add', [{ path: 'relative' }])).rejects.toMatchObject({ code: 'validation_error' });
    await expect(run('projects.add', [{ path: '/nope' }])).rejects.toMatchObject({ code: 'validation_error' });
    await expect(run('projects.add', [{ path: '/a', label: 'x'.repeat(81) }])).rejects.toMatchObject({ code: 'validation_error' });
    await expect(run('projects.add', [{ paths: [] }])).rejects.toMatchObject({ code: 'validation_error' });
    await expect(run('projects.add', [{ path: '/a', paths: ['/b'] }])).rejects.toMatchObject({ code: 'validation_error' });
  });

  it('remote add goes through the remote registrar and never touches local disk', async () => {
    const { run, deps } = setup();
    const out = await run('projects.add', [{ path: '/srv/app', label: 'R', target }]);
    expect(deps.registerRemoteProject.mock.calls[0]![0]).toEqual({ target, path: '/srv/app', label: 'R' });
    expect(deps.registerProject).not.toHaveBeenCalled();
    expect(deps.resolveLocalDirectory).not.toHaveBeenCalled();
    expect(out).toMatchObject({ created: false, target });
  });

  it('malformed target never registers locally', async () => {
    const { run, deps } = setup();
    await expect(run('projects.add', [{ path: '/a', target: { hubId: 'h', hostId: 'x' } }])).rejects.toMatchObject({ code: 'validation_error' });
    expect(deps.registerProject).not.toHaveBeenCalled();
  });
});

describe('projects.update / remove', () => {
  it('updates with a patch and clears a label via null', async () => {
    const { run, deps } = setup();
    await run('projects.update', ['p1', { label: null, addPath: '/link/x' }]);
    expect(deps.updateProject.mock.calls[0]![0]).toEqual({ projectId: 'p1', label: null, addPath: '/real/x' });
    await expect(run('projects.update', ['p1', {}])).rejects.toMatchObject({ code: 'validation_error' });
  });

  it('maps not_found to project_not_found', async () => {
    const missing = vi.fn(async () => { throw Object.assign(new Error('x'), { code: 'not_found' }); });
    const { run } = setup({ updateProject: missing, removeProject: missing } as Partial<ProjectsHandlerDeps>);
    await expect(run('projects.update', ['p1', { label: 'a' }])).rejects.toMatchObject({ code: 'project_not_found' });
    await expect(run('projects.remove', ['p1'])).rejects.toMatchObject({ code: 'project_not_found' });
  });

  it('remove returns a receipt', async () => {
    const { run } = setup();
    expect(await run('projects.remove', ['p1'])).toEqual({ projectId: 'p1', removed: true });
    await expect(run('projects.remove', [])).rejects.toBeInstanceOf(ScriptCallError);
  });
});
