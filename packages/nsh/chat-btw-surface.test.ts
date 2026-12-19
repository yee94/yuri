import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import * as btw from './chat-btw-model';
import { createBtwRoutePresentation } from './chat-btw-presentation';
import { formatTurnDuration } from '../ui/src/components/chat/message/turnDurationFormat';

type Props = Record<string, any>;
type Node = { type: string | ((props: Props) => unknown); props: Props; children: Array<() => unknown> };
const directory = path.dirname(fileURLToPath(import.meta.url));

/** Production lazy JSX callback seam for NativeBtwPage and route presentation.
 * No UIKit geometry, device, Host or model execution is represented here. */
function fixture(immediate = false, options: { sidePane?: boolean; wide?: boolean; dictationEnabled?: boolean } = {}) {
  let tracking: (() => void) | undefined;
  const pending = new Set<() => void>();
  const cleanups: Array<() => void> = [];
  const keyboardDismiss = vi.fn();
  const voiceCancel = vi.fn();
  const voiceStart = vi.fn();
  let lastVoiceDeps: Record<string, any> | undefined;
  function signal<T>(initial: T) {
    let value = initial;
    const listeners = new Set<() => void>();
    return Object.assign(() => { if (tracking) listeners.add(tracking); return value; }, {
      set(next: T) { if (next === value) return; value = next; listeners.forEach(work => pending.add(work)); },
    });
  }
  function effect(work: () => void) {
    const run = () => { const prior = tracking; tracking = run; try { work(); } finally { tracking = prior; } };
    run();
  }
  function untracked<T>(read: () => T) { const prior = tracking; tracking = undefined; try { return read(); } finally { tracking = prior; } }
  function tick() {
    for (let count = 0; pending.size; count++) {
      if (count > 100) throw new Error('BTW surface did not settle');
      const batch = [...pending]; pending.clear(); batch.forEach(work => work());
    }
  }
  const jsx = (type: Node['type'], props: Props | null, ...children: Node['children']): Node => ({ type, props: props ?? {}, children });
  const lazy: ts.TransformerFactory<ts.SourceFile> = context => file => {
    const visit: ts.Visitor = node => {
      const next = ts.visitEachChild(node, visit, context);
      if (!ts.isCallExpression(next) || !ts.isIdentifier(next.expression) || next.expression.text !== 'jsx') return next;
      const [type, props, ...children] = next.arguments;
      const getters = props && ts.isObjectLiteralExpression(props) ? ts.factory.updateObjectLiteralExpression(props, props.properties.map(property => ts.isPropertyAssignment(property)
        ? ts.factory.createGetAccessorDeclaration(undefined, property.name, [], undefined, ts.factory.createBlock([ts.factory.createReturnStatement(property.initializer)])) : property)) : props;
      return ts.factory.updateCallExpression(next, next.expression, next.typeArguments, [type, getters, ...children.map(child => ts.factory.createArrowFunction(undefined, undefined, [], undefined, ts.factory.createToken(ts.SyntaxKind.EqualsGreaterThanToken), child))]);
    };
    return ts.visitNode(file, visit) as ts.SourceFile;
  };
  const font = signal({ fontStatus: 'loading', unsupportedFonts: [] as string[] });
  const createAnimatedValue = (initial = 0) => {
    let value = initial;
    return {
      set(next: number) { value = next; },
      stop: () => Promise.resolve({ value }),
      timing: (to: number) => { value = to; return Promise.resolve({ finished: true }); },
    };
  };
  const modules: Record<string, unknown> = {
    nsh: { signal, effect, computed: (read: () => unknown) => read, untracked, cleanup: (fn: () => void) => { cleanups.push(fn); }, createAnimatedValue, lifecycle: () => 'active', reduceMotion: () => false, Image: 'Image', Scroll: 'Scroll', Text: 'Text', View: 'View',
      Keyboard: { dismiss: keyboardDismiss },
      platform: { os: 'ios', version: '26.0' }, token: () => '#888888', windowSize: () => ({ width: 390 }), keyboardFrame: () => ({ height: 0 }), safeArea: () => ({ bottom: 34 }) },
    'nsh/base': { Button: 'Button', Input: 'Input', TextView: 'TextView' },
    './appearance': { nativeChatTextStyle: () => { font(); return {}; }, nativeDensity: () => { font(); return { chat: { composerOuter: {}, composerSurface: {}, input: {}, actions: {} } }; },
      nativeAppearance: { current: font, error: () => '', saving: () => false }, refreshNativeAppearance: async () => {}, retryNativeAppearanceFonts: async () => {} },
    './i18n': { t: (key: string) => key }, './runtime': { bindRequest: () => { throw new Error('No Host access'); } },
    './chat-btw-model': btw,
    './chat-chrome': {
      createComposerOutsideTap: (active: () => boolean, blur: () => void) => ({
        onTouchStartCapture: () => {},
        onTouchMoveCapture: () => {},
        onTouchEndCapture: () => { if (active()) blur(); },
        onTouchCancelCapture: () => {},
      }),
    },
    './chat-hold-to-talk-view': { NativeInlineVoiceComposer: 'NativeInlineVoiceComposer' },
    './Icon': { Icon: 'Icon' }, './composer-send': { NativeComposerSend: 'NativeComposerSend' },
    './android-composer-glass': { AndroidComposerGlass: 'AndroidComposerGlass' },
    './composer-surface': { androidChatComposerSurface: () => ({}), nativeComposerSurface: { borderRadius: 24 }, NativeSessionGlass: 'NativeSessionGlass' },
    './error-notice': { NativeToast: 'NativeToast', NativeErrorNotice: 'NativeErrorNotice' },
    './kit': { createTimeout: () => ({ schedule: () => {}, clear: () => {} }) },
    './message-text': { NativeMessageText: 'NativeMessageText', NativeConversationMessageText: 'NativeConversationMessageText', nativeQuoteBorderColor: () => '#84848473' },
    './new-session-voice': {
      createNewSessionVoice: (deps: Record<string, any>) => {
        lastVoiceDeps = deps;
        return {
          cancel: voiceCancel,
          inlineVoice: { owner: {}, visible: () => false },
          dictation: {
            enabled: () => options.dictationEnabled ?? true,
            disabled: () => !deps.canStart(),
            recording: () => false,
            onPress: voiceStart,
          },
          readonly: () => false,
          touch: null,
          overlay: null,
        };
      },
    },
    './transcript-body-markdown': { nativeTranscriptMarkdownStyles: () => ({}) }, './assistants-send-flight': { nativeSessionUserBubbleClass: 'rounded-2xl', nativeSessionUserBubbleStyle: () => ({}) },
    './speech': { NativeSpeechAction: 'NativeSpeechAction' }, './chat-identity': { NativeModelLogo: 'NativeModelLogo' }, './transcript-tools-turn': { NativeTurnMetrics: 'NativeTurnMetrics' },
    './attachment-card': { NativeAttachmentCard: 'NativeAttachmentCard' },
    './navigation-inset': { androidNavigationHeaderTopInset: () => 0 },
    './navigation-page': { NavPage: 'NavPage' },
    './voice-activity-icon': { NativeVoiceActivityIcon: 'NativeVoiceActivityIcon' },
    './wide-layout': { paneSize: () => ({ width: 390, height: 844 }), inSidePane: () => options.sidePane === true, wideLayout: () => options.wide === true },
    '../ui/src/components/chat/message/turnDurationFormat': { formatTurnDuration },
  };
  function evaluate(filename: string): Props {
    const output = ts.transpileModule(readFileSync(path.join(directory, filename), 'utf8'), { fileName: filename,
      compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, jsxFactory: 'jsx' }, transformers: { after: [lazy] } }).outputText;
    const exports = {};
    vm.runInNewContext(output, { exports, jsx, Each: 'Each', If: 'If', require: (id: string) => {
      if (id === './appearance-colors') return modules.nsh; if (!(id in modules)) throw new Error('Unexpected BTW dependency: ' + id);
      return modules[id];
    } });
    return exports;
  }
  const surface = evaluate('chat-btw.tsx');
  modules['./error-notice'] = { NativeErrorNotice: 'NativeErrorNotice' };
  const feedback = evaluate('appearance-feedback.tsx');
  const revision = signal(0); let serial = 0;
  const generate = vi.fn(() => immediate ? Promise.resolve('Synthetic answer `code`\n\n```swift\nlet count = 2\n```') : new Promise<string>(() => {}));
  const active = signal(true);
  const makeOwner = (hostID = 'host', lease = 'lease') => btw.createBtwOwner({ runtime: { hostID, lease }, sessionID: 'session', directory: '/project' }, generate, active, () => revision.set(++serial));
  const owner = signal(makeOwner());
  type Mounted = { read: () => Node[] };
  function mount(value: unknown): Mounted {
    if (Array.isArray(value)) { const children = value.map(mount); return { read: () => children.flatMap(child => child.read()) }; }
    if (!value || typeof value !== 'object' || !('type' in value)) return { read: () => [] };
    const node = value as Node;
    if (typeof node.type === 'function') {
      const props = Object.create(node.props);
      Object.defineProperty(props, 'children', { get: () => node.children.map(child => child()) });
      const child = mount(untracked(() => (node.type as (props: Props) => unknown)(props)));
      return { read: () => [node, ...child.read()] };
    }
    if (node.type === 'Each') {
      const items = new Map<unknown, Mounted>();
      return { read: () => {
        const keys = node.props.of as unknown[];
        for (const key of items.keys()) if (!keys.includes(key)) items.delete(key);
        return keys.flatMap((key, position) => {
          if (!items.has(key)) items.set(key, mount((node.children[0]!() as (item: () => unknown, index: () => number) => unknown)(() => key, () => keys.indexOf(key))));
          void position;
          return items.get(key)!.read();
        });
      } };
    }
    const children = node.children.map(read => { let mounted: Mounted | undefined; return () => (mounted ??= mount(read())).read(); });
    return { read: () => node.type === 'If' && !node.props.when ? [] : [node, ...children.flatMap(read => read())] };
  }
  const mountPage = () => {
    cleanups.length = 0;
    const currentOwner = owner();
    return mount(surface.NativeBtwPage({
      owner: currentOwner,
      state: () => { revision(); return currentOwner.snapshot(); },
      get active() { return active(); },
    }));
  };
  let mounted: Mounted | null = null;
  const notice = mount(feedback.NativeAppearanceFeedback());
  const nodes = () => { tick(); const result = (mounted ??= mountPage()).read(); tick(); return result; };
  const navPage = () => nodes().find(node => node.type === 'NavPage')!;
  const intent = (question: string) => { const result = btw.acceptBtwIntent(owner(), { question }, false); tick(); return result; };
  const unmount = () => { cleanups.splice(0).forEach(fn => fn()); mounted = null; };
  return { owner, makeOwner, generate, intent, tick, nodes, navPage, font, notice, active, mountPage: () => { mounted = mountPage(); }, unmount, keyboardDismiss, voiceCancel, voiceStart, voiceDeps: () => lastVoiceDeps };
}

