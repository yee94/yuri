import { describe, expect, it, vi } from 'vitest';
import { createSessionIndexReader } from './session-index-read';

const full = (tag: string, directory = '/repo') => ({ contentTag: tag, available: true, directories: [{ directory, sessions: [] }] });

describe('session index content-tag reads', () => {
  it('revalidates with the last tag and reuses the identical copy on an unchanged receipt', async () => {
    const reader = createSessionIndexReader(), first = full('a');
    const request = vi.fn(async (path: string) => path === '/api/yuri/session-index' ? first : { available: true, unchanged: true, contentTag: 'a' });
    expect(await reader.read(request, 'host')).toBe(first);
    expect(await reader.read(request, 'host')).toBe(first);
    expect(request.mock.calls.map(([path]) => path)).toEqual(['/api/yuri/session-index', '/api/yuri/session-index?contentTag=a']);
  });

  it('adopts a changed body and keeps Hosts without tags on plain full reads', async () => {
    const reader = createSessionIndexReader(), next = full('b', '/other'), legacy = { available: true, directories: [] };
    const responses = [full('a'), next, legacy, legacy];
    const request = vi.fn(async () => responses.shift());
    await reader.read(request, 'host');
    expect(await reader.read(request, 'host')).toBe(next);
    expect(await reader.read(request, 'host')).toBe(legacy);
    expect(await reader.read(request, 'host')).toBe(legacy);
    expect(request.mock.calls.map(([path]) => path)).toEqual([
      '/api/yuri/session-index', '/api/yuri/session-index?contentTag=a', '/api/yuri/session-index?contentTag=b', '/api/yuri/session-index',
    ]);
  });

  it('never treats a mismatched receipt as data and scopes copies to their owner', async () => {
    const reader = createSessionIndexReader(), fresh = full('c');
    const responses: unknown[] = [full('a'), { available: true, unchanged: true, contentTag: 'z' }, fresh, full('d')];
    const request = vi.fn(async () => responses.shift());
    await reader.read(request, 'host');
    expect(await reader.read(request, 'host')).toBe(fresh);
    await reader.read(request, 'other');
    expect(request.mock.calls.map(([path]) => path)).toEqual([
      '/api/yuri/session-index', '/api/yuri/session-index?contentTag=a', '/api/yuri/session-index', '/api/yuri/session-index',
    ]);
  });

  it('lets a second reader of the same owner revalidate against the copy another reader fetched', async () => {
    const reader = createSessionIndexReader(), body = full('a');
    const root = vi.fn(async () => body);
    const page = vi.fn(async () => ({ available: true, unchanged: true, contentTag: 'a' }));
    await reader.read(root, 'host');
    expect(await reader.read(page, 'host')).toBe(body);
    expect(page).toHaveBeenCalledWith('/api/yuri/session-index?contentTag=a');
    reader.clear();
    await reader.read(root, 'host');
    expect(root).toHaveBeenLastCalledWith('/api/yuri/session-index');
  });

  it('propagates failures without dropping the last complete copy', async () => {
    const reader = createSessionIndexReader(), first = full('a');
    const request = vi.fn().mockResolvedValueOnce(first).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ available: true, unchanged: true, contentTag: 'a' });
    await reader.read(request, 'host');
    await expect(reader.read(request, 'host')).rejects.toThrow('offline');
    expect(await reader.read(request, 'host')).toBe(first);
  });
});
