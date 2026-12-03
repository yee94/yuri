import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { useEvent, useEventListener } from '@reactuses/core';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterEach, expect, it, vi } from 'vitest';
import { buildHighlightParts, mentionRangesToHighlightRanges, tokenizeMarkdown } from './composerHighlight';
import { highlightFencedCode } from './composerCodeHighlight';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/icon/Icon';
import { VoiceActivityIcon } from '@/components/dictation/VoiceActivityIcon';
import { cn } from '@/lib/utils';
import { useSessionUIStore } from '@/sync/session-ui-store';
import * as mobileNavigation from '@/mobile/useMobileNavigationStore';
import { createChatInputControllerWiring } from './chatInputSurfaceWiring';
import type { ChatInputSurface } from './chatInputSurface';
import { materializeComposerDocument, serializeComposerDocument } from '@/composer/document';
import { draftKeyString } from '@/sync/input-draft-types';
import { useComposerTextareaAutosize } from './useComposerTextareaAutosize';
import { resolveComposerVisibleAgents } from './chatComposerCatalog';
import { parseSlashCommandInvocation } from '@/composer/inline-visual';
import { getLocalChatCommand, preservesComposerResources } from './localCommandClassifier';
import { stripLeadingSlashCommandSlot } from './typedSlashChipPromotion';
import { shouldRouteComposerThroughQueue, assistantQueueAdmissionAvailable, isQueueAdmissionRuntimeCurrent } from './queueAdmission';
import { resolveComposerActionAvailability } from './chatPromptAvailability';
import { composerSendPhase } from '@/sync/composer-send-manager';
import { normalizePath } from '@/lib/pathNormalization';

vi.mock('@/sync/session-ui-store', async () => {
    const { create } = await import('zustand');
    return { useSessionUIStore: create<{
        currentSessionId: string | null;
        currentSessionDirectory: string | null;
        newSessionDraft: { open: boolean };
        openNewSessionDraft: () => void;
    }>((set) => ({
        currentSessionId: null, currentSessionDirectory: null, newSessionDraft: { open: false },
        openNewSessionDraft: () => set({ currentSessionId: null, newSessionDraft: { open: true } }),
    })) };
});

const source = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'ChatInput.tsx'), 'utf8');
const ast = ts.createSourceFile('ChatInput.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declarations = new Map<string, string>();
let resizeListener = '';
let dictationTailEffect = '';
let primaryCatalog = '';
let modelControls = '';
let primaryCreate = '';
let dismissQuestions = '';
const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node)) declarations.set(node.name.getText(ast), `const ${node.getText(ast)};`);
    if (ts.isCallExpression(node) && node.expression.getText(ast) === 'useEventListener'
        && node.arguments[1]?.getText(ast) === 'updateAutocompleteOverlayPosition') resizeListener = `${node.getText(ast)};`;
    if (ts.isCallExpression(node) && node.expression.getText(ast) === 'React.useLayoutEffect'
        && node.getText(ast).includes('textarea.scrollTop = textarea.scrollHeight')) dictationTailEffect = `${node.getText(ast)};`;
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'primarySurface') {
        const call = node.initializer as ts.CallExpression;
        const value = call.arguments[0] as ts.ObjectLiteralExpression;
        const selection = value.properties.find(prop => prop.name?.getText(ast) === 'selection') as ts.PropertyAssignment;
        const catalog = (selection.initializer as ts.ObjectLiteralExpression).properties.find(prop => prop.name?.getText(ast) === 'catalog') as ts.PropertyAssignment;
        primaryCatalog = catalog.initializer.getText(ast);
        const backend = value.properties.find(prop => prop.name?.getText(ast) === 'backend') as ts.PropertyAssignment;
        const create = (backend.initializer as ts.ObjectLiteralExpression).properties.find(prop => prop.name?.getText(ast) === 'create') as ts.PropertyAssignment;
        primaryCreate = create.initializer.getText(ast);
    }
    if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(ast) === 'MemoModelControls'
        && node.getText(ast).includes('min-w-0 flex-1 justify-end')) modelControls = node.getText(ast);
    if (ts.isIfStatement(node) && node.thenStatement.getText(ast).includes('const dismissedQuestions =')) dismissQuestions = node.getText(ast);
    ts.forEachChild(node, visit);
};
visit(ast);

it('removes desktop draft welcome chrome as soon as submission starts', () => {
    const conditions: string[] = [];
    const findWelcome = (node: ts.Node) => {
        if (ts.isJsxExpression(node) && node.expression && ts.isConditionalExpression(node.expression)) {
            const content = node.expression.whenTrue.getText(ast);
            if (content.includes('<DraftPresetChips') || (content.includes('<h1') && content.includes('renderDraftTitle('))) {
                conditions.push(node.expression.condition.getText(ast));
            }
        }
        ts.forEachChild(node, findWelcome);
    };
    findWelcome(ast);
    expect(conditions).toHaveLength(2);
    const scope = {
        surfaceHasNewDraft: true, newSessionDraftOpen: true,
        isDesktopExpanded: false, isMobile: false, isVSCode: false, isMiniChatSurface: false,
        draftBusy: false,
    };
    for (const condition of conditions) {
        const visible = new Function(...Object.keys(scope), `return ${condition};`);
        expect(visible(...Object.values(scope))).toBe(true);
        expect(visible(...Object.values({ ...scope, draftBusy: true }))).toBe(false);
    }
});

