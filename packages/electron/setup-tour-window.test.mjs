import { EventEmitter } from 'node:events';
import { expect, test, vi } from 'vitest';
import { createSetupTourWindowHost, requiresStartupSetupTour } from './setup-tour-window.mjs';

function fixture() {
  const windows = [];
  class Window extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.id = windows.push(this);
      this.webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() });
    }
    loadURL = vi.fn().mockResolvedValue(null);
    isDestroyed = () => Boolean(this.destroyed);
    isMinimized = () => false;
    show = vi.fn();
    focus = vi.fn();
    close = () => { this.destroyed = true; this.emit('closed'); };
    destroy = () => this.close();
    static fromWebContents = (contents) => windows.find((window) => window.webContents === contents);
  }

  const owner = new Window();
  owner.__yuriLabel = 'main';
  const host = createSetupTourWindowHost({
    BrowserWindow: Window,
    shell: { openExternal: vi.fn() },
    authorize: (event) => event.trusted,
    fromOwner: () => ({ url: 'yuri-ui://app/index.html', runtime: { apiBaseUrl: 'https://host.example.test' } }),
  });
  const invoke = (window, action, input) => host.dispatch({ sender: window.webContents, trusted: true }, action, input);
  return { owner, windows, host, invoke };
}

test('opens one native guide for the workspace and returns the draft action to its owner', async () => {
  const { owner, windows, invoke } = fixture();
  const result = invoke(owner, 'open', { directory: '/project', runtimeKey: 'host:test' });
  const guide = windows[1];
  expect(guide.options.show).toBe(false);
  expect(guide.options.parent).toBeUndefined();
  expect(guide.loadURL).toHaveBeenCalledExactlyOnceWith('yuri-ui://app/index.html');
  expect(guide.__yuriRuntimeConfig.apiBaseUrl).toBe('https://host.example.test');
  expect(invoke(guide, 'context')).toEqual({ directory: '/project', runtimeKey: 'host:test' });
  expect(invoke(owner, 'open')).toBe(result);
  expect(windows).toHaveLength(2);
  invoke(guide, 'ready');
  expect(guide.show).toHaveBeenCalledOnce();
  const action = { kind: 'chat', initialPrompt: 'Set up my project', importHistory: false };
  invoke(guide, 'finish', action);
  expect(owner.focus).toHaveBeenCalledOnce();
  await expect(result).resolves.toEqual(action);
});

test('retires the guide on full workspace navigation and rejects non-application callers', async () => {
  const { owner, windows, host, invoke } = fixture();
  expect(() => host.dispatch({ sender: owner.webContents }, 'open')).toThrow('desktop application frame');
  const result = invoke(owner, 'open', { runtimeKey: 'host:test' });
  const guide = windows[1];
  owner.webContents.emit('did-start-navigation', { isMainFrame: true, isInPlace: true });
  expect(guide.isDestroyed()).toBe(false);
  owner.webContents.emit('did-start-navigation', { isMainFrame: true, isInPlace: false });
  expect(guide.isDestroyed()).toBe(true);
  await expect(result).resolves.toBeNull();
});

test('rejects a guide with a mismatched runtime and lets its workspace open a new guide', async () => {
  const { owner, windows, invoke } = fixture();
  const result = invoke(owner, 'open', { runtimeKey: 'host:test' });
  const guide = windows[1];
  invoke(guide, 'finish', { kind: 'unavailable' });
  await expect(result).rejects.toThrow('lost its workspace runtime');
  expect(guide.show).not.toHaveBeenCalled();
  expect(guide.isDestroyed()).toBe(true);

  const reopened = invoke(owner, 'open', { runtimeKey: 'host:test' });
  expect(windows).toHaveLength(3);
  invoke(windows[2], 'finish');
  await expect(reopened).resolves.toBeNull();
});

test('startup guide waits for native verification and leaves itself available when verification fails', async () => {
  const { windows, host, invoke } = fixture();
  const complete = vi.fn().mockRejectedValueOnce(new Error('OpenCode is not ready')).mockResolvedValueOnce(undefined);
  const result = host.openStartup(complete);
  const guide = windows[1];
  expect(invoke(guide, 'context')).toEqual({ directory: null, runtimeKey: 'local', firstRun: true });
  invoke(guide, 'ready');
  expect(() => invoke(guide, 'finish')).toThrow('Complete startup');
  const action = { kind: 'chat', initialPrompt: 'Set up my project', importHistory: false };
  await expect(invoke(guide, 'finish', action)).rejects.toThrow('OpenCode is not ready');
  expect(guide.isDestroyed()).toBe(false);
  await invoke(guide, 'finish', action);
  await expect(result).resolves.toEqual(action);
});

test('closing the first-run window does not complete setup', async () => {
  const { windows, host } = fixture();
  const complete = vi.fn();
  const result = host.openStartup(complete);
  windows[1].close();
  await expect(result).resolves.toBeNull();
  expect(complete).not.toHaveBeenCalled();
});

test('startup enrollment is limited to a fresh desktop profile', () => {
  expect(requiresStartupSetupTour({})).toBe(true);
  expect(requiresStartupSetupTour({ projects: [] })).toBe(true);
  expect(requiresStartupSetupTour({ projects: null })).toBe(false);
  expect(requiresStartupSetupTour({ projects: [{ path: '/existing' }] })).toBe(false);
  expect(requiresStartupSetupTour({ desktopInitialHostChoiceCompleted: true })).toBe(false);
  expect(requiresStartupSetupTour({ desktopDefaultHostId: 'local' })).toBe(false);
  expect(requiresStartupSetupTour({ desktopWindowState: { width: 1200, height: 800 } })).toBe(false);
});
