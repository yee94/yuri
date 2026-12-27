import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { opencodeClient } from './client';
import { configureRuntimeUrlResolver, getRuntimeUrlResolver, setRuntimeUrlResolver } from '../runtime-url';
import { setRuntimeBearerToken } from '../runtime-auth';
import { adoptRelayTunnel, deactivateRelayTunnel } from '../relay/runtime-tunnel';
import type { RelayTunnelClient } from '../relay/tunnel-client';

const directory = '/remote/worktrees/project/feature';
const localOrigin = 'http://127.0.0.1:57123';
const previousResolver = getRuntimeUrlResolver();
const nativeFetch = vi.fn();
const remoteResponse = () => Response.json({
  location: { directory },
  data: [{ id: 'build', name: 'Remote Build', mode: 'primary' }],
});

beforeEach(() => {
  vi.stubGlobal('fetch', nativeFetch);
  nativeFetch.mockReset().mockImplementation(async () => Response.json({
    _tag: 'LocationNotFoundError', location: { directory }, message: `Location not found: ${directory}`,
  }, { status: 404 }));
  configureRuntimeUrlResolver({ apiBaseUrl: localOrigin });
  opencodeClient.reconnectToRuntimeBaseUrl();
  setRuntimeBearerToken('test-remote-token');
});

afterEach(() => {
  deactivateRelayTunnel();
  setRuntimeBearerToken(null);
  setRuntimeUrlResolver(previousResolver);
  vi.unstubAllGlobals();
});

test.each(['build', 'plan'])('switches OpenCode role to %s before applying its model and prompting', async (agent) => {
  const calls: string[] = [];
  const model = { id: 'chosen', providerID: 'provider', variant: 'high' };
  nativeFetch.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const path = new URL(request.url).pathname;
    const body = await request.json();
    calls.push(path);
    if (path === '/api/session/ses_return/agent') {
      expect(body).toEqual({ agent });
      return new Response(null, { status: 204 });
    }
    if (path === '/api/session/ses_return/model') {
      expect(body).toEqual({ model });
      return new Response(null, { status: 204 });
    }
    return Response.json({ data: { id: body.id, sessionID: 'ses_return' } });
  });
  await opencodeClient.sendMessage({ id: 'ses_return', text: 'continue', directory, agent, switchAgent: agent,
    switchModel: model, providerID: model.providerID, modelID: model.id, variant: model.variant });
  expect(calls).toEqual(['/api/session/ses_return/agent', '/api/session/ses_return/model', '/api/session/ses_return/prompt']);
});

test.each(['agent', 'model'])('does not prompt when the %s switch fails', async (failed) => {
  const paths: string[] = [];
  nativeFetch.mockImplementation(async (input: string | URL | Request) => {
    const path = new URL(input instanceof Request ? input.url : input.toString()).pathname;
    paths.push(path);
    if (path.endsWith(`/${failed}`)) return Response.json({ message: 'Rejected' }, { status: 400 });
    return new Response(null, { status: 204 });
  });
  await expect(opencodeClient.sendMessage({ id: 'ses_failed', text: 'continue', directory, agent: 'build', switchAgent: 'build',
    switchModel: { providerID: 'provider', id: 'chosen' }, providerID: 'provider', modelID: 'chosen' })).rejects.toThrow();
  expect(paths).toEqual(failed === 'agent' ? ['/api/session/ses_failed/agent'] : ['/api/session/ses_failed/agent', '/api/session/ses_failed/model']);
});

test('a client created before desktop restore reads worktree agents from the current remote Host', async () => {
  configureRuntimeUrlResolver({ apiBaseUrl: 'https://remote.example' });
  expect(opencodeClient.getBaseUrl()).toBe('https://remote.example/api');
  nativeFetch.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    if (new URL(request.url).origin === localOrigin) {
      return Response.json({ _tag: 'LocationNotFoundError', location: { directory }, message: `Location not found: ${directory}` }, { status: 404 });
    }
    expect(new URL(request.url).origin).toBe('https://remote.example');
    expect(new URL(request.url).searchParams.get('location[directory]')).toBe(directory);
    expect(request.headers.get('authorization')).toBe('Bearer test-remote-token');
    return remoteResponse();
  });

  const agents = await opencodeClient.listAgents(directory);
  expect(agents[0].displayName).toBe('Remote Build');
  expect(nativeFetch).toHaveBeenCalledOnce();
});

test('file search uses V2 fs/find with the requested location and entry envelope', async () => {
  nativeFetch.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    expect(url.pathname).toBe('/api/fs/find');
    expect(url.searchParams.get('location[directory]')).toBe(directory);
    expect(url.searchParams.get('query')).toBe('alpha');
    expect(url.searchParams.get('limit')).toBe('10');
    expect(url.searchParams.get('type')).toBe('file');
    return Response.json({ location: { directory }, data: [{ path: 'src/alpha.ts', type: 'file' }] });
  });

  await expect(opencodeClient.searchFiles('alpha', { directory, limit: 10, type: 'file' }))
    .resolves.toEqual([expect.objectContaining({ path: `${directory}/src/alpha.ts`, relativePath: 'src/alpha.ts', isDirectory: false })]);
  expect(nativeFetch).toHaveBeenCalledOnce();
});

