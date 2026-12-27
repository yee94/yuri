import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { expect, test, vi } from 'vitest';
import { createChatComposerCommands } from './chat-composer-commands';
import { isNativeBtwCommand } from './composer-command-router';
import { createBtwGenerate, createBtwOwner } from './chat-btw-model';
import { createBtwRoutePresentation } from './chat-btw-presentation';
import { createChatStatusPopovers } from './chat-tasks-model';
import { editNativeReferences, insertNativeReference, type ScopedReferenceDocument } from './composer-references';
import { sameRuntimeScope, type RuntimeScope } from './runtime-scope';
import { searchTranscriptRows, stepTranscriptSearchIndex } from './transcript-search';
import { EMPTY_COMPOSER_QUOTES } from '../ui/src/stores/composerQuotes';
import type { ChatBtwLifecycleDeps } from './chat-overlay-coordinator';
import type { RemoteRuntimeTarget } from './runtime-scope';
import type { createNativeReferenceKeyboard } from './composer-reference-keyboard-native';
import type { NativeChatTimelineProps } from './chat-timeline';
import type { createChatModeAdapter } from './chat-mode';
import type { createChatOverlayCoordinator } from './chat-overlay-coordinator';
import type { createChatDispatchController } from './chat-dispatch-controller';
import type { createChatScrollController } from './chat-scroll-controller';

const root = path.dirname(fileURLToPath(import.meta.url));
const chatPageSource = ts.createSourceFile('chat-page.tsx', readFileSync(path.join(root, 'chat-page.tsx'), 'utf8'), ts.ScriptTarget.ES2023, true, ts.ScriptKind.TSX);
const chatNode = chatPageSource.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === 'Chat')!;
const modeSource = readFileSync(path.join(root, 'chat-mode.ts'), 'utf8');
const overlaySource = readFileSync(path.join(root, 'chat-overlay-coordinator.ts'), 'utf8');
const dispatchSource = readFileSync(path.join(root, 'chat-dispatch-controller.ts'), 'utf8');
const scrollSource = readFileSync(path.join(root, 'chat-scroll-controller.ts'), 'utf8');
const printer = ts.createPrinter();
const print = (node: ts.Node) => printer.printNode(ts.EmitHint.Unspecified, node, chatPageSource);
const signal = <T>(initial: T) => { let value = initial; return Object.assign(() => value, { set: (next: T) => { value = next; } }); };
const transpile = (text: string) => ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, jsxFactory: 'h' } }).outputText;
const flush = async () => { for (let count = 0; count < 30; count++) await Promise.resolve(); };
type Effect = { work: () => void; stops: Array<() => void>; children: Effect[] };
type Element = { type: string; props: Record<string, unknown> };

function loadProductionModule<T>(code: string, modules: Record<string, unknown>): T {
  const exports: Record<string, unknown> = {};
  vm.runInNewContext(transpile(code), {
    exports,
    require: (name: string) => {
      if (name in modules) return modules[name];
      return {};
    },
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (work: () => void) => { work(); return 0; },
    cancelAnimationFrame: () => {},
  });
  return exports as T;
}