function routeHarness(immediate = false) {
  type Route = { kind: 'chat' } | { kind: 'btw'; id: number; owner: btw.BtwOwner };
  const chatRoute: Route = { kind: 'chat' };
  let stack: Route[] = [chatRoute];
  let active = true;
  let routeSerial = 0;
  const generate = vi.fn(() => immediate ? Promise.resolve('Synthetic answer') : new Promise<string>(() => {}));
  const makeOwner = (hostID = 'host', lease = 'lease') => btw.createBtwOwner(
    { runtime: { hostID, lease }, sessionID: 'session', directory: '/project' },
    generate,
    () => active,
  );
  let currentOwner = makeOwner();
  const presentation = createBtwRoutePresentation<Extract<Route, { kind: 'btw' }>>({
    findRoute: () => stack.find((route): route is Extract<Route, { kind: 'btw' }> => route.kind === 'btw'),
    isSourceOnTop: () => stack.at(-1) === chatRoute,
    createRoute: owner => ({ kind: 'btw', id: ++routeSerial, owner }),
    pushRoute: route => { stack = [...stack, route]; },
    replaceRoute: (previous, next) => { stack = stack.map(route => route === previous ? next : route); },
    removeRoute: route => { stack = stack.filter(item => item !== route); },
  });
  const sync = () => presentation.sync(currentOwner, currentOwner.snapshot(), active);
  const intent = (question: string) => { const result = btw.acceptBtwIntent(currentOwner, { question }, false); sync(); return result; };
  const popByUser = () => { stack = stack.slice(0, -1); sync(); };
  return {
    get stack() { return stack; },
    get owner() { return currentOwner; },
    set owner(next: btw.BtwOwner) { currentOwner = next; },
    setActive(next: boolean) { active = next; sync(); },
    btwRoute: () => stack.find((route): route is Extract<Route, { kind: 'btw' }> => route.kind === 'btw'),
    makeOwner, generate, presentation, sync, intent, popByUser,
  };
}

