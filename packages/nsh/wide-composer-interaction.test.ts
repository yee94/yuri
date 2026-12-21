import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const root = path.dirname(fileURLToPath(import.meta.url));
type Node = { type: unknown; props: Record<string, unknown>; children: unknown[] };

const harness = vi.hoisted(() => {
  const signal = <T>(initial: T) => {
    let value = initial;
    return Object.assign(() => value, { set: (next: T) => { value = next; } });
  };
  let wide = false;
  let capturedHoldConfig: {
    complete: (intent: 'send' | 'edit', transcript: string) => void;
    active: (active: boolean, held: boolean) => void;
    focus: () => void;
  } | null = null;
  const pickResult = { value: true };
  const cleanups: Array<() => void> = [];
  return {
    signal,
    getWide: () => wide,
    setWide: (next: boolean) => { wide = next; },
    getHoldConfig: () => capturedHoldConfig,
    setHoldConfig: (cfg: typeof capturedHoldConfig) => { capturedHoldConfig = cfg; },
    pickResult,
    cleanups,
  };
});

vi.mock('nsh', () => ({
  batch: <T>(work: () => T) => work(),
  cleanup: (fn: () => void) => harness.cleanups.push(fn),
  computed: <T>(read: () => T) => read,
  effect: () => {},
  host: { available: () => true, on: () => () => {} },
  keyboardFrame: () => ({ height: 0, duration: 0 }),
  keymap: { bind: () => () => {} },
  lifecycle: () => 'active',
  platform: { os: 'ios', version: '26' },
  signal: harness.signal,
  untracked: <T>(work: () => T) => work(),
}));

vi.mock('nsh/mobile', () => ({
  Haptics: { impact: () => {} },
}));

vi.mock('./wide-layout', () => ({
  inSidePane: () => false,
  wideLayout: () => harness.getWide(),
}));

vi.mock('./chat-hold-to-talk', () => ({
  createChatHoldToTalk: (config: {
    complete: (intent: 'send' | 'edit', transcript: string) => void;
    active: (active: boolean, held: boolean) => void;
    focus: () => void;
  }) => {
    harness.setHoldConfig(config);
    return {
      phase: harness.signal<'idle' | 'starting' | 'recording' | 'processing'>('idle'),
      held: harness.signal(false),
      cancel: () => {},
      startInline: () => true,
      finishInline: () => {},
    };
  },
}));

vi.mock('./chat-hold-to-talk-view', () => ({
  NativeHoldToTalkOverlay: 'NativeHoldToTalkOverlay',
  NativeHoldToTalkTouch: 'NativeHoldToTalkTouch',
}));

vi.mock('./attachment-pick', () => ({
  createAttachmentPick: () => ({
    pick: async () => harness.pickResult.value,
    sync: () => {},
    dispose: () => {},
    cancel: async () => {},
  }),
}));

vi.mock('./voice-settings', () => ({
  isVoiceSettingsChangedError: () => false,
  nextVoiceRecognitionOwner: () => 1,
  observeNativeVoiceSettings: () => () => ({ dictation: { provider: 'volcengine' }, playback: null, scope: { hostID: 'h1', lease: 'l1' } }),
  refreshNativeVoiceSettings: async () => null,
}));

vi.mock('./asr-direct-runner', () => ({ prewarmDirectAsr: async () => {} }));
vi.mock('./settings-voice-recognition', () => ({ createSettingsVoiceRecognitionAdapter: async () => ({}) }));
vi.mock('./global-speech', () => ({
  bindGlobalSpeechSurface: () => ({ stop: async () => {} }),
  getGlobalSpeech: () => ({ registerFollowResume: () => () => {} }),
}));
vi.mock('./speech', () => ({ createNativeSpeechFollow: () => ({ resume: () => {}, pause: () => {} }) }));
vi.mock('./native-auto-read', () => ({
  createNativeAutoRead: () => ({
    state: () => ({ preferred: false, available: false }),
    toggle: async () => {},
    beginRecognition: async () => {},
    endRecognition: () => {},
  }),
}));
vi.mock('./app-navigation', () => ({
  isDisplayedRouteOnTop: () => true,
  retainedChatRoute: () => null,
  revealChatRoute: () => true,
  topDisplayedRoute: () => null,
  wideNavigation: { pushDetail: () => {} },
}));
vi.mock('./runtime', () => ({ native: async () => null }));
vi.mock('./state', () => ({
  app: { connection: () => ({ id: 'h1' }), runtimeScope: () => ({ hostID: 'h1', lease: 'l1' }) },
  captureHostOperation: () => ({ scope: { hostID: 'h1', lease: 'l1' }, current: () => true, request: async () => ({}) }),
  epoch: () => 1,
  reportOwnedError: () => {},
  run: (fn: () => Promise<unknown>) => fn(),
}));

