import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { dict as en } from '@/lib/i18n/messages/en';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { NewChatHistoryImportEntry } from './NewChatHistoryImportEntry';
import { openNewChatHistoryImport } from './newChatHistoryImport';

const fixture = vi.hoisted(() => ({
    transport: 'host-one',
    generation: 0,
    listeners: new Set<() => void>(),
    fetch: vi.fn(),
    client: null as QueryClient | null,
}));

vi.mock('@/sync/session-ui-store', async () => {
    const { create } = await import('zustand');
    return { useSessionUIStore: create(() => ({ currentSessionId: null, newSessionDraft: {} })) };
});
vi.mock('@/stores/useSessionNavigationStore', async () => {
    const { create } = await import('zustand');
    return { useSessionNavigationStore: create(() => ({ remoteSession: null })) };
});
vi.mock('@/lib/desktop', () => ({ isVSCodeRuntime: () => false }));
vi.mock('@/lib/runtime-switch', () => ({
    getRuntimeTransportIdentity: () => fixture.transport,
    getRuntimeGeneration: () => fixture.generation,
    subscribeRuntimeEndpointChanged: (listener: () => void) => {
        fixture.listeners.add(listener);
        return () => { fixture.listeners.delete(listener); };
    },
}));
vi.mock('@/lib/runtime-fetch', () => ({ runtimeFetch: (...args: unknown[]) => fixture.fetch(...args) }));
vi.mock('@/lib/queryRuntime', () => ({
    queryClient: { setQueryData: (...args: Parameters<QueryClient['setQueryData']>) => fixture.client!.setQueryData(...args) },
}));
vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ locale: 'en', t: (key: keyof typeof en) => en[key] ?? key }) }));

let root: Root;
let host: HTMLDivElement;
const dialog = () => document.querySelector('[role="dialog"]');
const button = (label: string) => [...document.querySelectorAll('button')].find((node) =>
    node.getAttribute('aria-label') === label || node.textContent?.trim() === label);
const click = async (label: string) => {
    const target = button(label);
    expect(target, label).toBeDefined();
    await act(async () => target!.click());
};
const setDraft = (overrides: Partial<ReturnType<typeof useSessionUIStore.getState>['newSessionDraft']> = {}) => {
    useSessionUIStore.setState({
        currentSessionId: null,
        newSessionDraft: { open: true, draftID: 'draft', directoryOverride: '/first', parentID: null, ...overrides },
    });
};
const render = async (show = true) => {
    await act(async () => root.render(
        <React.StrictMode>
            <QueryClientProvider client={fixture.client!}>
                {show ? <NewChatHistoryImportEntry /> : null}
            </QueryClientProvider>
        </React.StrictMode>,
    ));
};
const enabledButton = (label: string) => vi.waitFor(async () => {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    expect(button(label)?.disabled).toBe(false);
});
const next = () => enabledButton(en['historyImport.next']);
const startCalls = () => fixture.fetch.mock.calls.filter(([url]) => url.endsWith('/start'));

beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    fixture.transport = 'host-one';
    fixture.generation = 0;
    fixture.client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    fixture.fetch.mockReset().mockImplementation(async (url: string) => {
        if (url.endsWith('/job')) return Response.json(null);
        if (url.endsWith('/scan')) return Response.json({ id: 'scan', errors: [], sessions: [] });
        return Response.json({ states: {} });
    });
    setDraft();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
});

afterEach(async () => {
    await act(async () => root.unmount());
    fixture.client?.clear();
    host.remove();
    expect(fixture.listeners.size).toBe(0);
});

test('New Chat opens discovery on demand and submits only after selecting a source and choosing Next', async () => {
    const originalFetch = fixture.fetch.getMockImplementation()!;
    fixture.fetch.mockImplementation((url: string) => url.endsWith('/start')
        ? Promise.resolve(Response.json({ id: 'job', state: 'running', total: 0, completed: 0, results: [] }))
        : originalFetch(url));
    await render();
    expect(fixture.fetch).not.toHaveBeenCalled();
    expect(fixture.listeners.size).toBe(0);

    const trigger = button(en['tour.readyImportAction'])!;
    trigger.focus();
    await click(en['tour.readyImportAction']);
    await next();
    const form = dialog()!.querySelector('form')!;
    expect(button(en['historyImport.next'])?.form).toBe(form);
    await click('Claude Code');
    expect(startCalls()).toHaveLength(0);
    await click(en['historyImport.next']);
    expect(startCalls()).toHaveLength(1);
    expect(JSON.parse(startCalls()[0][1].body)).toEqual({ sources: ['claude'], directory: '/first', confirm: true });

    await enabledButton(en['historyImport.background']);
    await click(en['historyImport.background']);
    expect(dialog()).toBeNull();
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(fixture.fetch.mock.calls.some(([url]) => url.endsWith('/cancel'))).toBe(false);
    expect(useSessionUIStore.getState().newSessionDraft.open).toBe(true);
});

test('the Ready action can request import before the New Chat view mounts, and empty Next closes it', async () => {
    await act(async () => { expect(openNewChatHistoryImport()).toBe(true); });
    expect(fixture.fetch).not.toHaveBeenCalled();
    await render();
    await next();
    await click(en['historyImport.next']);
    expect(dialog()).toBeNull();
    expect(startCalls()).toHaveLength(0);
});

test('leaving New Chat or changing drafts, directories or runtime discards the open request', async () => {
    await render();
    for (const leave of [
        () => setDraft({ directoryOverride: '/second' }),
        () => setDraft({ draftID: 'another', directoryOverride: '/second' }),
        () => { fixture.generation++; for (const listener of fixture.listeners) listener(); },
    ]) {
        await click(en['tour.readyImportAction']);
        expect(dialog()).not.toBeNull();
        await act(async () => { leave(); });
        expect(dialog()).toBeNull();
    }
    await click(en['tour.readyImportAction']);
    await render(false);
    await render();
    expect(dialog()).toBeNull();
    expect(startCalls()).toHaveLength(0);
});

test('switching directories aborts the old submission and preserves the new dialog', async () => {
    const originalFetch = fixture.fetch.getMockImplementation()!;
    let release!: (response: Response) => void;
    fixture.fetch.mockImplementation((url: string) => url.endsWith('/start')
        ? new Promise((resolve) => { release = resolve; })
        : originalFetch(url));
    await render();
    await click(en['tour.readyImportAction']);
    await next();
    await click('Claude Code');
    await click(en['historyImport.next']);
    const signal = startCalls()[0][1].signal as AbortSignal;
    expect(signal.aborted).toBe(false);
    expect(button(en['dialog.common.actions.close'])?.disabled).toBe(true);

    await act(async () => { setDraft({ directoryOverride: '/second' }); });
    expect(signal.aborted).toBe(true);
    await click(en['tour.readyImportAction']);
    await next();
    await act(async () => { release(Response.json({ code: 'import_failed' }, { status: 422 })); });
    expect(dialog()!.querySelector('[role="alert"]')).toBeNull();
    expect(button('Claude Code')?.getAttribute('aria-pressed')).toBe('false');
});
