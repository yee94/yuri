import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterAll, afterEach, expect, test, vi } from 'vitest';
import { createStore, type StoreApi } from 'zustand/vanilla';
import type { SessionStatus, ToolPart as ToolPartType } from '@/lib/opencode/v2-types';

const live = vi.hoisted(() => ({ store: undefined as unknown as StoreApi<{ status: SessionStatus }>, messages: [] as unknown[] }));
vi.hoisted(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { headers: { 'content-type': 'application/json' } })));
});
vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ t: (key: string) => key, locale: 'en' }) }));
vi.mock('@/sync/sync-context', async () => {
    const { useStore } = await import('zustand');
    return {
        useSession: () => undefined,
        useSessionMessageRecords: () => live.messages,
        useEnsureSessionMessages: () => undefined,
        useSessionStatus: (id: string) => useStore(live.store, (state) => id ? state.status : undefined),
        useGlobalSessionStatus: (id: string) => useStore(live.store, (state) => id ? state.status : undefined),
        useSessionStatusObservedAt: () => 200,
        useSessionStatusSnapshotAt: () => 200,
    };
});
vi.mock('@/hooks/useEffectiveDirectory', () => ({ useEffectiveDirectory: () => '/workspace' }));
vi.mock('../../MarkdownRenderer', () => ({ SimpleMarkdownRenderer: () => null }));
vi.mock('@/components/code/WorkerHighlightedCode', () => ({
    WorkerHighlightedCode: ({ code }: { code: string }) => <pre data-highlighted-output>{code}</pre>,
}));
vi.mock('@pierre/diffs/react', () => ({ PatchDiff: () => null }));

import ToolPart from './ToolPart';
import { AgentAvatar } from '../../AgentAvatar';
import { mergeWorkStatusSubagents, projectTranscriptSubagents } from '../../work-status/workStatusSubagents';
import { normalizeSessionProjectionMessage } from '@/sync/session-projection-api';
import { applyTranscriptDirectoryEvent, type TranscriptEventDraft } from '@/sync/transcript-event-reducer';

let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ''; vi.restoreAllMocks(); });
afterAll(() => { vi.unstubAllGlobals(); });

test.each([false, true])('expanded tool JSON output uses one collapsed code preview (mobile=%s)', async (isMobile) => {
    live.store = createStore(() => ({ status: { type: 'idle' } as SessionStatus }));
    live.messages = [];
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    const part = {
        id: 'tool-json', sessionID: 'ses_parent', messageID: 'msg_parent',
        type: 'tool', tool: 'execute', callID: 'call-json',
        state: {
            status: 'completed', input: {}, metadata: {},
            output: '[{"base":"https://example.invalid","activeVersion":"0.2.18"}]',
            title: 'Execute', time: { start: 100, end: 110 },
        },
    } as ToolPartType;
    await act(async () => root!.render(<ToolPart part={part} isExpanded onToggle={() => {}} isMobile={isMobile} />));
    const preview = host.querySelector('[data-tool-json-preview]')!;
    expect(preview).not.toBeNull();
    expect(preview.querySelectorAll('button')).toHaveLength(1);
    expect(preview.textContent).toContain('activeVersion');
    expect(host.querySelector('[data-highlighted-output]')).toBeNull();
});