import { createChatVoiceController } from './chat-voice-controller';

function loadNewSessionVoice() {
  const exports: Record<string, (...args: never[]) => unknown> = {};
  const jsx = (type: unknown, props: Node['props'], ...children: unknown[]): Node => ({ type, props: props ?? {}, children });
  vm.runInNewContext(
    ts.transpileModule(readFileSync(path.join(root, 'new-session-voice.tsx'), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React, jsxFactory: 'jsx' },
    }).outputText,
    {
      exports,
      jsx,
      If: 'If',
      require(id: string) {
        if (id === 'nsh') {
          return {
            batch: <T>(work: () => T) => work(),
            cleanup: (fn: () => void) => harness.cleanups.push(fn),
            effect: () => {},
            host: { available: () => true, on: () => () => {} },
            keymap: { bind: () => () => {} },
            platform: { os: 'ios', version: '26' },
            signal: harness.signal,
            untracked: <T>(work: () => T) => work(),
          };
        }
        if (id === 'nsh/mobile') return { Haptics: { impact: () => {} } };
        if (id === './asr-direct-runner') return { prewarmDirectAsr: async () => {} };
        if (id === './chat-hold-to-talk') {
          return {
            createChatHoldToTalk: (config: {
              complete: (intent: 'send' | 'edit', transcript: string) => void;
              active: (active: boolean, held: boolean) => void;
              focus: () => void;
            }) => {
              harness.setHoldConfig(config);
              return {
                phase: harness.signal<'idle' | 'starting' | 'recording' | 'processing'>('idle'),
                held: harness.signal(false),
                cancel: () => {},
                startInline: () => true,
                finishInline: () => {},
              };
            },
          };
        }
        if (id === './chat-hold-to-talk-view') return { NativeHoldToTalkOverlay: 'NativeHoldToTalkOverlay', NativeHoldToTalkTouch: 'NativeHoldToTalkTouch' };
        if (id === './kit/store') {
          return {
            createStore: <T extends Record<string, unknown>>(init: T) => {
              const st: Record<string, ReturnType<typeof harness.signal>> = {};
              for (const k of Object.keys(init)) st[k] = harness.signal(init[k]);
              const set = (k: string | Partial<T>, v?: unknown) => {
                if (typeof k === 'string') st[k]?.set(v);
                else if (k && typeof k === 'object') for (const [p, val] of Object.entries(k)) st[p]?.set(val);
              };
              return [st, set] as const;
            },
          };
        }
        if (id === './live-draft-dictation') {
          return {
            createLiveDraftDictation: () => ({ begin: () => {}, end: () => {}, partial: () => {} }),
            draftWithTranscript: (draft: string, transcript: string) => (draft ? `${draft} ${transcript}` : transcript),
          };
        }
        if (id === './runtime') return { native: async () => null };
        if (id === './settings-voice-recognition') return { createSettingsVoiceRecognitionAdapter: async () => ({}) };
        if (id === './state') return { app: { runtimeScope: () => ({ hostID: 'h1', lease: 'l1' }) }, captureHostOperation: () => ({ scope: { hostID: 'h1', lease: 'l1' }, current: () => true, request: async () => ({}) }) };
        if (id === './voice-settings') {
          return {
            isVoiceSettingsChangedError: () => false,
            nextVoiceRecognitionOwner: () => 1,
            observeNativeVoiceSettings: () => () => ({ dictation: { provider: 'volcengine' }, playback: null, scope: { hostID: 'h1', lease: 'l1' } }),
            refreshNativeVoiceSettings: async () => null,
          };
        }
        if (id === './wide-layout') return { wideLayout: () => harness.getWide() };
        throw new Error(`Unexpected dependency in new-session-voice: ${id}`);
      },
    },
  );
  return exports as unknown as typeof import('./new-session-voice');
}