/** Execute actual Chat controllers, event callbacks and JSX props; no app bootstrap, engine, Host or model. */
function fixture({ immediateBtwPresentation = false, remote }: { immediateBtwPresentation?: boolean; remote?: RemoteRuntimeTarget } = {}) {
  const scope = { host: 'host', draft: 'session', directory: '/repo' };
  let document: ScopedReferenceDocument = { text: '', references: [], scope }, revision = 0;
  const route = { kind: 'chat' } as Record<string, unknown>, routes = signal<Array<Record<string, unknown>>>([route]), active = signal(true), lifecycle = signal('active');
  const runtime = signal<RuntimeScope | null>({ hostID: 'host', lease: 'lease-1' });
  const requests: Array<{ runtime: RuntimeScope; path: string; method: string; body: unknown; remote?: RemoteRuntimeTarget }> = [];
  let reply: (path: string, method: string, body: unknown) => Promise<unknown> = async () => ({ data: { text: 'Mock answer' } });
  const nativeRequest = (captured: RuntimeScope, peer?: RemoteRuntimeTarget) => async (requestPath: string, method = 'GET', body?: unknown) => {
    if (!sameRuntimeScope(captured, runtime())) throw new Error('old lease');
    requests.push({ runtime: captured, path: requestPath, method, body, remote: peer }); return reply(requestPath, method, body);
  };
  let operation = { generation: 1, scope: runtime(), current: () => active() && lifecycle() === 'active' && routes().at(-1) === route, request: nativeRequest(runtime()!) };
  const operations = { operation: () => immediateBtwPresentation && !operation.current() ? null : operation, current: () => operation.current(), displayCurrent: () => active(), onRetire: () => {} };
  const createPageOperations = (isActive: () => boolean = () => true, peer?: RemoteRuntimeTarget) => {
    let cached: (typeof operation) | undefined;
    let cachedGen = 0;
    const read = () => {
      if (!cached || cachedGen !== operation.generation) {
        cachedGen = operation.generation;
        const captured = operation;
        cached = { ...captured, request: nativeRequest(captured.scope!, peer), current: () => captured.generation === operation.generation && active() && lifecycle() === 'active' && isActive() };
      }
      return cached;
    };
    return { operation: read, current: () => read().current() };
  };
  const setText = (text: string) => { document = { ...editNativeReferences(document, text), scope }; revision++; };
  const error = signal(''), sending = signal(false), historyBusy = signal(false), queueEdit = signal<unknown>(null);
  const attachments = [{ uri: 'attachment://keep' }], queue = [{ id: 'q' }], pending = { id: 'main-flight' };
  const chat = {
    draft: () => document.text, draftRevision: () => revision, referenceDocument: () => document, references: () => document.references,
    referenceScope: scope, setDraftText: setText,
    setReferenceDocument: vi.fn((next: ScopedReferenceDocument, expected: ScopedReferenceDocument) => { if (document.text !== expected.text || document.references !== expected.references) return false; document = next; revision++; return true; }),
    active, draftStatus: () => 'ready', error, sending, historyBusy, historyRepairPending: () => false, queueEdit, canSend: () => true,
    busy: () => true, attachments: () => attachments, pendingSend: () => pending, pendingInboxAdmission: () => null,
    messages: () => [], presentedMessages: () => [], messagesResolved: () => true, more: () => false, olderLoading: () => false, historyError: () => '', loadOlder: vi.fn(async () => {}),
    send: vi.fn(async () => true), insertReference: vi.fn(), editAttachmentCitations: () => null,
    compact: vi.fn(async () => true), compactReceipt: signal<unknown>(null), compactionBarrier: signal(false),
    loading: () => false, hasGap: () => false, streamState: () => 'live', historyGeneration: () => 0,
    load: vi.fn(async () => {}), streamingMessageIDs: () => new Set<string>(),
  };
  const globals: Array<() => void> = [], effects: Effect[] = [];
  let currentEffect: Effect | undefined;
  const dispose = (entry: Effect) => { entry.children.splice(0).forEach(dispose); entry.stops.splice(0).forEach(stop => stop()); };
  const run = (entry: Effect) => { dispose(entry); const previous = currentEffect; currentEffect = entry; try { entry.work(); } finally { currentEffect = previous; } };
  const effect = (work: () => void | (() => void)) => {
    const entry: Effect = { work: () => { const stop = work(); if (typeof stop === 'function') entry.stops.push(stop); }, children: [], stops: [] };
    if (currentEffect) currentEffect.children.push(entry); else effects.push(entry);
    run(entry);
  };
  const cleanup = (stop: () => void) => (currentEffect?.stops ?? globals).push(stop);
  const h = (type: string, props: Record<string, unknown>) => ({ type, props });
  let batchDepth = 0, presentationPending = false, syncPresentation: (() => void) | undefined;
  const batch = <T>(work: () => T) => {
    batchDepth++;
    try { return work(); } finally {
      if (--batchDepth === 0 && presentationPending) { presentationPending = false; syncPresentation?.(); }
    }
  };
  const presentRevision = <T>(value: T) => {
    const revision = signal(value), setRevision = revision.set;
    revision.set = next => {
      setRevision(next);
      if (batchDepth) presentationPending = true; else syncPresentation?.();
    };
    return revision;
  };
  const btwSource = ts.createSourceFile('chat-overlay-coordinator.ts', overlaySource, ts.ScriptTarget.ES2023, true, ts.ScriptKind.TS);
  const btwOwner = btwSource.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === 'createNativeBtwOwner')!;
  const createNativeOwner = vi.fn(vm.runInNewContext(transpile(`(${btwOwner.getText(btwSource).replace(/^export /, '')})`), {
    signal: immediateBtwPresentation ? presentRevision : signal, computed: (work: () => unknown) => work, effect, cleanup, untracked: (work: () => unknown) => work(), bindRequest: nativeRequest, createBtwGenerate, createBtwOwner,
  }) as NonNullable<ChatBtwLifecycleDeps['createOwner']>);
  let keyboard: Parameters<typeof createNativeReferenceKeyboard>[0] | undefined;
  const scrollToEnd = vi.fn(), expand = vi.fn(), modelDismiss = vi.fn(), openChat = vi.fn(), focus = vi.fn(), historyProps = vi.fn();
  const sessionActions = { undo: vi.fn(async () => {}), redo: vi.fn(async () => {}), fork: vi.fn(async () => {}) };
  const nav = {
    routes,
    push: vi.fn((next: Record<string, unknown>) => routes.set([...routes(), next])),
    pop: vi.fn(() => { if (routes().length > 1) routes.set(routes().slice(0, -1)); }),
    setRoutes: vi.fn((next: Array<Record<string, unknown>>) => routes.set(next)),
  };
  const nshMock = {
    signal,
    computed: (work: () => unknown) => work,
    effect,
    cleanup,
    batch,
    untracked: <T>(work: () => T) => work(),
    lifecycle,
    keyboardFrame: () => ({ height: 0, duration: 0 }),
    keymap: { bind: () => () => {} },
    Keyboard: { dismiss: modelDismiss },
    reduceMotion: () => false,
    windowSize: () => ({ width: 402, height: 874 }),
    platform: { os: 'ios' },
    safeArea: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  };
  const target = { kind: 'session' as const, id: 's', directory: '/repo', title: 'Session', remote };
  const { createChatModeAdapter: makeMode } = loadProductionModule<{ createChatModeAdapter: typeof createChatModeAdapter }>(modeSource, {
    nsh: nshMock,
    './appearance': { nativeDensity: () => ({ chat: { transcript: { paddingHorizontal: 16, paddingBottom: 0, gap: 0 } } }) },
    './navigation-inset': { androidNavigationHeaderTopInset: () => 0 },
    './navigation-page': { hasUIKitNavigation: () => true },
  });
  const mode = makeMode(target);
  const readOnlyPrompt = () => false;

  const { createChatOverlayCoordinator: makeOverlays } = loadProductionModule<{ createChatOverlayCoordinator: typeof createChatOverlayCoordinator }>(overlaySource, {
    nsh: nshMock,
    './chat-btw-model': { createBtwGenerate, createBtwOwner },
    './chat-btw-presentation': { createBtwRoutePresentation },
    './chat-tasks-model': { createChatStatusPopovers },
    './runtime': { bindRequest: nativeRequest },
    './runtime-scope': { sameRuntimeScope },
    './transcript-search': { searchTranscriptRows, stepTranscriptSearchIndex },
  });
  const { createChatScrollController: makeScroll } = loadProductionModule<{ createChatScrollController: typeof createChatScrollController }>(scrollSource, {
    nsh: nshMock,
    './chat-chrome': {
      createChatChromeState: () => ({ dock: 1, swap: { phase: 'rest', progress: 0 } }),
      createNativeChatChrome: () => ({ expand, atLatest: () => true, reset: () => {}, pin: () => {}, dispose: () => {}, begin: () => {}, scroll: () => {}, release: () => {}, end: () => {} }),
    },
    './history-footer-controller': {
      createNativeHistoryFooterController: () => ({
        snapshot: () => ({ eventGeneration: 0, naturalGeneration: 0, minHeight: 0, visible: false, active: false, scope: '' }),
        dispose: () => {}, syncActivity: () => {}, setEnabled: () => {}, setContentKey: () => {},
        captureEvents: () => ({ onLatest: () => {}, onScrollDragStart: () => {}, onScroll: () => {}, onScrollEnd: () => {} }),
        beforeHistoryPresentationFlush: () => {},
      }),
    },
    './history-reading-hold': { createNativeReadingHold: () => ({ prepare: async () => () => {}, cancel: () => {} }) },
    './history-scroll': {
      createNativeHistoryScroll: () => ({
        reset: () => {}, onScrollDragStart: () => {}, onScroll: () => {}, onScrollEnd: () => {},
        onLoadMore: () => {}, onLoadMoreAtStart: () => {}, onTouchStart: () => {}, onTouchEnd: () => {}, onTouchCancel: () => {},
        atRequestedOlderEdge: () => false, interaction: () => 'idle', idle: () => true, waitForRest: () => undefined,
      }),
    },
  });
  const sendFlightBegin = vi.fn();
  const { createChatDispatchController: makeDispatch } = loadProductionModule<{ createChatDispatchController: typeof createChatDispatchController }>(dispatchSource, {
    nsh: nshMock,
    '../ui/src/stores/composerQuotes': { EMPTY_COMPOSER_QUOTES },
    './assistants-send-flight': { createNativeSendFlight: () => ({ begin: sendFlightBegin, cancel: () => {}, hidden: () => false, pending: () => false, composerSnapshot: () => '', awaitsReveal: () => false }) },
    './chat-composer-commands': { createChatComposerCommands },
    './composer': { compileNativePrompt: vi.fn(), magicCommand: vi.fn(() => false) },
    './composer-command-router': { isNativeBtwCommand },
    './composer-reference-keyboard-native': {
      createNativeReferenceKeyboard: (options: Parameters<typeof createNativeReferenceKeyboard>[0]) => {
        keyboard = options;
        return { trigger: () => null, dismiss: () => {}, selection: () => undefined, composing: () => false };
      },
    },
    './drafts': { sameAttachment: () => false },
    './model': { list: () => [], messageFrom: (value: { messageID?: string }) => value?.messageID ? { id: value.messageID, role: 'user', parts: [] } : null, record: () => ({}), text: (value: unknown) => typeof value === 'string' ? value : '' },
    './new-session-admission': { createNewSessionAdmission: () => ({ run: async () => {}, reconcile: async () => {}, replaceOperation: () => {}, close: async () => {} }) },
  });

  const beforeBtwEffects = effects.length;
  const overlays = makeOverlays({
    target,
    mode,
    current: () => true,
    active,
    readOnlyPrompt,
    goalEnabled: () => false,
    editorFocused: () => false,
    selectedQuote: () => null,
    bodyRows: () => [],
    btw: {
      route: route as never,
      routes: routes as never,
      pushRoute: next => nav.push(next as unknown as Record<string, unknown>),
      replaceRoute: (previous, next) => nav.setRoutes(routes().map(entry => entry === (previous as unknown) ? (next as unknown as Record<string, unknown>) : entry)),
      removeRoute: targetRoute => nav.setRoutes(routes().filter(entry => entry !== (targetRoute as unknown))),
      runtimeScope: runtime,
      createPageOperations: createPageOperations as never,
      changesGenerationContext: () => ({}),
      turnModelName: () => '',
      onOpenLink: vi.fn(),
      createOwner: createNativeOwner,
    },
  });
  // Capture the two BTW effects registered inside createChatOverlayCoordinator:
  // first is owner creation effect, second is btwPresentation.sync effect.
  const btwEffects = effects.slice(beforeBtwEffects);
  const btwOwnerEffect = btwEffects[2]!;
  const btwSyncEffect = btwEffects[3]!;
  if (immediateBtwPresentation) syncPresentation = () => run(btwSyncEffect);

  const scrollController = makeScroll({
    mode,
    current: () => true,
    active,
    isRouteOnTop: () => routes().at(-1) === route,
    operation: operations.operation as never,
    historyGeneration: chat.historyGeneration,
    bodyRowCount: () => 0,
    historyKeys: () => [],
    historyIndexOf: () => undefined,
    more: chat.more,
    loading: chat.loading,
    olderLoading: chat.olderLoading,
    historyError: chat.historyError,
    hasGap: chat.hasGap,
    streamState: chat.streamState,
    loadOlder: chat.loadOlder,
    loadLatestMessages: chat.load,
    busy: chat.busy,
    sending: chat.sending,
    sendDispatchActive: () => false,
    sendFlightPending: () => false,
    streamingCount: () => 0,
    replyStatusDisplayed: () => false,
    searchOpen: overlays.searchOpen,
    focusLoading: () => false,
    editorFocused: () => false,
    footerContentKey: () => 'test',
  });
  scrollController.transcriptRef.set({ scrollToIndex: scrollToEnd, scrollToEnd } as never);

  const openSelection = () => { if (!readOnlyPrompt()) overlays.modelPicker.set('model'); };
  const openNewSessionDraft = () => { nav.push({ kind: 'new-session', project: { id: 'p', path: '/repo', name: 'Project' }, directory: '/repo' }); };

  const conversationQuotes = signal<readonly string[]>(EMPTY_COMPOSER_QUOTES);
  const editorRect = { pagePosition: { x: 20, y: 640 }, bounds: { origin: { x: 20, y: 640 }, size: { width: 320, height: 40 } } };
  const dispatch = makeDispatch({
    target,
    chat: chat as never,
    operations: operations as never,
    conversationQuotes,
    readOnlyPrompt,
    composerHeight: scrollController.composerHeight,
    headerBottom: mode.headerBottom,
    readTranscriptMetrics: scrollController.readTranscriptMetrics,
    observeReplyMotion: () => () => {},
    isRouteOnTop: () => routes().at(-1) === route,
    chromeState: scrollController.chromeState,
    atLatest: scrollController.atLatest,
    editorExpanded: () => true,
    following: scrollController.following,
    setFollowing: scrollController.setFollowing,
    resumeLatest: scrollController.resumeLatest,
    scrollTranscriptToEnd: animated => scrollController.transcriptRef()?.scrollToEnd({ animated }),
    searchOpen: overlays.searchOpen,
    recording: overlays.recording,
    attaching: overlays.attaching,
    selectionBar: () => false,
    contactComposing: () => false,
    uncertainGoal: () => false,
    editor: () => ({ measure: async () => editorRect } as never),
    compactEditor: () => null,
    btwOwner: () => overlays.btw()?.owner ?? null,
    openNewSessionDraft,
    openSelection,
    openTimeline: () => overlays.timelineOpen.set(true),
    historyActions: () => sessionActions,
    showChatError: key => error.set(key),
  });

  const api = {
    commandRouter: dispatch.commandRouter,
    modelPicker: overlays.modelPicker,
    timelineOpen: overlays.timelineOpen,
    btw: overlays.btw,
    btwDraft: dispatch.btwDraft,
    sendDraft: dispatch.sendDraft,
    sendDisabled: dispatch.sendDisabled,
    displayedQuotes: dispatch.displayedQuotes,
    bindComposerQuoteStrip: dispatch.bindComposerQuoteStrip,
    clearAdmittedQuotes: dispatch.clearAdmittedQuotes,
    resumeLatest: scrollController.resumeLatest,
    openNewSessionDraft,
  };
  const jsxEnv = {
    overlays,
    dispatch,
    scroll: scrollController,
    operations,
    chat,
    props: { route, target },
    focusState: () => null,
    messageFocus: { focus },
    history: { props: historyProps, sessionActions },
    NativeChatTimeline: 'NativeChatTimeline',
    h,
  };
  const evaluate = <T>(expression: string) => vm.runInNewContext(transpile(`(() => (${expression}))()`), jsxEnv) as T;
  const elements: ts.JsxSelfClosingElement[] = [];
  const walk = (node: ts.Node) => { if (ts.isJsxSelfClosingElement(node)) elements.push(node); ts.forEachChild(node, walk); }; walk(chatNode);
  const timeline = () => evaluate<Element>(print(elements.find(node => node.tagName.getText(chatPageSource) === 'NativeChatTimeline')!)).props as NativeChatTimelineProps;
  const candidate = (name: string, submit: boolean, source: 'yuri' | 'opencode' = 'yuri', capturedOwner: object = operation) => keyboard!.chooseCommand?.({ id: `${source}:${name}`, name, source }, submit,
    { owner: capturedOwner, scope, text: document.text, start: 0, end: /^\/[^\s]*/.exec(document.text)![0].length, query: document.text.slice(1).split(/\s/)[0], editing: true });
  const disposeAll = () => { effects.forEach(dispose); globals.forEach(stop => stop()); };
  const syncBtwRoute = () => run(btwSyncEffect);
  return { api, chat, attachments, queue, pending, setText, document: () => document, error, requests, candidate, timeline, evaluate, elements, nav, route,
    conversationQuotes, sendFlightBegin,
    createNativeOwner, returnSubmits: () => keyboard!.returnSubmits, scroll: scrollToEnd, expand, modelDismiss, historyProps, sessionActions, focus,
    rerunOwner: () => { run(btwOwnerEffect); syncBtwRoute(); }, syncBtwRoute, setReply: (next: typeof reply) => { reply = next; },
    replaceLease: () => { runtime.set({ hostID: 'host', lease: 'lease-2' }); operation = { ...operation, generation: 2, scope: runtime(), request: nativeRequest(runtime()!) }; },
    operation: () => operation, active, lifecycle, routes, dispose: disposeAll };
}

