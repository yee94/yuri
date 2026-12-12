import { describe, expect, it, vi } from 'vitest';
import type { ScriptCallContext } from '../contract.ts';
import { makeGithubHandlers, type GithubRead } from './github.ts';

const ctx: ScriptCallContext = {
  runId: 'run_1', trigger: 'adhoc', caller: { kind: 'user' }, task: null, signal: new AbortController().signal,
};
const target = { hubId: 'hub', hostId: 'host', instanceId: 'instance' };

function setup() {
  const resolveDirectory = vi.fn(async () => '/repo');
  const local = vi.fn<GithubRead>(async () => ({}));
  const remote = vi.fn<(destination: typeof target, ...args: Parameters<GithubRead>) => Promise<unknown>>(async () => ({}));
  return { local, remote, resolveDirectory, handlers: makeGithubHandlers({ local, remote, resolveDirectory }) };
}

describe('GitHub script handlers', () => {
  it.each([
    ['issues.list', 'issues/list', 'issues'],
    ['pulls.list', 'pulls/list', 'prs'],
  ])('adapts %s pagination from the repository service', async (name, endpoint, field) => {
    const { handlers, local, resolveDirectory } = setup();
    const item = { number: 7, title: 'Example' };
    local.mockResolvedValue({ [field]: [item], page: 2, hasMore: true });
    await expect(handlers[`github.${name}`]!([{ project: 'p', page: 2 }], ctx)).resolves.toEqual({ items: [item], nextCursor: 3 });
    expect(resolveDirectory).toHaveBeenCalledWith({ project: 'p', signal: ctx.signal });
    expect(local).toHaveBeenCalledWith(endpoint, { directory: '/repo', page: '2' }, ctx.signal);
  });

  it('reads issue detail and comments with the same endpoint contract', async () => {
    const { handlers, local } = setup();
    const issue = { number: 7, body: 'Question' };
    local.mockResolvedValueOnce({ issue }).mockResolvedValueOnce({ comments: [issue] });
    await expect(handlers['github.issues.get']!([{ directory: '/repo', number: 7 }], ctx)).resolves.toEqual(issue);
    await expect(handlers['github.issues.comments']!([{ directory: '/repo', number: 7 }], ctx)).resolves.toEqual({ items: [issue], nextCursor: null });
    expect(local.mock.calls).toEqual([
      ['issues/get', { directory: '/repo', number: '7' }, ctx.signal],
      ['issues/comments', { directory: '/repo', number: '7' }, ctx.signal],
    ]);
  });

  it.each([
    ['issues.list', { page: 0 }],
    ['pulls.list', { target: null }],
    ['issues.get', { number: '7' }],
    ['issues.comments', { number: 7, project: 'p' }],
  ])('rejects invalid options for %s before making any call', async (name, options) => {
    const { handlers, local, remote, resolveDirectory } = setup();
    await expect(handlers[`github.${name}`]!([{ directory: '/repo', ...options }], ctx)).rejects.toMatchObject({ code: 'validation_error' });
    expect(local).not.toHaveBeenCalled();
    expect(remote).not.toHaveBeenCalled();
    expect(resolveDirectory).not.toHaveBeenCalled();
  });

  it.each([
    ['issues.list', 'issues/list', {}],
    ['pulls.list', 'pulls/list', {}],
    ['issues.get', 'issues/get', { number: 7 }],
    ['issues.comments', 'issues/comments', { number: 7 }],
  ])('fails closed on remote %s errors and excludes upstream diagnostics', async (name, endpoint, options) => {
    const { handlers, local, remote, resolveDirectory } = setup();
    remote.mockRejectedValue(Object.assign(new Error('private diagnostic'), { code: 'remote_unavailable' }));
    await expect(handlers[`github.${name}`]!([{ directory: '/repo', target, ...options }], ctx)).rejects.toMatchObject({
      code: 'remote_unavailable', message: 'GitHub repository read failed.',
    });
    expect(remote).toHaveBeenCalledWith(target, endpoint, { directory: '/repo', ...('number' in options ? { number: '7' } : { page: '1' }) }, ctx.signal);
    expect(resolveDirectory).toHaveBeenCalledWith({ directory: '/repo', target, signal: ctx.signal });
    expect(local).not.toHaveBeenCalled();
  });

  it('rejects a response missing the authoritative list', async () => {
    const { handlers } = setup();
    await expect(handlers['github.issues.list']!([{ directory: '/repo' }], ctx)).rejects.toMatchObject({ code: 'upstream_error' });
  });
});