test.each(['direct', 'relay'])('file search cancellation reaches the %s transport', async (transport) => {
  const controller = new AbortController();
  let transportSignal: AbortSignal | null | undefined;
  const respond = async (input: string | URL | Request, init?: RequestInit) => {
    transportSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    return Response.json({ location: { directory }, data: [] });
  };
  nativeFetch.mockImplementation(respond);
  if (transport === 'relay') {
    adoptRelayTunnel({ relayUrl: 'wss://relay.example', serverId: 'remote-host', hostEncPubJwk: {} }, {
      fetch: vi.fn(respond), close: () => {}, getStatus: () => ({ state: 'connected' }), subscribeStatus: () => () => {},
      openWebSocket: () => { throw new Error('unused'); },
    });
  }
  await opencodeClient.searchFiles('alpha', { directory, limit: 10, type: 'file', signal: controller.signal });
  controller.abort();
  expect(transportSignal?.aborted).toBe(true);
});

test('a retained SDK client tunnels worktree catalog reads after a Host switch even when its captured origin is stale', async () => {
  configureRuntimeUrlResolver({ apiBaseUrl: 'https://previous-host.example' });
  opencodeClient.reconnectToRuntimeBaseUrl();
  const sdk = opencodeClient.getSdkClient();
  configureRuntimeUrlResolver({ apiBaseUrl: 'https://relay-runtime.example' });
  const tunnelFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString(), 'https://relay-runtime.example');
    expect(url.pathname).toBe('/api/agent');
    expect(url.searchParams.get('location[directory]')).toBe(directory);
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-remote-token');
    return remoteResponse();
  });
  const tunnel: RelayTunnelClient = {
    fetch: tunnelFetch,
    openWebSocket: () => { throw new Error('unused'); },
    getStatus: () => ({ state: 'connected' }),
    subscribeStatus: () => () => {},
    close: () => {},
  };
  adoptRelayTunnel({ relayUrl: 'wss://relay.example', serverId: 'remote-host', hostEncPubJwk: {} }, tunnel);

  const result = await sdk.agent.list({ location: { directory } });
  expect(result.data[0].name).toBe('Remote Build');
  expect(tunnelFetch).toHaveBeenCalledOnce();
  expect(nativeFetch).not.toHaveBeenCalled();
});

test('dispatch-time routing preserves SDK mutation bodies, headers and cancellation', async () => {
  const sdk = opencodeClient.getScopedSdkClient(directory);
  configureRuntimeUrlResolver({ apiBaseUrl: 'https://remote.example' });
  const controller = new AbortController();
  nativeFetch.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    expect(request.url).toBe('https://remote.example/api/session');
    expect(request.method).toBe('POST');
    expect(request.headers.get('authorization')).toBe('Bearer test-remote-token');
    expect(request.headers.get('x-test-request')).toBe('preserved');
    expect(await request.json()).toEqual({ title: 'Remote worktree', location: { directory } });
    controller.abort();
    expect(init?.signal?.aborted).toBe(true);
    return Response.json({ data: { id: 'ses_remote', title: 'Remote worktree', location: { directory } } });
  });

  const result = await sdk.session.create({ title: 'Remote worktree', location: { directory } }, {
    signal: controller.signal,
    headers: { 'x-test-request': 'preserved' },
  });
  expect(result.id).toBe('ses_remote');
  expect(nativeFetch).toHaveBeenCalledOnce();
});

test.each(['direct', 'relay'])('Host filesystem reads and writes use the active %s runtime before SDK reconnect', async (transport) => {
  const requestedDirectory = `${directory}/${transport}`;
  configureRuntimeUrlResolver({ apiBaseUrl: 'https://remote.example' });
  const respond = async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    expect(url.origin).toBe('https://remote.example');
    expect(request.headers.get('authorization')).toBe('Bearer test-remote-token');
    if (url.pathname === '/api/fs/home') return Response.json({ home: '/remote/home' });
    if (url.pathname === '/api/fs/list') {
      expect(url.searchParams.get('path')).toBe(requestedDirectory);
      return Response.json({ entries: [{ name: 'feature', path: requestedDirectory, isDirectory: true, isFile: false, isSymbolicLink: false }] });
    }
    expect(url.pathname).toBe('/api/fs/mkdir');
    expect(request.method).toBe('POST');
    expect(await request.json()).toEqual({ path: requestedDirectory });
    return Response.json({ success: true, path: requestedDirectory });
  };
  nativeFetch.mockImplementation(respond);
  const tunnelFetch = vi.fn((input: string | URL | Request, init?: RequestInit) => respond(
    input instanceof Request ? input : new URL(input.toString(), 'https://remote.example'), init,
  ));
  if (transport === 'relay') {
    adoptRelayTunnel({ relayUrl: 'wss://relay.example', serverId: 'remote-host', hostEncPubJwk: {} }, {
      fetch: tunnelFetch, close: () => {}, getStatus: () => ({ state: 'connected' }), subscribeStatus: () => () => {},
      openWebSocket: () => { throw new Error('unused'); },
    });
  }
  expect(await opencodeClient.getFilesystemHome()).toBe('/remote/home');
  expect(await opencodeClient.createDirectory(requestedDirectory)).toEqual({ success: true, path: requestedDirectory });
  expect((await opencodeClient.listLocalDirectory(requestedDirectory))[0].path).toBe(requestedDirectory);
  expect(nativeFetch).toHaveBeenCalledTimes(transport === 'direct' ? 3 : 0);
  expect(tunnelFetch).toHaveBeenCalledTimes(transport === 'relay' ? 3 : 0);
});