test.each([false, true])('shell display drops trailing blank lines without changing raw output (mobile=%s)', async (isMobile) => {
    live.store = createStore(() => ({ status: { type: 'idle' } as SessionStatus }));
    live.messages = [];
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    const output = 'first line\n\n  indented result\r\n\r\n';
    const part = {
        id: 'tool-spacing', sessionID: 'ses_parent', messageID: 'msg_parent',
        type: 'tool', tool: 'shell', callID: 'call-spacing',
        state: {
            status: 'completed', input: { command: 'example' }, metadata: {},
            output, title: 'Shell', time: { start: 100, end: 110 },
        },
    } as ToolPartType;
    const replace = vi.spyOn(String.prototype, 'replace');
    const normalizationCount = () => replace.mock.calls.filter(([pattern]) => (
        pattern instanceof RegExp && pattern.source === '[\\r\\n]+$'
    )).length;
    await act(async () => root!.render(<ToolPart part={part} isExpanded={false} onToggle={() => {}} isMobile={isMobile} />));
    expect(normalizationCount()).toBe(0);
    await act(async () => root!.render(<ToolPart part={part} isExpanded onToggle={() => {}} isMobile={isMobile} />));
    expect(host.querySelector('[data-shell-peek="lines"]')?.textContent).toBe('first line\n\n  indented result');
    expect((part.state as { output: string }).output).toBe(output);
    const initialCount = normalizationCount();
    expect(initialCount).toBeGreaterThan(0);
    for (let index = 0; index < 50; index += 1) {
        await act(async () => root!.render(<ToolPart part={{ ...part }} isExpanded onToggle={() => {}} isMobile={index % 2 === 0 ? !isMobile : isMobile} />));
    }
    expect(normalizationCount()).toBe(initialCount);
    const updated = { ...part, state: { ...part.state, output: 'new output\n\n' } } as ToolPartType;
    await act(async () => root!.render(<ToolPart part={updated} isExpanded onToggle={() => {}} isMobile={isMobile} />));
    expect(host.querySelector('[data-shell-peek="lines"]')?.textContent).toBe('new output');
    expect(normalizationCount()).toBe(initialCount + 1);
});

test.each([false, true])('shell keeps collapsed row clean and surfaces exit badge, summary, and inspector inside expanded peek (mobile=%s)', async (isMobile) => {
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
        matches: query.includes('prefers-reduced-motion'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: () => true,
    }));
    live.store = createStore(() => ({ status: { type: 'idle' } as SessionStatus }));
    live.messages = [];
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);

    const rawJson = '{"state": "running", "tmux": "agy-e617296134c782b3dac7"}';
    const rawOutput = `${rawJson}\n\nExit code: 75`;
    const onToggle = vi.fn();
    const part = {
        id: 'tool-shell-json', sessionID: 'ses_parent', messageID: 'msg_parent',
        type: 'tool', tool: 'shell', callID: 'call-shell-json',
        state: {
            status: 'completed',
            input: { command: 'python3 dispatch.py wait' },
            metadata: {},
            output: rawOutput,
            title: 'Shell',
            time: { start: 100, end: 45_200 },
        },
    } as ToolPartType;

    // Collapsed row omits summary pills and exit badges, mounting zero highlighting
    await act(async () => root!.render(<ToolPart part={part} isExpanded={false} onToggle={onToggle} isMobile={isMobile} />));
    expect(host.querySelector('[data-shell-summary-pill]')).toBeNull();
    expect(host.querySelector('[data-shell-exit-badge="75"]')).toBeNull();
    expect(host.querySelector('[data-highlighted-output]')).toBeNull();
    expect((part.state as { output: string }).output).toBe(rawOutput);

    // Expanded peek renders flat JSON inline key=value flow, exit badge, and inspector trigger
    await act(async () => root!.render(<ToolPart part={part} isExpanded onToggle={onToggle} isMobile={isMobile} />));
    expect(host.querySelector('[data-shell-peek="flat-json"]')?.textContent).toContain('state=running');
    expect(host.querySelector('[data-shell-exit-badge="75"]')).not.toBeNull();
    const openBtn = host.querySelector<HTMLButtonElement>('[data-shell-open-inspector]')!;
    expect(openBtn).not.toBeNull();

    // Clicking inspector trigger opens inspector without toggling row expansion
    await act(async () => openBtn.click());
    expect(onToggle).not.toHaveBeenCalled();
    expect(document.querySelector('[data-shell-inspector-body]')).not.toBeNull();
    expect(document.querySelector('[data-shell-inspector-view="fields"]')).not.toBeNull();
    const closeBtn = document.querySelector<HTMLButtonElement>('[aria-label="dialog.common.actions.close"]')!;
    await act(async () => closeBtn.click());
    expect(document.querySelector('[data-shell-inspector-body]')).toBeNull();

    // Non-flat log output surfaces summary hint + exit badge inside expanded peek
    const logPart = {
        ...part,
        id: 'tool-shell-log',
        state: {
            ...part.state,
            output: 'RUN v4.1.11\nTests  1 failed | 4 skipped (5)\n\nExit code: 1',
        },
    } as ToolPartType;
    await act(async () => root!.render(<ToolPart part={logPart} isExpanded onToggle={onToggle} isMobile={isMobile} />));
    expect(host.querySelector('[data-shell-peek-summary]')?.textContent).toContain('1 failed · 4 skipped');
    expect(host.querySelector('[data-shell-exit-badge="1"]')).not.toBeNull();
});