function loadSessionComposer() {
  const exports: Record<string, (...args: never[]) => Node> = {};
  const jsx = (type: unknown, props: Node['props'], ...children: unknown[]): Node => ({ type, props: props ?? {}, children });
  vm.runInNewContext(
    ts.transpileModule(readFileSync(path.join(root, 'session-composer.tsx'), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React, jsxFactory: 'jsx' },
    }).outputText,
    {
      exports,
      jsx,
      If: 'If',
      Each: 'Each',
      require(id: string) {
        if (id === 'nsh' || id === './appearance-colors') {
          return {
            View: 'View', Text: 'Text', token: () => '#ffffff', colorScheme: () => 'dark',
            platform: { os: 'ios', version: '26' }, keymap: { bind: () => () => {} },
            computed: (read: () => unknown) => read, effect: () => {}, untracked: <T>(read: () => T) => read(),
            cleanup: () => {}, signal: harness.signal,
          };
        }
        if (id === 'nsh/base') return { Button: 'Button', Input: 'Input' };
        if (id === './appearance') return { nativeDensity: () => ({ chat: { composerSurface: { paddingTop: 4 }, input: {}, actions: {}, composerActionMargin: 0, send: { disc: 26, target: 32, ghost: 18, hitSlop: 6 } } }), nativeChatTextStyle: () => ({ fontSize: 15 }) };
        if (id === './chat-haptics') return { chatPressFeedback: () => {} };
        if (id === './composer-attachment-menu') return { NativeComposerAttachmentMenu: 'NativeComposerAttachmentMenu' };
        if (id === './composer-surface') return { androidChatComposerSurface: () => ({}), nativeComposerSurface: { borderRadius: 24 }, NativeSessionGlass: 'NativeSessionGlass' };
        if (id === './android-composer-glass') return { AndroidComposerGlass: 'AndroidComposerGlass' };
        if (id === './desktop-chrome-slot') return { DesktopChromeSlot: 'DesktopChromeSlot' };
        if (id === './desktop-theme') return { desktopColorWithAlpha: () => '#ff0000', mobileComposerFrostBorderStyle: () => ({}) };
        if (id === './Icon') return { Icon: 'Icon' };
        if (id === './i18n') return { t: (k: string) => k };
        if (id === './native-composer-inline-chips') return { chipColors: () => ({}), NativeComposerInlineChips: 'NativeComposerInlineChips' };
        if (id === './composer-inline-chips') return { compactComposerParts: () => [] };
        if (id === './agent-avatar') return { NativeAgentAvatar: 'NativeAgentAvatar' };
        if (id === './message-text') return { nativeQuoteBorderColor: () => '#888' };
        if (id === './native-composer-spellcheck') return { NativeComposerSpellcheck: 'NativeComposerSpellcheck' };
        if (id === './native-input-metadata') return { NativeInputMetadata: 'NativeInputMetadata' };
        if (id === './voice-activity-icon') return { NativeVoiceActivityIcon: 'NativeVoiceActivityIcon' };
        throw new Error(`Unexpected dependency: ${id}`);
      },
    },
  );
  return exports as unknown as typeof import('./session-composer');
}

function findNode(rootNode: unknown, predicate: (node: Node) => boolean): Node | undefined {
  if (!rootNode || typeof rootNode !== 'object') return undefined;
  if (Array.isArray(rootNode)) {
    for (const item of rootNode) {
      const hit = findNode(item, predicate);
      if (hit) return hit;
    }
    return undefined;
  }
  if (!('props' in rootNode)) return undefined;
  const node = rootNode as Node;
  if (predicate(node)) return node;
  return findNode(node.children, predicate);
}

beforeEach(() => {
  harness.setWide(false);
  harness.setHoldConfig(null);
  harness.pickResult.value = true;
  harness.cleanups.length = 0;
});

afterEach(() => {
  harness.cleanups.splice(0).forEach(fn => fn());
});

