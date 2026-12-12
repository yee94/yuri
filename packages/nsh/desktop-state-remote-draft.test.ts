import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project, RemoteProjectDraftTarget } from './model';

const storageMap = vi.hoisted(() => new Map<string, string>());

const nshStub = vi.hoisted(() => {
  const makeSignal = <T>(initial: T) => {
    let value = initial;
    const fn = (() => value) as (() => T) & {
      set: (next: T) => void;
      update: (updater: (prev: T) => T) => void;
    };
    fn.set = (next: T) => {
      value = next;
    };
    fn.update = (updater: (prev: T) => T) => {
      value = updater(value);
    };
    return fn;
  };
  return {
    signal: makeSignal,
    computed: <T>(fn: () => T) => fn,
    effect: () => {},
    cleanup: () => {},
    untracked: <T>(fn: () => T) => fn(),
    batch: (fn: () => void) => fn(),
    colorScheme: () => 'dark' as const,
    locale: () => 'zh-CN',
    setColorScheme: () => {},
    token: () => '#1a1a1a',
    platform: { os: 'macos', desktop: true },
    host: { params: { desktop: true }, on: () => () => {} },
    Storage: {
      getItem: async (key: string) => storageMap.get(key) ?? null,
      setItem: async (key: string, value: string) => {
        storageMap.set(key, value);
      },
    },
  };
});

vi.mock('nsh', () => nshStub);
vi.mock('./desktop-motion', () => ({
  desktopConfigureDisclosureLayout: () => {},
}));

import {
  desktopBumpRemoteCatalogSync,
  desktopOpenNewSession,
  desktopOpenSession,
  desktopResetForHostSwitch,
  desktopState,
  desktopWorkStatusFits,
} from './desktop-state';

describe('desktop work status layout', () => {
  it('reacts to available logical width and yields to the context panel', ({ onTestFinished }) => {
    const open = desktopState.sidebarOpen();
    const width = desktopState.sidebarWidth();
    const context = desktopState.contextPanelOpen();
    const os = nshStub.platform.os;
    onTestFinished(() => {
      nshStub.platform.os = os;
      desktopState.sidebarOpen.set(open);
      desktopState.sidebarWidth.set(width);
      desktopState.contextPanelOpen.set(context);
    });
    desktopState.sidebarOpen.set(true);
    desktopState.sidebarWidth.set(260);
    expect(desktopWorkStatusFits(1280)).toBe(false);
    nshStub.platform.os = 'windows';
    expect(desktopWorkStatusFits(1280)).toBe(true);
    desktopState.sidebarWidth.set(400);
    expect(desktopWorkStatusFits(1280)).toBe(false);
    desktopState.sidebarOpen.set(false);
    expect(desktopWorkStatusFits(1010)).toBe(true);
    expect(desktopWorkStatusFits(1009)).toBe(false);
    desktopState.contextPanelOpen.set(true);
    expect(desktopWorkStatusFits(1920)).toBe(false);
  });
});

const localProject: Project = { id: 'proj-local', name: 'Local', path: '/projects/local' };
const remoteProjectInfo: Project = { id: 'remote-proj-api', name: 'API', path: '/srv/api' };
const remoteTarget = { hubId: 'hub-1', hostId: 'host-1', instanceId: 'inst-1' };

const remoteDraft: RemoteProjectDraftTarget = {
  remote: remoteTarget,
  project: remoteProjectInfo,
  directory: '/srv/api',
  hostLabel: 'Build Box',
  hubProjectId: 'hub-proj-api',
};

