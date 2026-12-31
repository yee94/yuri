import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { nativeMarkdownLink } from './attachment-presentation';
import { createChatSessionLinkOpener } from './deep-links';
import type { ChatTarget, Session } from './model';
import { nativeBodyRows } from './transcript-body-model';
import * as transcriptBodyModel from './transcript-body-model';

type TreeNode = { type: unknown; props: Record<string, unknown>; children: unknown[] };

function h(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): TreeNode {
  return { type, props: props ?? {}, children };
}
const Fragment = Symbol('Fragment');

function walk(node: unknown, visit: (entry: TreeNode) => void): void {
  if (node === null || node === undefined || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit);
    return;
  }
  const tree = node as TreeNode;
  if (typeof tree.type === 'function') {
    walk((tree.type as (p: Record<string, unknown>) => unknown)({ ...tree.props, children: tree.children }), visit);
    return;
  }
  visit(tree);
  for (const child of tree.children) {
    if (typeof child === 'function') {
      // Skip lazy If/Each callbacks until handled explicitly below.
      continue;
    }
    walk(child, visit);
  }
}

function loadTranscriptBody() {
  const sourcePath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'transcript-body.tsx');
  const source = readFileSync(sourcePath, 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.React,
      jsxFactory: 'h',
      jsxFragmentFactory: 'Fragment',
    },
  }).outputText;

  const signal = <T,>(initial: T) => {
    let value = initial;
    const read = () => value;
    read.set = (next: T) => { value = next; };
    return read;
  };
  const If = (props: { when: unknown; else?: unknown; children?: unknown[] }) => {
    if (props.when) {
      const children = props.children ?? [];
      return h(Fragment, null, ...children.map(child => (typeof child === 'function' ? (child as (v: () => unknown) => unknown)(() => props.when) : child)));
    }
    return props.else ?? null;
  };
  const Each = (props: { of: unknown[]; children?: unknown[] }) => {
    const items = Array.isArray(props.of) ? props.of : [];
    const render = props.children?.[0];
    if (typeof render !== 'function') return null;
    return h(Fragment, null, ...items.map(item => (render as (v: () => unknown) => unknown)(() => item)));
  };

  const modules: Record<string, unknown> = {
    radashi: { unique: <T,>(items: T[]) => [...new Set(items)] },
    nsh: {
      cleanup: () => {},
      computed: <T,>(fn: () => T) => fn,
      createMotion: () => ({ style: {}, stop: () => {} }),
      effect: () => {},
      lifecycle: () => 'active',
      platform: { os: 'macos', desktop: true },
      reduceMotion: () => true,
      Scroll: 'Scroll',
      signal,
      Text: 'Text',
      untracked: <T,>(fn: () => T) => fn(),
      View: 'View',
    },
    'nsh/base': { Button: 'Button' },
    './appearance-colors': { colorScheme: () => 'dark', token: () => '#888888' },
    './kit': {
      createKeySet: () => ({ has: () => false, add: () => {}, delete: () => {}, clear: () => {} }),
      createTimeout: () => ({ schedule: () => {}, clear: () => {}, active: () => false }),
    },
    './chat-haptics': { chatPressFeedback: () => {} },
    './appearance': {
      nativeAppearance: { current: () => ({ chatRenderMode: 'live' }), showReasoningTraces: () => false },
      nativeAgentPaletteTokens: () => ({}),
      nativeChatTextStyle: () => ({}),
      nativeToolPaletteTokens: () => ({}),
      nativeToolRailStyle: () => ({}),
    },
    './i18n': { t: (key: string) => key },
    './model': {
      record: (v: unknown) => (v && typeof v === 'object' ? v as Record<string, unknown> : {}),
      text: (v: unknown) => (typeof v === 'string' ? v : ''),
    },
    './Icon': { Icon: 'Icon' },
    './transcript-tools': {
      NativeDiffCounts: 'NativeDiffCounts',
      NativeToolChevron: 'NativeToolChevron',
      NativeToolOrb: 'NativeToolOrb',
      NativeToolRow: 'NativeToolRow',
      nativeToolLabelStyle: () => ({}),
    },
    './transcript-tools-model': { nativeToolDetails: () => ({}) },
    './native-auto-read': { NativeAutoReadBody: 'NativeAutoReadBody' },
    './transcript-body-model': transcriptBodyModel,
    '../ui/src/components/chat/message/parts/processToolGrouping': { PROCESS_TOOL_COUNT_ORDER: [] },
    '../ui/src/components/chat/message/parts/formatActivityDuration': { formatActivityDuration: () => '' },
    './transcript-body-markdown': { nativeTranscriptMarkdownStyles: () => ({}) },
    '../ui/src/components/chat/message/assistantErrorPresentation': {
      isRestartNotice: () => false,
      resolveAssistantErrorPresentation: () => null,
    },
    '../ui/src/sync/session-compaction': { isSessionCompactionCard: () => false },
    '../ui/src/components/chat/message/parts/reasoningPresentation': {
      getReasoningSummary: () => '',
      initialReasoningExpansion: () => false,
      reconcileReasoningExpansion: (s: unknown) => s,
    },
    './chat-preferences-core': { nativeReasoningPresentation: () => ({ collapsible: false, content: '' }) },
    './chat-identity': { NativeAgentAvatarStack: 'NativeAgentAvatarStack' },
    './text-motion': { NativeFlipUpText: 'NativeFlipUpText', NativeShimmerText: 'NativeShimmerText' },
    './assistants-bubble': { AssistantTextBubble: 'AssistantTextBubble', assistantContactTextStyle: () => ({}) },
    './message-text': {
      NativeConversationMessageText: 'NativeConversationMessageText',
      NativeMessageText: 'NativeMessageText',
      NativeMessageReference: 'NativeMessageReference',
    },
    './message-references': {
      nativeAssistantSessionReferenceContext: () => undefined,
      nativeMessageReferenceContext: () => undefined,
    },
    './composer-clipboard': { rememberSentMessageSnapshot: () => {} },
    './composer-restoration': { composerSourceFromMessage: () => null, restoreNativeComposer: () => {} },
    './attachment-card': { messageThumbnailStyle: () => ({}), NativeAttachmentCard: 'NativeAttachmentCard' },
    './image-loading-placeholder': { NativeImageLoadingPlaceholder: 'NativeImageLoadingPlaceholder' },
    './native-media-gallery-core': {
      extractMarkdownMediaFromText: () => [],
      sessionAttachmentMediaKey: () => '',
      sessionGalleryOrder: () => [],
      sessionMarkdownMediaKey: () => '',
    },
    './attachment-presentation': { nativeAttachmentImage: () => false },
    '../ui/src/components/chat/attachmentCitations': { isCodeSelectionFilePart: () => false },
    './virtual-rows': {
      NativeVirtualRows: (props: { each: unknown[]; children?: unknown[] }) => {
        const items = Array.isArray(props.each) ? props.each : [];
        const render = props.children?.[0];
        if (typeof render !== 'function') return null;
        return h(Fragment, null, ...items.map(item => (render as (v: () => unknown) => unknown)(() => item)));
      },
    },
    './assistants-send-flight': {
      nativeSessionUserBubbleClass: '',
      nativeSessionUserBubbleStyle: () => ({}),
    },
    './send-flight-plan': { createSendFlightLayoutGate: () => () => true },
    './desktop-motion': { desktopConfigureDisclosureLayout: () => {} },
    './glass-surface': { androidMotionInFlight: () => false },
    './transcript-shell-card': { NativeUserShellCard: 'NativeUserShellCard' },
    './transcript-shell-model': { readNativeShellAction: () => null },
    './wide-layout': { paneSize: () => ({ width: 800, height: 600 }) },
  };

  const exportsObj: Record<string, unknown> = {};
  const fn = runInNewContext(
    `(function(require, exports, module, h, Fragment, If, Each) { ${compiled} })`,
    { console, Set, Map, URL, URLSearchParams },
  ) as (
    req: (id: string) => unknown,
    exp: Record<string, unknown>,
    mod: { exports: Record<string, unknown> },
    hFn: typeof h,
    frag: typeof Fragment,
    ifComp: typeof If,
    eachComp: typeof Each,
  ) => void;
  const mod = { exports: exportsObj };
  fn(
    (id: string) => {
      if (!(id in modules)) throw new Error(`Missing test mock for ${id}`);
      return modules[id];
    },
    exportsObj,
    mod,
    h,
    Fragment,
    If,
    Each,
  );
  return mod.exports.NativeTranscriptBody as (props: Record<string, unknown>) => TreeNode;
}

