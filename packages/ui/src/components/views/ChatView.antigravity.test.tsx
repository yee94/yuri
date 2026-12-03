import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useAntigravityDraft } from '@/components/chat/antigravity/useAntigravityDraft';
import { antigravitySessionOptions, type AntigravitySnapshot } from '@/lib/antigravity/api';
import type { HostLocation } from '@/lib/remote-projects/location';
import type { NewSessionDraftState } from '@/sync/session-ui-store';
import { ChatView } from './ChatView';

type ChatContainerProps = React.ComponentProps<typeof import('@/components/chat/ChatContainer').ChatContainer>;
type DraftOptions = Parameters<typeof useAntigravityDraft>[0];

const io = vi.hoisted(() => ({
  currentSessionId: null as string | null,
  currentSessionDirectory: '/repo',
  newSessionDraft: { open: true, draftID: 'draft', directoryOverride: '/repo', parentID: null } as NewSessionDraftState,
  project: { id: 'project', path: '/repo', hostId: null as string | null },
  hostLocation: null as HostLocation | null,
  remoteSession: null as { sessionId: string; location: HostLocation } | null,
  chatContainer: vi.fn<(props: ChatContainerProps) => void>(),
  setCurrentSession: vi.fn(),
  request: vi.fn<typeof import('@/lib/runtime-fetch').runtimeFetch>(),
  endpointChanged: new Set<() => void>(),
  generation: 1,
  transport: 'mock:host-1',
  vsCode: false,
}));

vi.mock('@/sync/session-ui-store', () => ({ useSessionUIStore: Object.assign(
  (select: (state: typeof io) => unknown) => select(io), { getState: () => io },
) }));
vi.mock('@/stores/useUIStore', () => {
  const ui = { isMobile: false, isExpandedInput: false, setWorkStatusPanelFits: () => {} };
  return { useUIStore: (select: (state: typeof ui) => unknown) => select(ui) };
});
vi.mock('@/stores/useSessionNavigationStore', () => {
  const getState = () => ({ remoteSession: io.remoteSession });
  return { useSessionNavigationStore: Object.assign((select: (state: ReturnType<typeof getState>) => unknown) => select(getState()), { getState }) };
});
vi.mock('@/stores/useProjectsStore', () => {
  const getState = () => ({ projects: [io.project], activeProjectId: io.project.id });
  return { useProjectsStore: Object.assign((select: (state: ReturnType<typeof getState>) => unknown) => select(getState()), { getState }) };
});
vi.mock('@/hooks/useEffectiveDirectory', () => ({
  useEffectiveDirectory: () => io.newSessionDraft.directoryOverride,
  resolveEffectiveDirectory: () => io.newSessionDraft.directoryOverride,
}));
vi.mock('@/contexts/HostRuntimeProvider', () => ({
  useHostRuntime: () => io.hostLocation ? { entry: { location: io.hostLocation } } : null,
}));
vi.mock('@/components/chat/ChatContainer', () => ({ ChatContainer: (props: ChatContainerProps) => {
  io.chatContainer(props);
  return <main data-chat-container />;
} }));
vi.mock('@/components/chat/ChatErrorBoundary', () => ({ ChatErrorBoundary: ({ children }: React.PropsWithChildren) => children }));
vi.mock('@/components/chat/work-status/WorkStatusPanel', () => ({ WorkStatusPanel: () => null }));
vi.mock('@/components/chat/work-status/useWorkStatusVisibility', () => ({
  useWorkStatusVisibility: () => ({ visible: false, fits: false, layoutAllows: false }),
  WORK_STATUS_PANEL_WIDTH: 0, WORK_STATUS_SCROLLBAR_LANE: 0,
}));
vi.mock('@/lib/desktop', () => ({ isVSCodeRuntime: () => io.vsCode }));
vi.mock('@/lib/runtime-fetch', () => ({ runtimeFetch: io.request }));
vi.mock('@/lib/runtime-switch', () => ({
  getRuntimeGeneration: () => io.generation,
  getRuntimeTransportIdentity: () => io.transport,
  subscribeRuntimeEndpointChanged: (listener: () => void) => {
    io.endpointChanged.add(listener);
    return () => io.endpointChanged.delete(listener);
  },
}));
vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/sync/transcript-repository-runtime', () => ({ refreshTranscriptFromAuthority: vi.fn().mockResolvedValue(undefined) }));

