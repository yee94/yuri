import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { DirectoryExplorerDialog } from './DirectoryExplorerDialog';
import { queryClient } from '@/lib/queryRuntime';
vi.mock('@/queries/remoteProjectQueries', () => ({
  useRemoteHostCatalog: () => ({
    data: fixture.remoteSupported && fixture.catalogKnown ? { supported: true, hubId: 'hub', hosts: fixture.hosts } : undefined,
    error: fixture.catalogError, isPending: fixture.catalogPending, refetch: fixture.refetchCatalog,
  }),
  supportsRemoteProjects: () => fixture.remoteSupported,
  getHostRuntimeRegistry: () => fixture.registry,
}));
vi.mock('./RemoteDirectoryExplorerDialog', () => ({
  RemoteDirectoryExplorerDialog: ({ hostId, machinePicker }: { hostId: string; machinePicker: React.ReactNode }) => <section data-remote-directory={hostId}>{machinePicker}</section>,
}));

const fixture = vi.hoisted(() => {
  const connectHost = vi.fn();
  return {
  mobile: false,
  remoteSupported: false,
  canManageDesktopHosts: false,
  catalogKnown: true,
  catalogPending: false,
  catalogError: null as Error | null,
  refetchCatalog: vi.fn(),
  connectHost,
  registry: { hubId: 'hub', connectHost, assertCurrent: vi.fn(), getHost: vi.fn() },
  setSettingsPage: vi.fn(),
  setSettingsDialogOpen: vi.fn(),
  setSettingsRemoteInstancesSelectedId: vi.fn(),
  hosts: [] as Array<{ id: string; name: string; state: string; available?: boolean }>,
  home: '/workspace',
  repositories: undefined as Array<{ path: string; branch: string }> | undefined,
  projects: [{ id: 'existing', path: '/workspace/Existing' }],
  identity: { id: 'default-identity', name: 'Default identity', authType: 'ssh', sshKey: 'fixture-key' },
  list: vi.fn(),
  clone: vi.fn(),
  create: vi.fn(),
  add: vi.fn(),
  createWorkspace: vi.fn(),
  updateWorkspacePaths: vi.fn(),
  openDraft: vi.fn(),
  openMobileDraft: vi.fn(),
  setDraftTarget: vi.fn(),
  requestAccess: vi.fn(),
  startAccessing: vi.fn(),
  toastError: vi.fn(),
  loadProfiles: vi.fn(),
  loadGlobal: vi.fn(),
  loadDefault: vi.fn(),
  };
});

vi.mock('@/stores/useDirectoryStore', () => ({
  useDirectoryStore: (selector: (state: { homeDirectory: string }) => unknown) => selector({ homeDirectory: fixture.home }),
}));
vi.mock('@/stores/useProjectsStore', () => ({
  useProjectsStore: (selector: (state: {
    projects: typeof fixture.projects; addProject: typeof fixture.add; createWorkspace: typeof fixture.createWorkspace;
    updateWorkspacePaths: typeof fixture.updateWorkspacePaths;
  }) => unknown) => selector({ projects: fixture.projects, addProject: fixture.add, createWorkspace: fixture.createWorkspace, updateWorkspacePaths: fixture.updateWorkspacePaths }),
}));
vi.mock('@/stores/useUIStore', () => ({ useUIStore: { getState: () => ({
  setSettingsPage: fixture.setSettingsPage,
  setSettingsDialogOpen: fixture.setSettingsDialogOpen,
  setSettingsRemoteInstancesSelectedId: fixture.setSettingsRemoteInstancesSelectedId,
}) } }));
vi.mock('@/stores/useGitIdentitiesStore', () => ({
  useGitIdentitiesStore: (selector: (state: {
    profiles: Array<typeof fixture.identity>; globalIdentity: null; defaultGitIdentityId: string;
    loadProfiles: typeof fixture.loadProfiles; loadGlobalIdentity: typeof fixture.loadGlobal; loadDefaultGitIdentityId: typeof fixture.loadDefault;
  }) => unknown) => selector({
    profiles: [fixture.identity], globalIdentity: null, defaultGitIdentityId: fixture.identity.id,
    loadProfiles: fixture.loadProfiles, loadGlobalIdentity: fixture.loadGlobal, loadDefaultGitIdentityId: fixture.loadDefault,
  }),
}));
vi.mock('@/sync/session-ui-store', () => ({
  useSessionUIStore: { getState: () => ({
    newSessionDraft: { open: true }, openNewSessionDraft: fixture.openDraft, setNewSessionDraftTarget: fixture.setDraftTarget,
  }) },
}));
vi.mock('@/mobile/useMobileNavigationStore', () => ({
  useMobileNavigationStore: { getState: () => ({ openDraft: fixture.openMobileDraft }) },
}));
vi.mock('@/hooks/useFileSystemAccess', () => ({
  useFileSystemAccess: () => ({ isDesktop: !fixture.mobile, requestAccess: fixture.requestAccess, startAccessing: fixture.startAccessing }),
}));
vi.mock('@/lib/device', () => ({ useDeviceInfo: () => ({ isMobile: fixture.mobile }) }));
vi.mock('@/lib/desktop', () => ({ canManageDesktopHosts: () => fixture.canManageDesktopHosts, isDesktopLocalOriginActive: () => !fixture.mobile }));
vi.mock('@/lib/runtime-fetch', () => ({ runtimeFetch: async (path: string) => path === '/api/fs/recent-repositories'
  ? new Response(JSON.stringify({ repositories: fixture.repositories }), { status: fixture.repositories ? 200 : 501 })
  : new Response(JSON.stringify({ home: fixture.home })) }));