test('actual Chat /new routes to unsent NavPage without create; model candidate/Tab/send retain text and resources', () => {
  for (const via of ['send', 'enter', 'tab'] as const) {
    const x = fixture(); x.setText(via === 'send' ? '/new tail' : '/n\ntail');
    if (via === 'send') x.api.sendDraft(); else { expect(x.candidate('new', via === 'enter')).toBe(true); if (via === 'tab') { expect(x.routes()).toHaveLength(1); x.api.sendDraft(); } }
    expect(x.routes().at(-1)).toMatchObject({ kind: 'new-session', directory: '/repo' }); expect(x.chat.draft()).toBe('');
    expect(x.attachments).toHaveLength(1); expect(x.chat.send).not.toHaveBeenCalled(); expect(x.requests).toEqual([]); x.dispose();
  }
  for (const via of ['send', 'enter', 'tab'] as const) {
    const x = fixture(); x.setText(via === 'send' ? '/MODEL keep' : '/m\nkeep');
    if (via === 'send') x.api.sendDraft(); else { x.candidate('model', via === 'enter'); if (via === 'tab') { expect(x.api.modelPicker()).toBeNull(); x.api.sendDraft(); } }
    expect(x.api.modelPicker()).toBe('model'); expect(x.chat.draft()).toBe(via === 'send' ? '/MODEL keep' : '/\u2003model ');
    expect(x.chat.send).not.toHaveBeenCalled(); expect(x.requests).toEqual([]); expect(x.attachments).toHaveLength(1); x.dispose();
  }
});
test.each(['undo', 'redo', 'fork', 'compact'] as const)('actual Chat %s candidate Enter/Tab and Send consume only token and delegate to the frozen session owner', async name => {
  for (const via of ['send', 'enter', 'tab'] as const) {
    const x = fixture(), action = name === 'compact' ? x.chat.compact : x.sessionActions[name];
    x.setText(via === 'send' ? `/${name.toUpperCase()} tail` : `/${name[0]}\ntail`);
    if (via === 'send') x.api.sendDraft();
    else {
      expect(x.candidate(name, via === 'enter')).toBe(true);
      if (via === 'tab') { expect(action).not.toHaveBeenCalled(); x.api.sendDraft(); }
    }
    expect(action).toHaveBeenCalledExactlyOnceWith(); expect(x.chat.draft()).toBe(''); expect(x.attachments).toHaveLength(1);
    expect(x.chat.send).not.toHaveBeenCalled(); expect(x.historyProps).not.toHaveBeenCalled(); expect(x.requests).toEqual([]);
    await flush(); x.dispose();
  }
});
test('compact admission stays in its owner; the composer remains free and late failures cannot publish into a new operation', async () => {
  const x = fixture(); let resolve!: (value: boolean) => void;
  x.chat.compact.mockImplementation(() => new Promise(done => { resolve = done; })); x.setText('/compact'); x.api.sendDraft();
  expect(x.chat.draft()).toBe(''); expect(x.chat.sending()).toBe(false); x.setText('follow-up'); expect(x.api.sendDisabled()).toBe(false);
  x.api.sendDraft(); expect(x.chat.send).toHaveBeenCalledTimes(1); expect(x.chat.compact).toHaveBeenCalledTimes(1);
  x.replaceLease(); resolve(false); await flush(); expect(x.error()).toBe(''); expect(x.chat.draft()).toBe('follow-up');
  x.rerunOwner(); x.chat.compact.mockResolvedValue(false); x.setText('/compact'); x.api.sendDraft(); await flush(); expect(x.error()).toBe('chat.chatInput.toast.compactFailed');
  x.dispose();
});
test('history unknown/idle/fork rejections display action-specific error keys without fallback Host commands or automatic replay', async () => {
  const x = fixture();
  x.sessionActions.redo.mockRejectedValue(new Error('Session history outcome is unknown'));
  x.setText('/redo tail'); x.api.sendDraft(); expect(x.chat.draft()).toBe(''); await flush();
  expect(x.error()).toBe('chat.revert.toast.failed'); expect(x.sessionActions.redo).toHaveBeenCalledTimes(1);

  x.sessionActions.undo.mockRejectedValue(new Error('Session is running'));
  x.setText('/undo'); x.api.sendDraft(); expect(x.chat.draft()).toBe(''); await flush();
  expect(x.error()).toBe('chat.revert.toast.busy'); expect(x.sessionActions.undo).toHaveBeenCalledTimes(1);

  x.sessionActions.fork.mockRejectedValue(new Error('Fork live boundary is not yet available'));
  x.setText('/fork'); x.api.sendDraft(); expect(x.chat.draft()).toBe(''); await flush();
  expect(x.error()).toBe('chat.fork.toast.failed'); expect(x.sessionActions.fork).toHaveBeenCalledTimes(1);

  expect(x.requests).toEqual([]); expect(x.chat.send).not.toHaveBeenCalled(); x.dispose();
});
test('remote BTW keeps a running main turn intact and submits through the side page operation', async () => {
  const remote = { hubId: 'hub', hostId: 'peer', instanceId: 'instance', scopeGeneration: 'g1' };
  const x = fixture({ remote, immediateBtwPresentation: true });
  x.chat.sending.set(true); x.chat.historyBusy.set(true); x.setText('/btw progress?');
  expect(x.api.sendDisabled()).toBe(false);
  x.api.sendDraft(); x.syncBtwRoute(); await flush();
  expect(x.chat.draft()).toBe('');
  expect(x.routes().at(-1)).toMatchObject({ kind: 'btw', target: { remote } });
  expect(x.api.btw()?.state().turns[0]).toMatchObject({ answer: 'Mock answer', status: 'complete' });
  expect(x.requests).toMatchObject([{ remote, path: '/api/session/s/generate', method: 'POST' }]);
  expect(x.chat.send).not.toHaveBeenCalled();
  expect(x.queue).toEqual([{ id: 'q' }]); expect(x.pending).toEqual({ id: 'main-flight' });
  x.dispose();
});

