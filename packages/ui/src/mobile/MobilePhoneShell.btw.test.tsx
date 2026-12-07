import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const api = vi.hoisted(() => ({
  generateSessionAside: vi.fn(),
  setDirectory: vi.fn(),
  getDirectory: vi.fn(() => null),
  getFilesystemHome: vi.fn(async () => ({ data: null })),
  getSystemInfo: vi.fn(async () => ({ data: null })),
}));
vi.mock('@/lib/opencode/client', () => ({ opencodeClient: api }));
vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/icon/Icon', () => ({ Icon: () => null }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ SimpleMarkdownRenderer: ({ content }: { content: string }) => <div data-markdown>{content}</div> }));
vi.mock('@/components/ui', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/sync/session-ui-store', async () => {
  const { create } = await import('zustand');
  return { useSessionUIStore: create(() => ({
    currentSessionId: null,
    getDirectoryForSession: () => null,
    setCurrentSession: async () => undefined,
  })) };
});
vi.mock('@/queries/assistantQueries', () => ({
  useAssistantUnreadTotal: () => 0,
  useAssistantWorking: () => false,
  useScheduledNavigationWorking: () => false,
  useAssistantSnapshotQuery: () => ({ data: null }),
}));
vi.mock('@/lib/iosNativeUi', () => ({ useIosNativeUiEnabled: () => false }));
vi.mock('./useNativeIosTabBar', () => ({ useNativeIosTabBar: () => 'web' }));
vi.mock('@/lib/native-ios-composer-session', () => ({
  nativeIosComposerSession: { shutdown: () => undefined, conceal: () => undefined, reveal: () => undefined },
}));
vi.mock('./projects', () => ({ MobileProjectsHomeContainer: () => null }));
vi.mock('./assistant/MobileAssistantTab', () => ({ MobileAssistantTab: () => null }));
vi.mock('./scheduled/MobileScheduledTab', () => ({ MobileScheduledTab: () => null }));
vi.mock('./settings/MobileSettingsTab', () => ({ MobileSettingsTab: () => null }));
vi.mock('@/components/assistants/AssistantView', () => ({ AssistantView: () => null }));
// The side conversation body has its own tests (BtwPanel.test.tsx); this file only checks navigation.
vi.mock('@/components/layout/BtwPanel', () => ({ BtwPanel: () => <div data-btw-composer><textarea /></div> }));

import { MobilePhoneShell } from './MobilePhoneShell';
import { isPhoneBtwScopeOpen, pushPhoneBtw, useMobileNavigationStore } from './useMobileNavigationStore';
import { mobileBackNavigationCoordinator } from './mobileBackNavigation';
import { resetSessionBtwStoreForRuntimeSwitch, useSessionBtwStore } from '@/stores/useSessionBtwStore';
import { useSessionNavigationStore } from '@/stores/useSessionNavigationStore';
import { useSessionUIStore } from '@/sync/session-ui-store';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const target = { sessionId: 'ses_1', directory: '/repo' };