vi.mock('@/lib/opencode/client', () => ({ opencodeClient: {
  listLocalDirectory: fixture.list, cloneRepository: fixture.clone, createDirectory: fixture.create,
  getFilesystemHome: async () => fixture.home,
} }));
vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/ui', () => ({ toast: { error: fixture.toastError } }));
vi.mock('@/components/views/git/GitHeader', () => ({ IdentityDropdown: () => <button type="button" aria-label="fixture-identity">Identity</button> }));
vi.mock('@/components/icon/Icon', () => ({ Icon: ({ name, className }: { name: string; className?: string }) => <span data-icon={name} className={className} /> }));
vi.mock('@/components/ui/dialog', () => ({
  Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) => open ? <>{children}</> : null,
  DialogContent: ({ className, children, presentation }: { className?: string; children: React.ReactNode; presentation?: string }) => <section className={`flex flex-col ${className}`} data-presentation={presentation} data-testid="directory-dialog">{children}</section>,
  DialogHeader: (props: React.HTMLAttributes<HTMLDivElement>) => <header {...props} />,
  DialogTitle: (props: React.HTMLAttributes<HTMLHeadingElement>) => <h2 {...props} />,
  DialogFooter: (props: React.HTMLAttributes<HTMLDivElement>) => <footer {...props} />,
}));
vi.mock('@/components/ui/MobileResizableSheet', () => ({
  MobileResizableSheet: ({ open, children, title, trailing, className }: {
    open: boolean; children: React.ReactNode; title: React.ReactNode; trailing: React.ReactNode; className?: string;
  }) => open ? <section className={className} data-testid="directory-mobile-sheet">
    <header className="flex min-h-10 items-center gap-2 px-4 pb-2"><div className="min-w-0 flex-1">{title}</div>{trailing}</header>
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-page-scroll-lock="true">{children}</div>
  </section> : null,
}));