test('task message avatars match sidebar faces for distinct tasks, late identity and continuation', async () => {
    live.store = createStore(() => ({ status: { type: 'idle' } as SessionStatus }));
    live.messages = [];
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    const render = async (sessionIDs: (string | undefined)[], suffix = '') => {
        const parts = sessionIDs.map((sessionID, index) => ({
            id: `tool-${index}${suffix}`, sessionID: 'ses_parent', messageID: 'msg_parent',
            type: 'tool', tool: 'subagent', callID: `call-${index}${suffix}`,
            state: {
                status: 'completed', input: { agent: 'general' }, metadata: { sessionID },
                output: '', title: 'General', time: { start: 100, end: 110 },
            },
        } as ToolPartType));
        const faces = mergeWorkStatusSubagents(projectTranscriptSubagents({
            messageOrder: ['msg_parent'], partsByMessageID: { msg_parent: parts },
        }), []);
        await act(async () => root!.render(<>
            <div data-messages>{parts.map((part) => <ToolPart key={part.id} part={part} isExpanded={false} onToggle={() => {}} isMobile={false} />)}</div>
            <div data-sidebar>{faces.map((face) => <AgentAvatar key={face.key} name={face.seed} />)}</div>
        </>));
        const images = (selector: string) => Array.from(host.querySelectorAll(`${selector} [data-agent-avatar] img`), (img) => img.getAttribute('src'));
        const messages = images('[data-messages]');
        expect(messages).toHaveLength(3);
        expect(new Set(messages).size).toBe(3);
        expect(messages).toEqual(images('[data-sidebar]'));
        return messages;
    };
    await render([undefined, undefined, undefined]);
    const ids = ['ses_task_one', 'ses_task_two', 'ses_task_three'];
    const assigned = await render(ids);
    expect(await render(ids, '-continued')).toEqual(assigned);
});

test.each(['completed', 'error'])('tool elapsed time survives projection, remount and %s settlement', async (status) => {
    live.store = createStore(() => ({ status: { type: 'busy' } as SessionStatus }));
    live.messages = [];
    const clock = vi.spyOn(Date, 'now').mockReturnValue(11_000);
    const project = (time: Record<string, number>, toolStatus = 'running') => {
        const row = normalizeSessionProjectionMessage('ses_parent', {
            id: 'msg_parent', type: 'assistant', time: { created: 500 },
            content: [{ type: 'tool', id: 'tool-clock', name: 'shell', time,
                state: { status: toolStatus, input: { command: 'pwd' }, metadata: {} } }],
        })!;
        return row.parts[0] as ToolPartType;
    };
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    const render = async (part: ToolPartType) => {
        await act(async () => root!.render(<ToolPart part={part} isExpanded={false} onToggle={() => {}} isMobile={false} />));
    };
    await render(project({ created: 500, ran: 1_000 }));
    expect(host.textContent).toContain('10.0s');
    await act(async () => root!.render(null));
    clock.mockReturnValue(16_000);
    await render(project({ created: 500, ran: 1_000 }));
    expect(host.textContent).toContain('15.0s');
    await render(project({ created: 500, ran: 1_000, completed: 13_000 }, status));
    expect(host.textContent).toContain('12.0s');
});