describe('NativeBtwPage NavPage surface and quote alignment', () => {
  it('renders as a NavPage without Sheet or inline close button, submits a quote, and clears on NavPage dismiss', async () => {
    const f = fixture(true);
    f.owner().addQuote('**source**');
    const find = (testID: string) => f.nodes().find(node => node.props.testID === testID)!;
    const page = f.navPage();
    expect(page.props.testID).toBe('chat-btw-page');
    expect(page.props.title).toBe('chat.btw.title');
    expect(page.props.headerBackTitle).toBe('');
    expect(page.props.hidesBottomBarWhenPushed).toBe(true);
    expect(page.props.overlayContent).toBe(true);
    expect(f.nodes().find(node => node.props.testID === 'chat-btw-close')).toBeUndefined();
    expect(find('composer-quote-chip-0').props.style).toMatchObject({ backgroundColor: '#888888' });
    expect(find('composer-quote-bar-0').props.class).toContain('border-l-2');
    expect(find('composer-quote-bar-0').props.style).toEqual({ borderLeftColor: '#84848473' });
    expect(f.generate).not.toHaveBeenCalled();
    find('chat-btw-input').props.onChange({ value: 'Explain this' });
    f.nodes().find(node => node.type === 'NativeComposerSend')!.props.onPress();
    await Promise.resolve();
    expect(f.generate).toHaveBeenCalledWith(expect.stringContaining('> **source**\n\nExplain this'));
    expect(find('chat-btw-input').props.value).toBe('');
    page.props.onDismiss();
    expect(f.owner().snapshot()).toMatchObject({ open: false, turns: [], quotes: [] });
  });

  it('keeps the NavPage root stable across answer completion and font feedback updates', async () => {
    const f = fixture(true);
    expect(f.intent('fixture code question')).toBe('accepted');
    const page = f.navPage();
    await Promise.resolve(); await Promise.resolve(); f.tick();
    expect(f.owner().snapshot().turns[0]?.status).toBe('complete');
    f.font.set({ fontStatus: 'unsupported', unsupportedFonts: ['fixture-font'] }); f.tick();
    expect(f.notice.read().some(node => node.type === 'NativeErrorNotice')).toBe(true);
    expect(f.navPage()).toBe(page);
    expect(f.nodes().some(node => node.type === 'NativeMessageText' && node.props.markdown.includes('Synthetic answer `code`'))).toBe(true);
    expect(f.generate).toHaveBeenCalledTimes(1);
    f.unmount();
    expect(f.owner().snapshot()).toMatchObject({ open: false, turns: [] });
  });

  it('stale unmount/dismiss callback cannot close a replacement owner or newer generation', () => {
    const f = fixture();
    f.intent('');
    const oldDismiss = f.navPage().props.onDismiss;
    const oldOwner = f.owner();
    expect(f.intent('new question')).toBe('accepted');
    oldDismiss();
    expect(oldOwner.snapshot()).toMatchObject({ open: true, turns: [{ question: 'new question', status: 'pending' }] });

    const next = f.makeOwner('other-host', 'other-lease');
    f.owner.set(next);
    expect(f.intent('replacement question')).toBe('accepted');
    oldDismiss();
    expect(next.snapshot()).toMatchObject({ open: true, turns: [{ question: 'replacement question', status: 'pending' }] });
  });

  it('renders the empty BTW branching artwork and short hint, and hides after a turn is submitted', () => {
    const f = fixture();
    const find = (testID: string) => f.nodes().find(node => node.props.testID === testID);
    const artwork = find('chat-btw-empty-artwork')!;
    expect(artwork.props.style).toEqual({ width: 180, height: 112 });
    expect(String(artwork.props.src)).toContain('data:image/svg+xml,');
    expect(f.nodes().some(node => node.type === 'Text' && node.children.some(read => read() === 'chat.btw.emptyHint'))).toBe(true);

    f.intent('first side question');
    expect(find('chat-btw-empty')).toBeUndefined();
    f.unmount();
  });
});

