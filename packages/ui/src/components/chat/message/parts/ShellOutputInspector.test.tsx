import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ShellOutputInspector } from './ShellOutputInspector';
import { parseShellOutput } from './shellOutputModel';
import { copyTextToClipboard } from '@/lib/clipboard';

const highlighted = vi.hoisted(() => vi.fn());
vi.mock('@/lib/i18n', () => ({
    useI18n: () => ({
        t: (key: string, params?: Record<string, unknown>) => {
            if (!params) return key;
            return `${key}:${JSON.stringify(params)}`;
        },
    }),
}));
vi.mock('@/components/code/WorkerHighlightedCode', () => ({
    WorkerHighlightedCode: ({ code, language, wrap }: { code: string; language: string; wrap?: boolean }) => {
        highlighted(code, language, wrap);
        return <pre data-language={language} data-wrap={String(Boolean(wrap))}>{code}</pre>;
    },
}));
vi.mock('@/lib/clipboard', () => ({ copyTextToClipboard: vi.fn().mockResolvedValue({ ok: true }) }));
vi.mock('@/components/ui', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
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
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    vi.clearAllMocks();
});

afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    document.getElementById('mobile-overlay-root')?.remove();
    vi.restoreAllMocks();
});

test.each([false, true])('closed inspector mounts no body and runs zero highlighting (mobile=%s)', async (isMobile) => {
    const parsed = parseShellOutput(
        '{"largeInteger":9007199254740993,"state":"running"}\n\nExit code: 75',
    );
    await act(async () =>
        root.render(
            <ShellOutputInspector
                open={false}
                onOpenChange={() => {}}
                isMobile={isMobile}
                title="dispatch.py wait"
                command="python3 dispatch.py wait"
                parsed={parsed}
            />,
        ),
    );
    expect(document.querySelector('[data-shell-inspector-body]')).toBeNull();
    expect(highlighted).not.toHaveBeenCalled();
});

test.each([false, true])('opens platform overlay, copies clean output without Exit code, and switches JSON views preserving large integers (mobile=%s)', async (isMobile) => {
    const rawJson = '{"state":"running","largeInteger":9007199254740993,"tmux":"agy-e617"}';
    const parsed = parseShellOutput(`${rawJson}\n\nExit code: 75`);
    const onOpenChange = vi.fn();

    await act(async () =>
        root.render(
            <ShellOutputInspector
                open
                onOpenChange={onOpenChange}
                isMobile={isMobile}
                title="dispatch.py wait"
                command="python3 dispatch.py wait"
                parsed={parsed}
                durationLabel="45.1s"
            />,
        ),
    );

    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelector('[data-shell-exit-badge="75"]')).not.toBeNull();
    expect(dialog.querySelector('[data-shell-inspector-view="fields"]')).not.toBeNull();

    if (isMobile) {
        expect(document.querySelector('[data-yuri-motion-id^="shell-inspector-"]')).not.toBeNull();
    } else {
        expect(dialog.getAttribute('data-slot')).toBe('dialog-content');
    }

    // Copy clean output strips Exit code banner
    const copyButton = dialog.querySelector<HTMLButtonElement>('[aria-label="chat.toolPart.copyOutput"]')!;
    await act(async () => copyButton.click());
    expect(copyTextToClipboard).toHaveBeenCalledWith(rawJson);

    // Switch to JSON Tree
    const tabs = Array.from(dialog.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const treeTab = tabs.find((tab) => tab.textContent?.includes('chat.toolPart.shell.view.tree'))!;
    await act(async () => treeTab.click());
    expect(dialog.querySelector('[data-shell-inspector-view="tree"]')).not.toBeNull();

    // Switch to Raw JSON and verify unmodified raw source (unsafe integer intact)
    const rawTab = tabs.find((tab) => tab.textContent?.includes('chat.toolPart.shell.view.raw'))!;
    await act(async () => rawTab.click());
    expect(dialog.querySelector('[data-shell-inspector-view="raw"]')).not.toBeNull();
    expect(dialog.querySelector('[aria-label="chat.toolPart.shell.wrapToggleAria"]')).toBeNull();
    expect(dialog.querySelector('[data-language="json"]')?.textContent).toBe(rawJson);
    expect(highlighted).toHaveBeenCalledWith(rawJson, 'json', true);
});

test('supports search filtering and error-only toggle on log output', async () => {
    const log = [
        'RUN v4.1.11 /workspace',
        '✓ keeps draft text',
        '× restores scroll anchor',
        '  AssertionError: expected 428 to be 412',
        'Tests  1 failed | 1 passed (2)',
        '',
        'Exit code: 1',
    ].join('\n');
    const parsed = parseShellOutput(log);

    await act(async () =>
        root.render(
            <ShellOutputInspector
                open
                onOpenChange={() => {}}
                isMobile={false}
                title="vitest run"
                command="bunx vitest run"
                parsed={parsed}
            />,
        ),
    );

    const dialog = document.querySelector('[role="dialog"]')!;
    const logView = dialog.querySelector('[data-shell-inspector-view="log"]')!;
    expect(dialog.querySelector('[aria-label="chat.toolPart.shell.wrapToggleAria"]')).toBeNull();
    expect(logView.textContent).toContain('keeps draft text');
    expect(logView.textContent).toContain('AssertionError');

    // Toggle only errors
    const onlyErrorsButton = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent?.includes('chat.toolPart.shell.onlyErrors'),
    )!;
    await act(async () => onlyErrorsButton.click());
    expect(dialog.querySelector('[data-shell-inspector-view="log"]')?.textContent).not.toContain('keeps draft text');
    expect(dialog.querySelector('[data-shell-inspector-view="log"]')?.textContent).toContain('AssertionError');

    // Filter with search query
    const input = dialog.querySelector<HTMLInputElement>('input[type="text"]')!;
    await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setter?.call(input, '428');
        input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(dialog.querySelector('[data-shell-inspector-view="log"]')?.textContent).toContain('expected 428');
    expect(dialog.querySelector('[data-shell-inspector-view="log"]')?.textContent).not.toContain('restores scroll anchor');
});

test('formats nested JSONL event objects readably without [object Object] or interactive-border stacking', async () => {
    const jsonl = [
        '{"event":"step_update","step_update":{"step_index":61,"state":"DONE","step_type":"tool","tool_name":"edit_file"}}',
        '{"event":"step_update","step_update":{"step_index":62,"state":"ERROR","tool_name":"run_command","error":"denied"}}',
    ].join('\n');
    const parsed = parseShellOutput(jsonl);

    await act(async () =>
        root.render(
            <ShellOutputInspector
                open
                onOpenChange={() => {}}
                isMobile={false}
                title="tail events.jsonl"
                command="tail -n 30 events.jsonl"
                parsed={parsed}
            />,
        ),
    );

    const dialog = document.querySelector('[role="dialog"]')!;
    const eventsView = dialog.querySelector('[data-shell-inspector-view="events"]')!;
    expect(eventsView.textContent).not.toContain('[object Object]');
    expect(eventsView.textContent).toContain('state=DONE');
    expect(eventsView.textContent).toContain('tool_name=edit_file');
    expect(eventsView.textContent).toContain('state=ERROR');
    expect(dialog.innerHTML).not.toContain('border-[var(--interactive-border)]');
});