describe.each([false, true])('DirectoryExplorerDialog interactions (mobile=%s)', (mobile) => {
  let root: Root;
  let container: HTMLDivElement;
  let open: boolean;
  let setOpen!: React.Dispatch<React.SetStateAction<boolean>>;

  const Host = ({ editProject }: { editProject?: { id: string; path: string; paths: string[] } }) => {
    const [value, setValue] = React.useState(true);
    open = value;
    setOpen = setValue;
    return <DirectoryExplorerDialog open={value} onOpenChange={setValue} editProject={editProject} />;
  };
  const mount = async () => { await act(async () => { root.render(<Host />); }); };
  const flushMutation = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); }); };
  const button = (key: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent === key)!;
  const pathInput = () => container.querySelector<HTMLInputElement>('input[aria-label="directoryExplorerDialog.pathInput.placeholder"]')!;
  const machinePicker = () => container.querySelector<HTMLSelectElement>('select[aria-label="remoteProjects.machine"]')!;
  const chooseHost = async (hostId: string) => {
    await act(async () => {
      const select = machinePicker();
      select.value = hostId;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
  };
  const fill = async (input: HTMLInputElement, value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    vi.clearAllMocks();
    vi.stubGlobal('requestAnimationFrame', () => 0);
    vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {});
    fixture.mobile = mobile;
    fixture.remoteSupported = false;
    fixture.canManageDesktopHosts = false;
    fixture.catalogKnown = true;
    fixture.catalogPending = false;
    fixture.catalogError = null;
    fixture.repositories = undefined;
    fixture.connectHost.mockReset().mockResolvedValue(undefined);
    fixture.registry.assertCurrent.mockReset();
    fixture.registry.getHost.mockImplementation((id: string) => fixture.hosts.find(host => host.id === id));
    fixture.hosts = [];
    fixture.list.mockImplementation(async (path: string) => path === '/workspace/' ? [
      { name: 'Code', path: '/workspace/Code', isDirectory: true },
      { name: 'Existing', path: '/workspace/Existing', isDirectory: true },
      { name: 'A very long directory name for checking truncation without shifting the add action', path: '/workspace/long', isDirectory: true },
      { name: '.hidden', path: '/workspace/.hidden', isDirectory: true },
      { name: 'file.txt', path: '/workspace/file.txt', isDirectory: false },
    ] : []);
    fixture.add.mockImplementation((path: string) => ({ id: 'added', path }));
    fixture.createWorkspace.mockImplementation(async (input: { paths?: string[]; label?: string }) => ({
      ok: true,
      project: { id: 'ws_new', path: input.paths?.[0] ?? '/workspace/.blank', paths: input.paths ?? [], label: input.label },
    }));
    fixture.updateWorkspacePaths.mockReset().mockResolvedValue({ ok: true });
    fixture.clone.mockResolvedValue({ path: '/workspace/cloned' });
    fixture.create.mockResolvedValue(undefined);
    fixture.requestAccess.mockResolvedValue({ success: true, path: '/selected' });
    fixture.startAccessing.mockResolvedValue({ success: true });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    queryClient.clear();
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test('keeps one surface with compact controls and no nested list card or help copy', async () => {
    await mount();
    expect(fixture.list).toHaveBeenCalledWith('/workspace/');
    expect(container.querySelectorAll('[data-directory-row]')).toHaveLength(3);
    expect(container.textContent).not.toContain('directoryExplorerDialog.description');
    expect(container.querySelectorAll('.yuri-directory-shortcuts [data-slot="kbd"][data-variant="hint"]')).toHaveLength(mobile ? 0 : 3);
    expect(container.textContent).not.toContain('directoryExplorerDialog.browse.directories');
    expect(container.querySelector('.yuri-directory-results')?.className).not.toMatch(/shadow|border|bg-/);
    expect(container.querySelector('.yuri-directory-list')).not.toBeNull();
    if (!mobile) expect(container.querySelector('.yuri-directory-dialog')?.getAttribute('data-presentation')).toBe('picker');
    if (process.env.YURI_TEST_EVIDENCE_DIR) {
      mkdirSync(process.env.YURI_TEST_EVIDENCE_DIR, { recursive: true });
      writeFileSync(join(process.env.YURI_TEST_EVIDENCE_DIR, `directory-${mobile ? 'mobile' : 'desktop'}.html`), container.innerHTML);
    }
  });

  test('edits existing directory grants in the same picker and saves their order without opening a draft', async () => {
    fixture.remoteSupported = true;
    fixture.catalogPending = true;
    fixture.catalogKnown = false;
    const editProject = { id: 'ws_edit', path: '/workspace/Existing', paths: ['/workspace/Existing', '/workspace/Code'] };
    await act(async () => root.render(<Host editProject={editProject} />));
    expect(container.querySelectorAll('.yuri-directory-chip')).toHaveLength(2);
    expect(container.textContent).not.toContain('workspace.create.namePlaceholder');
    expect(button('directoryExplorerDialog.toggle.multipleProjects')).toBeUndefined();
    expect(container.querySelector('[data-workspace-machine]')?.textContent).toContain('remoteProjects.local');
    expect(container.querySelector('[data-workspace-machine-hint]')?.textContent).toBe('workspace.paths.sameMachineHint');
    expect(pathInput()).not.toBeNull();
    await act(async () => button('workspace.paths.setPrimary').click());
    if (!mobile) {
      await act(async () => button('directoryExplorerDialog.actions.openInFinder').click());
      expect(fixture.startAccessing).toHaveBeenCalledWith('/selected');
    }
    expect(fixture.updateWorkspacePaths).not.toHaveBeenCalled();
    const paths = ['/workspace/Code', '/workspace/Existing', ...(!mobile ? ['/selected'] : [])];
    fixture.updateWorkspacePaths.mockResolvedValueOnce({ ok: false, error: 'Cannot edit directories' });
    await act(async () => button('projectEditDialog.actions.save').click());
    expect(fixture.toastError).toHaveBeenCalledWith('Cannot edit directories');
    expect(open).toBe(true);
    expect(container.querySelectorAll('.yuri-directory-chip')).toHaveLength(paths.length);
    await act(async () => button('projectEditDialog.actions.save').click());
    expect(fixture.updateWorkspacePaths).toHaveBeenLastCalledWith('ws_edit', { paths });
    expect(open).toBe(false);
    expect(fixture.createWorkspace).not.toHaveBeenCalled();
    expect(fixture.openDraft).not.toHaveBeenCalled();
    expect(fixture.openMobileDraft).not.toHaveBeenCalled();
  });

  test('discarding staged changes leaves the existing directory selection intact', async () => {
    const editProject = { id: 'ws_edit', path: '/workspace/Code', paths: ['/workspace/Code'] };
    await act(async () => root.render(<Host editProject={editProject} />));
    await act(async () => container.querySelector<HTMLButtonElement>('.yuri-directory-chip-remove')!.click());
    expect(container.querySelector('.yuri-directory-chip')).toBeNull();
    await act(async () => button('projectEditDialog.actions.cancel').click());
    expect(open).toBe(false);
    await act(async () => setOpen(true));
    expect(container.querySelector('.yuri-directory-chip')?.getAttribute('title')).toBe('/workspace/Code');
    expect(fixture.updateWorkspacePaths).not.toHaveBeenCalled();
  });

  test('starts with local browsing and opens a verified remote from the header selector', async () => {
    fixture.remoteSupported = true;
    fixture.hosts = [
      { id: 'remote', name: 'Remote machine', state: 'idle' },
      { id: 'locked', name: 'Locked machine', state: 'unauthorized' },
    ];
    await mount();
    expect(pathInput()).not.toBeNull();
    expect(machinePicker().value).toBe('');
    expect(machinePicker().querySelector<HTMLOptionElement>('option[value="locked"]')?.disabled).toBe(true);
    await chooseHost('remote');
    await flushMutation();
    expect(container.querySelector('[data-remote-directory]')?.getAttribute('data-remote-directory')).toBe('remote');
    expect(fixture.connectHost).toHaveBeenCalledExactlyOnceWith('remote', { verify: true });
    await chooseHost('');
    expect(pathInput()).not.toBeNull();
    expect(fixture.list).toHaveBeenCalledWith('/workspace/');
    expect(container.querySelector('[data-remote-directory]')).toBeNull();
  });

  test('without remote hosts keeps the existing local directory entry without extra steps or unsupported copy', async () => {
    fixture.remoteSupported = true;
    await mount();
    expect(pathInput()).not.toBeNull();
    expect(button('remoteProjects.next')).toBeUndefined();
    expect(container.textContent).not.toContain('remoteProjects.unsupported');
    expect(fixture.list).toHaveBeenCalledWith('/workspace/');
    expect(button('settings.remoteInstances.sidebar.actions.addSshInstance')).toBeUndefined();
    expect(container.textContent).not.toContain('remoteProjects.machine');
    expect(container.querySelector('header [data-directory-local-host]')?.textContent).toContain('remoteProjects.local');
    await act(async () => button('directoryExplorerDialog.toggle.multipleProjects').click());
    expect(container.querySelector('[data-workspace-machine]')?.textContent).toContain('remoteProjects.local');
    expect(container.querySelector('[data-workspace-machine-hint]')).not.toBeNull();
  });

  test('local desktop footer replaces cloning with the shared new SSH connection editor even without saved hosts', async () => {
    fixture.canManageDesktopHosts = true;
    fixture.remoteSupported = true;
    await mount();
    const addSsh = button('directoryExplorerDialog.actions.addSshInstance');
    expect(addSsh.closest('.yuri-directory-footer')).not.toBeNull();
    expect(button('directoryExplorerDialog.actions.cloneRepository')).toBeUndefined();
    expect(pathInput()).not.toBeNull();
    await act(async () => addSsh.click());
    expect(open).toBe(false);
    expect(fixture.setSettingsRemoteInstancesSelectedId).toHaveBeenCalledExactlyOnceWith('new');
    expect(fixture.setSettingsPage).toHaveBeenCalledExactlyOnceWith('remote-instances');
    expect(fixture.setSettingsDialogOpen).toHaveBeenCalledExactlyOnceWith(true);
    expect(fixture.clone).not.toHaveBeenCalled();
    expect(fixture.add).not.toHaveBeenCalled();
  });

  test.each(['idle', 'connecting', 'connected', 'degraded', 'offline'])('waits for the complete remote connection before entering directory selection (cached state=%s)', async (state) => {
    fixture.remoteSupported = true;
    fixture.hosts = [{ id: 'remote', name: 'Remote machine', state }];
    let connected!: () => void;
    fixture.connectHost.mockImplementation(() => new Promise<void>((resolve) => { connected = resolve; }));
    await mount();
    await chooseHost('remote');
    await chooseHost('remote');
    await flushMutation();
    expect(container.querySelector('[data-remote-directory]')).toBeNull();
    expect(fixture.connectHost).toHaveBeenCalledExactlyOnceWith('remote', { verify: true });
    expect(container.querySelector('[role="status"]')?.textContent).toBe('remoteProjects.state.connecting');
    await act(async () => connected());
    await flushMutation();
    expect(container.querySelector('[data-remote-directory]')?.getAttribute('data-remote-directory')).toBe('remote');
  });

  test('connection failure stays in the picker, exposes the error and permits an explicit retry', async () => {
    fixture.remoteSupported = true;
    fixture.hosts = [{ id: 'remote', name: 'Remote machine', state: 'offline' }];
    fixture.connectHost.mockRejectedValueOnce(new Error('remote_ssh_authentication_failed'));
    await mount();
    await chooseHost('remote');
    await flushMutation();
    expect(container.querySelector('[data-remote-directory]')).toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).not.toContain('remote_ssh_authentication_failed');
    const indicator = container.querySelector<HTMLButtonElement>('button[aria-label="remote_ssh_authentication_failed"]')!;
    expect(indicator.closest('header')).not.toBeNull();
    expect(indicator.querySelector('[data-icon="error-warning"]')).not.toBeNull();
    vi.unstubAllGlobals();
    await act(async () => indicator.focus());
    await flushMutation();
    expect(document.querySelector('[data-slot="tooltip-content"]')?.textContent).toContain('remote_ssh_authentication_failed');
    expect(document.querySelector('[data-slot="tooltip-content"]')?.parentElement?.className).toContain('z-[70]');
    expect(container.textContent).not.toContain('remote_ssh_authentication_failed');
    const retry = button('remoteProjects.retry');
    expect(retry.textContent).toBe('remoteProjects.retry');
    expect(retry.disabled).toBe(false);
    await act(async () => retry.click());
    await flushMutation();
    expect(fixture.connectHost).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-remote-directory]')?.getAttribute('data-remote-directory')).toBe('remote');
  });

  test('switching to local while connecting never lets a late remote result change the directory owner', async () => {
    fixture.remoteSupported = true;
    fixture.hosts = [{ id: 'remote', name: 'Remote machine', state: 'idle' }];
    let connected!: () => void;
    fixture.connectHost.mockImplementationOnce(() => new Promise<void>((resolve) => { connected = resolve; }));
    await mount();
    await chooseHost('remote');
    await chooseHost('');
    expect(pathInput()).not.toBeNull();
    await act(async () => connected());
    expect(container.querySelector('[data-remote-directory]')).toBeNull();
    expect(pathInput()).not.toBeNull();
    expect(fixture.connectHost).toHaveBeenCalledOnce();
  });

  test('leaving and reselecting the same remote cannot revive the original connection intent', async () => {
    fixture.remoteSupported = true;
    fixture.hosts = [{ id: 'remote', name: 'Remote machine', state: 'idle' }];
    let connected!: () => void;
    fixture.connectHost.mockImplementationOnce(() => new Promise<void>((resolve) => { connected = resolve; }));
    await mount();
    let reconnected!: () => void;
    fixture.connectHost.mockImplementationOnce(() => new Promise<void>((resolve) => { reconnected = resolve; }));
    await chooseHost('remote');
    await chooseHost('');
    await chooseHost('remote');
    await act(async () => connected());
    expect(container.querySelector('[data-remote-directory]')).toBeNull();
    expect(fixture.connectHost).toHaveBeenCalledTimes(2);
    await act(async () => reconnected());
    await flushMutation();
    expect(container.querySelector('[data-remote-directory]')?.getAttribute('data-remote-directory')).toBe('remote');
  });

  test('opening SSH settings cancels navigation intent even if the picker reopens before connection finishes', async () => {
    fixture.remoteSupported = true;
    fixture.canManageDesktopHosts = true;
    fixture.hosts = [{ id: 'remote', name: 'Remote machine', state: 'idle' }];
    let connected!: () => void;
    fixture.connectHost.mockImplementationOnce(() => new Promise<void>((resolve) => { connected = resolve; }));
    await mount();
    await chooseHost('remote');
    await act(async () => button('directoryExplorerDialog.actions.addSshInstance').click());
    expect(open).toBe(false);
    await act(async () => setOpen(true));
    await act(async () => connected());
    expect(container.querySelector('[data-remote-directory]')).toBeNull();
    expect(machinePicker().value).toBe('');
  });

  test('unmounted picker discards late connection completion', async () => {
    fixture.remoteSupported = true;
    fixture.hosts = [{ id: 'remote', name: 'Remote machine', state: 'idle' }];
    let connected!: () => void;
    fixture.connectHost.mockImplementationOnce(() => new Promise<void>((resolve) => { connected = resolve; }));
    await mount();
    await chooseHost('remote');
    await act(async () => root.render(null));
    await act(async () => connected());
    expect(container.querySelector('[data-remote-directory]')).toBeNull();
  });

  test('an inactive Hub rejects late connection completion without entering directories', async () => {
    fixture.remoteSupported = true;
    fixture.hosts = [{ id: 'remote', name: 'Remote machine', state: 'idle' }];
    let connected!: () => void;
    fixture.connectHost.mockImplementationOnce(() => new Promise<void>((resolve) => { connected = resolve; }));
    await mount();
    await chooseHost('remote');
    fixture.registry.assertCurrent.mockImplementation(() => { throw new Error('Inactive Hub registry'); });
    await act(async () => connected());
    await flushMutation();
    expect(container.querySelector('[data-remote-directory]')).toBeNull();
    expect(container.querySelector('button[aria-label="Inactive Hub registry"]')).not.toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  test('cold catalog discovery does not delay the local directory picker', async () => {
    fixture.remoteSupported = true;
    fixture.catalogKnown = false;
    fixture.catalogPending = true;
    await mount();
    expect(pathInput()).not.toBeNull();
    expect(button('remoteProjects.next')).toBeUndefined();
    expect(container.textContent).not.toContain('remoteProjects.machine');
    expect(container.querySelector('header [data-directory-local-host]')?.textContent).toContain('remoteProjects.local');
    expect(fixture.list).toHaveBeenCalledWith('/workspace/');
    fixture.catalogKnown = true;
    fixture.catalogPending = false;
    await mount();
    expect(pathInput()).not.toBeNull();
    expect(button('remoteProjects.next')).toBeUndefined();
    await act(async () => button('directoryExplorerDialog.actions.addProject').click());
    expect(fixture.add).toHaveBeenCalledWith('/workspace');
    expect(open).toBe(false);
  });

  test('catalog discovery adds the saved host selector while keeping local browsing', async () => {
    fixture.remoteSupported = true;
    fixture.catalogKnown = false;
    fixture.catalogPending = true;
    await mount();
    fixture.hosts = [{ id: 'saved', name: 'Saved workstation', state: 'offline' }];
    fixture.catalogKnown = true;
    fixture.catalogPending = false;
    await mount();
    expect(machinePicker().value).toBe('');
    expect(container.textContent).toContain('Saved workstation');
    expect(pathInput()).not.toBeNull();
    expect(fixture.connectHost).not.toHaveBeenCalled();
  });

  test('unavailable references do not count as another configured machine', async () => {
    fixture.remoteSupported = true;
    fixture.hosts = [{ id: 'removed', name: 'Removed workstation', state: 'offline', available: false }];
    await mount();
    expect(pathInput()).not.toBeNull();
    expect(button('remoteProjects.next')).toBeUndefined();
    expect(container.textContent).not.toContain('Removed workstation');
  });

  test('failed discovery preserves ordinary local browsing and exposes the failure without a machine step', async () => {
    fixture.remoteSupported = true;
    fixture.catalogKnown = false;
    fixture.catalogError = new Error('Machine catalog unavailable');
    await mount();
    expect(pathInput()).not.toBeNull();
    expect(container.querySelector('header button[aria-label="Machine catalog unavailable"]')).not.toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).not.toContain('Machine catalog unavailable');
    expect(button('remoteProjects.next')).toBeUndefined();
    expect(fixture.list).toHaveBeenCalledWith('/workspace/');
  });

  test('a saved offline machine is selectable and the bottom SSH action opens the shared new-connection editor', async () => {
    fixture.remoteSupported = true;
    fixture.canManageDesktopHosts = true;
    fixture.hosts = [{ id: 'saved', name: 'Saved workstation', state: 'offline' }];
    await mount();
    const remote = machinePicker().querySelector<HTMLOptionElement>('option[value="saved"]')!;
    expect(remote.disabled).toBe(false);
    const addSsh = button('directoryExplorerDialog.actions.addSshInstance');
    expect(addSsh.closest('.yuri-directory-footer')).not.toBeNull();
    expect(addSsh.closest('.yuri-directory-list')).toBeNull();
    await act(async () => addSsh.click());
    expect(open).toBe(false);
    expect(fixture.setSettingsRemoteInstancesSelectedId).toHaveBeenCalledWith('new');
    expect(fixture.setSettingsPage).toHaveBeenCalledWith('remote-instances');
    expect(fixture.setSettingsDialogOpen).toHaveBeenCalledWith(true);
    expect(fixture.add).not.toHaveBeenCalled();
  });

  test('recent repositories keep their Host order, omit registered projects and fill the path before adding', async () => {
    fixture.repositories = [
      { path: '/workspace/Existing', branch: 'main' },
      { path: '/workspace/Code/zeta', branch: 'fresh' },
      { path: '/workspace/Code/alpha', branch: 'main' },
    ];
    await mount();
    await flushMutation();
    const repositories = [...container.querySelectorAll<HTMLButtonElement>('[data-recent-repository]')];
    expect(repositories.map((row) => row.title)).toEqual(['/workspace/Code/zeta', '/workspace/Code/alpha']);
    expect(repositories[0].textContent).toContain('fresh');
    const surface = pathInput().closest('section');
    await act(async () => repositories[0].click());
    expect(pathInput().value).toBe('/workspace/Code/zeta');
    expect(fixture.add).not.toHaveBeenCalled();
    await act(async () => button('directoryExplorerDialog.actions.addProject').click());
    expect(fixture.add).toHaveBeenCalledWith('/workspace/Code/zeta');
    expect(surface?.getAttribute('data-testid')).toBe(mobile ? 'directory-mobile-sheet' : 'directory-dialog');
  });

  test('an empty repository result automatically shows folders with separate select and browse actions', async () => {
    fixture.repositories = [];
    await mount();
    await flushMutation();
    expect(container.querySelector('[data-recent-repository]')).toBeNull();
    expect(container.textContent).not.toContain('directoryExplorerDialog.browse.recentRepositories');
    expect(container.textContent).toContain('directoryExplorerDialog.browse.directories');
    await act(async () => button('Code').click());
    expect(pathInput().value).toBe('/workspace/Code');
    expect(fixture.list).not.toHaveBeenCalledWith('/workspace/Code/');
    const browse = container.querySelector<HTMLButtonElement>('button[aria-label="directoryExplorerDialog.browse.openDirectory"][title="/workspace/Code"]')!;
    const surface = pathInput().closest('section');
    await act(async () => browse.click());
    expect(fixture.list).toHaveBeenCalledWith('/workspace/Code/');
    expect(pathInput().closest('section')).toBe(surface);
  });

  test('show-hidden is a pressed toggle and only exposes directories', async () => {
    await mount();
    const toggle = button('directoryExplorerDialog.toggle.showHidden');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    await act(async () => { toggle.click(); });
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(container.textContent).toContain('.hidden');
    expect(container.textContent).not.toContain('file.txt');
    expect(fixture.list).toHaveBeenCalledTimes(1);
  });

  test('long directory lists keep the footer outside the scrolling region in both modes', async () => {
    fixture.list.mockResolvedValue(Array.from({ length: 30 }, (_, i) => ({
      name: i === 1 ? 'A very long directory name for checking truncation without shifting the add action' : `Directory ${String(i + 1).padStart(2, '0')}`,
      path: `/workspace/directory-${i}`, isDirectory: true,
    })));
    await mount();
    expect(container.querySelectorAll('[data-directory-row]')).toHaveLength(30);
    expect(container.querySelector('.yuri-directory-list .yuri-directory-footer')).toBeNull();
    const frame = container.querySelector('.yuri-directory-results')!;
    expect(frame.classList.contains('overflow-clip')).toBe(true);
    expect(frame.classList.contains('overflow-hidden')).toBe(false);
    expect(container.querySelector('.yuri-directory-list')?.classList.contains('overflow-y-auto')).toBe(true);
    if (process.env.YURI_TEST_EVIDENCE_DIR) writeFileSync(join(process.env.YURI_TEST_EVIDENCE_DIR, `directory-${mobile ? 'mobile' : 'desktop'}-long.html`), container.innerHTML);
    await act(async () => { button('directoryExplorerDialog.actions.cloneRepository').click(); });
    expect(container.querySelectorAll('[data-directory-row]')).toHaveLength(30);
    expect(container.querySelectorAll('.yuri-directory-field')).toHaveLength(2);
    if (process.env.YURI_TEST_EVIDENCE_DIR) writeFileSync(join(process.env.YURI_TEST_EVIDENCE_DIR, `directory-${mobile ? 'mobile' : 'desktop'}-clone.html`), container.innerHTML);
  });

  test('path filtering, Enter navigation and parent navigation remain available', async () => {
    await mount();
    await fill(pathInput(), '~/Co');
    expect(container.querySelectorAll('[data-directory-row]')).toHaveLength(1);
    await act(async () => { pathInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    expect(pathInput().value).toBe('~/Code/');
    expect(fixture.list).toHaveBeenLastCalledWith('/workspace/Code/');
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-directory-row="up"] .yuri-directory-entry')!.click(); });
    expect(pathInput().value).toBe('~/');
  });

  test('arrow-key hints match the existing highlighted-row navigation', async () => {
    await mount();
    await act(async () => { pathInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); });
    expect(container.querySelector('[data-directory-row][data-selected="true"]')?.textContent).toBe('Code');
    await act(async () => { pathInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })); });
    expect(container.querySelector('[data-directory-row][data-selected="true"]')?.textContent).toContain('A very long directory');
  });

  if (!mobile) test.each(['MacIntel', 'Win32'])('shortcut badge uses the matching platform modifier (%s)', async (platform) => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform);
    await mount();
    const keys = container.querySelectorAll('.yuri-directory-shortcuts [data-slot="kbd"]');
    expect(keys[0].getAttribute('aria-label')).toBe('↑ ↓');
    expect(keys[1].querySelector('[data-icon="corner-down-left"]')).not.toBeNull();
    expect(keys[2].getAttribute('aria-label')).toBe(platform === 'MacIntel' ? '⌘ Enter' : 'Ctrl Enter');
    expect(Boolean(keys[2].querySelector('[data-icon="command"]'))).toBe(platform === 'MacIntel');
    await act(async () => { pathInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: platform === 'MacIntel', ctrlKey: platform !== 'MacIntel', bubbles: true })); });
    expect(fixture.add).toHaveBeenCalledWith('/workspace');
  });

  test('quick add never enters the folder or dismisses the dialog', async () => {
    await mount();
    const row = [...container.querySelectorAll('[data-directory-row]')].find(node => node.textContent?.startsWith('Code'))!;
    await act(async () => { row.querySelector<HTMLButtonElement>('button[aria-label="directoryExplorerDialog.browse.quickAdd"]')!.click(); });
    expect(fixture.add).toHaveBeenCalledWith('/workspace/Code');
    expect(fixture.setDraftTarget).toHaveBeenCalledWith({ projectId: 'added', directoryOverride: '/workspace/Code' }, { force: true });
    expect(pathInput().value).toBe('~/');
    expect(open).toBe(true);
  });

  test('primary-modifier Enter adds the current directory and opens the owning draft surface', async () => {
    await mount();
    const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
    await act(async () => { pathInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: isMac, ctrlKey: !isMac, bubbles: true })); });
    expect(fixture.add).toHaveBeenCalledWith('/workspace');
    expect(mobile ? fixture.openMobileDraft : fixture.openDraft).toHaveBeenCalledWith({
      selectedProjectId: 'added', directoryOverride: '/workspace', preserveDirectoryOverride: true,
    });
    expect(open).toBe(false);
  });

  test('already-added directories cannot be submitted again', async () => {
    await mount();
    await fill(pathInput(), '~/Existing/');
    expect(button('directoryExplorerDialog.actions.alreadyAdded').disabled).toBe(true);
    expect(fixture.add).not.toHaveBeenCalled();
  });

  test('creates a new target directory before adding it', async () => {
    await mount();
    await fill(pathInput(), '~/new-folder');
    await act(async () => { button('directoryExplorerDialog.actions.createAndAdd').click(); });
    expect(fixture.create).toHaveBeenCalledWith('/workspace/new-folder');
    expect(fixture.add).toHaveBeenCalledWith('/workspace/new-folder');
    expect(open).toBe(false);
  });

  test('clone mode keeps its URL and identity input, then adds the returned path', async () => {
    await mount();
    await act(async () => { button('directoryExplorerDialog.actions.cloneRepository').click(); });
    expect(button('directoryExplorerDialog.actions.cloneAndAdd').disabled).toBe(true);
    const remote = container.querySelector<HTMLInputElement>('input[aria-label="directoryExplorerDialog.clone.remoteUrlPlaceholder"]')!;
    await fill(remote, 'https://example.com/team/repo.git');
    await act(async () => { button('directoryExplorerDialog.actions.cloneAndAdd').click(); });
    expect(fixture.clone).toHaveBeenCalledWith({ remoteUrl: 'https://example.com/team/repo.git', destinationPath: '/workspace', gitIdentityId: 'default-identity' });
    expect(fixture.add).toHaveBeenCalledWith('/workspace/cloned');
    expect(open).toBe(false);
  });

  test('clone failure leaves the form open and reports the error', async () => {
    fixture.clone.mockRejectedValueOnce(new Error('fixture clone failure'));
    await mount();
    await act(async () => { button('directoryExplorerDialog.actions.cloneRepository').click(); });
    await fill(container.querySelector<HTMLInputElement>('input[aria-label="directoryExplorerDialog.clone.remoteUrlPlaceholder"]')!, 'https://example.com/team/repo.git');
    await act(async () => { button('directoryExplorerDialog.actions.cloneAndAdd').click(); });
    expect(open).toBe(true);
    expect(fixture.add).not.toHaveBeenCalled();
    expect(fixture.toastError).toHaveBeenCalledWith('directoryExplorerDialog.toast.failedToSelectDirectory', { description: 'fixture clone failure' });
  });

  if (!mobile) test('native folder selection still grants access before adding', async () => {
    await mount();
    await act(async () => { button('directoryExplorerDialog.actions.openInFinder').click(); });
    expect(fixture.requestAccess).toHaveBeenCalledWith('/workspace');
    expect(fixture.startAccessing).toHaveBeenCalledWith('/selected');
    expect(fixture.add).toHaveBeenCalledWith('/selected');
    expect(open).toBe(false);
  });

  test('top-right multiple projects checkbox requires a workspace name with clear feedback and preserves path case', async () => {
    await mount();
    const toggle = container.querySelector<HTMLButtonElement>('header button[role="checkbox"]')!;
    expect(toggle.textContent).toBe('directoryExplorerDialog.toggle.multipleProjects');
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    await act(async () => { toggle.click(); });
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    const label = container.querySelector<HTMLLabelElement>('.yuri-directory-inputs label')!;
    const nameInput = label.control as HTMLInputElement;
    expect(label.textContent).toBe('workspace.create.namePlaceholder');
    expect(nameInput.required).toBe(true);
    expect(Boolean(nameInput.compareDocumentPosition(pathInput()) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(document.activeElement === nameInput).toBe(!mobile);
    expect(nameInput.hasAttribute('aria-invalid')).toBe(false);

    const codeRow = [...container.querySelectorAll('[data-directory-row]')].find(node => node.textContent?.startsWith('Code'))!;
    const existingRow = [...container.querySelectorAll('[data-directory-row]')].find(node => node.textContent?.startsWith('Existing'))!;
    await act(async () => { codeRow.querySelector<HTMLButtonElement>('button[role="checkbox"]')!.click(); });
    await act(async () => { existingRow.querySelector<HTMLButtonElement>('button[role="checkbox"]')!.click(); });

    // Selecting folders is not an error; an attempted submission explains what is missing.
    expect(nameInput.hasAttribute('aria-invalid')).toBe(false);
    await act(async () => { button('workspace.create.submit').click(); });
    expect(fixture.createWorkspace).not.toHaveBeenCalled();
    expect(nameInput.getAttribute('aria-invalid')).toBe('true');
    expect(document.getElementById(nameInput.getAttribute('aria-describedby')!)?.textContent).toBe('workspace.create.nameRequired');
    expect(document.activeElement).toBe(nameInput);

    await fill(nameInput, 'Web + API');
    expect(button('workspace.create.submit').disabled).toBe(false);
    expect(nameInput.hasAttribute('aria-invalid')).toBe(false);

    await act(async () => { button('workspace.create.submit').click(); });
    expect(fixture.createWorkspace).toHaveBeenCalledWith({
      paths: ['/workspace/Code', '/workspace/Existing'],
      label: 'Web + API',
      activate: true,
    });
    expect(open).toBe(false);
  });

  test('creates a workspace with no folders from the name field without submitting during IME composition', async () => {
    await mount();
    await act(async () => { button('directoryExplorerDialog.toggle.multipleProjects').click(); });
    const nameInput = container.querySelector<HTMLInputElement>('.yuri-directory-workspace-name input')!;
    const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
    await act(async () => { pathInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: isMac, ctrlKey: !isMac, bubbles: true })); });
    expect(nameInput.getAttribute('aria-invalid')).toBe('true');
    await fill(nameInput, 'Scratch');
    await act(async () => { nameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true })); });
    expect(fixture.createWorkspace).not.toHaveBeenCalled();
    await act(async () => { nameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    expect(fixture.createWorkspace).toHaveBeenCalledWith({ paths: [], label: 'Scratch', activate: true });
  });
});