// Execute the production admission boundary, stopping before resource/selection work.
function admissionHandler(name: string, stopBefore: string, scope: Record<string, unknown>) {
    const declaration = declarations.get(name)!;
    const start = declaration.indexOf('=> {') + '=> {'.length;
    const body = declaration.slice(start, declaration.indexOf(stopBefore));
    const compiled = ts.transpileModule(`const handler = async (options) => { ${body}\nreturn { admitted: true, delivery: typeof delivery === 'undefined' ? undefined : delivery, steerAfterAdmit: typeof steerAfterAdmit === 'undefined' ? false : steerAfterAdmit }; };`, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText;
    return new Function(...Object.keys(scope), `${compiled}\nreturn handler;`)(...Object.values(scope));
}

function goalAdmissionScope(text: string, options: { armed?: boolean; running?: boolean; queued?: boolean } = {}) {
    const snapshot = { message: text, document: { text, references: [] }, hasContent: true };
    return {
        surface: { active: true, kind: 'primary', deliveryTarget: { kind: 'primary' } },
        hostRuntime: null, antigravitySelected: false,
        submissionBlocked: false, inputMode: 'normal', currentSessionId: 'session', currentDirectory: '/repo',
        getCurrentInputSnapshot: () => snapshot, submitBtwCommand: () => false, composerMentions: [],
        useSessionBtwStore: { getState: () => ({ ask: vi.fn() }) },
        useSessionGoalArmStore: { getState: () => ({ armed: options.armed ?? false }) },
        useSessionUIStore: { getState: () => ({ stagedMessageEdit: null }) },
        claimedByEstablishingFollowUp: () => false, isSubmissionInFlight: () => false,
        sessionIsRunning: options.running ?? true, hasQueuedMessages: options.queued ?? true,
        sendableAttachedFiles: [], attachedFiles: [], hasDrafts: false, captureSubmission: () => ({}),
        serializeComposerDocument, parseSlashCommandInvocation, getLocalChatCommand, preservesComposerResources,
        stripLeadingSlashCommandSlot, shouldRouteComposerThroughQueue, assistantQueueAdmissionAvailable,
        isCommandAllowedForSubmission: () => true, isChatInputCommandAllowed: () => true,
        queueFrozen: false, serverQueue: { mode: 'server' },
        queueMessageFromEvent: vi.fn(), queuedMessages: [], controllerWiring: null,
        newSessionDraftOpen: false, resolvedDraftBusy: false, beginSubmissionFlight: vi.fn(() => true),
        ascendingId: () => 'pending-message', setNativeQueueAdmission: vi.fn(), setSteeringMessageIDs: vi.fn(),
        surfaceResources: { captureRuntime: () => ({}) },
        toast: { error: vi.fn() }, t: (key: string) => key,
    };
}

it.each([
    { hasNewDraft: false, fails: false }, { hasNewDraft: true, fails: false },
    { hasNewDraft: false, fails: true }, { hasNewDraft: true, fails: true },
])('remote production submit owns new-session identity and resource consumption: %j', async ({ hasNewDraft, fails }) => {
    const send = vi.fn(async () => { if (fails) throw new Error('Remote offline'); });
    const flush = vi.fn(async () => undefined);
    const end = vi.fn();
    const clear = vi.fn();
    const restore = vi.fn();
    const runtime = { transportIdentity: 'transport', generation: 1 };
    const capture = { runtime, text: 'remote text' };
    const consumeSynthetic = vi.fn();
    const removeInline = vi.fn();
    const synthetic = { partID: 'part-1', text: 'Synthetic context', synthetic: true, attachments: [] };
    let releaseCatalog!: () => void;
    const catalogWait = new Promise<void>((resolve) => { releaseCatalog = resolve; });
    const scope = {
        ...goalAdmissionScope('remote text'),
        hostRuntime: { entry: { sdk: vi.fn(), location: { hubId: 'hub', hostId: 'remote', directory: 'C:\\repo' } } },
        remoteQueryClient: { ensureQueryData: async () => { await catalogWait; return []; } }, installedSkillsQueryOptions: () => ({}),
        rawAgentsQueryOptions: () => ({}), ensureRemoteComposerSessions: async () => [],
        surface: { active: true, kind: 'secondary', surfaceID: 'remote-surface', sessionID: 'remote-session',
            transportIdentity: 'transport', runtimeGeneration: 1, deliveryTarget: { kind: 'primary' },
            commands: { hasNewDraft }, selection: { value: { providerID: 'remote-provider', modelID: 'model' }, flush }, backend: { send } },
        draftKey: { transportIdentity: 'transport', owner: { kind: 'session' as const, ownerID: 'remote-owner' } },
        availableSkills: [], agents: [], confirmedFileMentions: [], composerQuoteScope: null,
        compileChatComposerDelivery: ({ plan }: { plan: { chunks: Array<{ text: string }> } }) => ({ text: plan.chunks.map((chunk) => chunk.text).join(''), attachments: [], semantics: [] }),
        dedupeDeliveryAttachments: (files: unknown[]) => files, sanitizeAttachmentsForSend: (files: unknown[]) => files,
        messageWithComposerQuotes: (_quotes: unknown, text: string) => text,
        appendInlineComments: (text: string) => `${text}\nInline comment`,
        buildSyntheticDeliveryParts: (parts: unknown[]) => parts,
        useInputStore: { getState: () => ({ getDraftAttachmentViews: () => [], consumeDraftSyntheticParts: consumeSynthetic, captureDraftRuntime: () => runtime }) },
        surfaceResources: { inlineDrafts: [{ id: 'comment-1', createdAt: 1 }], removeInlineDraft: removeInline, getDraft: () => ({ syntheticParts: [synthetic] }) },
        endSubmissionFlight: end, replacePlainDocument: clear.mockReturnValue({ revision: 1 }),
        captureSubmission: () => capture, recoverSubmission: restore, isQueueAdmissionRuntimeCurrent, draftKeyString,
        scrollToBottom: vi.fn(),
    };
    const submit = admissionHandler('handleSubmit', 'const quotesAtSubmit', scope);
    const pending = submit();
    scope.surface.selection.value = { providerID: 'changed-during-wait', modelID: 'new-model' };
    releaseCatalog();
    await pending;
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ providerID: 'remote-provider', modelID: 'model', sessionID: hasNewDraft ? null : 'remote-session', directory: 'C:\\repo', text: 'remote text\nInline comment', parts: [synthetic], options: { delivery: 'queue', messageID: 'pending-message' } }));
    expect(scope.queueMessageFromEvent).not.toHaveBeenCalled();
    expect(end).toHaveBeenCalledOnce();
    expect(clear).toHaveBeenCalledExactlyOnceWith('');
    if (fails) {
        expect(restore).toHaveBeenCalledExactlyOnceWith({ ...capture, key: scope.draftKey, keyID: draftKeyString(scope.draftKey) });
        expect(removeInline).not.toHaveBeenCalled();
        expect(consumeSynthetic).not.toHaveBeenCalled();
        expect(scope.toast.error).toHaveBeenCalled();
        return;
    }
    expect(restore).not.toHaveBeenCalled();
    expect(removeInline).toHaveBeenCalledWith('comment-1');
    expect(consumeSynthetic).toHaveBeenCalledOnce();
    const retain = consumeSynthetic.mock.calls[0][1];
    expect(retain(synthetic)).toBe(false);
    expect(retain({ partID: 'concurrently-added' })).toBe(true);
});

it('remote production /timeline opens the local dialog before admission or resource consumption', async () => {
    const open = vi.fn();
    const send = vi.fn();
    const clear = vi.fn();
    const scope = {
        ...goalAdmissionScope('/timeline'),
        hostRuntime: { entry: { location: { hubId: 'hub', hostId: 'host', directory: '/repo' } } },
        useUIStore: { getState: () => ({ setTimelineDialogOpen: open }) },
        surface: { active: true, kind: 'secondary', deliveryTarget: { kind: 'primary' }, backend: { send } },
        replacePlainDocument: clear,
    };
    const submit = admissionHandler('handleSubmit', 'const quotesAtSubmit', scope);
    await submit();
    expect(open).toHaveBeenCalledWith(true);
    expect(send).not.toHaveBeenCalled();
    expect(scope.beginSubmissionFlight).not.toHaveBeenCalled();
    expect(clear).toHaveBeenCalledWith('');
});