const id = `agy_${'1'.repeat(32)}`;
const api = '/api/yuri/antigravity';
const sessionPath = `${api}/sessions/${id}`;
const remoteLocation = { hubId: 'hub', hostId: 'other-host', directory: '/repo' };
const summary = (directory = '/repo') => ({
  id, directory, title: 'Test session', time: { created: 1, updated: 1 },
  metadata: { yuri: { backend: 'antigravity' as const, sessionStatus: { type: 'idle' as const, changedAt: 1 } } },
});
const catalog = {
  currentModelId: 'baseline',
  models: [{ id: 'baseline', name: 'Baseline' }, { id: 'alternate', name: 'Alternate' }],
};

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
let draft: ReturnType<typeof useAntigravityDraft>;

function DraftHarness(options: DraftOptions) {
  const result = useAntigravityDraft(options);
  React.useLayoutEffect(() => { draft = result; }, [result]);
  return null;
}

const renderChat = (props: React.ComponentProps<typeof ChatView> = {}) => act(async () => root.render(<ChatView {...props} />));
const renderDraft = (overrides: Partial<DraftOptions> = {}) => act(async () => root.render(
  <QueryClientProvider client={client}>
    <DraftHarness enabled directory={io.newSessionDraft.directoryOverride} transport={io.transport} {...overrides} />
  </QueryClientProvider>,
));
const until = (check: () => void) => vi.waitFor(async () => {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  check();
});
const selectDraft = async () => {
  await until(() => expect(draft.available).toBe(true));
  await act(async () => draft.select(true));
};

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  io.currentSessionId = null;
  io.newSessionDraft = { open: true, draftID: 'draft', directoryOverride: '/repo', parentID: null };
  io.project.hostId = null;
  io.hostLocation = null;
  io.remoteSession = null;
  io.vsCode = false;
  io.generation = 1;
  io.transport = 'mock:host-1';
  io.chatContainer.mockClear();
  io.setCurrentSession.mockReset();
  io.request.mockReset().mockImplementation(async (path) => {
    if (path === `${api}/capability`) return Response.json({ available: true });
    if (path === `${api}/models`) return Response.json({ catalog });
    throw new Error(`Unexpected request ${path}`);
  });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  container.remove();
  expect(io.endpointChanged.size).toBe(0);
});

it('routes ordinary and local Antigravity sessions through the same ChatContainer', async () => {
  io.newSessionDraft.open = false;
  io.currentSessionId = 'ses_ordinary';
  await renderChat();
  const chat = container.querySelector('[data-chat-container]');
  expect(chat).not.toBeNull();
  expect(io.chatContainer).toHaveBeenLastCalledWith({ active: true, readOnly: false, explicitSession: undefined });

  io.currentSessionId = id;
  await renderChat();
  expect(container.querySelector('[data-chat-container]')).toBe(chat);
  expect(io.chatContainer).toHaveBeenLastCalledWith({ active: true, readOnly: false, explicitSession: undefined });
});

it.each(['ses_ordinary', id])('forwards the explicit route for %s to ChatContainer', async (sessionId) => {
  const selectionOverride = { sessionId, directory: '/repo/worktree', viewKey: 'retained-page' };
  await renderChat({ active: false, readOnly: true, selectionOverride });
  expect(io.chatContainer).toHaveBeenLastCalledWith({
    active: false, readOnly: true, explicitSession: { ...selectionOverride, active: false },
  });
  expect(container.querySelector('[role="status"]')).toBeNull();
});

it('shows saved Antigravity sessions as unavailable in VS Code and keeps ordinary chat available', async () => {
  io.vsCode = true;
  io.newSessionDraft.open = false;
  io.currentSessionId = id;
  await renderChat();
  expect(container.querySelector('[role="status"]')?.textContent).toBe('chat.antigravity.unavailable');
  expect(io.chatContainer).not.toHaveBeenCalled();
  expect(io.request).not.toHaveBeenCalled();

  io.currentSessionId = 'ses_ordinary';
  await renderChat();
  expect(container.querySelector('[data-chat-container]')).not.toBeNull();
});

