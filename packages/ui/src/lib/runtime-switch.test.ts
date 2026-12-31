import { describe, expect, test } from 'vitest';
import { getRuntimeApiBaseUrl, getRuntimeGeneration, getRuntimeKey, getRuntimeTransportIdentity, isRuntimeEndpointIdentityChange, isRuntimeInstanceChange, switchRuntimeEndpoint } from './runtime-switch';
import { clearRuntimeUrlAuthToken, setRuntimeExtraHeaders } from './runtime-auth';

describe('runtime endpoint switching', () => {
  test('reads same-origin identity without repeatedly constructing invalid URLs and observes later injection', () => {
    const originalURL = globalThis.URL;
    const injected = Object.getOwnPropertyDescriptor(window, '__YURI_API_BASE_URL__');
    let emptyUrlConstructions = 0;
    globalThis.URL = new Proxy(originalURL, {
      construct(target, args: ConstructorParameters<typeof URL>) {
        if (args[0] === '') emptyUrlConstructions += 1;
        return Reflect.construct(target, args);
      },
    });
    try {
      Object.defineProperty(window, '__YURI_API_BASE_URL__', { configurable: true, writable: true, value: '' });
      for (let index = 0; index < 1000; index += 1) {
        expect(getRuntimeKey()).toBe('url:default');
        expect(getRuntimeTransportIdentity()).toBe('direct:url:default');
      }
      expect(emptyUrlConstructions).toBe(0);
      Reflect.set(window, '__YURI_API_BASE_URL__', 'https://injected.example/api/?query=ignored#hash');
      expect(getRuntimeKey()).toBe('url:https://injected.example/api');
      expect(getRuntimeTransportIdentity()).toBe('direct:url:https://injected.example/api');
      Reflect.set(window, '__YURI_API_BASE_URL__', '');
      expect(getRuntimeKey()).toBe('url:default');
      expect(getRuntimeTransportIdentity()).toBe('direct:url:default');
    } finally {
      globalThis.URL = originalURL;
      if (injected) Object.defineProperty(window, '__YURI_API_BASE_URL__', injected);
      else Reflect.deleteProperty(window, '__YURI_API_BASE_URL__');
    }
  });

  test('does not classify credential refreshes on the same runtime as an identity change', () => {
    expect(isRuntimeEndpointIdentityChange({
      apiBaseUrl: 'http://127.0.0.1:57123/',
      previousApiBaseUrl: 'http://127.0.0.1:57123',
      runtimeKey: 'local',
      previousRuntimeKey: 'local',
    })).toBe(false);
    expect(isRuntimeEndpointIdentityChange({
      apiBaseUrl: 'https://remote.example',
      previousApiBaseUrl: 'http://127.0.0.1:57123',
      runtimeKey: 'remote',
      previousRuntimeKey: 'local',
    })).toBe(true);
  });

  test('does not classify direct-runtime key aliases on the same endpoint as a transport change', () => {
    expect(isRuntimeEndpointIdentityChange({
      apiBaseUrl: 'http://127.0.0.1:57123',
      previousApiBaseUrl: 'http://127.0.0.1:57123',
      runtimeKey: 'local',
      previousRuntimeKey: 'url:http://127.0.0.1:57123',
    })).toBe(false);
  });

  test('still classifies relay transport changes that reuse the UI endpoint', () => {
    expect(isRuntimeEndpointIdentityChange({
      apiBaseUrl: 'yuri-ui://app',
      previousApiBaseUrl: 'yuri-ui://app',
      runtimeKey: 'relay-b',
      previousRuntimeKey: 'relay-a',
      transportIdentityChanged: true,
    })).toBe(true);
  });

  test('classifies instance changes by runtimeKey, not LAN⇄relay transport swaps', () => {
    expect(isRuntimeInstanceChange({
      apiBaseUrl: 'https://app.example',
      previousApiBaseUrl: 'https://app.example',
      runtimeKey: 'relay:server-b@wss://relay.example',
      previousRuntimeKey: 'relay:server-a@wss://relay.example',
      transportIdentityChanged: true,
    })).toBe(true);
    expect(isRuntimeInstanceChange({
      apiBaseUrl: 'https://app.example',
      previousApiBaseUrl: 'http://192.168.1.20:8787',
      runtimeKey: 'relay:server-a@wss://relay.example',
      previousRuntimeKey: 'relay:server-a@wss://relay.example',
      transportIdentityChanged: true,
    })).toBe(false);
  });

  test('does not broadcast or remint auth for an equivalent endpoint switch', async () => {
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const previousFetch = globalThis.fetch;
    const dispatched: Event[] = [];
    const runtimeWindow = {
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: (event: Event) => {
        dispatched.push(event);
        return true;
      },
    };
    let fetchCalls = 0;

    try {
      clearRuntimeUrlAuthToken();
      setRuntimeExtraHeaders(null);
      globalThis.fetch = (async () => {
        fetchCalls += 1;
        return Response.json({ token: 'url-token', expiresAt: Date.now() + 60_000 });
      }) as typeof fetch;
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: runtimeWindow,
      });

      const endpoint = {
        apiBaseUrl: 'https://same.example/api',
        clientToken: 'client-token',
        runtimeKey: 'same-runtime',
        requestHeaders: { 'X-Workspace': 'one', Authorization: 'custom' },
        relay: null,
      };
      switchRuntimeEndpoint(endpoint);
      await Promise.resolve();
      switchRuntimeEndpoint({
        ...endpoint,
        requestHeaders: { Authorization: 'custom', 'x-workspace': 'one' },
      });
      await Promise.resolve();

      expect(dispatched).toHaveLength(1);
      expect(fetchCalls).toBe(1);
    } finally {
      globalThis.fetch = previousFetch;
      clearRuntimeUrlAuthToken();
      setRuntimeExtraHeaders(null);
      if (previousWindow) {
        Object.defineProperty(globalThis, 'window', previousWindow);
      } else {
        Reflect.deleteProperty(globalThis, 'window');
      }
    }
  });

  test('does not throw when Electron preload globals are read-only', () => {
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const previousFetch = globalThis.fetch;
    const runtimeWindow = {
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => true,
    };

    try {
      clearRuntimeUrlAuthToken();
      setRuntimeExtraHeaders(null);
      globalThis.fetch = (async () => new Response(JSON.stringify({ token: 'url-token', expiresAt: Date.now() + 60_000 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
      Object.defineProperty(runtimeWindow, '__YURI_API_BASE_URL__', {
        configurable: true,
        value: 'http://127.0.0.1:3000',
        writable: false,
      });
      Object.defineProperty(runtimeWindow, '__YURI_CLIENT_TOKEN__', {
        configurable: true,
        value: '',
        writable: false,
      });
      Object.defineProperty(runtimeWindow, '__YURI_RUNTIME_HEADERS__', {
        configurable: true,
        value: {},
        writable: false,
      });
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: runtimeWindow,
      });

      let thrown: unknown = null;
      try {
        switchRuntimeEndpoint({
          apiBaseUrl: 'https://remote.example',
          clientToken: 'client-token',
          requestHeaders: null,
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeNull();
      expect(getRuntimeApiBaseUrl()).toBe('https://remote.example');
    } finally {
      globalThis.fetch = previousFetch;
      clearRuntimeUrlAuthToken();
      setRuntimeExtraHeaders(null);
      if (previousWindow) {
        Object.defineProperty(globalThis, 'window', previousWindow);
      } else {
        Reflect.deleteProperty(globalThis, 'window');
      }
    }
  });

  test('keeps transport identity and generation across credential and key aliases', () => {
    switchRuntimeEndpoint({ apiBaseUrl: 'https://identity.example/api/', clientToken: 'first', runtimeKey: 'first-key' });
    const identity = getRuntimeTransportIdentity();
    const generation = getRuntimeGeneration();

    switchRuntimeEndpoint({
      apiBaseUrl: 'https://identity.example/api',
      clientToken: 'second',
      runtimeKey: 'second-key',
      requestHeaders: { Authorization: 'second', 'X-Workspace': 'two' },
    });

    expect(getRuntimeTransportIdentity()).toBe(identity);
    expect(getRuntimeGeneration()).toBe(generation);
  });

  test('rejects retired relay descriptors before changing runtime or credentials', () => {
    switchRuntimeEndpoint({ apiBaseUrl: 'https://generation-a.example' });
    const directGeneration = getRuntimeGeneration();
    switchRuntimeEndpoint({ apiBaseUrl: 'https://generation-b.example' });
    expect(getRuntimeGeneration()).toBe(directGeneration + 1);
    const key = getRuntimeKey();
    const transport = getRuntimeTransportIdentity();
    expect(() => switchRuntimeEndpoint({
      apiBaseUrl: 'yuri-ui://app',
      runtimeKey: 'historical-host',
      relay: { relayUrl: 'wss://relay.example', serverId: 'server-a', hostEncPubJwk: {} },
    })).toThrow('private_relay_retired');
    expect(getRuntimeGeneration()).toBe(directGeneration + 1);
    expect(getRuntimeKey()).toBe(key);
    expect(getRuntimeTransportIdentity()).toBe(transport);
    expect(getRuntimeApiBaseUrl()).toBe('https://generation-b.example');
    switchRuntimeEndpoint({ apiBaseUrl: 'https://generation-reset.example' });
  });
});