test.each([
    [59_000, '59.0s'],
    [60_000, '1m 0s'],
    [96_000, '1m 36s'],
    [119_999, '1m 59s'],
    [301_000, '5m 1s'],
    [825_000, '13m 45s'],
    [7_200_000, '120m 0s'],
] as const)('shell duration displays %s ms without a cap', async (elapsed, expected) => {
    live.store = createStore(() => ({ status: { type: 'busy' } as SessionStatus }));
    live.messages = [];
    vi.spyOn(Date, 'now').mockReturnValue(1_000 + elapsed);
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    for (const status of ['running', 'completed'] as const) {
        const part = {
            id: 'tool-clock', sessionID: 'ses_parent', messageID: 'msg_parent',
            type: 'tool', tool: 'shell', callID: 'call-clock',
            state: {
                status, input: { command: 'pwd' }, metadata: {}, output: '', title: 'Shell',
                time: { start: 1_000, ...(status === 'completed' ? { end: 1_000 + elapsed } : {}) },
            },
        } as ToolPartType;
        await act(async () => root!.render(<ToolPart part={part} isExpanded={false} onToggle={() => {}} isMobile />));
        expect(host.textContent).toContain(expected);
    }
});

test.each(['session.tool.success', 'session.tool.failed'])('late live tool timing replaces missing timing and stays fixed after %s', async (terminalEvent) => {
    live.store = createStore(() => ({ status: { type: 'busy' } as SessionStatus }));
    live.messages = [];
    vi.spyOn(Date, 'now').mockReturnValue(11_000);
    const state: TranscriptEventDraft = { message: {}, part: {} };
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    const event = async (type: string, eventCreated: number) => {
        applyTranscriptDirectoryEvent(state, { type, properties: {
            sessionID: 'ses_parent', assistantMessageID: 'msg_parent', id: 'tool-clock',
            name: 'shell', input: { command: 'pwd' }, eventCreated,
        } });
        const part = state.part.msg_parent[0] as ToolPartType;
        await act(async () => root!.render(<ToolPart part={part} isExpanded={false} onToggle={() => {}} isMobile={false} />));
    };
    await event('session.tool.input.started', 500);
    expect(host.textContent).not.toMatch(/\d+\.\ds/);
    await event('session.tool.called', 1_000);
    expect(host.textContent).toContain('10.0s');
    await event(terminalEvent, 9_000);
    expect(host.textContent).toContain('8.0s');
});

test.each([false, true])('background child follows session status across repeated executions (mobile=%s)', async (isMobile) => {
    live.store = createStore(() => ({ status: { type: 'idle' } as SessionStatus }));
    live.messages = [{
        info: { role: 'user' },
        parts: [{ type: 'text', text: '<subagent sessionID="ses_child" state="completed">Previous run finished</subagent>' }],
    }];
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    const part = {
        id: 'tool-background', sessionID: 'ses_parent', messageID: 'msg_parent',
        type: 'tool', tool: 'subagent', callID: 'call-background',
        state: {
            status: 'completed', input: { agent: 'explore', background: true },
            metadata: { sessionID: 'ses_child', status: 'running' },
            output: 'The subagent is working in the background.', title: 'Explore',
            time: { start: 100, end: 110 },
        },
    } as ToolPartType;
    await act(async () => root!.render(<ToolPart part={part} isExpanded={false} onToggle={() => {}} isMobile={isMobile} />));
    expect(host.querySelector('.animate-text-shimmer')).toBeNull();
    await act(async () => live.store.setState({ status: { type: 'busy' } }));
    expect(host.querySelector('.animate-text-shimmer')).not.toBeNull();
    await act(async () => live.store.setState({ status: { type: 'retry', attempt: 1, message: 'Retrying', next: 500 } }));
    expect(host.querySelector('.animate-text-shimmer')).not.toBeNull();
    await act(async () => live.store.setState({ status: { type: 'idle' } }));
    expect(host.querySelector('.animate-text-shimmer')).toBeNull();
    await act(async () => live.store.setState({ status: { type: 'busy' } }));
    expect(host.querySelector('.animate-text-shimmer')).not.toBeNull();
});
