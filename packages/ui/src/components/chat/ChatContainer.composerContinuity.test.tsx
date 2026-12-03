import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { ComposerFoot, DraftComposerFoot } from './ComposerFoot';
import { ChatSessionFoot, ChatSessionFrame } from './ChatSessionFrame';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// Execute the production render branches, isolating transcript/data hooks from DOM reconciliation.
const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'ChatContainer.tsx'), 'utf8');
const ast = ts.createSourceFile('ChatContainer.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let branches = '';
let prompt = '';
const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'promptSurface' && node.initializer) {
        prompt = `const promptSurface = ${node.initializer.getText(ast)};`;
    }
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'ChatContainerContent'
        && node.initializer && ts.isArrowFunction(node.initializer) && ts.isBlock(node.initializer.body)) {
        const statements = node.initializer.body.statements;
        const start = statements.findIndex((statement) => ts.isIfStatement(statement)
            && statement.expression.getText(ast) === '!currentSessionId && !draftOpen');
        branches = statements.slice(start).map((statement) => statement.getText(ast)).join('\n');
    }
    ts.forEachChild(node, visit);
};
visit(ast);
if (!branches || !prompt) throw new Error('Missing session render branches');
branches = `${prompt}\n${branches}`;
const branchAst = ts.createSourceFile('branches.tsx', branches, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const bindings = new Set<string>(['React']);
const collect = (node: ts.Node) => {
    if (ts.isIdentifier(node) && /^[A-Za-z_$][\w$]*$/.test(node.text)) bindings.add(node.text);
    ts.forEachChild(node, collect);
};
collect(branchAst);
bindings.delete('promptSurface');
const compiled = ts.transpileModule(`const renderBranch = () => { ${branches} };`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, module: ts.ModuleKind.None },
}).outputText;
const createRender = new Function(...bindings, `${compiled}\nreturn renderBranch;`);
const Empty = () => null;
const Passthrough = ({ children }: { children?: React.ReactNode }) => <>{children}</>;
const Composer = () => <textarea defaultValue="loading draft" autoFocus />;
const host = document.createElement('div');
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
    document.body.append(host);
    root = createRoot(host);
});
afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
});

const render = async (overrides: Record<string, unknown>) => {
    const scope: Record<string, unknown> = {
        React, cn: (...values: unknown[]) => values.filter(Boolean).join(' '),
        currentSessionId: 'session', isMobile: false, isDesktopExpandedInput: false,
        draftOpen: false, draftSubmitting: false, draftEstablishing: false,
        active: true,
        useCompactDraftLayout: true, newSessionDraft: { draftID: 'draft' },
        NewChatHistoryImportEntry: () => <button type="button">Import history</button>,
        DraftPresetChips: Empty, renderDraftTitle: (title: string) => title, BusyDots: Empty,
        hasSessionHistoryLoadError: false, isSessionHydrating: false, sessionIsWorking: false,
        renderedViewportMessages: [{}], HYDRATING_SKELETON_ITEMS: [],
        timelineController: { historySignals: {} }, navigation: {},
        promptAvailability: {}, ChatInput: Composer,
        t: (key: string) => key,
        ChatViewport: Empty, Skeleton: Empty, DesktopComposerEdgeFade: Empty, ComposerFoot, DraftComposerFoot,
        TimelineDialog: Empty, TranscriptScrollControls: Empty,
        TranscriptSearch: Passthrough,
        ChatEmptyState: Empty, Icon: Empty, Button: Empty,
        MobileBackgroundWorkBar: Empty,
        ChatSessionFrame, ChatSessionFoot, ChatTranscript: Empty, ChatSessionScrollControls: Empty, ChatSessionTimelineDialog: Empty,
        ...overrides,
    };
    // The shared shell owns the swap scope ref and the scroll wiring; the frame only reads these fields.
    scope.shell = {
        composerSwapScopeRef: React.createRef<HTMLDivElement>(), isMobile: scope.isMobile,
        scrollRef: { current: null }, messageListRef: { current: null },
        timeline: { historySignals: {}, handleHistoryScroll: () => undefined }, navigation: {},
        follow: { notifyContentChange: () => undefined, getAnimationHandlers: () => ({}), isFollowingProgrammatically: false },
        scrollViewportOnSend: () => undefined, resumeToLatestInstant: () => undefined,
        handleLoadOlderClick: () => undefined, handlePromptNavigatorSelect: () => undefined,
        ...(overrides.shell as object | undefined),
    };
    const RenderBranch = createRender(...Array.from(bindings, (key) => scope[key]));
    // Keep the parent component identity stable across the production branch transition.
    await act(async () => root.render(RenderBranch()));
};