it('rejects an Antigravity ID from another Host through explicit and selected routes', async () => {
  io.currentSessionId = 'ses_local';
  io.newSessionDraft.open = false;
  await renderChat({ selectionOverride: { sessionId: id, directory: '/repo', viewKey: 'remote', location: remoteLocation } });
  expect(container.querySelector('[role="status"]')?.textContent).toBe('chat.antigravity.unavailable');

  io.hostLocation = remoteLocation;
  io.remoteSession = { sessionId: id, location: remoteLocation };
  await renderChat();
  expect(container.querySelector('[role="status"]')?.textContent).toBe('chat.antigravity.unavailable');
  expect(io.chatContainer).not.toHaveBeenCalled();
  expect(io.request).not.toHaveBeenCalled();

  const selectionOverride = { sessionId: 'ses_remote', directory: '/repo', viewKey: 'remote', location: remoteLocation };
  await renderChat({ selectionOverride });
  expect(io.chatContainer).toHaveBeenLastCalledWith({
    active: true, readOnly: false, explicitSession: { ...selectionOverride, active: true },
  });
});

it('keeps draft engine and model choices before creation and sends the chosen model in the selected worktree', async () => {
  io.request.mockImplementation(async (path) => {
    if (path === `${api}/capability`) return Response.json({ available: true });
    if (path === `${api}/models`) return Response.json({ catalog });
    if (path === `${api}/sessions`) return Response.json({ session: summary('/repo/worktree') }, { status: 201 });
    if (path === `${sessionPath}/prompt`) return Response.json({ accepted: true }, { status: 202 });
    throw new Error(`Unexpected request ${path}`);
  });
  await renderDraft();
  await selectDraft();
  await until(() => expect(draft.modelId).toBe('baseline'));
  await act(async () => draft.select(false));
  expect(draft.selected).toBe(false);
  expect(draft.available).toBe(true);
  await act(async () => draft.select(true));
  expect(draft.selected).toBe(true);

  io.newSessionDraft.directoryOverride = '/repo/worktree';
  await renderDraft();
  await until(() => expect(draft.modelId).toBe('baseline'));
  await act(async () => draft.selectModel('alternate'));
  expect(draft.modelId).toBe('alternate');
  expect(io.request.mock.calls.map(([path]) => path)).toEqual([`${api}/capability`, `${api}/models`, `${api}/models`]);
  expect(io.request).toHaveBeenLastCalledWith(`${api}/models`, expect.objectContaining({
    method: 'POST', body: JSON.stringify({ directory: '/repo/worktree' }),
  }));
  expect(io.setCurrentSession).not.toHaveBeenCalled();

  const onAccepted = vi.fn();
  await act(async () => {
    await expect(draft.submit({ text: 'First prompt', shell: false, onAccepted })).resolves.toBeNull();
  });
  expect(io.request).toHaveBeenNthCalledWith(4, `${api}/sessions`, expect.objectContaining({
    method: 'POST', body: JSON.stringify({ directory: '/repo/worktree', modelId: 'alternate' }),
  }));
  const [path, request] = io.request.mock.calls[4];
  expect(path).toBe(`${sessionPath}/prompt`);
  expect(JSON.parse(String(request?.body))).toEqual({ messageId: expect.any(String), text: 'First prompt' });
  expect(onAccepted).toHaveBeenCalledOnce();
  expect(io.setCurrentSession).toHaveBeenCalledWith(id, '/repo/worktree', { skipMessageFetch: true });
});

