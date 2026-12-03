import { QueryClient } from '@tanstack/react-query';
import { beforeEach, expect, it, vi } from 'vitest';
import { antigravitySessionOptions, deleteAntigravitySession, getAntigravityScope, renameAntigravitySession } from './api';
import { isAntigravitySessionId } from './identity';

const io = vi.hoisted(() => ({
  fetch: vi.fn(),
  transport: 'host-1',
  generation: 1,
}));
vi.mock('@/lib/runtime-fetch', () => ({ runtimeFetch: io.fetch }));
vi.mock('@/lib/runtime-switch', () => ({
  getRuntimeTransportIdentity: () => io.transport,
  getRuntimeGeneration: () => io.generation,
}));

const id = `agy_${'a'.repeat(32)}`;
const session = {
  id, title: 'New title', directory: '/repo', time: { created: 1, updated: 2 },
  metadata: { yuri: { backend: 'antigravity', sessionStatus: { type: 'idle', changedAt: 2 } } },
};
const route = `/api/yuri/antigravity/sessions/${id}`;

beforeEach(() => {
  io.fetch.mockReset();
  io.transport = 'host-1';
  io.generation = 1;
});

it('matches only canonical public session IDs and fences noncanonical IDs before transport', async () => {
  expect(isAntigravitySessionId(id)).toBe(true);
  for (const invalid of [`${id}\n`, id.toUpperCase(), 'agy_123', 'ses_123', undefined]) {
    expect(isAntigravitySessionId(invalid)).toBe(false);
  }
  await expect(deleteAntigravitySession(`${id}\n`)).rejects.toThrow('antigravity_session_invalid');
  expect(io.fetch).not.toHaveBeenCalled();
});

it('returns a rename summary and treats a typed Host not-found response as an idempotent delete', async () => {
  io.fetch.mockResolvedValueOnce(Response.json({ session }));
  await expect(renameAntigravitySession(id, 'New title')).resolves.toEqual({ session });
  expect(io.fetch).toHaveBeenLastCalledWith(route, expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ title: 'New title' }) }));
  io.fetch.mockResolvedValueOnce(Response.json({ code: 'session_not_found', error: 'internal detail' }, { status: 404 }));
  await expect(deleteAntigravitySession(id)).resolves.toBeUndefined();
  expect(io.fetch).toHaveBeenLastCalledWith(route, expect.objectContaining({ method: 'DELETE' }));
  io.fetch.mockResolvedValueOnce(new Response('unrelated 404', { status: 404 }));
  await expect(deleteAntigravitySession(id)).rejects.toThrow('antigravity_http_failed');
});

it('drops a session snapshot returned after its runtime generation changed', async () => {
  const client = new QueryClient();
  let complete: ((response: Response) => void) | undefined;
  io.fetch.mockImplementationOnce(() => new Promise<Response>((resolve) => { complete = resolve; }));
  try {
    const options = antigravitySessionOptions(getAntigravityScope(), id);
    const result = client.fetchQuery(options);
    expect(io.fetch).toHaveBeenLastCalledWith(route, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    io.generation += 1;
    complete?.(Response.json({ session, phase: 'idle', permissions: [], turns: [], nextCursor: null }));
    await expect(result).rejects.toThrow('antigravity_runtime_changed');
    expect(client.getQueryData(options.queryKey)).toBeUndefined();
    expect(antigravitySessionOptions(getAntigravityScope(), id).queryKey).not.toEqual(options.queryKey);
  } finally {
    client.clear();
  }
});