it.each([
    { input: 'Read @notes.md', text: 'Read @notes.md', shell: false },
    { input: '!printf test', text: 'printf test', shell: true },
])('routes an Antigravity draft through ACP before OpenCode admission: $input', async ({ input, text, shell }) => {
    const scope = goalAdmissionScope(input);
    const document = scope.getCurrentInputSnapshot().document;
    const getDocument = vi.fn(() => document);
    const replacePlainDocument = vi.fn();
    const endSubmissionFlight = vi.fn();
    const submit = vi.fn(async ({ onAccepted }: { onAccepted: () => void }) => { onAccepted(); return null; });
    const run = admissionHandler('handleSubmit', 'const quotesAtSubmit', {
        ...scope, antigravitySelected: true, antigravityDraft: { submit }, composerQuotes: [],
        getDocument, replacePlainDocument, endSubmissionFlight, setInputMode: vi.fn(), scrollToBottom: vi.fn(),
    });
    await run();
    expect(submit).toHaveBeenCalledExactlyOnceWith({ text, shell, onAccepted: expect.any(Function) });
    expect(replacePlainDocument).toHaveBeenCalledExactlyOnceWith('');
    expect(endSubmissionFlight).toHaveBeenCalledOnce();
    expect(scope.queueMessageFromEvent).not.toHaveBeenCalled();
    replacePlainDocument.mockClear();
    getDocument.mockReturnValue({ ...document, text: 'New draft text' });
    await run();
    expect(replacePlainDocument).not.toHaveBeenCalled();
});

it.each(['/goal ship the fix', '/goal pause', '/GOAL resume', '/\u2003goal clear', 'Implement plan'])('Goal submit bypasses ordinary queue admission: %s', async (text) => {
    for (const queued of [false, true]) {
        for (const running of [false, true]) {
            for (const options of [undefined, { delivery: 'queue' }, { delivery: 'steer' }, { steerAfterAdmit: true }]) {
                const scope = goalAdmissionScope(text, { armed: text === 'Implement plan', queued, running });
                const submit = admissionHandler('handleSubmit', 'const quotesAtSubmit', scope);
                const result = await submit(options);
                expect(result).toEqual({
                    admitted: true,
                    delivery: running ? options?.steerAfterAdmit ? 'steer' : options?.delivery : undefined,
                    steerAfterAdmit: false,
                });
                expect(scope.queueMessageFromEvent).not.toHaveBeenCalled();
                expect(scope.setNativeQueueAdmission).not.toHaveBeenCalled();
                expect(scope.setSteeringMessageIDs).not.toHaveBeenCalled();
            }
        }
    }
});

it.each(['/goal ship the fix', '/goal pause', '/goal resume', '/goal clear', 'Implement plan'])('queue button routes Goal immediately to the native command path: %s', async (text) => {
    const handleSubmit = vi.fn();
    const scope = { ...goalAdmissionScope(text, { armed: text === 'Implement plan' }), handleSubmit };
    const queue = admissionHandler('handleQueueMessage', "if (!beginSubmissionFlight('queue'))", scope);
    await queue();
    expect(handleSubmit).toHaveBeenCalledExactlyOnceWith({ delivery: 'queue' });
    expect(scope.beginSubmissionFlight).not.toHaveBeenCalled();
});

it('ordinary running follow-ups still enter the existing queue', async () => {
    const scope = goalAdmissionScope('An ordinary follow-up');
    const submit = admissionHandler('handleSubmit', 'const quotesAtSubmit', scope);
    expect(await submit({ delivery: 'queue' })).toBeUndefined();
    expect(scope.queueMessageFromEvent).toHaveBeenCalledOnce();
    expect(scope.beginSubmissionFlight).not.toHaveBeenCalled();
});

