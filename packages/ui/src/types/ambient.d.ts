declare module 'bun:test' {
  export {
    afterAll,
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    test,
    vi,
  } from 'vitest';

  export const mock: {
    <T extends (...args: never[]) => unknown>(implementation?: T): ReturnType<typeof import('vitest').vi.fn<T>>;
    module: (id: string, factory?: () => Record<string, unknown>) => void;
    restore: () => void;
    clearAllMocks: () => void;
  };

  export const spyOn: typeof import('vitest').vi.spyOn;
}

interface Window {
  __zustand_config_store__?: {
    getState?: () => {
      settingsMessageStreamTransport?: 'auto' | 'ws' | 'sse';
      setSettingsMessageStreamTransport: (mode: 'auto' | 'ws' | 'sse') => void;
      [key: string]: unknown;
    };
  };
}
