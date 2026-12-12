import { describe, expect, it, vi } from 'vitest';
import { ScriptCallError, type JsonValue, type ScriptCallContext } from '../contract.ts';
import { makeGitHandlers, type GitHandlerDeps } from './git.ts';

const target = { hubId: 'hub', hostId: 'host', instanceId: 'inst' };
const ctx: ScriptCallContext = { runId: 'r', trigger: 'adhoc', caller: { kind: 'user' }, task: null, signal: new AbortController().signal };

function setup() {
  const deps = {
    resolveDirectory: vi.fn(async (input: { project?: string; directory?: string }) => {
      if (input.project === 'missing') throw new ScriptCallError('project_not_found', 'no');
      return input.directory ?? `/work/${input.project}`;
    }),
    status: vi.fn(async () => ({ isGitRepository: true })),
    diff: vi.fn(async () => ({ diff: '+x' })),
    diffSummary: vi.fn(async () => ({ files: [] })),
  };
  const handlers = makeGitHandlers(deps as unknown as GitHandlerDeps);
  return { deps: deps as Record<string, any>, run: (name: string, args: JsonValue[]) => handlers[name]!(args, ctx) };
}

describe('git handlers', () => {
  it('status resolves a project to its directory', async () => {
    const { run, deps } = setup();
    expect(await run('git.status', [{ project: 'p' }])).toEqual({ isGitRepository: true });
    expect(deps.status.mock.calls[0]![0]).toMatchObject({ directory: '/work/p' });
  });

  it('diff applies defaults and validates path', async () => {
    const { run, deps } = setup();
    await run('git.diff', [{ directory: '/d', path: 'a.ts' }]);
    expect(deps.diff.mock.calls[0]![0]).toMatchObject({ directory: '/d', path: 'a.ts', staged: false, context: 3 });
    await expect(run('git.diff', [{ directory: '/d' }])).rejects.toMatchObject({ code: 'validation_error' });
    await expect(run('git.diff', [{ directory: '/d', path: 'a', context: -1 }])).rejects.toMatchObject({ code: 'validation_error' });
  });

  it('requires project or directory, not both', async () => {
    const { run } = setup();
    await expect(run('git.status', [{}])).rejects.toMatchObject({ code: 'validation_error' });
    await expect(run('git.status', [{ project: 'p', directory: '/d' }])).rejects.toMatchObject({ code: 'validation_error' });
    await expect(run('git.status', [{ project: 'missing' }])).rejects.toMatchObject({ code: 'project_not_found' });
  });

  it('remote target is forwarded; malformed target fails closed', async () => {
    const { run, deps } = setup();
    await run('git.diffSummary', [{ directory: '/d', staged: true, target }]);
    expect(deps.diffSummary.mock.calls[0]![0]).toMatchObject({ staged: true, target });
    await expect(run('git.status', [{ directory: '/d', target: { hubId: 'h' } }])).rejects.toMatchObject({ code: 'validation_error' });
    expect(deps.status).not.toHaveBeenCalled();
  });
});