describe('iPad wide-layout composer autofocus suppression & solid bottom-left dictation', () => {
  it('chat-voice-controller skips focus after dictation completion and attachment picking on wide iPad while keeping phone focus', async () => {
    const setup = (wide: boolean) => {
      harness.setWide(wide);
      let draft = '';
      const setDraftText = vi.fn((text: string) => { draft = text; });
      const editCompactDraft = vi.fn();
      const focusEditor = vi.fn();
      const scope = { hostID: 'h1', lease: 'l1' };
      const target = { kind: 'session' as const, id: 'ses_1', title: 'Main', directory: '/repo' };
      const lane = { scope, generation: 1, current: () => true, request: async () => ({}) };
      const ctrl = createChatVoiceController({
        route: { kind: 'chat', target },
        target,
        chat: {
          active: harness.signal(true),
          syncActive: harness.signal(false),
          title: () => 'Main',
          historyGeneration: () => 0,
          messagesResolved: () => true,
          historyRepairPending: () => false,
          visibleMessages: () => [],
          stop: async () => {},
          canSend: () => true,
          sending: () => false,
          draft: () => draft,
          draftRevision: () => 1,
          draftStatus: () => 'ready',
          attachments: () => [],
          setDraftText,
          historyBusy: () => false,
          queueEdit: () => null,
          pendingSend: () => null,
          captureAttachment: () => ({
            expectedHost: scope,
            target,
            caret: () => 4,
            adopt: () => true,
            retire: () => {},
          }),
        } as never,
        operations: {
          displayCurrent: () => true,
          current: () => true,
          operation: () => lane,
          capture: () => lane,
          onRetire: () => {},
        } as never,
        statusCurrent: () => true,
        readOnlyPrompt: () => false,
        recording: harness.signal(false),
        tapRecording: harness.signal(false),
        attaching: harness.signal(false),
        inputMode: () => 'normal',
        admissionState: () => 'complete',
        displayingSubmittedDraft: () => false,
        displayedDraft: () => draft,
        composerComposing: () => false,
        sendDisabled: () => false,
        sendDraft: vi.fn(),
        cancelSendDispatch: vi.fn(),
        editCompactDraft,
        canEditDraft: () => true,
        blurComposer: vi.fn(),
        focusEditor,
        referenceSelection: () => undefined,
        composerHeight: () => 120,
        transcriptRef: () => null,
        coldOpeningRows: () => [],
        indexOfRow: () => undefined,
        setFollowing: () => {},
        hasSessionResource: () => false,
        showChatError: vi.fn(),
      });
      ctrl.voiceProvider.set('volcengine');
      return { ctrl, setDraftText, editCompactDraft, focusEditor };
    };

    const wideCase = setup(true);
    harness.getHoldConfig()!.complete('edit', '你好 iPad');
    expect(wideCase.setDraftText).toHaveBeenCalledWith('你好 iPad');
    expect(wideCase.editCompactDraft).not.toHaveBeenCalled();
    await wideCase.ctrl.attach('images');
    expect(wideCase.focusEditor).not.toHaveBeenCalled();

    const phoneCase = setup(false);
    harness.getHoldConfig()!.complete('edit', '你好 iPhone');
    expect(phoneCase.setDraftText).toHaveBeenCalledWith('你好 iPhone');
    expect(phoneCase.editCompactDraft).toHaveBeenCalledTimes(1);
    await phoneCase.ctrl.attach('images');
    expect(phoneCase.focusEditor).toHaveBeenCalledExactlyOnceWith(4);
  });

  it('new-session-voice skips focus after dictation completion on wide iPad while keeping phone focus', () => {
    const { createNewSessionVoice } = loadNewSessionVoice();
    const runCase = (wide: boolean) => {
      harness.setWide(wide);
      let draft = '';
      const setDraft = vi.fn((text: string) => { draft = text; });
      const focus = vi.fn();
      createNewSessionVoice({
        current: () => true,
        canStart: () => true,
        canHold: () => true,
        recording: () => false,
        setRecording: () => {},
        draft: () => draft,
        draftRevision: () => 1,
        attachments: () => [],
        setDraft,
        send: vi.fn(),
        focus,
        blur: vi.fn(),
        failed: vi.fn(),
      });
      harness.getHoldConfig()!.complete('edit', '语音草稿');
      return { setDraft, focus };
    };

    const wideCase = runCase(true);
    expect(wideCase.setDraft).toHaveBeenCalledWith('语音草稿');
    expect(wideCase.focus).not.toHaveBeenCalled();

    const phoneCase = runCase(false);
    expect(phoneCase.setDraft).toHaveBeenCalledWith('语音草稿');
    expect(phoneCase.focus).toHaveBeenCalledTimes(1);
  });

  it('places a single outline dictation button beside attachments on both wide iPad and phone and supports optional hold-to-talk touch', () => {
    const { NativeSessionComposer } = loadSessionComposer();
    const keyboard = {
      composing: () => false,
      ref: () => {},
      selectedRange: () => undefined,
      submitBehavior: () => 'newline' as const,
      onSubmit: () => {},
      onFocus: () => {},
      onBlur: () => {},
      onSelectionChange: () => {},
      onCompositionChange: () => {},
    };
    const render = (recording = false, dictationTouch?: Node) =>
      NativeSessionComposer({
        inputID: 'composer',
        attachID: 'composer-attach',
        active: true,
        decorate: true,
        value: 'draft',
        decorationText: 'draft',
        references: [],
        label: 'Message',
        placeholder: 'Message',
        readonly: false,
        keyboard: keyboard as never,
        surfaceRef: () => {},
        onChange: () => {},
        onAttach: () => {},
        attachDisabled: false,
        hasContent: true,
        secondaryDictation: true,
        dictationTouch: dictationTouch as never,
        dictation: { enabled: () => true, recording: () => recording, onPress: () => {} },
      }) as Node;

    const idleTree = render(false);
    const actions = findNode(idleTree, n => n.type === 'View' && String(n.props.class ?? '').includes('min-h-10 flex-row'))!;
    const [attachNode, , , micIf] = actions.children as [Node, Node, Node, Node];
    expect(attachNode.type).toBe('NativeComposerAttachmentMenu');
    expect(micIf.props.when).toBe(true);
    const micButton = micIf.children[0] as Node;
    expect(micButton.props.testID).toBe('composer-dictation');
    const idleIcon = micButton.children[0] as Node;
    expect(idleIcon.type).toBe('NativeVoiceActivityIcon');
    expect(idleIcon.props.active).toBe(false);

    // Recording swaps the same single icon to active state.
    const recordingTree = render(true);
    const recActions = findNode(recordingTree, n => n.type === 'View' && String(n.props.class ?? '').includes('min-h-10 flex-row'))!;
    const recIcon = ((recActions.children[3] as Node).children[0] as Node).children[0] as Node;
    expect(recIcon.type).toBe('NativeVoiceActivityIcon');
    expect(recIcon.props.active).toBe(true);

    // Optional dictationTouch wraps the single mic button for hold-to-talk without adding a second mic.
    const touchNode: Node = { type: 'NativeHoldToTalkTouch', props: { testID: 'composer-voice-hold-mic' }, children: [] };
    const touchTree = render(false, touchNode);
    const touchActions = findNode(touchTree, n => n.type === 'View' && String(n.props.class ?? '').includes('min-h-10 flex-row'))!;
    const wrapper = (touchActions.children[3] as Node).children[0] as Node;
    expect(wrapper.type).toBe('View');
    expect((wrapper.children[0] as Node).props.testID).toBe('composer-dictation');
    expect(wrapper.children[1]).toBe(touchNode);
  });

  it('wires wide iPad no-autofocus, single left dictation, non-duplicated send, and shared liveDictating in chat-page.tsx and new-session-page.tsx', () => {
    const chatSource = readFileSync(path.join(root, 'chat-page.tsx'), 'utf8');
    expect(chatSource).toContain('modelKeyboardOperation = !wideLayout() && value === \'model\'');
    expect(chatSource).toContain('if (!wideLayout() && op?.current()');
    expect(chatSource).toContain('secondaryDictation={wideLayout() || hasComposerContent() || chat.busy()}');
    expect(chatSource).toContain('dictation={wideLayout() ? undefined : expandedComposerDictation}');
    expect(chatSource).not.toContain('sideBySideDictation');
    expect(chatSource).not.toContain('wideDictation');
    expect(chatSource).toContain('liveDictating: overlays.liveDictating');

    const newSessionSource = readFileSync(path.join(root, 'new-session-page.tsx'), 'utf8');
    expect(newSessionSource).toContain('secondaryDictation={wideLayout() || hasContent()}');
    expect(newSessionSource).toContain('dictation={wideLayout() ? undefined : voice.dictation}');
    expect(newSessionSource).not.toContain('sideBySideDictation');
    expect(newSessionSource).not.toContain('wideDictation');
  });

  it('keeps hold-to-talk touch, overlay, and placeholder active on wide iPad while live tap dictation suppresses the hold overlay', () => {
    harness.setWide(true);
    const recording = harness.signal(false);
    const tapRecording = harness.signal(false);
    const liveDictating = harness.signal(false);
    const scope = { hostID: 'h1', lease: 'l1' };
    const target = { kind: 'session' as const, id: 'ses_wide', title: 'Main', directory: '/repo' };
    const lane = { scope, generation: 1, current: () => true, request: async () => ({}) };
    const ctrl = createChatVoiceController({
      route: { kind: 'chat', target },
      target,
      chat: {
        active: harness.signal(true),
        syncActive: harness.signal(false),
        title: () => 'Main',
        historyGeneration: () => 0,
        messagesResolved: () => true,
        historyRepairPending: () => false,
        visibleMessages: () => [],
        stop: async () => {},
        canSend: () => true,
        sending: () => false,
        draft: () => '',
        draftRevision: () => 1,
        draftStatus: () => 'ready',
        attachments: () => [],
        setDraftText: vi.fn(),
        historyBusy: () => false,
        queueEdit: () => null,
        pendingSend: () => null,
        captureAttachment: () => ({ expectedHost: scope, target, caret: () => 0, adopt: () => true, retire: () => {} }),
      } as never,
      operations: { displayCurrent: () => true, current: () => true, operation: () => lane, capture: () => lane, onRetire: () => {} } as never,
      statusCurrent: () => true,
      readOnlyPrompt: () => false,
      recording,
      tapRecording,
      liveDictating,
      attaching: harness.signal(false),
      inputMode: () => 'normal',
      admissionState: () => 'complete',
      displayingSubmittedDraft: () => false,
      displayedDraft: () => '',
      composerComposing: () => false,
      sendDisabled: () => false,
      sendDraft: vi.fn(),
      cancelSendDispatch: vi.fn(),
      editCompactDraft: vi.fn(),
      canEditDraft: () => true,
      blurComposer: vi.fn(),
      focusEditor: vi.fn(),
      referenceSelection: () => undefined,
      composerHeight: () => 120,
      transcriptRef: () => null,
      coldOpeningRows: () => [],
      indexOfRow: () => undefined,
      setFollowing: () => {},
      hasSessionResource: () => false,
      showChatError: vi.fn(),
    });
    ctrl.voiceProvider.set('volcengine');

    expect(ctrl.voiceCanStart(true)).toBe(true);
    expect(ctrl.voiceTouchVisible()).toBe(true);
    expect(ctrl.voiceOverlayVisible()).toBe(false);

    // Hold-to-talk on wide iPad presents the fullscreen hold overlay.
    harness.getHoldConfig()!.active(true, true);
    expect(recording()).toBe(true);
    expect(tapRecording()).toBe(false);
    expect(liveDictating()).toBe(false);
    expect(ctrl.voiceOverlayVisible()).toBe(true);

    // Release resets state; tap dictation on wide iPad streams live without showing the hold overlay.
    harness.getHoldConfig()!.active(false, false);
    harness.getHoldConfig()!.active(true, false);
    expect(recording()).toBe(true);
    expect(tapRecording()).toBe(false);
    expect(liveDictating()).toBe(true);
    expect(ctrl.voiceOverlayVisible()).toBe(false);
    expect(ctrl.dictationRecording()).toBe(true);
  });

  it('keeps new-session and BTW hold-to-talk touch and overlay active on wide iPad while tap dictation stays inline', () => {
    harness.setWide(true);
    const { createNewSessionVoice } = loadNewSessionVoice();
    const recording = harness.signal(false);
    const voice = createNewSessionVoice({
      current: () => true,
      canStart: () => true,
      canHold: () => true,
      recording,
      setRecording: value => recording.set(value),
      draft: () => '',
      draftRevision: () => 1,
      attachments: () => [],
      setDraft: vi.fn(),
      send: vi.fn(),
      focus: vi.fn(),
      blur: vi.fn(),
      failed: vi.fn(),
    });

    const touchIf = voice.touch as unknown as Node;
    expect(touchIf.props.when).toBe(true);
    expect((touchIf.children[0] as Node).props.testID).toBe('new-session-voice-hold');

    // Hold-to-talk keeps live=false (so state.holding() drives the fullscreen overlay),
    // while tap dictation sets live=true (streaming inline without the hold overlay).
    harness.getHoldConfig()!.active(true, true);
    expect(voice.live()).toBe(false);
    expect(recording()).toBe(true);
    expect(voice.dictation.recording()).toBe(false);

    harness.getHoldConfig()!.active(false, false);
    harness.getHoldConfig()!.active(true, false);
    expect(voice.live()).toBe(true);
    expect(recording()).toBe(true);
    expect(voice.dictation.recording()).toBe(true);
  });

  it('disables child layer onPress and pointerEvents inside non-interactive mobile chrome slots', () => {
    const source = readFileSync(path.join(root, 'desktop-chrome-slot.tsx'), 'utf8');
    const exports: Record<string, (...args: never[]) => unknown> = {};
    const jsx = (type: unknown, props: Node['props'], ...children: unknown[]): Node => ({ type, props: props ?? {}, children });
    vm.runInNewContext(
      ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React, jsxFactory: 'jsx' },
      }).outputText,
      {
        exports,
        jsx,
        If: 'If',
        Each: 'Each',
        require(id: string) {
          if (id === 'nsh') {
            return {
              computed: <T>(read: () => T) => read,
              createMotion: () => ({ play: async () => {}, stop: () => {}, style: {} }),
              effect: () => {},
              Image: 'Image',
              lifecycle: () => 'active',
              platform: { os: 'ios', version: '26' },
              reduceMotion: () => false,
              signal: harness.signal,
              token: () => '#ffffff',
              untracked: <T>(read: () => T) => read(),
              View: 'View',
              windowSize: () => ({ width: 390, height: 844 }),
            };
          }
          if (id === './appearance') return { nativeAppearance: { current: () => ({ themeIDs: { dark: 'christmas', light: 'christmas' } }) } };
          if (id === './appearance-colors') return { colorScheme: () => 'dark' };
          if (id === './chrome-decorations-catalog') {
            return {
              activeChromeSlot: () => ({
                layers: [{ id: 'left-snow', anchor: 'top-left', width: 124, height: 24, onPress: { type: 'playMotion' } }],
              }),
            };
          }
          if (id === './desktop-theme') return { desktopPalette: () => ({ foreground: '#fff', mutedForeground: '#999', primary: '#0af', border: '#333', background: '#000' }) };
          throw new Error(`Unexpected dependency in desktop-chrome-slot: ${id}`);
        },
      },
    );

    const { DesktopChromeSlot } = exports as unknown as typeof import('./desktop-chrome-slot');
    const ifNode = DesktopChromeSlot({ slot: 'composer.frame', containerStyle: { pointerEvents: 'none' } }) as unknown as Node;
    const renderMounted = ifNode.children[0] as (resolved: () => unknown) => Node;
    const mountedProps = renderMounted(() => ({
      layers: [{ id: 'left-snow', anchor: 'top-left', width: 124, height: 24, onPress: { type: 'playMotion' } }],
    }));
    const mountedFn = mountedProps.type as (props: Record<string, unknown>) => Node;
    const mountedTree = mountedFn(mountedProps.props);
    expect(mountedTree.props.style).toMatchObject({ pointerEvents: 'none' });
    expect(mountedTree.props.onPress).toBeUndefined();

    const eachNode = mountedTree.children[0] as Node;
    const renderLayer = eachNode.children[0] as (layer: () => unknown) => Node;
    const layerEl = renderLayer(() => ({ id: 'left-snow', anchor: 'top-left', width: 124, height: 24, onPress: { type: 'playMotion' } }));
    const layerTree = (layerEl.type as (props: Record<string, unknown>) => Node)(layerEl.props);
    expect(layerTree.props.style).toMatchObject({ pointerEvents: 'none' });
    const innerView = layerTree.children[0] as Node;
    expect(innerView.props.onPress).toBeUndefined();
    expect(innerView.props.style).toMatchObject({ pointerEvents: 'none' });
  });
});
