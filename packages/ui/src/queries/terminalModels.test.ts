import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { getLocationOpencodeClient, opencodeClient } from '@/lib/opencode/client';
import { queryClient } from '@/lib/queryRuntime';
import { configureRuntimeUrlResolver, getRuntimeUrlResolver, setRuntimeUrlResolver } from '@/lib/runtime-url';

const previous = getRuntimeUrlResolver();
const directory = '/shared/project';
const original = { providerID: 'open-provider', modelID: 'first', variant: 'high', agent: 'codex' };
const custom = 'acp-local-agent';
const native = 'upstream/vendor/model#native';
const entries = ['claude-code', 'codex', 'pi', 'omp', 'amp', 'opencode', 'devin', 'antigravity', 'grok', 'gemini', 'commandcode', 'cursor', 'dsh', custom];
const calls: Array<{ path: string; body?: Record<string, unknown> }> = [];
let status = 200;
let modelStatus = 200;
let rejectPrompt = false;
let session: Record<string, unknown>;
beforeEach(() => {
  status = 200;
  modelStatus = 200;
  rejectPrompt = false;
  calls.length = 0;
  session = { id: 's', agent: 'codex', location: { directory }, model: { providerID: 'open-provider', id: 'first', variant: 'high' } };
  configureRuntimeUrlResolver({ apiBaseUrl: 'https://hub.example' });
  opencodeClient.reconnectToRuntimeBaseUrl();
  vi.stubGlobal('fetch', async (input: Request | URL | string, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/api\/hosts\/[^/]+/, '');
    const body = request.method === 'POST' ? await request.json() : undefined;
    calls.push({ path: url.pathname, body });
    const reply = (data: unknown) => Response.json({ location: { directory }, data });
    if (path === '/api/engines') {
      expect(url.searchParams.get('directory')).toBe(directory);
      if (status !== 200) return new Response(null, { status });
      return reply(entries.map(id => ({ id, name: id === custom ? 'Lab Terminal' : id, available: id !== 'dsh',
        reason: id === 'dsh' ? 'not_installed' : undefined,
        models: id === 'opencode' ? [] : [{ id: '__default__', name: 'Default' }, { id: native, name: 'Native 2.1' }],
      })));
    }
    if (path === '/api/provider' || path.startsWith('/api/model')) expect(url.searchParams.get('location[directory]')).toBe(directory);
    if (path === '/api/provider') return reply([{ id: 'open-provider', name: 'Open Provider' }]);
    if (path === '/api/model' && modelStatus !== 200) return new Response(null, { status: modelStatus });
    if (path === '/api/model') return reply([{ id: 'open-provider/first', providerID: 'open-provider', modelID: 'first', name: 'First' }]);
    if (path === '/api/model/default') return reply({ providerID: 'open-provider', modelID: 'first' });
    if (path === '/api/session') session = { id: 's', ...body };
    if (path === '/api/session' || path === '/api/session/s') return reply(session);
    if (path === '/api/session/s/model') {
      session = { ...session, model: body.model };
      return new Response(null, { status: 204 });
    }
    if (path === '/api/session/s/prompt') return rejectPrompt
      ? Response.json({ message: 'Rejected' }, { status: 400 })
      : reply({ id: body.id, sessionID: 's' });
    throw new Error(`Unexpected ${path}`);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  setRuntimeUrlResolver(previous);
  queryClient.clear();
});

test('browses dynamic terminals, selects one native model and restores a same-named OpenCode role', async () => {
  const picker = await opencodeClient.openTerminalPicker({ directory, sessionID: 's' });
  expect(picker.groups.map(group => group.id)).toEqual(entries);
  expect(picker.activeTerminal).toBe('opencode');
  expect(picker.focus('dsh')).toBe(false);
  expect(picker.choose('yuri-cli-dsh', native)).toBe(false);
  expect(picker.focus(custom)).toBe(true);
  expect(picker.selected?.terminal).toBe('opencode');
  expect(picker.models().map(m => m.modelID)).toEqual(['__default__', native]);
  expect(picker.models('lab native 21').map(m => m.providerID)).toEqual([`yuri-cli-${custom}`]);
  expect(picker.choose(`yuri-cli-${custom}`, native, 'ignored')).toBe(true);
  await picker.send({ text: 'handoff' });
  expect(picker.returnToOpenCode()).toBe(true);
  await picker.apply();
  expect(calls.filter(call => call.body).map(call => call.path)).toEqual(['/api/session/s/model', '/api/session/s/prompt', '/api/session/s/model']);
  expect(calls.filter(call => call.path.endsWith('/s/model')).map(call => call.body)).toEqual([
    { model: { providerID: `yuri-cli-${custom}`, id: native } },
    { model: { providerID: 'open-provider', id: 'first', variant: 'high' } },
  ]);
  expect(session.agent).toBe('codex');
});

test('draft creation, restoring a CLI session, queue and delegation do not mutate the role', async () => {
  const picker = await opencodeClient.openTerminalPicker({ directory, initial: original });
  expect(picker.choose('yuri-cli-codex', '__default__')).toBe(true);
  await picker.send({ text: 'start' });
  expect(calls.find(call => call.path === '/api/session')?.body).toEqual({ location: { directory }, model: { providerID: 'yuri-cli-codex', id: '__default__' } });
  const restored = await opencodeClient.openTerminalPicker({ directory, sessionID: picker.sessionID, initial: original });
  expect(restored.selected).toMatchObject({ terminal: 'codex', modelID: '__default__', available: true });
  restored.choose('yuri-cli-gemini', native);
  await restored.send({ text: 'later', delivery: 'queue' });
  await restored.send({ text: '/delegate codex review' });
  expect(calls.filter(call => call.path.endsWith('/s/model'))).toHaveLength(0);
  await restored.send({ text: 'switch' });
  expect(calls.filter(call => call.path.endsWith('/s/model'))).toHaveLength(1);
  expect(calls.filter(call => call.path === '/api/engines')).toHaveLength(1);
});

test('404 preserves OpenCode only, other failures are not authoritative empty success', async () => {
  status = 404;
  const picker = await opencodeClient.openTerminalPicker({ directory, initial: original });
  expect(picker.groups.map(group => group.id)).toEqual(['opencode']);
  expect(picker.choose('yuri-cli-codex', '__default__')).toBe(false);
  await picker.create();
  expect(session).toMatchObject({ agent: 'codex', model: { providerID: 'open-provider', id: 'first', variant: 'high' } });
  status = 503;
  const refreshed = await opencodeClient.openTerminalPicker({ directory, refresh: true });
  expect(refreshed.errors.external.message).toContain('503');
  expect(refreshed.choose(original.providerID, original.modelID)).toBe(true);
});

test.each(['external', 'openCode'] as const)('keeps the other catalog usable when %s fails on first open', async failed => {
  if (failed === 'external') status = 503;
  else modelStatus = 503;
  const picker = await opencodeClient.openTerminalPicker({ directory });
  expect(picker.errors[failed]).toBeDefined();
  const providerID = failed === 'external' ? original.providerID : 'yuri-cli-codex';
  const modelID = failed === 'external' ? original.modelID : '__default__';
  expect(picker.choose(providerID, modelID)).toBe(true);
  await picker.send({ text: 'continue' });
  expect(session.model).toEqual({ providerID, id: modelID });
});

test('isolates identical directories across remote Hosts and rejects a retired selection', async () => {
  let current = true;
  const client = (hostId: string) => getLocationOpencodeClient({ hubId: 'test', hostId, directory }, { generation: 7, isCurrent: () => current });
  const [first, other] = await Promise.all(['a', 'b'].map(host => client(host).openTerminalPicker({ directory, initial: original })));
  expect(calls.filter(call => call.path.endsWith('/engines')).map(call => call.path).sort()).toEqual(['/api/hosts/a/api/engines', '/api/hosts/b/api/engines']);
  first.choose('yuri-cli-cursor', native);
  expect(other.selected?.terminal).toBe('opencode');
  await first.send({ text: 'remote' });
  expect(calls.filter(call => call.body).map(call => call.path)).toEqual(['/api/hosts/a/api/session', '/api/hosts/a/api/session/s/prompt']);
  current = false;
  await expect(first.send({ text: 'stale' })).rejects.toThrow();
  expect(calls.filter(call => call.body)).toHaveLength(2);
});

test('after a prompt rejection the next selection compares against the already committed model', async () => {
  const picker = await opencodeClient.openTerminalPicker({ directory, sessionID: 's' });
  picker.choose('yuri-cli-commandcode', '__default__');
  rejectPrompt = true;
  await expect(picker.send({ text: 'reject' })).rejects.toThrow();
  expect(session.model).toEqual({ providerID: 'yuri-cli-commandcode', id: '__default__' });
  rejectPrompt = false;
  expect(picker.returnToOpenCode()).toBe(true);
  await picker.send({ text: 'retry' });
  expect(session).toMatchObject({ agent: 'codex', model: { providerID: 'open-provider', id: 'first', variant: 'high' } });
  expect(calls.filter(call => call.path === '/api/session/s')).toHaveLength(2);
});

test('an unavailable restored terminal stays identifiable without sending through a fallback model', async () => {
  session.model = { providerID: 'yuri-cli-acp-removed', id: 'vendor/model' };
  const picker = await opencodeClient.openTerminalPicker({ directory, sessionID: 's', initial: original });
  expect(picker.selected).toMatchObject({ terminal: 'acp-removed', modelID: 'vendor/model', available: false });
  expect(picker.activeTerminal).toBe('opencode');
  await expect(picker.send({ text: 'blocked' })).rejects.toThrow('unavailable');
  expect(calls.some(call => call.body)).toBe(false);
});