describe('createBtwRoutePresentation NavStack ownership', () => {
  it('pushes once on open, keeps the same route across edits/sends, and closes cleanly on user Back pop', () => {
    const h = routeHarness();
    expect(h.intent('')).toBe('accepted');
    const first = h.btwRoute();
    expect(h.stack).toHaveLength(2);
    expect(first?.owner).toBe(h.owner);

    h.owner.edit('typing');
    h.sync();
    expect(h.stack).toHaveLength(2);
    expect(h.btwRoute()).toBe(first);

    h.popByUser();
    expect(h.stack).toHaveLength(1);
    expect(h.owner.snapshot()).toMatchObject({ open: false, draft: '', turns: [] });

    expect(h.intent('after reopen')).toBe('accepted');
    expect(h.stack).toHaveLength(2);
    expect(h.btwRoute()).not.toBe(first);
    expect(h.owner.snapshot()).toMatchObject({ open: true, turns: [{ question: 'after reopen', status: 'pending' }] });
  });

  it('pops stale route on programmatic close or deactivation and handles owner replacement without duplicates', () => {
    const h = routeHarness();
    expect(h.intent('first question')).toBe('accepted');
    const first = h.btwRoute();
    expect(h.stack).toHaveLength(2);

    h.setActive(false);
    expect(h.stack).toHaveLength(1);

    h.setActive(true);
    const next = h.makeOwner('other-host', 'other-lease');
    h.owner = next;
    expect(h.intent('replacement question')).toBe('accepted');
    expect(h.stack).toHaveLength(2);
    expect(h.btwRoute()?.owner).toBe(next);
    expect(h.btwRoute()).not.toBe(first);

    next.close();
    h.sync();
    expect(h.stack).toHaveLength(1);
    expect(h.btwRoute()).toBeUndefined();
  });

  it('serial close/reopen keeps latest admitted question and blocks concurrent pending questions', () => {
    const h = routeHarness();
    expect(h.intent('old question')).toBe('accepted');
    h.owner.close(); h.sync();
    expect(h.stack).toHaveLength(1);
    expect(h.intent('first reopen')).toBe('accepted');
    expect(h.intent('blocked while pending')).toBe('blocked');
    h.owner.close(); h.sync();
    expect(h.intent('second reopen')).toBe('accepted');
    expect(h.stack).toHaveLength(2);
    expect(h.owner.snapshot()).toMatchObject({ open: true, turns: [{ question: 'second reopen', status: 'pending' }] });
    expect(h.generate).toHaveBeenCalledTimes(3);
  });

  it('disables autoFocus in the wide side pane, wires voice dictation, and blurs on content tap', () => {
    const side = fixture(false, { sidePane: true, wide: true, dictationEnabled: true });
    side.owner().open(); side.tick();
    const sideNodes = side.nodes();
    const sideInput = sideNodes.find(n => n.props.testID === 'chat-btw-input')!;
    expect(sideInput.props.autoFocus).toBe(false);

    const sideSend = sideNodes.find(n => n.type === 'NativeComposerSend')!;
    expect(sideSend.props.hasContent).toBe(false);
    // Wide layouts follow the desktop composer: the mic stays beside the actions and the send slot never swaps to dictation.
    expect(sideSend.props.dictation).toBeUndefined();
    expect(sideNodes.find(n => n.props.testID === 'chat-btw-dictation')).toBeDefined();

    // Editing draft keeps both send and the secondary dictation button.
    side.owner().edit('follow up question'); side.tick();
    const withTextNodes = side.nodes();
    expect(withTextNodes.find(n => n.type === 'NativeComposerSend')!.props.hasContent).toBe(true);
    expect(withTextNodes.find(n => n.props.testID === 'chat-btw-dictation')).toBeDefined();

    // Tapping history while focused blurs the BTW input and dismisses the keyboard.
    const blur = vi.fn();
    sideInput.props.ref({ blur, focus: vi.fn() });
    sideInput.props.onFocus();
    const historyWrapper = sideNodes.find(n => typeof n.props.onTouchEndCapture === 'function')!;
    historyWrapper.props.onTouchEndCapture({});
    expect(blur).toHaveBeenCalledTimes(1);
    expect(side.keyboardDismiss).toHaveBeenCalledTimes(1);

    // Phone full-screen BTW keeps autoFocus enabled.
    const phone = fixture(false, { sidePane: false, wide: false });
    phone.owner().open(); phone.tick();
    expect(phone.nodes().find(n => n.props.testID === 'chat-btw-input')!.props.autoFocus).toBe(true);
  });
});