describe('transcript-body markdown yuri://session link click flow', () => {
  const NativeTranscriptBody = loadTranscriptBody();

  it('opens a cross-project session from an assistant markdown link and surfaces toast errors without leaving current session', async () => {
    let activeSession: ChatTarget = {
      kind: 'session',
      id: 'ses_current',
      title: 'Current Session',
      directory: '/Users/dev/project-a',
    };
    const opened: ChatTarget[] = [];
    const toasts: Array<{ key: string; params?: Record<string, string> }> = [];
    const sessions: Session[] = [
      { id: 'ses_cached_cn', title: '中文会话', directory: '/Users/dev/项目 B/sub dir', updated: 10 },
    ];
    const request = vi.fn(async (reqPath: string) => {
      if (reqPath === '/api/session/ses_remote_lookup?directory=%2FUsers%2Fdev%2Fother%20project') {
        return { data: { id: 'ses_remote_lookup', title: 'Follow-up Task', directory: '/Users/dev/other project' } };
      }
      if (reqPath === '/api/session/ses_moved?directory=%2FUsers%2Fdev%2Fold-dir') {
        throw Object.assign(new Error('not found'), { status: 404 });
      }
      if (reqPath === '/api/session/ses_moved') {
        return { data: { id: 'ses_moved', title: 'Moved Task', directory: '/Users/dev/new-dir' } };
      }
      throw Object.assign(new Error('not found'), { status: 404 });
    });

    const opener = createChatSessionLinkOpener({
      currentTarget: () => activeSession,
      pageCurrent: () => true,
      lane: () => ({ current: () => true, request }),
      sessions: () => sessions,
      openSession: target => {
        activeSession = target;
        opened.push(target);
      },
      notifyError: (key, params) => toasts.push({ key, params }),
    });

    const pending: Promise<unknown>[] = [];
    const onOpenLink = (href: string) => {
      const link = nativeMarkdownLink(href, activeSession, 'host-local', 'http://127.0.0.1:3000');
      if (link?.kind === 'session') {
        pending.push(opener(link));
      }
    };

    const markdownText =
      '请跟进 [中文跨项目会话](yuri://session/ses_cached_cn?directory=%2FUsers%2Fdev%2F%E9%A1%B9%E7%9B%AE%20B%2Fsub%20dir/)';
    const row = nativeBodyRows([
      {
        id: 'msg_assistant_1',
        role: 'assistant',
        text: markdownText,
        reasoning: '',
        tools: [],
        cards: [],
        files: [],
        error: '',
        content: [{ id: 'part_1', type: 'text', text: markdownText }],
      },
    ])[0]!;

    const tree = NativeTranscriptBody({
      row,
      target: activeSession,
      current: () => true,
      renderCard: () => null,
      onOpenLink,
    });

    const messageNodes: TreeNode[] = [];
    walk(tree, node => {
      if (node.type === 'NativeMessageText' && typeof node.props.onLinkPress === 'function') {
        messageNodes.push(node);
      }
    });
    expect(messageNodes.length).toBeGreaterThan(0);
    expect(messageNodes[0]!.props.links).toBe('report');
    const pressLink = messageNodes[0]!.props.onLinkPress as (event: { url: string }) => void;

    // 1. Clicking an encoded Chinese + space cross-project session link opens it.
    pressLink({ url: 'yuri://session/ses_cached_cn?directory=%2FUsers%2Fdev%2F%E9%A1%B9%E7%9B%AE%20B%2Fsub%20dir/' });
    await Promise.all(pending.splice(0));
    expect(activeSession).toEqual({
      kind: 'session',
      id: 'ses_cached_cn',
      title: '中文会话',
      directory: '/Users/dev/项目 B/sub dir',
    });
    expect(toasts).toEqual([]);

    // 2. Clicking an unindexed session resolves via Host API and opens it.
    pressLink({ url: 'yuri://session/ses_remote_lookup?dir=%2FUsers%2Fdev%2Fother%20project' });
    await Promise.all(pending.splice(0));
    expect(activeSession).toEqual({
      kind: 'session',
      id: 'ses_remote_lookup',
      title: 'Follow-up Task',
      directory: '/Users/dev/other project',
    });
    expect(toasts).toEqual([]);

    // 3. Directory mismatch keeps current session and emits directory-mismatch toast.
    const beforeMismatch = activeSession;
    pressLink({ url: 'yuri://session/ses_moved?directory=%2FUsers%2Fdev%2Fold-dir' });
    await Promise.all(pending.splice(0));
    expect(activeSession).toBe(beforeMismatch);
    expect(toasts).toEqual([
      { key: 'sessions.toast.linkDirectoryMismatch', params: { sessionId: 'ses_moved' } },
    ]);

    // 4. Missing session keeps current session and emits not-found toast.
    toasts.length = 0;
    pressLink({ url: 'yuri://session/ses_deleted?directory=%2FUsers%2Fdev%2Fproject-a' });
    await Promise.all(pending.splice(0));
    expect(activeSession).toBe(beforeMismatch);
    expect(toasts).toEqual([
      { key: 'sessions.toast.linkNotFound', params: { sessionId: 'ses_deleted' } },
    ]);

    // 5. Side-effect deep links are rejected silently with zero requests and zero session change.
    toasts.length = 0;
    const callCountBefore = request.mock.calls.length;
    pressLink({ url: 'yuri://open-project?directory=/Users/dev/evil' });
    pressLink({ url: 'yuri://new-session?directory=/Users/dev/evil&prompt=rm' });
    pressLink({ url: 'yuri://connect?v=2&p=abc' });
    pressLink({ url: 'yuri://settings/providers' });
    await Promise.all(pending.splice(0));
    expect(request.mock.calls.length).toBe(callCountBefore);
    expect(activeSession).toBe(beforeMismatch);
    expect(toasts).toEqual([]);
    expect(opened).toHaveLength(2);
  });

  it('scopes remote transcript markdown yuri://session clicks to the current remote Host only', async () => {
    const remote = { hubId: 'hub-1', hostId: 'host-build', instanceId: 'inst-build', scopeGeneration: 'gen-1' };
    let activeSession: ChatTarget = {
      kind: 'session',
      id: 'ses_remote_1',
      title: 'Remote Session 1',
      directory: '/srv/work/project-a',
      remote,
      remoteProject: {
        remote,
        project: { id: 'proj-a', name: 'Project A', path: '/srv/work/project-a' },
        directory: '/srv/work/project-a',
        hostLabel: 'Build Host',
      },
    };
    const toasts: Array<{ key: string; params?: Record<string, string> }> = [];
    const localSessions: Session[] = [
      { id: 'ses_remote_2', title: 'Local Wrong Machine', directory: '/local/wrong', updated: 1 },
    ];
    const remoteRequest = vi.fn(async (reqPath: string) => {
      if (reqPath === '/api/session/ses_remote_2?directory=%2Fsrv%2Fwork%2F%E9%A1%B9%E7%9B%AE%20B') {
        return { data: { id: 'ses_remote_2', title: 'Remote Project B', directory: '/srv/work/项目 B' } };
      }
      throw Object.assign(new Error('not found'), { status: 404 });
    });

    const opener = createChatSessionLinkOpener({
      currentTarget: () => activeSession,
      pageCurrent: () => true,
      lane: () => ({ current: () => true, request: remoteRequest }),
      sessions: () => localSessions,
      openSession: target => { activeSession = target; },
      notifyError: (key, params) => toasts.push({ key, params }),
    });

    const pending: Promise<unknown>[] = [];
    const onOpenLink = (href: string) => {
      const link = nativeMarkdownLink(href, activeSession, 'hub-host', 'http://127.0.0.1:3000');
      if (link?.kind === 'session') pending.push(opener(link));
    };

    const markdownText = '继续查看 [远端跨项目](yuri://session/ses_remote_2?directory=%2Fsrv%2Fwork%2F%E9%A1%B9%E7%9B%AE%20B)';
    const row = nativeBodyRows([
      {
        id: 'msg_remote_assistant_1',
        role: 'assistant',
        text: markdownText,
        reasoning: '',
        tools: [],
        cards: [],
        files: [],
        error: '',
        content: [{ id: 'part_r1', type: 'text', text: markdownText }],
      },
    ])[0]!;

    const tree = NativeTranscriptBody({
      row,
      target: activeSession,
      current: () => true,
      renderCard: () => null,
      onOpenLink,
    });

    const messageNodes: TreeNode[] = [];
    walk(tree, node => {
      if (node.type === 'NativeMessageText' && typeof node.props.onLinkPress === 'function') {
        messageNodes.push(node);
      }
    });
    expect(messageNodes.length).toBeGreaterThan(0);
    const pressLink = messageNodes[0]!.props.onLinkPress as (event: { url: string }) => void;

    pressLink({ url: 'yuri://session/ses_remote_2?directory=%2Fsrv%2Fwork%2F%E9%A1%B9%E7%9B%AE%20B' });
    await Promise.all(pending.splice(0));

    expect(remoteRequest).toHaveBeenCalledExactlyOnceWith(
      '/api/session/ses_remote_2?directory=%2Fsrv%2Fwork%2F%E9%A1%B9%E7%9B%AE%20B',
    );
    expect(activeSession).toEqual({
      kind: 'session',
      id: 'ses_remote_2',
      title: 'Remote Project B',
      directory: '/srv/work/项目 B',
      remote,
    });
    expect(toasts).toEqual([]);
  });
});
