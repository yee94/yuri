import { describe, expect, test, vi } from 'vitest';
import { listWorkspaceDirectory, patchProjectWorkspace, projectWorkspacePaths, readProjectWorkspace, workspaceDirectoryPath } from './settings-projects-workspace-core';

const legacy = { id: 'legacy/project', path: '/repo', label: 'Project', color: 'keyword' };
const attached = { ...legacy, path: '/notes', paths: ['/notes', '/repo'] };
const response = (project: object, saved: object = project) => ({ project, settings: { projects: [saved, { id: 'other', path: '/other' }] } });
const operation = (request = vi.fn()) => ({ request, current: () => true });

describe('project workspace editing', () => {
  test('restores legacy, single and empty projects without treating a blank backing folder as a member', () => {
    expect(projectWorkspacePaths(legacy)).toEqual(['/repo']);
    expect(projectWorkspacePaths(attached)).toEqual(['/notes', '/repo']);
    expect(projectWorkspacePaths({ id: 'ws_empty', path: '/host/workspaces/ws_empty', paths: [] })).toEqual([]);
    expect(projectWorkspacePaths({ ...legacy, paths: ['/wrong-primary', '/repo'] })).toBeNull();
    expect(projectWorkspacePaths({ ...legacy, hostId: 'other-host' })).toBeNull();
    expect(projectWorkspacePaths({ ...legacy, paths: ['/repo', { hostId: 'other-host', path: '/notes' }] })).toBeNull();
  });

  test('normalizes absolute paths and rejects URI or relative input before touching the Host', async () => {
    const lane = operation();
    expect(workspaceDirectoryPath('/repo/../notes/')).toBe('/notes');
    expect(workspaceDirectoryPath('c:\\')).toBe('C:/');
    expect(workspaceDirectoryPath('//server/share/dir')).toBe('//server/share/dir');
    for (const invalid of ['file:///repo', 'ssh://remote/repo', 'other-host:/repo', '../repo', 'C:', '//', '/repo\0x']) {
      await expect(listWorkspaceDirectory(lane, invalid)).rejects.toThrow('Invalid workspace directory');
    }
    expect(lane.request).not.toHaveBeenCalled();
  });

  test('uses the captured Host for browsing and keeps its canonical path', async () => {
    const lane = operation(vi.fn().mockResolvedValue({ path: '/physical/Notes & docs', entries: [
      { name: 'child', path: '/physical/Notes & docs/child', isDirectory: true },
      { name: 'file.txt', path: '/physical/Notes & docs/file.txt', isFile: true },
    ] }));
    await expect(listWorkspaceDirectory(lane, '/link/Notes & docs')).resolves.toEqual({ path: '/physical/Notes & docs', entries: [{ name: 'child', path: '/physical/Notes & docs/child' }] });
    expect(lane.request).toHaveBeenCalledExactlyOnceWith('/api/fs/list?path=%2Flink%2FNotes%20%26%20docs');
  });

  test('sends ordered paths only and preserves the original ID for add, set primary and remove all', async () => {
    const blank = { ...legacy, path: '/host/workspaces/backing', paths: [] };
    const lane = operation(vi.fn().mockResolvedValueOnce(response(attached)).mockResolvedValueOnce(response(blank)));
    await expect(patchProjectWorkspace(lane, legacy.id, ['/notes', '/repo'])).resolves.toEqual(attached);
    await expect(patchProjectWorkspace(lane, legacy.id, [])).resolves.toEqual(blank);
    expect(lane.request.mock.calls).toEqual([
      ['/api/yuri/workspaces/legacy%2Fproject', 'PATCH', { paths: ['/notes', '/repo'] }],
      ['/api/yuri/workspaces/legacy%2Fproject', 'PATCH', { paths: [] }],
    ]);
  });

  test('allows the legacy wire representation when one directory is saved', async () => {
    const single = { ...legacy, path: '/notes' };
    await expect(patchProjectWorkspace(operation(vi.fn().mockResolvedValue(response(single))), legacy.id, ['/notes'])).resolves.toEqual(single);
  });

  test.each([
    {}, { ok: false, error: 'validation_error' }, response(legacy), response({ ...attached, id: 'changed' }),
    response(attached, legacy), response({ ...attached, path: '/repo' }), response({ ...attached, hostId: 'other-host' }),
  ])('does not admit a rejected or mismatched result %#', async (payload) => {
    const lane = operation(vi.fn().mockResolvedValue(payload));
    await expect(patchProjectWorkspace(lane, legacy.id, ['/notes', '/repo'])).rejects.toThrow();
    expect(lane.request).toHaveBeenCalledTimes(1);
  });

  test('keeps HTTP rejection intact and ignores a result after the Host operation is retired', async () => {
    const rejected = Object.assign(new Error('HTTP 404'), { status: 404 });
    await expect(patchProjectWorkspace(operation(vi.fn().mockRejectedValue(rejected)), legacy.id, ['/notes', '/repo'])).rejects.toBe(rejected);
    let active = true;
    const lane = {
      request: vi.fn(async () => { active = false; return response(attached); }),
      current: () => active,
    };
    await expect(patchProjectWorkspace(lane, legacy.id, ['/notes', '/repo'])).rejects.toThrow('Runtime changed');
    await expect(patchProjectWorkspace(lane, legacy.id, ['/notes', '/repo'])).rejects.toThrow('Invalid workspace update');
    expect(lane.request).toHaveBeenCalledTimes(1);
  });

  test('preflight requires exactly one project from an authoritative Host catalog', async () => {
    const lane = operation(vi.fn().mockResolvedValueOnce({ projects: [legacy] }).mockResolvedValueOnce({ projects: [legacy, { ...legacy, hostId: 'other' }] }).mockResolvedValueOnce({ projects: [legacy], partial: true }));
    await expect(readProjectWorkspace(lane, legacy.id)).resolves.toEqual(legacy);
    await expect(readProjectWorkspace(lane, legacy.id)).rejects.toThrow('Invalid workspace catalog');
    await expect(readProjectWorkspace(lane, legacy.id)).rejects.toThrow('Invalid workspace catalog');
  });
});