it('reuses the first session and message ID when retrying an unconfirmed first send', async () => {
  io.request.mockResolvedValueOnce(Response.json({ available: true }))
    .mockResolvedValueOnce(Response.json({ catalog: null }))
    .mockResolvedValueOnce(Response.json({ session: summary() }, { status: 201 }))
    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValueOnce(Response.json({ accepted: true }, { status: 202 }));
  await renderDraft();
  await selectDraft();
  const onAccepted = vi.fn();
  const input = { text: 'First prompt', shell: false, onAccepted };
  await act(async () => {
    await expect(draft.submit(input)).resolves.toBe('chat.antigravity.sendFailed');
  });
  expect(onAccepted).not.toHaveBeenCalled();
  expect(io.setCurrentSession).not.toHaveBeenCalled();

  await act(async () => {
    await expect(draft.submit(input)).resolves.toBeNull();
  });
  expect(io.request.mock.calls.map(([path]) => path)).toEqual([
    `${api}/capability`, `${api}/models`, `${api}/sessions`, `${sessionPath}/prompt`, `${sessionPath}/prompt`,
  ]);
  expect(io.request.mock.calls[2][1]?.body).toBe(JSON.stringify({ directory: '/repo' }));
  const firstBody = io.request.mock.calls[3][1]?.body;
  expect(JSON.parse(String(firstBody))).toEqual({ messageId: expect.any(String), text: 'First prompt' });
  expect(io.request.mock.calls[4][1]?.body).toBe(firstBody);
  expect(onAccepted).toHaveBeenCalledOnce();
  expect(io.setCurrentSession).toHaveBeenCalledExactlyOnceWith(id, '/repo', { skipMessageFetch: true });
});

it('keeps the Antigravity engine fixed on a saved session and stores the confirmed model in its snapshot', async () => {
  const commands = [{ name: 'compact', description: 'Compact history' }];
  const snapshot = { session: summary(), phase: 'idle', models: catalog, commands, turns: [], permissions: [], nextCursor: null } satisfies AntigravitySnapshot;
  const { queryKey } = antigravitySessionOptions([io.transport, io.generation], id);
  client.setQueryData(queryKey, snapshot);
  const confirmed = { ...catalog, currentModelId: 'alternate' };
  io.request.mockResolvedValueOnce(Response.json(confirmed));
  io.newSessionDraft.open = false;
  await renderDraft({ enabled: false, sessionId: id, phase: snapshot.phase, models: snapshot.models, commands });
  await act(async () => draft.select(false));
  expect(draft).toMatchObject({ selected: true, fixed: true, modelId: 'baseline', commands });
  expect(io.request).not.toHaveBeenCalled();

  await act(async () => draft.selectModel('alternate'));
  expect(io.request).toHaveBeenCalledExactlyOnceWith(`${sessionPath}/model`, expect.objectContaining({
    method: 'PATCH', body: JSON.stringify({ modelId: 'alternate' }),
  }));
  expect(client.getQueryData(queryKey)).toEqual({ ...snapshot, models: confirmed });
});

it('skips capability discovery for child drafts and projects owned by another Host', async () => {
  io.newSessionDraft.parentID = 'ses_parent';
  await renderDraft();
  expect(draft.available).toBe(false);

  io.newSessionDraft.parentID = null;
  io.project.hostId = remoteLocation.hostId;
  await renderDraft();
  expect(draft.available).toBe(false);
  expect(io.request).not.toHaveBeenCalled();
});

it('returns a sign-in error key and ignores a delayed creation receipt from a previous Host', async () => {
  let completeCreation: (response: Response) => void = () => { throw new Error('Creation request was never made'); };
  io.request.mockResolvedValueOnce(Response.json({ available: true }))
    .mockResolvedValueOnce(Response.json({ catalog: null }))
    .mockResolvedValueOnce(Response.json({ code: 'authentication_required', error: 'private diagnostic' }, { status: 412 }))
    .mockImplementationOnce(() => new Promise((resolve) => { completeCreation = resolve; }));
  await renderDraft();
  await selectDraft();
  const onAccepted = vi.fn();
  const input = { text: 'First prompt', shell: false, onAccepted };
  await act(async () => {
    await expect(draft.submit(input)).resolves.toBe('chat.antigravity.signIn');
  });
  let pending: ReturnType<typeof draft.submit> | undefined;
  await act(async () => { pending = draft.submit(input); });
  expect(io.request).toHaveBeenCalledTimes(4);

  await act(async () => {
    io.generation += 1;
    io.transport = 'mock:host-2';
    for (const listener of io.endpointChanged) listener();
  });
  await act(async () => {
    completeCreation(Response.json({ session: summary() }, { status: 201 }));
    await expect(pending).resolves.toBeNull();
  });
  expect(onAccepted).not.toHaveBeenCalled();
  expect(io.setCurrentSession).not.toHaveBeenCalled();
  expect(io.request.mock.calls.some(([path]) => path === `${sessionPath}/prompt`)).toBe(false);
});