describe('session loading composer continuity', () => {
    test.each([true, false])('renders one history entry in the active new draft (compact=%s)', async (useCompactDraftLayout) => {
        const draft = { useCompactDraftLayout, currentSessionId: null, draftOpen: true };
        const entries = () => [...host.querySelectorAll('button')].filter((button) => button.textContent === 'Import history');
        await render(draft);
        expect(entries()).toHaveLength(1);
        for (const state of [
            { active: false }, { readOnly: true }, { isVSCode: true }, { isDesktopExpandedInput: true },
            { draftEstablishing: true }, { newSessionDraft: { draftID: 'draft', parentID: 'parent' } },
            { currentSessionId: 'existing' },
        ]) {
            await render({ ...draft, ...state });
            expect(entries()).toHaveLength(0);
        }
    });

    test.each([
        { isMobile: true, isDesktopExpandedInput: false, useCompactDraftLayout: true },
        { isMobile: false, isDesktopExpandedInput: false, useCompactDraftLayout: false },
        { isMobile: false, isDesktopExpandedInput: true, useCompactDraftLayout: false },
    ])('preserves the focused input from draft through first send ($isMobile, $isDesktopExpandedInput)', async (layout) => {
        const draft = { ...layout, currentSessionId: null, draftOpen: true };
        await render(draft);
        const textarea = host.querySelector('textarea')!;
        textarea.focus();
        for (const state of [
            { ...draft, draftEstablishing: true },
            draft,
            { ...draft, draftEstablishing: true, draftPendingMessage: { info: { id: 'message' }, parts: [] } },
            { ...draft, draftSubmitting: true, draftPendingMessage: { info: { id: 'message' }, parts: [] } },
            { ...layout, sessionIsWorking: true },
        ]) {
            await render(state);
            expect(host.querySelector('textarea')).toBe(textarea);
            expect(document.activeElement).toBe(textarea);
            expect(textarea.closest('.invisible')).toBeNull();
        }
    });

    test.each([
        { isMobile: false, isDesktopExpandedInput: false },
        { isMobile: true, isDesktopExpandedInput: false },
        { isMobile: false, isDesktopExpandedInput: true },
    ])('preserves typing and selection when history arrives ($isMobile, $isDesktopExpandedInput)', async (layout) => {
        await render({ ...layout, isSessionHydrating: true });
        const textarea = host.querySelector('textarea')!;
        textarea.value = 'already typing during loading';
        textarea.focus();
        textarea.setSelectionRange(8, 14, 'backward');
        await render(layout);
        expect(host.querySelector('textarea')).toBe(textarea);
        expect(document.activeElement).toBe(textarea);
        expect(textarea.value).toBe('already typing during loading');
        expect([textarea.selectionStart, textarea.selectionEnd, textarea.selectionDirection]).toEqual([8, 14, 'backward']);
    });

    test('preserves the input through load failure, retry and empty history', async () => {
        await render({ isSessionHydrating: true });
        const textarea = host.querySelector('textarea')!;
        textarea.value = 'unsent text';
        textarea.setSelectionRange(3, 3);
        for (const state of [
            { hasSessionHistoryLoadError: true },
            { isSessionHydrating: true },
            { renderedViewportMessages: [] },
            { warning: 'partial history' },
        ]) {
            await render(state);
            expect(host.querySelector('textarea')).toBe(textarea);
            expect(textarea.value).toBe('unsent text');
            expect(textarea.selectionStart).toBe(3);
        }
    });

    test('keeps a collapsed caret when scroll controls and warnings appear', async () => {
        await render({ isSessionHydrating: true });
        const textarea = host.querySelector('textarea')!;
        textarea.value = 'before after';
        textarea.setSelectionRange(7, 7);
        await render({ warning: 'partial history', timelineController: { historySignals: {}, showScrollToBottom: true } });
        expect(host.querySelector('textarea')).toBe(textarea);
        expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([7, 7]);
        textarea.setRangeText('inserted ', textarea.selectionStart, textarea.selectionEnd, 'end');
        expect(textarea.value).toBe('before inserted after');
    });
});