test('actual Chat BTW pushes a NavPage route, stays active while on top, and clears on Back pop', async () => {
  const x = fixture(); x.chat.sending.set(true); x.chat.historyBusy.set(true); x.chat.queueEdit.set({ id: 'edit' }); x.setText('/btw');
  expect(x.api.sendDisabled()).toBe(false); x.api.sendDraft(); x.syncBtwRoute();
  expect(x.api.btw()?.state().open).toBe(true); expect(x.requests).toEqual([]); expect(x.chat.draft()).toBe('');
  expect(x.routes()).toHaveLength(2);
  expect(x.routes().at(-1)).toMatchObject({ kind: 'btw', source: x.route, owner: x.api.btw()!.owner, state: x.api.btw()!.state });
  expect(x.api.btw()!.owner.isCurrent()).toBe(true);
  expect((x.routes().at(-1) as { active: () => boolean }).active()).toBe(true);
  expect(x.elements.some(node => node.tagName.getText(chatPageSource) === 'NativeBtwSheet')).toBe(false);

  // User pops Back from BTW page -> closes and clears side conversation
  x.nav.pop(); x.syncBtwRoute();
  expect(x.routes()).toHaveLength(1);
  expect(x.api.btw()?.state()).toMatchObject({ open: false, turns: [] });

  // Reopen with a question -> pushes BTW route again and completes generate while BTW route is on top
  x.setText('/btw Why this code?'); x.api.sendDraft(); x.syncBtwRoute(); await flush();
  expect(x.routes()).toHaveLength(2);
  expect(x.routes().at(-1)).toMatchObject({ kind: 'btw', source: x.route });
  expect(x.requests).toHaveLength(1); expect(x.requests[0]).toMatchObject({ runtime: { hostID: 'host', lease: 'lease-1' }, path: '/api/session/s/generate', method: 'POST' });
  expect(x.api.btw()?.state().turns[0]).toMatchObject({ question: 'Why this code?', answer: 'Mock answer', status: 'complete' });
  expect(x.chat.send).not.toHaveBeenCalled(); expect(x.historyProps).not.toHaveBeenCalled(); expect(x.queue).toEqual([{ id: 'q' }]); expect(x.pending).toEqual({ id: 'main-flight' }); expect(x.attachments).toHaveLength(1);
  expect(x.chat.queueEdit()).toEqual({ id: 'edit' }); x.dispose();
});
test('actual Chat BTW busy/references rejection retains entire draft; accepted revision race preserves newer text', async () => {
  const x = fixture(); let resolve!: (value: unknown) => void;
  x.setReply(() => new Promise(done => { resolve = done; })); x.setText('/btw First'); x.api.sendDraft();
  x.setText('/btw Second'); x.api.sendDraft(); expect(x.chat.draft()).toBe('/btw Second'); expect(x.requests).toHaveLength(1);
  const withReference = insertNativeReference(x.document(), { kind: 'file', value: 'a.ts', label: 'a.ts', scope: x.document().scope });
  x.chat.setReferenceDocument({ ...withReference, scope: x.document().scope }, x.document()); const before = x.document();
  x.api.sendDraft(); expect(x.document()).toBe(before); expect(x.error()).toBe('chat.btw.plainTextRequired'); expect(x.requests).toHaveLength(1);
  resolve({ data: { text: 'First answer' } }); await flush();
  x.api.btw()!.owner.close(); x.setText('/btw Race');
  x.setReply(async () => { x.setText('Newer draft'); return { data: { text: 'Race answer' } }; }); x.api.sendDraft(); await flush();
  expect(x.chat.draft()).toBe('Newer draft'); expect(x.attachments).toHaveLength(1); expect(x.chat.send).not.toHaveBeenCalled(); x.dispose();
});
test('actual BTW candidate Tab only inserts; Enter opens, owner is reused across edits, and lease ABA retires and pops BTW route', async () => {
  const x = fixture(); x.setText('/b'); expect(x.candidate('btw', false)).toBe(true); expect(x.api.btw()!.state().open).toBe(false); expect(x.chat.draft()).toBe('/\u2003btw ');
  x.api.sendDraft(); x.syncBtwRoute(); expect(x.api.btw()!.state().open).toBe(true); expect(x.routes()).toHaveLength(2); expect(x.requests).toEqual([]);
  x.nav.pop(); x.syncBtwRoute(); expect(x.api.btw()!.state().open).toBe(false); expect(x.routes()).toHaveLength(1);
  x.setText('/b'); expect(x.candidate('btw', true)).toBe(true); x.syncBtwRoute(); expect(x.api.btw()!.state().open).toBe(true); expect(x.routes()).toHaveLength(2);
  x.nav.pop(); x.syncBtwRoute();
  for (let index = 0; index < 50; index++) x.setText(`draft ${index}`); expect(x.createNativeOwner).toHaveBeenCalledTimes(1);
  let resolve!: (value: unknown) => void; x.setReply(() => new Promise(done => { resolve = done; })); x.setText('/btw Old lease'); x.api.sendDraft(); x.syncBtwRoute();
  expect(x.routes()).toHaveLength(2);
  const old = x.api.btw()!, operation = x.operation(); x.setText('/m'); x.replaceLease();
  expect(x.candidate('model', true, 'yuri', operation)).toBe(false); expect(x.chat.draft()).toBe('/m');
  x.rerunOwner(); expect(x.createNativeOwner).toHaveBeenCalledTimes(2); expect(old.state().open).toBe(false);
  expect(x.routes()).toHaveLength(1);
  resolve({ data: { text: 'Late answer' } }); await flush(); expect(old.state().turns).toEqual([]); expect(x.api.btw()!.state().turns).toEqual([]);
  expect(x.chat.draft()).toBe('/m'); expect(x.chat.send).not.toHaveBeenCalled(); x.dispose();
});
test('actual candidate replacement clears only body references, and BTW Enter uses the bare preset while Tab preserves the question', async () => {
  for (const name of ['model', 'timeline', 'summary', 'explore'] as const) {
    const x = fixture(); x.setText('/m\n');
    const next = insertNativeReference(x.document(), { kind: 'file', value: 'a.ts', label: 'a.ts', scope: x.document().scope });
    x.chat.setReferenceDocument({ ...next, scope: x.document().scope }, x.document());
    expect(x.candidate(name, false)).toBe(true); expect(x.chat.draft()).toBe(`/\u2003${name} `); expect(x.document().references).toEqual([]);
    expect(x.attachments).toHaveLength(1); expect(x.queue).toEqual([{ id: 'q' }]); expect(x.chat.send).not.toHaveBeenCalled(); x.dispose();
  }
  for (const submit of [true, false]) {
    const x = fixture(); x.setText('/b\nquestion'); x.candidate('btw', submit);
    if (submit) { expect(x.chat.draft()).toBe(''); expect(x.api.btw()!.state().open).toBe(true); expect(x.requests).toEqual([]); }
    else { expect(x.chat.draft()).toBe('/\u2003btw \nquestion'); x.api.sendDraft(); await flush(); expect(x.requests).toHaveLength(1); expect(x.api.btw()!.state().turns[0].question).toBe('question'); }
    x.dispose();
  }
  const model = fixture(); model.setText('/model\n'); const next = insertNativeReference(model.document(), { kind: 'file', value: 'a.ts', label: 'a.ts', scope: model.document().scope });
  model.chat.setReferenceDocument({ ...next, scope: model.document().scope }, model.document()); const before = model.document();
  model.api.sendDraft(); expect(model.document()).toBe(before); expect(model.api.modelPicker()).toBe('model'); expect(model.attachments).toHaveLength(1); model.dispose();
});
test('Chat Return opens a blank side conversation for the bare BTW command', () => {
  const x = fixture(), returnSubmits = () => x.returnSubmits()!;
  for (const draft of ['hello', '/model keep', '/btw Why?']) { x.setText(draft); expect(returnSubmits().active()).toBe(false); }
  x.setText('/\u2003btw '); expect(returnSubmits().active()).toBe(true); returnSubmits().submit();
  expect(x.api.btw()!.state()).toMatchObject({ open: true, turns: [] });
  expect(x.chat.draft()).toBe(''); expect(x.requests).toEqual([]); expect(x.chat.send).not.toHaveBeenCalled(); x.dispose();
});
test.each(['/btw', '/b'])('mobile Return clears %s even when presenting BTW retires the Chat operation synchronously', draft => {
  const x = fixture({ immediateBtwPresentation: true });
  x.setText(draft);
  if (draft === '/b') expect(x.candidate('btw', true)).toBe(true);
  else { expect(x.returnSubmits()!.active()).toBe(true); x.returnSubmits()!.submit(); }
  expect(x.routes().at(-1)).toMatchObject({ kind: 'btw' });
  expect(x.chat.draft()).toBe('');
  expect(x.attachments).toHaveLength(1);
  expect(x.chat.send).not.toHaveBeenCalled();
  expect(x.requests).toEqual([]);
  x.dispose();
});
test('production timeline JSX uses original history/focus and shared latest callback; command selection only inserts and submit preserves body', async () => {
  const x = fixture(); x.setText('/t\nold tail'); expect(x.candidate('timeline', true)).toBe(true); expect(x.api.timelineOpen()).toBe(false); expect(x.chat.draft()).toBe('/\u2003timeline ');
  x.api.sendDraft(); expect(x.api.timelineOpen()).toBe(true); expect(x.chat.draft()).toBe('/\u2003timeline '); expect(x.attachments).toHaveLength(1);
  const props = x.timeline(); expect(props.messages).toBe(x.chat.messages); expect(props.messageOptions).toBe(x.historyProps); expect(props.focusMessage).toBe(x.focus); expect(props.operation).toBe(x.operation());
  expect(props.loadOlder).toBe(x.chat.loadOlder); expect(props.resumeLatest).toBe(x.api.resumeLatest);
  await props.resumeLatest(); expect(x.scroll).toHaveBeenCalledExactlyOnceWith({ animated: true });
  props.onOpenChange(false); expect(x.api.timelineOpen()).toBe(false); x.api.sendDraft(); expect(x.api.timelineOpen()).toBe(true);
  x.active.set(false); x.rerunOwner(); expect(x.api.timelineOpen()).toBe(false); expect(x.api.btw()!.state().open).toBe(false); expect(x.routes()).toHaveLength(1); expect(x.chat.draft()).toBe('/\u2003timeline ');
  expect(x.chat.send).not.toHaveBeenCalled(); expect(x.requests).toEqual([]); x.dispose();
});
test('Host identity and Goal remain on their original route, and both real send buttons bypass main flight only for BTW', () => {
  const x = fixture(); x.setText('/m'); x.candidate('model', true, 'opencode'); expect(x.api.modelPicker()).toBeNull();
  x.api.sendDraft(); expect(x.chat.send).toHaveBeenCalledTimes(1); expect(x.api.modelPicker()).toBeNull();
  x.setText('/goal pause'); x.api.sendDraft(); expect(x.chat.send).toHaveBeenCalledTimes(2); expect(x.requests).toEqual([]);
  x.chat.sending.set(true); x.setText('/btw');
  const sends = x.elements.filter(node => {
    if (node.tagName.getText(chatPageSource) !== 'NativeComposerSend') return false;
    for (let parent: ts.Node | undefined = node.parent; parent; parent = parent.parent) {
      if (ts.isJsxElement(parent) && parent.openingElement.tagName.getText(chatPageSource) === 'AssistantComposerField') return false;
    }
    return true;
  });
  expect(sends).toHaveLength(2);
  for (const element of sends) {
    const attribute = element.attributes.properties.find((node): node is ts.JsxAttribute => ts.isJsxAttribute(node) && node.name.getText(chatPageSource) === 'inFlight')!;
    const expression = (attribute.initializer as ts.JsxExpression).expression!;
    expect(x.evaluate<boolean>(print(expression))).toBe(false);
  }
  expect(x.api.sendDisabled()).toBe(false); x.setText('Main message'); expect(x.api.sendDisabled()).toBe(true); x.dispose();
});
test('mobile quoted sends clear quotes optimistically, keep newly added quotes, and run text-bubble send-flight with editor fallback', async () => {
  const x = fixture();
  x.conversationQuotes.set(['- TOOL_CHARS = 8_000']);
  x.api.bindComposerQuoteStrip({ measure: async () => null } as never);
  let resolveSend!: (ok: boolean) => void;
  x.chat.send.mockImplementationOnce((options: { onPromptPreview?: (input: { id: string; text: string; draftRevision: number; files: never[] }) => void }) => {
    options.onPromptPreview?.({ id: 'msg_q1', text: 'Quoted from the conversation:\n\n> - TOOL_CHARS = 8_000', draftRevision: x.chat.draftRevision(), files: [] });
    return new Promise<boolean>(done => { resolveSend = done; });
  });

  x.api.sendDraft();
  expect(x.api.displayedQuotes()).toEqual([]);
  expect(x.sendFlightBegin).toHaveBeenCalledTimes(1);
  const [flightId, sourcePromise, flightOpts] = x.sendFlightBegin.mock.calls[0]!;
  expect(flightId).toBe('msg_q1');
  expect(flightOpts).toMatchObject({ media: false });
  expect(await sourcePromise).toMatchObject({ pagePosition: { x: 20, y: 640 } });

  // Adding a second quote while in-flight shows only the new quote.
  x.conversationQuotes.set(['- TOOL_CHARS = 8_000', 'New follow-up quote']);
  expect(x.api.displayedQuotes()).toEqual(['New follow-up quote']);

  // Admission clears the submitted quote from dispatch so re-quoting it later is never hidden.
  x.api.clearAdmittedQuotes(['- TOOL_CHARS = 8_000']);
  x.conversationQuotes.set(['- TOOL_CHARS = 8_000', 'New follow-up quote']);
  expect(x.api.displayedQuotes()).toEqual(['- TOOL_CHARS = 8_000', 'New follow-up quote']);

  resolveSend(true);
  await flush();
  x.dispose();
});