describe('desktop-state remote new-session draft', () => {
  beforeEach(() => {
    storageMap.clear();
    desktopResetForHostSwitch();
  });

  it('opens a remote draft with project, directory and hub project focus', () => {
    desktopOpenNewSession(undefined, undefined, 'hello', remoteDraft);

    expect(desktopState.newSessionDraftOpen()).toBe(true);
    expect(desktopState.activeChat()).toBeNull();
    expect(desktopState.draftRemoteProject()).toEqual(remoteDraft);
    expect(desktopState.draftProject()).toEqual(remoteProjectInfo);
    expect(desktopState.draftDirectory()).toBe('/srv/api');
    expect(desktopState.draftDirectoryExplicit()).toBe(true);
    expect(desktopState.draftSourceSessionId()).toBeNull();
    expect(desktopState.draftInitialPrompt()).toBe('hello');
    expect(desktopState.activeProjectId()).toBe('hub-proj-api');
    expect(desktopState.sidebarFocusProjectId()).toBe('hub-proj-api');
  });

  it('prefers an explicit directory over the remote draft directory', () => {
    desktopOpenNewSession(undefined, '/srv/api/wt', undefined, remoteDraft);
    expect(desktopState.draftDirectory()).toBe('/srv/api/wt');
    expect(desktopState.draftRemoteProject()).toEqual(remoteDraft);
  });

  it('does not touch hub focus when the remote draft has no hubProjectId', () => {
    desktopOpenNewSession(undefined, undefined, undefined, { ...remoteDraft, hubProjectId: undefined });
    expect(desktopState.draftRemoteProject()?.project).toEqual(remoteProjectInfo);
    expect(desktopState.sidebarFocusProjectId()).toBeNull();
  });

  it('keeps the remote project and live directory on Cmd+N while viewing a remote session', () => {
    desktopOpenSession({
      kind: 'session',
      id: 'ses_remote_1',
      title: 'Remote session',
      directory: '/srv/api/wt-feature',
      remote: remoteTarget,
      remoteProject: { ...remoteDraft, directory: '/srv/api/wt-feature', folderId: 'folder-1' },
    });

    desktopOpenNewSession();

    expect(desktopState.activeChat()).toBeNull();
    expect(desktopState.newSessionDraftOpen()).toBe(true);
    expect(desktopState.draftRemoteProject()).toEqual({
      ...remoteDraft,
      directory: '/srv/api/wt-feature',
      folderId: undefined,
    });
    expect(desktopState.draftProject()).toEqual(remoteProjectInfo);
    expect(desktopState.draftDirectory()).toBe('/srv/api/wt-feature');
    expect(desktopState.draftDirectoryExplicit()).toBe(true);
    expect(desktopState.draftSourceSessionId()).toBeNull();
    expect(desktopState.sidebarFocusProjectId()).toBe('hub-proj-api');
  });

  it('clears draftRemoteProject when opening a local project draft', () => {
    desktopOpenNewSession(undefined, undefined, undefined, remoteDraft);
    expect(desktopState.draftRemoteProject()).not.toBeNull();

    desktopOpenNewSession(localProject);

    expect(desktopState.draftRemoteProject()).toBeNull();
    expect(desktopState.draftProject()).toEqual(localProject);
    expect(desktopState.draftDirectory()).toBe('/projects/local');
    expect(desktopState.draftDirectoryExplicit()).toBe(false);
  });

  it('clears draftRemoteProject when opening a directory-only draft', () => {
    desktopOpenNewSession(undefined, undefined, undefined, remoteDraft);

    desktopOpenNewSession(undefined, '/projects/other');

    expect(desktopState.draftRemoteProject()).toBeNull();
    expect(desktopState.draftProject()).toBeNull();
    expect(desktopState.draftDirectory()).toBe('/projects/other');
    expect(desktopState.draftDirectoryExplicit()).toBe(true);
  });

  it('desktopBumpRemoteCatalogSync increments remoteCatalogSyncRevision monotonically', () => {
    const start = desktopState.remoteCatalogSyncRevision();
    desktopBumpRemoteCatalogSync();
    expect(desktopState.remoteCatalogSyncRevision()).toBe(start + 1);
    desktopBumpRemoteCatalogSync();
    desktopBumpRemoteCatalogSync();
    expect(desktopState.remoteCatalogSyncRevision()).toBe(start + 3);
  });
});