it.each([true, false])('Goal commands never dismiss a question or interrupt its work (Goal: %s)', async (nativeGoal) => {
    const sessionActions = { dismissOpenQuestionsForSession: vi.fn(async () => true), abortCurrentOperation: vi.fn() };
    const compiled = ts.transpileModule(`async function run() { ${dismissQuestions} }`, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText;
    const run = new Function('currentSessionId', 'queuedOnly', 'resourcePolicy', 'nativeGoal', 'delivery', 'sessionActions', `${compiled}\nreturn run;`)(
        'session', false, false, nativeGoal, 'steer', sessionActions,
    );
    await run();
    expect(sessionActions.dismissOpenQuestionsForSession).toHaveBeenCalledTimes(nativeGoal ? 0 : 1);
    expect(sessionActions.abortCurrentOperation).toHaveBeenCalledTimes(nativeGoal ? 0 : 1);
});

function surface<Props extends object>(body: string, scope: Record<string, unknown>): React.ComponentType<Props> {
    const compiled = ts.transpileModule(`const Surface = (props) => { ${body} };`, {
        compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText;
    return new Function('React', 'useEvent', 'useEventListener', ...Object.keys(scope), `${compiled}\nreturn Surface;`)(React, useEvent, useEventListener, ...Object.values(scope));
}
const host = document.createElement('div');
const root = createRoot(host);
afterEach(async () => { await act(async () => root.render(null)); vi.restoreAllMocks(); });

it('keeps a worktree picked before the shared catalog discovers it', async () => {
    let resetEffect = '';
    let releaseEffect = '';
    const findEffects = (node: ts.Node) => {
        if (ts.isCallExpression(node) && node.expression.getText(ast) === 'React.useEffect') {
            const effect = node.getText(ast);
            if (effect.includes('const valid = draftBranchItems.some')) resetEffect = `${effect};`;
            if (effect.includes('setDraftPreserveDirectoryOverride(false)')) releaseEffect = `${effect};`;
        }
        ts.forEachChild(node, findEffects);
    };
    findEffects(ast);
    expect(resetEffect).not.toBe('');
    expect(releaseEffect).not.toBe('');

    const project = { id: 'project', path: '/repo' };
    const discoveredWorktree = '/tmp/external-worktree';
    const Surface = surface<{ catalogHasWorktree: boolean }>(`
        const [newSessionDraft, updateDraft] = React.useState({ open: true, directoryOverride: selectedDraftProject.path });
        const { directoryOverride: selectedDraftDirectory } = newSessionDraft;
        const worktreeBranchOptions = props.catalogHasWorktree ? [{ value: discoveredWorktree }] : [];
        const draftBranchItems = [{ value: selectedDraftProject.path }, ...worktreeBranchOptions];
        const selectedDraftBranchIsKnown = draftBranchItems.some((option) => option.value === selectedDraftDirectory);
        const setNewSessionDraftTarget = (target, options) => updateDraft({
            ...newSessionDraft,
            ...(options?.force ? { bootstrapPendingDirectory: null, preserveDirectoryOverride: options.preserveDirectoryOverride ?? false } : {}),
            ...target,
        });
        const useSessionUIStore = { getState: () => ({
            newSessionDraft,
            setDraftPreserveDirectoryOverride: (value) => updateDraft((draft) => ({ ...draft, preserveDirectoryOverride: value })),
        }) };
        ${declarations.get('handleDraftDirectoryChange')}
        ${releaseEffect}
        ${resetEffect}
        return <>
            <output>{selectedDraftDirectory}</output>
            <button id="worktree" onClick={() => handleDraftDirectoryChange(discoveredWorktree)}>Select existing worktree</button>
            <button id="root" onClick={() => handleDraftDirectoryChange(selectedDraftProject.path)}>Select main checkout</button>
        </>;
    `, {
        selectedDraftProject: project, selectedDraftProjectPath: project.path, discoveredWorktree,
        normalizePath, showDraftTargetSelectors: true, isDraftMultiPathWorkspace: false,
    });

    await act(async () => root.render(<Surface catalogHasWorktree={false} />));
    const select = async (target: string) => {
        await act(async () => host.querySelector<HTMLButtonElement>(target)!.click());
    };
    await select('#worktree');
    expect(host.querySelector('output')?.textContent).toBe(discoveredWorktree);
    await select('#root');
    expect(host.querySelector('output')?.textContent).toBe(project.path);
    await select('#worktree');
    expect(host.querySelector('output')?.textContent).toBe(discoveredWorktree);
    await act(async () => root.render(<Surface catalogHasWorktree />));
    expect(host.querySelector('output')?.textContent).toBe(discoveredWorktree);
    await act(async () => root.render(<Surface catalogHasWorktree={false} />));
    expect(host.querySelector('output')?.textContent).toBe(project.path);
});

it('reserves desktop composer space once per conversation, not on accessory or draft growth', async () => {
    let reservationEffect = '';
    let formClass = '';
    const findReservation = (node: ts.Node) => {
        if (ts.isCallExpression(node) && node.expression.getText(ast) === 'React.useLayoutEffect'
            && node.getText(ast).includes('form.style.height')) reservationEffect = `${node.getText(ast)};`;
        if (ts.isJsxOpeningElement(node) && node.tagName.getText(ast) === 'form') {
            const attribute = node.attributes.properties.find(prop => ts.isJsxAttribute(prop) && prop.name.getText(ast) === 'className') as ts.JsxAttribute;
            formClass = (attribute.initializer as ts.JsxExpression).expression!.getText(ast);
        }
        ts.forEachChild(node, findReservation);
    };
    findReservation(ast);
    expect(reservationEffect).not.toBe('');
    const Surface = surface<{ sessionID: string | null; height: number; mobile?: boolean; expanded?: boolean; kind?: string }>(`
        const { sessionID: currentSessionId, height, mobile: isMobile = false, expanded: isComposerExpanded = false, kind = 'primary' } = props;
        const surface = { kind };
        const isDesktopExpanded = !isMobile && isComposerExpanded;
        const isMobileExpanded = isMobile && isComposerExpanded;
        const composerFormRef = React.useRef(null);
        ${declarations.get('reservesDesktopComposerSpace')}
        ${reservationEffect}
        return <form ref={composerFormRef} className={${formClass}} data-height={height}>
            <div className="chat-input-column"><textarea defaultValue="draft" /></div>
        </form>;
    `, { cn });
    const measure = vi.fn(function (this: HTMLElement) { return Number(this.dataset.height); });
    vi.spyOn(HTMLFormElement.prototype, 'offsetHeight', 'get').mockImplementation(measure);
    await act(async () => root.render(<Surface sessionID="first" height={160} />));
    const form = host.querySelector('form')!;
    const textarea = form.querySelector('textarea');
    expect(form.style.height).toBe('160px');
    expect(form.className).toContain('flex flex-col justify-end');
    expect(form.className).toContain('[&>.chat-input-column]:shrink-0');
    for (let index = 0; index < 50; index++) {
        await act(async () => root.render(<Surface sessionID="first" height={200 + index * 10} />));
    }
    expect(form.style.height).toBe('160px');
    expect(form.querySelector('textarea')).toBe(textarea);
    expect(measure).toHaveBeenCalledTimes(1);
    await act(async () => root.render(<Surface sessionID="second" height={220} />));
    expect(form.style.height).toBe('220px');
    expect(measure).toHaveBeenCalledTimes(2);
    await act(async () => root.render(<Surface sessionID="second" height={500} expanded />));
    expect(form.style.height).toBe('');
    await act(async () => root.render(<Surface sessionID="second" height={180} />));
    expect(form.style.height).toBe('180px');
    for (const props of [{ mobile: true }, { sessionID: null }, { kind: 'secondary' }]) {
        await act(async () => root.render(<Surface sessionID="second" height={500} {...props} />));
        expect(form.style.height).toBe('');
    }
    expect(measure).toHaveBeenCalledTimes(3);
});

const actionButtonDefaults = {
    isMobile: true,
    compact: false,
    footerIconButtonClass: 'footer-action',
    stopFooterIconButtonClass: 'trailing-circle',
    compactCircleButtonClass: 'compact-circle',
    stopIconSizeClass: 'circle-icon',
    canSend: true,
    canAbort: true,
    abortPending: false,
    hasContent: true,
    currentSessionId: 'session',
    newSessionDraftOpen: false,
    submissionBlocked: false,
    sendPhase: composerSendPhase(null, false),
    queueFrozen: false,
    queueFallbackAvailable: true,
    onPrimaryAction: () => {},
    onAbort: () => {},
};
const actionButtonScope = {
    React, cn, resolveComposerActionAvailability, Icon,
    useI18n: () => ({ t: (key: string) => key }),
    SendCircleIcon: ({ spinning }: { spinning?: boolean }) => <span data-send-glyph data-spinning={spinning || undefined} />,
    StopIcon: () => <span data-stop-glyph />,
};
const actionButtonSource = ts.transpileModule(declarations.get('ComposerActionButtons')!, {
    compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;
const ActionButtons: React.ComponentType<typeof actionButtonDefaults> = new Function(
    ...Object.keys(actionButtonScope), `${actionButtonSource}\nreturn ComposerActionButtons;`,
)(...Object.values(actionButtonScope));

it.each([false, true])('mobile actions switch Send and Stop in one trailing slot (compact: %s)', async (compact) => {
    const onPrimaryAction = vi.fn();
    const onAbort = vi.fn();
    const props = { ...actionButtonDefaults, compact, onPrimaryAction, onAbort };
    await act(async () => root.render(<ActionButtons {...props} hasContent={false} />));
    const stop = host.querySelector<HTMLButtonElement>('[data-composer-stop]')!;
    const slotClass = stop.className.split(' ').filter((name) => name !== 'relative' && name !== 'z-30').join(' ');
    expect(host.querySelector('[data-composer-send]')).toBeNull();
    await act(async () => stop.click());
    expect(onAbort).toHaveBeenCalledOnce();

    for (let edit = 0; edit < 50; edit++) {
        await act(async () => root.render(<ActionButtons {...props} />));
        expect(host.querySelector('[data-composer-stop]')).toBeNull();
        expect(host.querySelectorAll('[data-composer-send]')).toHaveLength(1);
    }
    const send = host.querySelector<HTMLButtonElement>('[data-composer-send]')!;
    expect(send.className).toBe(`${slotClass} disabled:opacity-50`);
    expect(send.dataset.composerCircle).toBe('true');
    expect(send.className).not.toContain('absolute');
    await act(async () => send.click());
    expect(onPrimaryAction).toHaveBeenCalledOnce();
    expect(onAbort).toHaveBeenCalledOnce();

    await act(async () => root.render(<ActionButtons {...props} hasContent={false} />));
    expect(host.querySelector('[data-composer-send]')).toBeNull();
    expect(host.querySelectorAll('[data-composer-stop]')).toHaveLength(1);
});

it.each([false, true])('an empty mobile draft shows only Stop during queue admission (compact: %s)', async (compact) => {
    await act(async () => root.render(<ActionButtons {...actionButtonDefaults}
        compact={compact} hasContent={false} sendPhase={composerSendPhase('queue', false)} abortPending />));
    expect(host.querySelector('[data-composer-send]')).toBeNull();
    const stop = host.querySelector<HTMLButtonElement>('[data-composer-stop]')!;
    expect(stop.disabled).toBe(true);
    expect(stop.getAttribute('aria-busy')).toBe('true');
});

it('mobile Send preserves blocked and in-flight states without exposing Stop', async () => {
    await act(async () => root.render(<ActionButtons {...actionButtonDefaults} submissionBlocked />));
    expect(host.querySelector<HTMLButtonElement>('[data-composer-send]')?.disabled).toBe(true);
    expect(host.querySelector('[data-composer-stop]')).toBeNull();
    await act(async () => root.render(<ActionButtons {...actionButtonDefaults} sendPhase={composerSendPhase('queue', false)} />));
    const send = host.querySelector<HTMLButtonElement>('[data-composer-send]')!;
    expect(send.disabled).toBe(true);
    expect(send.getAttribute('aria-busy')).toBe('true');
    expect(send.querySelector('[data-spinning="true"]')).not.toBeNull();
    expect(host.querySelector('[data-composer-stop]')).toBeNull();
});

it('desktop keeps its floating follow-up Send and Stop controls', async () => {
    await act(async () => root.render(<ActionButtons {...actionButtonDefaults} isMobile={false} />));
    expect(host.querySelector('[data-composer-stop]')).not.toBeNull();
    expect(host.querySelector('[data-composer-send]')?.className).toContain('absolute');
});

it.each([
    { isMobile: false, compact: false },
    { isMobile: true, compact: false },
    { isMobile: true, compact: true },
])('idle Send keeps its filled circle when disabled (%o)', async ({ isMobile, compact }) => {
    const onPrimaryAction = vi.fn();
    const props = { ...actionButtonDefaults, isMobile, compact, canAbort: false, onPrimaryAction };
    await act(async () => root.render(<ActionButtons {...props} canSend={false} hasContent={false} />));
    const send = host.querySelector<HTMLButtonElement>('[data-composer-send]')!;
    expect(send.disabled).toBe(true);
    expect(send.dataset.composerCircle).toBe('true');
    expect(send.className).toContain('disabled:opacity-50');
    expect(send.querySelector('[data-send-glyph]')).not.toBeNull();
    await act(async () => send.click());
    expect(onPrimaryAction).not.toHaveBeenCalled();

    await act(async () => root.render(<ActionButtons {...props} />));
    expect(host.querySelector('[data-composer-send]')).toBe(send);
    expect(send.disabled).toBe(false);
    expect(send.dataset.composerCircle).toBe('true');
    expect(send.querySelector('[data-send-glyph]')).not.toBeNull();
});

it('blocked desktop follow-up Send keeps its filled circle and disabled opacity', async () => {
    await act(async () => root.render(<ActionButtons {...actionButtonDefaults} isMobile={false} submissionBlocked />));
    const send = host.querySelector<HTMLButtonElement>('[data-composer-send]')!;
    expect(send.disabled).toBe(true);
    expect(send.dataset.composerCircle).toBe('true');
    expect(send.className).toContain('disabled:opacity-50');
    expect(send.querySelector('[data-send-glyph]')).not.toBeNull();
    expect(host.querySelector('[data-composer-stop]')).not.toBeNull();
});

it.each([true, false])('/new opens the visible draft through the production primary backend (phone shell: %s)', async (phone) => {
    const sessionBefore = useSessionUIStore.getState();
    const navigationBefore = mobileNavigation.useMobileNavigationStore.getState();
    const unregister = phone ? mobileNavigation.registerPhoneShellMount() : () => {};
    const openDraft = vi.spyOn(sessionBefore, 'openNewSessionDraft').mockImplementation(() => {
        useSessionUIStore.setState({ currentSessionId: null, newSessionDraft: { ...sessionBefore.newSessionDraft, open: true } });
    });
    useSessionUIStore.setState({ currentSessionId: 'ses_previous', currentSessionDirectory: '/repo' });
    mobileNavigation.useMobileNavigationStore.setState({
        activeTab: 'projects',
        secondary: { kind: 'chat', routes: [{ key: 'chat-primary', sessionId: 'ses_previous', directory: '/repo' }] },
    });
    const create = new Function('openNewSessionDraft', ...Object.keys(mobileNavigation), `return (${primaryCreate});`)(
        openDraft, ...Object.values(mobileNavigation),
    );
    const wiring = createChatInputControllerWiring({
        kind: 'primary', surfaceID: 'primary', active: true,
        sessionID: 'ses_previous', directory: '/repo',
        draftKey: { transportIdentity: 'test', owner: { kind: 'session', ownerID: 'ses_previous' } },
        transportIdentity: 'test', runtimeGeneration: 1,
        selection: { value: {}, flush: async () => {} },
        backend: { create }, deliveryTarget: { kind: 'primary' },
    } as ChatInputSurface)!;
    try {
        await wiring.shortcut('new');
        expect(openDraft).toHaveBeenCalledOnce();
        expect(useSessionUIStore.getState().currentSessionId).toBeNull();
        expect(useSessionUIStore.getState().newSessionDraft.open).toBe(true);
        if (phone) {
            expect(mobileNavigation.useMobileNavigationStore.getState().secondary).toEqual({ kind: 'draft' });
        } else {
            expect(mobileNavigation.useMobileNavigationStore.getState().secondary?.kind).toBe('chat');
        }
    } finally {
        unregister();
        openDraft.mockRestore();
        useSessionUIStore.setState(sessionBefore);
        mobileNavigation.useMobileNavigationStore.setState(navigationBefore);
    }
});

it('uses the shared filled recording disc in the compact mobile composer', async () => {
    const Surface = surface<{ desktopRecording: boolean }>(`
        const { desktopRecording } = props;
        ${declarations.get('mobileDictationTrigger')}
        return mobileDictationTrigger;
    `, {
        Button, Icon, VoiceActivityIcon, cn,
        isMobile: true, holdToTalkEnabled: true,
        footerIconButtonClass: '', iconSizeClass: 'size-5',
        resolvedDraftBusy: false, mobileDictationActive: false, dictationHint: null,
        currentSessionId: 'session', newSessionDraftOpen: false, t: (key: string) => key,
    });
    for (const recording of [false, true, false]) {
        await act(async () => root.render(<Surface desktopRecording={recording} />));
        expect(host.querySelector('button')?.getAttribute('aria-pressed')).toBe(String(recording));
        expect(host.querySelector('use')?.getAttribute('href')).toBe(recording ? '#yuri-mic-fill' : '#yuri-mic');
        const disc = [...host.querySelectorAll('span')].find(span => span.classList.contains('bg-[var(--voice-active-fill)]'));
        expect(Boolean(disc)).toBe(recording);
        if (recording) expect(disc?.classList.contains('rounded-full')).toBe(true);
    }
});

it.each([
    [true, true, 'primary', true, false],
    [false, true, 'primary', false, true],
    [true, false, 'primary', false, true],
    [true, true, 'secondary', false, true],
])('native input takes precedence over hold-to-talk (%s/%s/%s)', (enabled, supported, kind, native, holdToTalk) => {
    const dictation = [...declarations].find(([name]) => name.includes('globallyEnabled: dictationEnabled'))?.[1];
    expect(dictation).toBeDefined();
    const evaluate = new Function('iosNativeUiEnabled', 'canUseNativeIosComposer', 'surface', 'isMobile', 'useHoldToTalkInput', 'foregroundActive', `
        ${declarations.get('nativeComposerOwnedInput')}
        ${dictation}
        return { native: nativeComposerOwnedInput, holdToTalk: holdToTalkEnabled };
    `);
    expect(evaluate(enabled, () => supported, { kind, active: true }, true, ({ available }: { available: boolean }) => ({
        globallyEnabled: true, enabled: available, hint: null, onHintChange: () => undefined,
    }), true)).toEqual({ native, holdToTalk });
});

it.each([
    [false, false, false, 1],
    [true, false, false, 0],
    [false, true, false, 0],
    [false, false, true, 0],
])('session reference selection keeps necessary loading and gates history prefetch (%s/%s/%s)', async (mobile, capacitor, hosted, expected) => {
    const ensure = vi.fn(async () => undefined);
    const prefetch = vi.fn(async () => undefined);
    const inserted = vi.fn(() => ({ document: { text: '@session ' }, caret: 9 }));
    let select!: (session: { id: string }) => void;
    const Surface = surface(`
        ${declarations.get('handleSessionSelect')}
        capture(handleSessionSelect);
        return null;
    `, {
        isMobile: mobile, isCapacitorApp: () => capacitor, isMobileSurfaceRuntime: () => hosted,
        pendingSessionReferenceRef: { current: false },
        hostRuntime: null, draftKey: null, isCurrentMentionOwner: () => true,
        useSessionUIStore: { getState: () => ({ getAuthoritativeDirectoryForSession: () => '/repo' }) },
        ensureSessionRenderable: ensure, resolveMaterializedSessionDirectory: () => '/repo',
        ensureSessionMentionTranscripts: prefetch, getDocument: () => ({ text: '@' }),
        readComposerInsertCaret: () => 1, resolveComposerAutocompleteReplaceRange: () => null,
        autocompleteTriggerRef: { current: null }, getAllSyncSessionMap: () => new Map(),
        createUuid: () => 'id', composerTriggerIconDisplay: () => '@session', insertReference: inserted,
        advancePastTrailingBoundarySpace: (_text: string, caret: number) => caret,
        cursorPosRef: { current: 0 }, requestAnimationFrame: () => 0,
        setShowFileMention: vi.fn(), setMentionQuery: vi.fn(), restoreWebComposerFocus: vi.fn(),
        toast: { error: vi.fn() }, t: (key: string) => key,
        capture: (value: typeof select) => { select = value; },
    });
    await act(async () => root.render(<Surface />));
    await act(async () => select({ id: 'ses_reference' }));
    expect(ensure).toHaveBeenCalledWith('ses_reference', { directory: '/repo' });
    expect(inserted).toHaveBeenCalledOnce();
    expect(prefetch).toHaveBeenCalledTimes(expected);
});

it('keeps pasted Markdown literal without a highlight overlay across repeated draft edits', async () => {
    const markdown = vi.fn(tokenizeMarkdown);
    const code = vi.fn(highlightFencedCode);
    let highlighted!: ReturnType<typeof buildHighlightParts>;
    const Surface = surface<{ message: string; mention?: boolean }>(`
        const { message } = props;
        const composerMentionRanges = props.mention ? [{ start: 0, end: 7, kind: 'file' }] : [];
        ${declarations.get('highlightedComposerContent')}
        capture(highlightedComposerContent);
        return null;
    `, {
        inputMode: 'normal', nativeComposerOwnedInput: false,
        tokenizeMarkdown: markdown, highlightFencedCode: code,
        buildHighlightParts, mentionRangesToHighlightRanges,
        composerCommandRanges: [], attachmentCitationRanges: [],
        composerDocument: { references: [] }, desktopDictationPreview: null, primaryDraftKeyID: 'draft',
        capture: (value: typeof highlighted) => { highlighted = value; },
    });
    const text = '# 标题\n**重点** `inline` [链接](https://example.com)\n> 引用\n- 列表\n```js\nconst value = 1;\n```\n';
    for (let i = 1; i <= 50; i++) {
        await act(async () => root.render(<Surface message={text.repeat(i)} />));
        expect(highlighted).toBeNull();
    }
    expect(markdown).not.toHaveBeenCalled();
    expect(code).not.toHaveBeenCalled();
    const withMention = '@src.ts ' + text;
    await act(async () => root.render(<Surface message={withMention} mention />));
    expect(highlighted!.map(part => part.text).join('')).toBe(withMention);
    expect(highlighted![0].className).toBe('text-[var(--primary)]');
    expect(highlighted!.slice(1).every(part => part.className === 'text-foreground')).toBe(true);
});

it('keeps model-control Hooks asleep through 50 draft edits and delivers the latest selection callback', async () => {
    let evaluations = 0;
    let latest: { onChange: (selection: object) => Promise<void>; catalog: { providers: unknown[] }; antigravity: { selected: boolean } };
    const MemoModelControls = React.memo((props: { selectionAdapter: typeof latest }) => {
        evaluations++;
        latest = props.selectionAdapter;
        return null;
    });
    const Surface = surface<{ onChange: (value: object) => void; providers: unknown[]; active: boolean }>(`
        const primarySelectionProviders = props.providers;
        const primarySelectionAgents = agents;
        const primarySelectionVariants = variants;
        const primaryProviderConfigLoading = false;
        const primaryAgentConfigLoading = false;
        ${declarations.get('primarySelectionCatalog') ?? ''}
        const selectionCatalog = ${primaryCatalog};
        const selectionValue = { providerID: 'provider', modelID: 'model', agent: 'build' };
        const selectionChange = props.onChange;
        const surface = { active: props.active };
        const panelModelPicker = undefined;
        const antigravitySelectable = true;
        const antigravitySelected = false;
        const antigravityCatalog = undefined, antigravityModelId = undefined, antigravityModelError = undefined, antigravityFixed = false;
        const selectOpenCodeAgent = useEvent(async () => {});
        ${declarations.get('controlSelection')}
        ${declarations.get('handleModelControlsSelectionChange') ?? ''}
        ${declarations.get('modelControlsSelectionAdapter')}
        return ${modelControls};
    `, { MemoModelControls, agents: [], variants: [], textareaRef: { current: null }, selectAntigravity: vi.fn() });
    const providers = Array.from({ length: 300 }, (_, id) => ({ id: String(id) }));
    let received = -1;
    await act(async () => root.render(<Surface providers={providers} active onChange={() => { received = 0; }} />));
    const initialEvaluations = evaluations;
    const antigravity = latest!.antigravity;
    for (let i = 1; i <= 50; i++) {
        await act(async () => root.render(<Surface providers={providers} active onChange={() => { received = i; }} />));
    }
    expect(evaluations).toBe(initialEvaluations);
    expect(latest!.antigravity).toBe(antigravity);
    await latest!.onChange({ providerID: 'provider', modelID: 'other', agent: 'build' });
    expect(received).toBe(50);
    const updated = [...providers, { id: 'new' }];
    await act(async () => root.render(<Surface providers={updated} active onChange={() => { received = 51; }} />));
    expect(latest!.catalog.providers).toBe(updated);
    expect(evaluations).toBe(initialEvaluations + 1);
    await act(async () => root.render(<Surface providers={updated} active={false} onChange={() => { received = 52; }} />));
    expect(evaluations).toBe(initialEvaluations + 2);
});

it('looks up only referenced session titles and reads a renamed title on the next restore', async () => {
    const readTitle = vi.fn((id: number) => `Title ${id}`);
    const sessions = new Map(Array.from({ length: 300 }, (_, id) => [`ses_${id}`, { get title() { return readTitle(id); } }]));
    const catalog = vi.fn(() => sessions);
    let titles!: Parameters<typeof materializeComposerDocument>[1];
    const Surface = surface(`
        ${declarations.get('sessionTitles')}
        capture(sessionTitles);
        return null;
    `, { getAllSyncSessionMap: catalog, capture: (value: typeof titles) => { titles = value; } });
    for (let i = 0; i < 50; i++) await act(async () => root.render(<Surface />));
    expect(catalog).not.toHaveBeenCalled();
    expect(readTitle).not.toHaveBeenCalled();
    const restored = materializeComposerDocument({ text: '@session:ses_299', references: [] }, titles);
    expect(restored.text).toContain('Title 299');
    expect(readTitle).toHaveBeenCalledExactlyOnceWith(299);
    sessions.set('ses_299', { title: 'Renamed' });
    expect(materializeComposerDocument({ text: '@session:ses_299', references: [] }, titles).text).toContain('Renamed');
});

it('isolates mobile controls at their production JSX boundary and keeps event callbacks fresh', async () => {
    const evaluations = { agent: 0, model: 0 };
    const subscriptions = vi.fn();
    const cleanups = vi.fn();
    let agent!: { onCycleAgent: () => void; agents: unknown[] };
    let model!: { onOpenModel: () => void; provider: unknown };
    const MemoMobileAgentButton = React.memo((props: typeof agent) => {
        evaluations.agent++;
        agent = props;
        React.useEffect(() => { subscriptions(); return cleanups; }, []);
        return null;
    });
    const MemoMobileModelButton = React.memo((props: typeof model) => {
        evaluations.model++;
        model = props;
        React.useEffect(() => { subscriptions(); return cleanups; }, []);
        return null;
    });
    const providerRead = vi.fn();
    const providers = Array.from({ length: 300 }, (_, id) => ({ get id() { providerRead(); return String(id); } }));
    const agents = [{ name: 'build' }];
    const open = vi.fn();
    const Surface = surface<{ cycle: () => void; catalog: unknown[] }>(`
        const primarySelectionAgents = props.catalog;
        const secondaryAgents = undefined;
        const handleCycleAgent = props.cycle;
        ${declarations.get('agents')}
        ${declarations.get('handleMobileCycleAgent')}
        ${declarations.get('handleOpenModelPanel')}
        const controlSelection = surface.selection.value;
        ${declarations.get('mobileProviders')}
        ${declarations.get('mobileProviderId')}
        ${declarations.get('mobileSelectedProvider')}
        ${declarations.get('mobileComposerControls')}
        return mobileComposerControls;
    `, {
        MemoMobileAgentButton, MemoMobileModelButton, resolveComposerVisibleAgents,
        surface: { kind: 'primary', selection: { value: { providerID: '299', modelID: 'model', agent: 'build' } } },
        providers, isMobile: true, mobileAgentControlsDisabled: false, antigravitySelected: false,
        markComposerActionGesture: vi.fn(), handleOpenMobilePanel: open, handleOpenAgentPanel: vi.fn(),
    });
    let received = -1;
    await act(async () => root.render(<Surface catalog={agents} cycle={() => { received = 0; }} />));
    providerRead.mockClear();
    for (let i = 1; i <= 50; i++) await act(async () => root.render(<Surface catalog={agents} cycle={() => { received = i; }} />));
    expect(evaluations).toEqual({ agent: 1, model: 1 });
    expect(subscriptions).toHaveBeenCalledTimes(2);
    expect(cleanups).not.toHaveBeenCalled();
    expect(providerRead).not.toHaveBeenCalled();
    agent.onCycleAgent();
    model.onOpenModel();
    expect(received).toBe(50);
    expect(open).toHaveBeenCalledWith('model');
    const replacement = [...agents, { name: 'plan' }];
    await act(async () => root.render(<Surface catalog={replacement} cycle={() => { received = 51; }} />));
    expect(agent.agents).toBe(replacement);
    expect(evaluations).toEqual({ agent: 2, model: 1 });
    await act(async () => root.render(null));
    expect(cleanups).toHaveBeenCalledTimes(2);
});

it('does no native bridge or label work on 50 unsupported-platform edits', async () => {
    const bridge = vi.fn(() => null);
    const label = vi.fn();
    const Surface = surface<{ message: string }>(`
        const { message } = props;
        ${declarations.get('nativeIosComposerActive')}
        ${declarations.get('nativeIosComposerBridge')}
        return nativeIosComposerBridge;
    `, { nativeComposerOwnedInput: false, NativeIosComposerBridge: bridge, getModelDisplayName: label });
    for (let i = 0; i < 50; i++) await act(async () => root.render(<Surface message={'x'.repeat(i)} />));
    expect(bridge).not.toHaveBeenCalled();
    expect(label).not.toHaveBeenCalled();
});

it('measures once per browser edit through the production commit callback and autosize owner', async () => {
    const textarea = document.createElement('textarea');
    const heights: string[] = [];
    Object.defineProperty(textarea, 'scrollHeight', { get: () => { heights.push(textarea.style.height); return 48; } });
    const textareaRef = { current: textarea };
    const frames: FrameRequestCallback[] = [];
    const supersedeSelectionRestore = vi.fn();
    let commit!: (text: string, start: number, end: number) => void;
    const Surface = surface(`
        const [message, setMessage] = React.useState('');
        const documentRef = React.useRef({ text: '' });
        const applyBrowserEdit = (text, start, end) => {
            documentRef.current = { text };
            setMessage(text);
            return { start, end, requiresTextCorrection: false };
        };
        const getDocument = () => documentRef.current;
        const { resize: adjustTextareaHeight } = useComposerTextareaAutosize({ inputRef: textareaRef, message, expanded: false, isMobile: false, dictationHeight: null });
        ${declarations.get('commitBrowserTextChange')}
        capture(commitBrowserTextChange);
        return null;
    `, {
        textareaRef, useComposerTextareaAutosize, supersedeSelectionRestore, inputMode: 'normal', knownSlashNames: new Set(), antigravitySelected: false,
        nativeCompositionActiveRef: { current: false }, updateAutocompleteState: vi.fn(),
        requestAnimationFrame: (callback: FrameRequestCallback) => frames.push(callback),
        shouldApplyComposerDomCorrection: (correct: boolean) => correct,
        capture: (value: typeof commit) => { commit = value; },
    });
    await act(async () => root.render(<Surface />));
    heights.length = 0;
    for (let i = 1; i <= 50; i++) {
        await act(async () => commit('x'.repeat(i), i, i));
        await act(async () => { for (const callback of frames.splice(0)) callback(0); });
    }
    expect(heights).toHaveLength(50);
    expect(heights).not.toContain('auto');
    heights.length = 0;
    await act(async () => commit('x', 1, 1));
    expect(heights).toEqual(['auto']);
    expect(supersedeSelectionRestore).toHaveBeenCalledTimes(51);
});

it('does not flash an inbox chip for a direct send already painted in the transcript', async () => {
    const Surface = surface<{ messages: { id: string }[]; inbox: { id: string }[] }>(`
        const primarySessionMessages = props.messages;
        const inboxOverlayItems = props.inbox;
        ${declarations.get('inboxOverlayChips')}
        return React.createElement('span', null, inboxOverlayChips.map((item) => item.messageID).join(','));
    `, { toInboxChip: (item: { id: string }) => ({ messageID: item.id }), EMPTY_INBOX_CHIPS: [] });
    const messages = [{ id: 'direct-send' }];
    await act(async () => root.render(<Surface messages={messages} inbox={[]} />));
    expect(host.textContent).toBe('');
    // HTTP admission / enqueue SSE can arrive before the consumed receipt.
    await act(async () => root.render(<Surface messages={messages} inbox={[{ id: 'direct-send' }]} />));
    expect(host.textContent).toBe('');
    await act(async () => root.render(<Surface messages={messages} inbox={[{ id: 'direct-send' }, { id: 'waiting' }]} />));
    expect(host.textContent).toBe('waiting');
    await act(async () => root.render(<Surface messages={[...messages, { id: 'waiting' }]} inbox={[{ id: 'waiting' }]} />));
    expect(host.textContent).toBe('');
    // A genuinely pending item without a transcript row remains recoverable.
    await act(async () => root.render(<Surface messages={[]} inbox={[{ id: 'waiting' }]} />));
    expect(host.textContent).toBe('waiting');
});

it('follows mobile ASR text and its underline to the bottom without focusing or resizing', async () => {
    expect(dictationTailEffect).not.toBe('');
    const textarea = document.createElement('textarea');
    const highlight = document.createElement('div');
    textarea.style.height = '48px';
    let contentHeight = 48;
    Object.defineProperty(textarea, 'scrollHeight', { get: () => contentHeight });
    const focus = vi.spyOn(textarea, 'focus');
    const Surface = surface<{ isMobile: boolean; mobileDictationActive: boolean; message: string }>(`
        const { isMobile, mobileDictationActive, message } = props;
        ${dictationTailEffect}
        return null;
    `, { textareaRef: { current: textarea }, composerHighlightRef: { current: highlight } });
    for (let i = 1; i <= 50; i++) {
        contentHeight = 48 + i * 20;
        await act(async () => root.render(<Surface isMobile mobileDictationActive message={'转写\n'.repeat(i)} />));
        expect(textarea.scrollTop).toBe(contentHeight);
        expect(highlight.style.transform).toBe(`translateY(-${textarea.scrollTop}px)`);
        expect(textarea.style.height).toBe('48px');
    }
    expect(focus).not.toHaveBeenCalled();
    for (const mode of [{ isMobile: false, mobileDictationActive: true }, { isMobile: true, mobileDictationActive: false }]) {
        textarea.scrollTop = 12;
        await act(async () => root.render(<Surface {...mode} message="普通输入" />));
        expect(textarea.scrollTop).toBe(12);
    }
});

it('selects the new draft during render and retains selector identity across unrelated renders', async () => {
    const state = { drafts: { a: { text: 'first' }, b: { text: 'second' } } };
    type Selector = (value: typeof state) => { text: string } | undefined;
    const selectors: Selector[] = [];
    const Surface = surface<{ draft: string }>(`
        const primaryDraftKeyID = props.draft;
        ${declarations.get('primaryDraftRecord')}
        return React.createElement('span', null, primaryDraftRecord?.text);
    `, { useInputStore: (selector: Selector) => { selectors.push(selector); return selector(state); } });
    await act(async () => root.render(<Surface draft="a" />));
    const firstSelector = selectors.at(-1);
    for (let i = 0; i < 50; i++) await act(async () => root.render(<Surface draft="a" />));
    expect(selectors.every((selector) => selector === firstSelector)).toBe(true);
    await act(async () => root.render(<Surface draft="b" />));
    expect(host.textContent).toBe('second');
    expect(selectors.at(-1)).not.toBe(firstSelector);
});

it('retains the autocomplete resize listener across typing and reads the latest event-time state', async () => {
    expect(resizeListener).not.toBe('');
    const setPosition = vi.fn();
    const Surface = surface<{ expanded: boolean; message: string; show: boolean }>(`
        const { expanded: isDesktopExpanded, message, show: showFileMention } = props;
        const showCommandAutocomplete = false;
        ${declarations.get('updateAutocompleteOverlayPosition')}
        ${resizeListener}
        return null;
    `, {
        setAutocompleteOverlayPosition: setPosition,
        textareaRef: { current: { selectionStart: 0, scrollTop: 0, scrollLeft: 0, getBoundingClientRect: () => ({ top: 0, left: 0 }) } },
        dropZoneRef: { current: { getBoundingClientRect: () => ({ top: 0, left: 0, width: 800, height: 600 }) } },
        measureCaretInTextarea: () => ({ top: 30, left: 40 }),
    });
    await act(async () => root.render(<Surface expanded message="" show={false} />));
    const add = vi.spyOn(window, 'addEventListener');
    const remove = vi.spyOn(window, 'removeEventListener');
    for (let i = 0; i < 50; i++) await act(async () => root.render(<Surface expanded message={'x'.repeat(i)} show={false} />));
    expect(add).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    await act(async () => root.render(<Surface expanded message="@file" show />));
    await act(async () => window.dispatchEvent(new Event('resize')));
    expect(setPosition).toHaveBeenLastCalledWith(expect.objectContaining({ place: 'below' }));
    expect(add).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    await act(async () => root.render(<Surface expanded={false} message="@file" show />));
    expect(remove.mock.calls.map(([type]) => String(type))).toContain('resize');
    setPosition.mockClear();
    await act(async () => window.dispatchEvent(new Event('resize')));
    expect(setPosition).not.toHaveBeenCalled();
});