describe('phone /btw page', () => {
  let host: HTMLDivElement;
  let root: Root;
  let systemBack: (() => boolean) | null;
  const registerBack = (handler: (() => boolean) | null) => { systemBack = handler; };
  const renderShell = () => root.render(<MobilePhoneShell
    onAddProject={() => undefined}
    onEnableAssistants={() => undefined}
    registerSecondaryBackHandler={registerBack}
    renderChat={(chat) => <div data-chat-active={String(chat.active)} />}
  />);

  beforeEach(() => {
    vi.clearAllMocks();
    api.generateSessionAside.mockImplementation(() => new Promise(() => {}));
    resetSessionBtwStoreForRuntimeSwitch();
    useMobileNavigationStore.getState().reset();
    useSessionUIStore.setState({ currentSessionId: null });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    systemBack = null;
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    useMobileNavigationStore.getState().reset();
    resetSessionBtwStoreForRuntimeSwitch();
  });

  test('only the mounted phone shell with an open chat page accepts the push', async () => {
    useMobileNavigationStore.getState().openSession(target);
    expect(pushPhoneBtw(target)).toBe(false);
    useMobileNavigationStore.getState().closeSecondary();
    await act(async () => renderShell());
    expect(pushPhoneBtw(target)).toBe(false);
  });

  test('projects the claimed session before the draft navigation mirror catches up', async () => {
    useMobileNavigationStore.setState({ secondary: { kind: 'draft' } });
    const projected: { authoritative: string | null; sessionId: string; viewKey: string }[] = [];
    await act(async () => root.render(<MobilePhoneShell
      onAddProject={() => undefined}
      onEnableAssistants={() => undefined}
      renderChat={(chat) => {
        const authoritative = useSessionUIStore.getState().currentSessionId;
        projected.push({ authoritative, sessionId: chat.sessionId, viewKey: chat.viewKey });
        return authoritative && !chat.sessionId ? null : <textarea />;
      }}
    />));
    const textarea = host.querySelector('textarea');
    expect(textarea).not.toBeNull();
    await act(async () => useSessionUIStore.setState({ currentSessionId: 'claimed-session' }));
    expect(projected.filter((chat) => chat.authoritative === 'claimed-session')).toEqual(
      expect.arrayContaining([expect.objectContaining({ sessionId: 'claimed-session', viewKey: 'chat-primary' })]),
    );
    expect(projected.some((chat) => chat.authoritative === 'claimed-session' && !chat.sessionId)).toBe(false);
    expect(host.querySelector('textarea')).toBe(textarea);
  });

  test('remote chat secondary never materializes the retained Hub session, and Back only clears the remote bridge', async () => {
    useSessionUIStore.setState({ currentSessionId: 'hub-session' });
    const localSelect = vi.spyOn(useSessionUIStore.getState(), 'setCurrentSession');
    useSessionNavigationStore.getState().openRemoteSession({ id: 'remote-project', hostId: 'remote-host', path: '/remote' }, { hubId: 'hub', hostId: 'remote-host', directory: '/remote' }, 'same-id');
    useMobileNavigationStore.getState().openRemoteProject();
    await act(async () => renderShell());
    expect(useMobileNavigationStore.getState().secondary).toEqual({ kind: 'draft' });
    expect(useSessionNavigationStore.getState().remoteSession?.sessionId).toBe('same-id');
    expect(localSelect).not.toHaveBeenCalled();
    await act(async () => { expect(systemBack?.()).toBe(true); });
    expect(useSessionNavigationStore.getState().remoteSession).toBeNull();
    expect(useSessionUIStore.getState().currentSessionId).toBe('hub-session');
    expect(localSelect).not.toHaveBeenCalled();
    localSelect.mockRestore();
  });

  test('remote parent Back invokes the Host callback without inserting the parent into the local navigation mirror', async () => {
    useSessionUIStore.setState({ currentSessionId: 'hub-session' });
    const localSelect = vi.spyOn(useSessionUIStore.getState(), 'setCurrentSession');
    const location = { hubId: 'hub', hostId: 'remote-host', directory: '/remote' };
    const project = { id: 'remote-project', hostId: 'remote-host', path: '/remote' };
    useSessionNavigationStore.getState().openRemoteSession(project, location, 'remote-child');
    useMobileNavigationStore.getState().openRemoteProject();
    const onSelect = vi.fn(() => useSessionNavigationStore.getState().openRemoteSession(project, location, 'remote-parent'));
    await act(async () => root.render(<MobilePhoneShell onAddProject={() => {}} onEnableAssistants={() => {}}
      parentSessionTarget={{ id: 'remote-parent', directory: '/remote', onSelect }} registerSecondaryBackHandler={registerBack}
      renderChat={() => <div data-remote-chat />} />));
    await act(async () => { expect(systemBack?.()).toBe(true); });
    expect(onSelect).toHaveBeenCalledOnce();
    expect(useSessionNavigationStore.getState().remoteSession?.sessionId).toBe('remote-parent');
    expect(useMobileNavigationStore.getState().secondary).toEqual({ kind: 'draft' });
    expect(useSessionUIStore.getState().currentSessionId).toBe('hub-session');
    expect(localSelect).not.toHaveBeenCalled();
    localSelect.mockRestore();
  });

  test.each(['header', 'system', 'gesture'] as const)('pushes above the chat page; %s Back returns and clears the side conversation', async (backKind) => {
    await act(async () => renderShell());
    await act(async () => { useMobileNavigationStore.getState().openSession(target); });
    const chat = host.querySelector<HTMLElement>('[data-chat-active]')!;
    await act(async () => { expect(pushPhoneBtw(target)).toBe(true); });
    await act(async () => { await vi.dynamicImportSettled(); });

    const pages = host.querySelectorAll<HTMLElement>('[data-mobile-secondary-page]');
    expect(pages).toHaveLength(2);
    expect(pages[0].getAttribute('inert')).not.toBeNull();
    expect(pages[1].querySelector('[data-btw-composer] textarea')).not.toBeNull();
    expect(chat.dataset.chatActive).toBe('false');
    expect(isPhoneBtwScopeOpen(target)).toBe(true);
    expect(api.generateSessionAside).not.toHaveBeenCalled();
    expect(mobileBackNavigationCoordinator.getTopRoute()?.id).toBe('mobile-secondary:chat-btw');

    await act(async () => { void useSessionBtwStore.getState().ask(target, 'Why?'); });
    const signal = api.generateSessionAside.mock.calls[0][0].signal as AbortSignal;
    await act(async () => {
      if (backKind === 'header') {
        pages[1].querySelector<HTMLButtonElement>('[aria-label="header.actions.backAria"]')!.click();
      } else if (backKind === 'system') {
        expect(systemBack?.()).toBe(true);
      } else {
        expect(mobileBackNavigationCoordinator.backImmediately('root')).toBe(true);
      }
    });

    expect(host.querySelectorAll('[data-mobile-secondary-page]')).toHaveLength(1);
    expect(host.querySelector('[data-chat-active]')).toBe(chat);
    expect(chat.dataset.chatActive).toBe('true');
    expect(useMobileNavigationStore.getState().secondary).toMatchObject({ kind: 'chat' });
    expect(isPhoneBtwScopeOpen(target)).toBe(false);
    expect(signal.aborted).toBe(true);
    expect(useSessionBtwStore.getState().entries).toEqual({});
  });

  test('leaving the chat page drops the btw page and clears its conversation', async () => {
    await act(async () => renderShell());
    await act(async () => {
      useMobileNavigationStore.getState().openSession(target);
      pushPhoneBtw(target);
      void useSessionBtwStore.getState().ask(target, 'Why?');
    });
    await act(async () => useMobileNavigationStore.getState().setActiveTab('projects'));
    expect(useSessionBtwStore.getState().entries).toEqual({});
    expect(api.generateSessionAside.mock.calls[0][0].signal.aborted).toBe(true);
  });

  test('remote session secondary (draft host) also pushes the /btw page and clears its host-scoped conversation on Back', async () => {
    const remoteGenerate = vi.fn<({ signal }: { signal: AbortSignal }) => Promise<never>>(() => new Promise(() => {}));
    const remoteHost = {
      key: 'hub:remote-host:/remote',
      location: { hubId: 'hub', hostId: 'remote-host', directory: '/remote' },
      sdk: () => ({}),
      service: () => ({ applySendSelection: async () => {}, generateSessionAside: remoteGenerate }),
    } as unknown as import('@/lib/remote-projects/registry').HostRuntimeEntry;
    const remoteTarget = { sessionId: 'remote-ses', directory: '/remote', host: remoteHost };
    useSessionNavigationStore.getState().openRemoteSession(
      { id: 'remote-project', hostId: 'remote-host', path: '/remote' },
      remoteHost.location,
      'remote-ses',
    );
    useMobileNavigationStore.getState().openRemoteProject();
    await act(async () => renderShell());
    await act(async () => { expect(pushPhoneBtw(remoteTarget)).toBe(true); });
    await act(async () => { await vi.dynamicImportSettled(); });

    const pages = host.querySelectorAll<HTMLElement>('[data-mobile-secondary-page]');
    expect(pages).toHaveLength(2);
    expect(isPhoneBtwScopeOpen(remoteTarget)).toBe(true);
    await act(async () => { void useSessionBtwStore.getState().ask(remoteTarget, 'Remote why?'); });
    const signal = remoteGenerate.mock.calls[0][0].signal;
    await act(async () => { expect(systemBack?.()).toBe(true); });

    expect(host.querySelectorAll('[data-mobile-secondary-page]')).toHaveLength(1);
    expect(isPhoneBtwScopeOpen(remoteTarget)).toBe(false);
    expect(signal.aborted).toBe(true);
    expect(useSessionBtwStore.getState().entries).toEqual({});
  });
});
