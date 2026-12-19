import { unique } from 'radashi';
import { cleanup, computed, createMotion, effect, lifecycle, platform, reduceMotion, Scroll, signal, Text, untracked, View, type JSX, type Signal, type ViewRef, type ViewStyle } from 'nsh';
import { colorScheme, token } from './appearance-colors';
import { Button, type TextViewImage, type TextViewRef, type TextViewSelectionEvent, type TextViewStyles } from 'nsh/base';
import { createKeySet, createTimeout } from './kit';
import { chatPressFeedback } from './chat-haptics';
import { nativeAppearance, nativeAgentPaletteTokens, nativeChatTextStyle, nativeToolPaletteTokens, nativeToolRailStyle } from './appearance';
import { t } from './i18n';
import { record, text, type ChatTarget, type Row } from './model';
import { Icon } from './Icon';
import { NativeDiffCounts, NativeToolChevron, NativeToolOrb, NativeToolRow, nativeToolLabelStyle, type NativeToolRowProps } from './transcript-tools';
import { nativeToolDetails, type NativeToolFile } from './transcript-tools-model';
import { NativeAutoReadBody, type NativeAutoRead } from './native-auto-read';
import { contactParts, nativeBodyPlan, nativeMessageEntry, nativeMessageRole, type NativeBodyNode, type NativeBodyPart, type NativeBodyRow } from './transcript-body-model';
import { PROCESS_TOOL_COUNT_ORDER } from '../ui/src/components/chat/message/parts/processToolGrouping';
import { formatActivityDuration } from '../ui/src/components/chat/message/parts/formatActivityDuration';
import { nativeRemoteTranscriptMarkdownOptions, nativeTranscriptMarkdownStyles } from './transcript-body-markdown';
import { isRestartNotice, resolveAssistantErrorPresentation } from '../ui/src/components/chat/message/assistantErrorPresentation';
import { isSessionCompactionCard, type SessionCompactionPart } from '../ui/src/sync/session-compaction';
import { getReasoningSummary, initialReasoningExpansion, reconcileReasoningExpansion, type ReasoningExpansionState } from '../ui/src/components/chat/message/parts/reasoningPresentation';
import { nativeReasoningPresentation } from './chat-preferences-core';
import { NativeAgentAvatarStack } from './chat-identity';
import { NativeFlipUpText, NativeShimmerText } from './text-motion';
import type { ActivityMaterialization } from './transcript-materialization';
import { AssistantTextBubble, assistantContactTextStyle } from './assistants-bubble';
import { NativeConversationMessageText, NativeMessageText, NativeMessageReference } from './message-text';
import { nativeAssistantSessionReferenceContext, nativeMessageReferenceContext, type NativeMessageReferenceSession } from './message-references';
import { rememberSentMessageSnapshot } from './composer-clipboard';
import { composerSourceFromMessage, restoreNativeComposer } from './composer-restoration';
import { messageThumbnailStyle, NativeAttachmentCard } from './attachment-card';
import { NativeImageLoadingPlaceholder } from './image-loading-placeholder';
import type { NativeMessageImageGallery } from './native-image-preview';
import { extractMarkdownMediaFromText, sessionAttachmentMediaKey, sessionGalleryOrder, sessionMarkdownMediaKey } from './native-media-gallery-core';
import { nativeAttachmentImage } from './attachment-presentation';
import { isCodeSelectionFilePart } from '../ui/src/components/chat/attachmentCitations';
import { NativeVirtualRows } from './virtual-rows';
import { nativeSessionUserBubbleClass, nativeSessionUserBubbleStyle, type createNativeSendFlight } from './assistants-send-flight';
import { createSendFlightLayoutGate } from './send-flight-plan';
import { desktopConfigureDisclosureLayout } from './desktop-motion';
import { androidMotionInFlight } from './glass-surface';
import { NativeUserShellCard } from './transcript-shell-card';
import { readNativeShellAction } from './transcript-shell-model';
import type { TranscriptPartSearchHighlight, TranscriptRowSearchHighlight } from './transcript-search';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { paneSize } from './wide-layout';

type GroupNode = Extract<NativeBodyNode, { kind: 'process' | 'skill' | 'agents' }>;
type UserClamp = (key: string, value: boolean) => void;
type BodyProps = Omit<NativeToolRowProps, 'tool' | 'onOpenDiff' | 'materializeReadImage' | 'materializeTool' | 'disclosure' | 'agentGroup'> & {
  speech?: import('./speech').NativeSpeech; speechFollow?: ReturnType<typeof import('./speech').createNativeSpeechFollow>; onOpenDiff?: (path: string | undefined, target: ChatTarget, messageID: string, files: NativeToolFile[]) => void;
  autoRead?: NativeAutoRead; autoReadScope?: string; streaming?: boolean; streamFadeInitial?: boolean; row: NativeBodyRow; live?: boolean; hasTurnHeader?: boolean; trailingReplyChrome?: boolean; collapsibleUserMessages?: boolean | null;
  activityChoice?: boolean; activityMaterialization?: ActivityMaterialization; onToggleActivity?: (turnID: string, expanded: boolean) => void; onActivityCollapsingChange?: (collapsing: boolean) => void; compactionDisclosure?: ReturnType<typeof createNativeCompactionDisclosure>;
  renderCard: (card: Row) => JSX.Element; contactBot?: Row; sendFlight?: Pick<ReturnType<typeof createNativeSendFlight>, 'hidesBubble' | 'destination' | 'textTranslation'> & Partial<Pick<ReturnType<typeof createNativeSendFlight>, 'textOpacity'>>; onOpenAttachment?: (file: Row) => void;
  stagedAttachmentPreview?: boolean; /** Delivery mark beside the row's own user bubble. */ userSendState?: 'sending' | 'failed'; onRetrySend?: () => void; onOpenSkill?: (name: string) => void; onOpenSession?: (sessionId: string, directory?: string) => void; onOpenLink?: (href: string) => void;
  onQuoteSelection?: (source: TextViewRef, text: string, event?: TextViewSelectionEvent) => void; imageGallery?: (messageID: string) => NativeMessageImageGallery; sessionGallery?: NativeMessageImageGallery; rowOrder?: number; retained?: NativeRetainedState; containerWidth?: () => number | undefined;
  sessions?: () => readonly NativeMessageReferenceSession[];
  searchHighlight?: TranscriptRowSearchHighlight;
};

const summaryStyle = () => {
  const body = nativeChatTextStyle('markdown');
  return { ...body, lineHeight: Math.max(platform?.desktop === true ? 24 : 20, Math.ceil(body.fontSize)) };
};
const rowToggleBtn = 'min-h-6 py-0.5 flex-row items-center gap-1.5 rounded-lg active:bg-foreground/6', metaStyle = (extra?: Record<string, unknown>) => ({ ...nativeChatTextStyle('meta'), color: token('muted-foreground'), ...extra }), labelStyle = (extra?: Record<string, unknown>) => ({ ...nativeToolLabelStyle(), ...extra });
export const createNativeCompactionDisclosure = () => { const s = createKeySet<string>(); return { expanded: (id: string) => s.has(id), toggle: (id: string) => { s.toggle(id); } }; };
/** Row state by key, outliving the virtualized rows that show it. A chat owns one, so it also survives whole turns leaving the List. */
export type NativeRetainedState = <T>(key: string, create: () => Signal<T>) => Signal<T>;
export function createNativeRetainedState(limit = 512): NativeRetainedState {
  const states = new Map<string, Signal<unknown>>();
  return <T,>(key: string, create: () => Signal<T>) => {
    const existing = states.get(key) as Signal<T> | undefined;
    if (existing) { states.delete(key); states.set(key, existing as Signal<unknown>); return existing; }
    const fresh = create(), retain = () => { states.delete(key); states.set(key, wrapped as Signal<unknown>); if (states.size > limit) states.delete(states.keys().next().value!); };
    const wrapped = Object.assign(() => fresh(), { set(v: T) { retain(); fresh.set(v); }, update(fn: (v: T) => T) { retain(); fresh.update(fn); } }) as Signal<T>;
    return wrapped;
  };
}
function bubbleMaxWidth(body: BodyProps): number {
  const measured = body.containerWidth?.();
  const width = typeof measured === 'number' && measured > 0 ? measured : paneSize().width;
  return Math.max(0, width - 24) * .85;
}
function markdownImageMaxWidth(body: BodyProps, options?: { bubble?: boolean; contact?: boolean; outgoing?: boolean; inset?: number }): number {
  const measured = body.containerWidth?.();
  const column = typeof measured === 'number' && measured > 0 ? measured : Math.max(120, paneSize().width - 32);
  if (options?.bubble) return Math.max(120, Math.floor(bubbleMaxWidth(body) - 24));
  if (options?.contact) {
    const desktop = platform?.desktop === true;
    const outer = desktop ? Math.min(Math.max(120, column - (options.outgoing ? 16 : 62)), options.outgoing ? 480 : 544) : column * (options.outgoing ? .82 : .84);
    return Math.max(120, Math.floor(outer - (desktop ? 24 : 20)));
  }
  return Math.max(120, Math.floor(column - (options?.inset ?? 0)));
}
function activityAgentsMaxWidth(body: BodyProps): number {
  const measured = body.containerWidth?.();
  return typeof measured === 'number' && measured > 0
    ? Math.max(0, measured - 24) * .4
    : paneSize().width * .4;
}
function DisclosureReveal(props: { class?: string; style?: ViewStyle; children?: JSX.Element }) {
  const motion = createMotion(
    reduceMotion()
      ? undefined
      : {
          enter: {
            keyframes: [
              { opacity: 0, translateY: -4 },
              { opacity: 1, translateY: 0 },
            ],
          },
          duration: 180,
          easing: 'easeOut',
        },
  );
  cleanup(() => motion.stop());
  return (
    <View class={props.class} style={{ ...props.style, ...motion.style }}>
      {props.children}
    </View>
  );
}
const CODE_BLOCK_ACTIONS = [{ id: 'copy' }];
const MD_OPTIONS_STREAMING = { preserveLineBreaks: true, streaming: true };
const MD_OPTIONS_STATIC = { preserveLineBreaks: true, streaming: false };
const MD_OPTIONS_REMOTE_LINKS_STREAMING = { ...MD_OPTIONS_STREAMING, ...nativeRemoteTranscriptMarkdownOptions, links: true };
const MD_OPTIONS_REMOTE_LINKS_STATIC = { ...MD_OPTIONS_STATIC, ...nativeRemoteTranscriptMarkdownOptions, links: true };
const MD_OPTIONS_REMOTE_NOLINKS_STREAMING = { ...MD_OPTIONS_STREAMING, ...nativeRemoteTranscriptMarkdownOptions };
const MD_OPTIONS_REMOTE_NOLINKS_STATIC = { ...MD_OPTIONS_STATIC, ...nativeRemoteTranscriptMarkdownOptions };

function isSimpleContactPlainText(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 140) return false;
  if (/[\n\r`*_#\[\]!|<>~]/.test(trimmed)) return false;
  if (/https?:\/\//i.test(trimmed)) return false;
  return true;
}

let styleCacheAppearance: unknown;
let styleCacheScheme: string | undefined;
const markdownStylesCache = new Map<string, TextViewStyles>();
const markdownTextStyleCache = new Map<string, ReturnType<typeof nativeChatTextStyle>>();

function syncMarkdownStyleCache() {
  const appearance = nativeAppearance.current();
  const scheme = colorScheme();
  if (appearance !== styleCacheAppearance || scheme !== styleCacheScheme) {
    styleCacheAppearance = appearance;
    styleCacheScheme = scheme;
    markdownStylesCache.clear();
    markdownTextStyleCache.clear();
  }
}

function stableTranscriptMarkdownStyles(role: 'user' | 'assistant', compact = false, color?: string): TextViewStyles {
  syncMarkdownStyleCache();
  const key = `${role}:${compact ? 1 : 0}:${color ?? ''}`;
  let cached = markdownStylesCache.get(key);
  if (!cached) {
    cached = nativeTranscriptMarkdownStyles(role, compact, color);
    markdownStylesCache.set(key, cached);
  }
  return cached;
}

// NSH host `SetStyle` merges against mount-time `inst.root.attrs.inline`, so TextView host `style`
// must carry the live text color whenever `styles.root` also sets one (zero extra per-row signals).
function stableMarkdownTextStyle(role: 'markdown' | 'assistant' | 'assistant-markdown' | 'user', color?: string) {
  syncMarkdownStyleCache();
  const key = color === undefined ? role : `${role}:${color}`;
  let cached = markdownTextStyleCache.get(key);
  if (!cached) {
    const base = nativeChatTextStyle(role === 'assistant-markdown' ? 'markdown' : role);
    const resolvedColor = color ?? (role === 'assistant-markdown' ? nativeChatTextStyle('assistant').color ?? token('foreground') : undefined);
    const styled = resolvedColor === undefined ? base : { ...base, color: resolvedColor };
    cached = role === 'user' ? { ...styled, flexShrink: 0 } : styled;
    markdownTextStyleCache.set(key, cached);
  }
  return cached;
}

const useRetained = <T,>(body: BodyProps, key: () => string, initial: () => T) => computed(() => { const create = () => signal(initial()); return body.retained?.(key(), create) ?? create(); });
const useKeyedSignal = <T,>(key: () => string, fallback: () => T) => { const s = signal<{ key: string; value: T } | null>(null); return { get: () => { const c = s(); return c?.key === key() ? c.value : fallback(); }, has: () => s()?.key === key(), set: (v: T) => s.set({ key: key(), value: v }), clear: () => s.set(null) }; };
const imageGalleryOrder = (body: BodyProps, part: NativeBodyPart, subIndex = 0) => {
  const msgIdx = body.row.messages.findIndex(m => m.id === part.messageID);
  const m = msgIdx >= 0 ? body.row.messages[msgIdx] : undefined;
  const partIdx = m ? nativeMessageEntry(m).parts.findIndex(e => e.id === part.projection.id) : 0;
  if (typeof body.rowOrder === 'number') {
    return sessionGalleryOrder(body.rowOrder, Math.max(0, msgIdx), Math.max(0, partIdx), subIndex);
  }
  return Math.max(0, partIdx) * 100 + subIndex;
};
const markdownLinks = (body: BodyProps) => body.target.remote || body.onOpenLink ? 'report' : 'open';
const markdownOptions = (body: BodyProps, streaming = body.streaming === true) => {
  if (body.target.remote) {
    if (body.onOpenLink) return streaming ? MD_OPTIONS_REMOTE_LINKS_STREAMING : MD_OPTIONS_REMOTE_LINKS_STATIC;
    return streaming ? MD_OPTIONS_REMOTE_NOLINKS_STREAMING : MD_OPTIONS_REMOTE_NOLINKS_STATIC;
  }
  return streaming ? MD_OPTIONS_STREAMING : MD_OPTIONS_STATIC;
};
const openMarkdownLink = (body: BodyProps, href: string) => { body.onOpenLink?.(href); };
const userBubbleStyle = (body: BodyProps, hidden: boolean, transform?: ReturnType<NonNullable<BodyProps['sendFlight']>['textTranslation']>, messageID?: string) => {
  const flightOpacity = !hidden && messageID ? body.sendFlight?.textOpacity?.(messageID) : undefined;
  return {
    ...nativeSessionUserBubbleStyle(),
    width: 'max-content' as const,
    maxWidth: bubbleMaxWidth(body),
    opacity: hidden ? 0 : flightOpacity,
    ...(transform ? { transformOrigin: platform?.desktop ? '0% 100%' : '50% 100%' } : {}),
    transform,
  };
};
const visibleAttachment = (part: NativeBodyPart) => part.source.type === 'file' && !isCodeSelectionFilePart({ filename: text(part.source.filename), mime: text(part.source.mime) });
const partSearchHighlight = (body: BodyProps, part: NativeBodyPart): TranscriptPartSearchHighlight | undefined => {
  const rowSearch = body.searchHighlight;
  if (!rowSearch) return undefined;
  const active = rowSearch.isActiveRow && rowSearch.activePartKey === part.key;
  return {
    query: rowSearch.query,
    activeOccurrence: active ? (rowSearch.activePartOccurrence ?? 0) : null,
    ...(active ? { anchorKey: rowSearch.anchorKey, onAnchor: rowSearch.onAnchor } : {}),
  };
};
const isSearchTargetedPart = (body: BodyProps, part: NativeBodyPart): boolean =>
  body.searchHighlight?.isActiveRow === true && body.searchHighlight.activePartKey === part.key;
const nodeContainsPartKey = (node: NativeBodyNode, partKey: string): boolean =>
  node.kind === 'part' ? node.part.key === partKey : node.parts.some(p => p.key === partKey);
const collapsePreference = (props: BodyProps): boolean | null => props.collapsibleUserMessages !== undefined ? props.collapsibleUserMessages : typeof nativeAppearance.current()?.collapsibleUserMessages === 'boolean' ? nativeAppearance.current()!.collapsibleUserMessages! : null;
const PROCESS_COUNT_KEYS: Record<string, readonly [I18nKey, I18nKey]> = { search: ['chat.contextGroup.searchSingle', 'chat.contextGroup.searchPlural'], read: ['chat.contextGroup.readSingle', 'chat.contextGroup.readPlural'], list: ['chat.contextGroup.listSingle', 'chat.contextGroup.listPlural'], edit: ['chat.usedGroup.editSingle', 'chat.usedGroup.editPlural'], command: ['chat.usedGroup.commandSingle', 'chat.usedGroup.commandPlural'], other: ['chat.usedGroup.otherSingle', 'chat.usedGroup.otherPlural'] };
const processSummary = (counts: Record<string, number>) => PROCESS_TOOL_COUNT_ORDER.filter(k => counts[k] > 0).map(k => { const p = PROCESS_COUNT_KEYS[k] ?? PROCESS_COUNT_KEYS.other; return t(counts[k] === 1 ? p[0] : p[1], { count: counts[k] }); }).join(', ');

/** Parallel subagents read as one delegation: a counted header over rail-indented rows, open by default. */
function GroupRow(props: { node: GroupNode; body: BodyProps }) {
  const isAgents = () => props.node.kind === 'agents', skill = () => props.node.kind === 'skill', expandedSignal = useRetained(props.body, () => `group:${props.node.key}`, () => isAgents()), expanded = () => expandedSignal()(), palette = nativeToolPaletteTokens;
  // Child identity, not call count: a resumed call to the same child paints one face.
  const members = computed(() => {
    if (!isAgents()) return [];
    const byID = new Map<string, { id: string; seed?: string; busy: boolean }>();
    for (const part of props.node.parts) {
      const d = nativeToolDetails(part.source), id = d.sessionID || part.key, busy = !['error', 'failed'].includes(d.status) && (d.active || !props.body.target.remote && !!d.sessionID && props.body.childExecuting?.(d.sessionID) === true), known = byID.get(id);
      if (known) known.busy ||= busy; else byID.set(id, { id, seed: d.sessionID || d.agent, busy });
    }
    return [...byID.values()];
  });
  const busyCount = () => members().filter(m => m.busy).length, active = () => props.node.kind === 'agents' ? busyCount() > 0 : props.node.active, diffs = () => props.node.kind === 'process' ? props.node.diffs : undefined;
  const desc = () => props.node.kind === 'process' ? processSummary(props.node.counts) : props.node.kind === 'skill' ? (props.node.names.hiddenCount > 0 ? t('chat.skillGroup.summaryOverflow', { names: props.node.names.joinedVisible, count: props.node.names.hiddenCount, total: props.node.names.visibleNames.length + props.node.names.hiddenCount }) : props.node.names.joinedVisible) : '';
  const title = () => isAgents() ? t(busyCount() > 0 ? 'chat.activity.agentsWorking' : 'chat.activity.agentsInvolved', { count: busyCount() > 0 ? busyCount() : members().length }) : t(skill() ? 'chat.tools.display.skill' : active() ? 'chat.usedGroup.running' : 'chat.usedGroup.used');
  const desktop = platform?.desktop === true;
  return <View>
    <Button testID={`body-${props.node.key}`} class={rowToggleBtn} hitSlop={8} accessibilityLabel={t(skill() ? (expanded() ? 'chat.skillGroup.collapseAria' : 'chat.skillGroup.expandAria') : (expanded() ? 'chat.usedGroup.collapseAria' : 'chat.usedGroup.expandAria'))} onPress={() => { if (props.body.current()) { chatPressFeedback(); desktopConfigureDisclosureLayout(180); expandedSignal().set(!expanded()); } }}>
      <View class="items-center justify-center" style={{ width: desktop ? 14 : 16, height: desktop ? 24 : 20 }}><If when={active()} else={<Icon name={isAgents() ? 'ai-agent' : skill() ? 'book' : 'search'} size={isAgents() ? 14 : 13} color={palette()?.icon ?? token('muted-foreground')} />}><NativeToolOrb current={props.body.current} color={palette()?.icon} /></If></View>
      <NativeShimmerText testID={`body-${props.node.key}-${active() ? 'active' : 'settled'}`} class="text-muted-foreground font-medium" active={active()} text={title()} shimmerBaseColor={palette()?.title} highlightColor={palette()?.foreground} style={{ ...summaryStyle(), color: palette()?.title, ...(isAgents() ? { flexShrink: 1, minWidth: 0, numberOfLines: 1 } : { flexShrink: 0 }) }} current={props.body.current} />
      <If when={isAgents()} else={<><NativeFlipUpText class="flex-1 min-w-0" active={active()} text={desc()} current={props.body.current} style={{ ...summaryStyle(), color: palette()?.description ?? palette()?.mutedForeground ?? token('muted-foreground'), numberOfLines: 1 }} /><NativeDiffCounts added={diffs()?.added} removed={diffs()?.removed} style={summaryStyle()} slashColor={palette()?.description} gap /></>}>
        <View class="flex-1" /><If when={!expanded()}><NativeAgentAvatarStack items={members().slice(0, 3).map(m => ({ key: m.id, seed: m.seed }))} size={12} radius={3} ringWidth={2} overlap={-6} ringColor={String(token('background'))} /></If>
      </If><NativeToolChevron expanded={expanded()} />
    </Button>
    <If when={expanded()}><DisclosureReveal class="ml-2 pl-3 pt-2 border-l gap-2" style={nativeToolRailStyle()}><NativeVirtualRows each={props.node.parts} rowKey={p => p.key} estimatedHeight={24} gap={8}>{p => <Tool part={p()} body={props.body} agentGroup={isAgents()} />}</NativeVirtualRows></DisclosureReveal></If>
  </View>;
}

const Tool = (props: { part: NativeBodyPart; body: BodyProps; agentGroup?: boolean }) => {
  const materializeReadImage = async () => { const { messageID, source: { id: partID } } = props.part; if (typeof partID !== 'string' || !partID) return; await props.body.activityMaterialization?.request([messageID]); return props.body.row.messages.find(m => m.id === messageID)?.content?.find(p => p.id === partID && p.slim !== true); };
  return <NativeToolRow disclosure={computed(() => props.body.retained?.(`tool:${props.part.key}`, () => signal(false)))()} tool={props.part.source} target={props.body.target} current={props.body.current} childExecuting={props.body.childExecuting} agentGroup={props.agentGroup} onOpenChat={t => props.body.onOpenChat?.(t)} onOpenFile={props.body.onOpenFile} onOpenReadImageFile={props.body.onOpenReadImageFile} materializeReadImage={props.body.activityMaterialization ? materializeReadImage : undefined} materializeTool={props.body.activityMaterialization ? async () => { await props.body.activityMaterialization?.request([props.part.messageID]); } : undefined} onOpenLink={props.body.onOpenLink} onOpenDiff={(path, target, files) => props.body.onOpenDiff?.(path, target, props.part.messageID, files)} onError={props.body.onError} />;
};

function Reasoning(props: { part: NativeBodyPart; body: BodyProps; inActivity: boolean }) {
  const presentation = computed(() => nativeReasoningPresentation(text(props.part.source.text), nativeAppearance.current()?.collapsibleThinkingBlocks, props.inActivity));
  return <If when={!!presentation().content.trim()}><If when={presentation().collapsible} else={<NativeMessageText testID={`body-part-${props.part.key}`} markdown={presentation().content} selectable links={markdownLinks(props.body)} onLinkPress={event => openMarkdownLink(props.body, event.url)} options={markdownOptions(props.body)} current={props.body.current} renderImage={image => <MarkdownImage image={image} body={props.body} part={props.part} maxWidth={markdownImageMaxWidth(props.body)} />} streamFade={(props.body.live === true || props.body.streaming === true) && props.part.messageID === props.body.row.tail.id && typeof record(props.part.source.time).end !== 'number' && (!props.inActivity || nativeAppearance.current()?.chatRenderMode !== 'sorted')} streamFadeInitial={props.body.streamFadeInitial} streamFadeKey={props.part.key} streamFadeTone="muted" class="text-muted-foreground" style={stableMarkdownTextStyle('markdown', token('muted-foreground'))} styles={stableTranscriptMarkdownStyles('assistant', false, token('muted-foreground'))} codeBlockActions={CODE_BLOCK_ACTIONS} />}><CollapsibleReasoning part={props.part} body={props.body} content={presentation().content} /></If></If>;
}

function CollapsibleReasoning(props: { part: NativeBodyPart; body: BodyProps; content: string }) {
  const palette = nativeToolPaletteTokens, content = () => props.content, preview = computed(() => getReasoningSummary(content()));
  const streaming = () => nativeAppearance.current()?.chatRenderMode === 'live' && props.body.streaming === true && props.part.messageID === props.body.row.tail.id && typeof record(props.part.source.time).end !== 'number';
  const choiceSignal = useRetained<{ key: string; expansion: ReasoningExpansionState }>(props.body, () => `reasoning:${props.part.key}`, () => ({ key: props.part.key, expansion: initialReasoningExpansion(undefined, streaming()) }));
  effect(() => { const key = props.part.key, active = streaming(), choice = choiceSignal(); untracked(() => { const prev = choice(), next = prev.key === key ? reconcileReasoningExpansion(prev.expansion, active) : initialReasoningExpansion(undefined, active); if (prev.key !== key || prev.expansion !== next) choice.set({ key, expansion: next }); }); });
  const expanded = () => choiceSignal()().key === props.part.key && choiceSignal()().expansion.expanded;
  const body = () => <NativeMessageText testID={`body-part-${props.part.key}`} markdown={content()} selectable links={markdownLinks(props.body)} onLinkPress={event => openMarkdownLink(props.body, event.url)} options={markdownOptions(props.body)} current={props.body.current} renderImage={image => <MarkdownImage image={image} body={props.body} part={props.part} maxWidth={markdownImageMaxWidth(props.body, { inset: 21 })} />} streamFade={(props.body.live === true || props.body.streaming === true) && props.part.messageID === props.body.row.tail.id && typeof record(props.part.source.time).end !== 'number' && nativeAppearance.current()?.chatRenderMode === 'live'} streamFadeInitial={props.body.streamFadeInitial} streamFadeKey={props.part.key} streamFadeTone="muted" class="text-muted-foreground" style={stableMarkdownTextStyle('markdown', token('muted-foreground'))} styles={stableTranscriptMarkdownStyles('assistant', false, token('muted-foreground'))} codeBlockActions={CODE_BLOCK_ACTIONS} />;
  const desktop = platform?.desktop === true;
  return <If when={!!content()}><View class="py-1">
    <Button testID={`body-reasoning-${props.part.key}`} class={rowToggleBtn} hitSlop={8} accessibilityLabel={t(expanded() ? 'chat.reasoningTrace.collapseAria' : 'chat.reasoningTrace.expandAria')} onPress={() => { if (props.body.current()) { chatPressFeedback(); desktopConfigureDisclosureLayout(180); choiceSignal().set({ key: props.part.key, expansion: { expanded: !expanded(), source: 'user' } }); } }}>
      <View class="items-center justify-center" style={{ width: desktop ? 14 : 16, height: desktop ? 24 : 20 }}><Icon name={expanded() ? 'arrow-down-s' : 'brain-ai-3'} size={14} color={palette()?.icon ?? token('muted-foreground')} /></View>
      <NativeShimmerText class="text-muted-foreground font-medium" active={streaming()} text={t(streaming() || expanded() ? 'chat.reasoningTrace.thinking' : 'chat.reasoningTrace.thought')} shimmerBaseColor={palette()?.title} highlightColor={palette()?.foreground} style={labelStyle({ color: palette()?.title, flexShrink: 0 })} current={props.body.current} />
      <If when={streaming()}><NativeToolOrb current={props.body.current} color={palette()?.icon} /></If>
      <If when={!streaming() && !expanded()}><Text class="text-muted-foreground flex-1" style={labelStyle({ color: palette()?.description ?? palette()?.mutedForeground, opacity: 0.8, minWidth: 0, numberOfLines: 1 })}>{preview()}</Text></If>
    </Button>
    <If when={expanded()}><DisclosureReveal class="ml-2 pl-3 border-l pt-0.5 pb-1" style={nativeToolRailStyle()}><If when={streaming()} else={<Scroll style={{ maxHeight: 320 }}>{body()}</Scroll>}>{body()}</If></DisclosureReveal></If>
  </View></If>;
}
const MarkdownImage = (props: { image: TextViewImage; body: BodyProps; part?: NativeBodyPart; messageID?: string; maxWidth?: number }) => {
  const subIndex = () => {
    if (!props.part) return 0;
    const found = extractMarkdownMediaFromText(text(props.part.source.text));
    const idx = found.findIndex(item => item.kind === 'image' && item.url === props.image.src);
    return idx >= 0 ? idx : 0;
  };
  return <NativeAttachmentCard file={{ type: 'file', url: props.image.src, filename: props.image.alt, mime: 'image/*' }} target={props.body.target} current={props.body.current} maxWidth={props.maxWidth} messageGallery={props.body.imageGallery?.(props.part?.messageID ?? props.messageID ?? '')} galleryKey={props.part ? sessionMarkdownMediaKey(props.part.key, props.image.src, subIndex()) : undefined} galleryOrder={props.part ? imageGalleryOrder(props.body, props.part, subIndex()) : 0} />;
};

function UserText(props: { part: NativeBodyPart; body: BodyProps; enabled: boolean; current: () => boolean; onClamp: UserClamp; onFlightReady?: (key: string) => void }) {
  const choice = useKeyedSignal(() => props.part.key, () => false), measured = signal<{ key: string; height: number } | null>(null);
  const searchUnclamped = () => isSearchTargetedPart(props.body, props.part);
  const expanded = () => props.enabled && choice.get(), clamped = () => props.enabled && !expanded() && !searchUnclamped(), limit = () => { const h = nativeChatTextStyle('user').lineHeight; return h === undefined ? undefined : h * 10; };
  const preview = () => { const v = measured(), h = limit(); return clamped() && v?.key === props.part.key && h !== undefined && v.height > h + .5; };
  effect(() => { if (!props.enabled) untracked(choice.clear); const k = props.part.key, hidden = preview(); untracked(() => props.onClamp(k, hidden)); });
  const referenceContext = () => {
    const raw = text(props.part.source.text);
    const message = props.body.row.messages.find(m => m.id === props.part.messageID);
    const entry = message ? nativeMessageEntry(message) : undefined;
    const rawParts = entry ? (entry.sourceParts ?? entry.parts) : [];
    const sessions = !props.body.target.remote && raw.includes('@') ? props.body.sessions?.() : undefined;
    return nativeMessageReferenceContext(rawParts, raw, { sessions, agents: message?.contextRaw?.agents, skills: message?.contextRaw?.skills });
  };
  const rememberSelectedMessage = (selectedText: string) => {
    if (!selectedText.trim() || props.body.target.kind !== 'session') return;
    const message = props.body.row.messages.find(m => m.id === props.part.messageID);
    if (!message) return;
    try {
      const files = message.files.flatMap(file => {
        if (file.slim === true) return [];
        const mime = text(file.mime).trim() || 'application/octet-stream';
        const src = record(file.source);
        const uri = text(file.uri).trim() || (src.type === 'uri' ? text(src.uri).trim() : '') || text(file.url).trim() || (typeof file.data === 'string' && file.data ? `data:${mime};base64,${file.data}` : '');
        const name = text(file.name).trim() || text(file.filename).trim();
        return uri && name ? [{ uri, name, mime }] : [];
      });
      const restored = restoreNativeComposer({
        ...composerSourceFromMessage(record(message.contextRaw), message),
        files,
        directory: props.body.target.directory,
        sessions: props.body.target.remote ? undefined : props.body.sessions?.(),
      });
      rememberSentMessageSnapshot(`sent:${message.id}`, text(props.part.source.text), restored);
    } catch { /* Never block selection when an attachment is non-restorable. */ }
  };
  const onQuoteSelection = props.body.onQuoteSelection
    ? (source: TextViewRef, selectedText: string, event?: TextViewSelectionEvent) => {
        rememberSelectedMessage(selectedText);
        props.body.onQuoteSelection?.(source, selectedText, event);
      }
    : undefined;
  return <View style={{ position: 'relative', paddingBottom: expanded() ? 12 : 0 }}>
    <View testID={`user-text-viewport-${props.part.key}`} style={{ maxHeight: clamped() ? limit() : undefined, overflow: clamped() ? 'hidden' : 'visible' }}>
      <NativeConversationMessageText testID={`body-part-${props.part.key}`} markdown={text(props.part.source.text)} searchHighlight={partSearchHighlight(props.body, props.part)} selectable onQuoteSelection={onQuoteSelection} onSelectionChange={onQuoteSelection ? undefined : event => { rememberSelectedMessage(event.text); }} links={markdownLinks(props.body)} onLinkPress={event => openMarkdownLink(props.body, event.url)} options={markdownOptions(props.body, false)} referenceContext={referenceContext()} onOpenSkill={props.body.target.remote ? undefined : props.body.onOpenSkill} onOpenReferenceFile={!props.body.target.remote && props.body.onOpenFile ? p => { if (!props.body.target.remote) props.body.onOpenFile?.(p, props.body.target); } : undefined} onOpenSession={props.body.target.remote ? undefined : props.body.onOpenSession} current={props.current} renderImage={image => <MarkdownImage image={image} body={props.body} part={props.part} maxWidth={markdownImageMaxWidth(props.body, { bubble: true })} />} class="text-foreground" style={stableMarkdownTextStyle('user')} styles={stableTranscriptMarkdownStyles('user', clamped())} onLayout={props.enabled || props.onFlightReady ? e => { const height = e.bounds.size.height; if (height > 0) { measured.set({ key: props.part.key, height }); if (!preview()) props.onFlightReady?.(props.part.key); } } : undefined} codeBlockActions={CODE_BLOCK_ACTIONS} />
      <If when={preview()}><View accessible={false} accessibilityElementsHidden style={{ position: 'absolute', bottom: 0, left: 0, right: 0, height: nativeChatTextStyle('user').lineHeight, pointerEvents: 'none', backgroundImage: `linear-gradient(to bottom, transparent, ${nativeSessionUserBubbleStyle().backgroundColor ?? token('chat-user')})` }} /></If>
    </View>
    <If when={preview()}><Button testID={`user-show-more-${props.part.key}`} class="min-h-0 flex-row items-center gap-1" style={{ alignSelf: 'flex-start' }} accessibilityLabel={t('chat.message.userText.showMore')} onPress={() => { if (props.current()) choice.set(true); }}><Text class="text-muted-foreground" style={{ ...nativeChatTextStyle('user'), color: token('muted-foreground') }}>{t('chat.message.userText.showMore')}</Text><View style={{ width: 14, height: 14, flexShrink: 0 }} onLayout={props.onFlightReady ? () => props.onFlightReady?.(props.part.key) : undefined}><Icon name="arrow-down-s" size={14} /></View></Button></If>
    <If when={expanded()}><Button testID={`user-collapse-${props.part.key}`} class="min-h-0 min-w-0 rounded-sm items-center justify-center" style={{ backgroundColor: token('card'), position: 'absolute', top: 0, right: 0, width: 18, height: 18, padding: 2 }} hitSlop={8} accessibilityLabel={t('chat.message.userText.collapseAria')} onPress={() => { if (props.current()) choice.set(false); }}><Icon name="arrow-up-s" size={14} /></Button></If>
  </View>;
}

function AttachmentPart(props: { part: NativeBodyPart; body: BodyProps; messageThumbnail?: boolean }) {
  const slim = () => props.part.source.slim === true, image = () => nativeAttachmentImage(props.part.source), ids = () => [props.part.messageID], fill = () => props.body.activityMaterialization?.state(ids());
  effect(() => { if (slim() && props.body.current() && props.body.activityMaterialization) untracked(() => { void props.body.activityMaterialization?.request(ids(), { automatic: true }); }); });
  return <If when={slim()} else={<NativeAttachmentCard file={props.part.source} target={props.body.target} current={props.body.current} messageThumbnail={props.messageThumbnail} stagedAttachmentPreview={props.body.stagedAttachmentPreview} maxWidth={props.messageThumbnail ? undefined : markdownImageMaxWidth(props.body, props.body.target.kind === 'assistant' ? { contact: true, outgoing: nativeMessageRole(props.body.row.head) === 'user' } : undefined)} messageGallery={props.body.imageGallery?.(props.part.messageID)} galleryKey={sessionAttachmentMediaKey(props.part.key)} galleryOrder={imageGalleryOrder(props.body, props.part)} onOpen={props.body.onOpenAttachment ? () => props.body.onOpenAttachment?.(props.part.source) : undefined} />}>
    <View testID="message-attachment-materializing" class={`items-center justify-center ${props.messageThumbnail && image() ? 'w-24 max-w-full overflow-hidden rounded-lg border' : 'w-full overflow-hidden rounded-xl'}`} style={{ height: image() ? props.messageThumbnail ? 96 : 160 : 44, ...(props.messageThumbnail && image() ? messageThumbnailStyle() : { backgroundColor: token('secondary') }) }}>
      <If when={image() && props.body.current() && !!props.body.activityMaterialization && !fill()?.failed && !fill()?.empty}><NativeImageLoadingPlaceholder active={props.body.current()} /></If>
      <If when={!image() || fill()?.failed || fill()?.empty}><Text class="text-xs" style={{ color: token('muted-foreground') }}>{fill()?.loading ? '' : t('mobile.files.error.readUnavailable')}</Text><If when={!fill()?.loading && !!props.body.activityMaterialization}><Button class="min-h-8 px-2" onPress={() => { if (props.body.current()) void props.body.activityMaterialization?.request(ids()); }}><Text class="text-xs" style={{ color: token('foreground') }}>{t('chat.questionDelegate.retry')}</Text></Button></If></If>
    </View>
  </If>;
}

/** WeChat-style mark left of an outgoing bubble: a delayed spinner while it is delivered, a red badge that resends after a failure. */
function UserSendMark(props: { body: BodyProps; messageID: string }) {
  const state = () => props.body.row.head.id === props.messageID ? props.body.userSendState : undefined, spinnerShown = signal(false), timer = createTimeout();
  // Fast sends land before the spinner would flash.
  effect(() => { const sending = state() === 'sending'; untracked(() => { spinnerShown.set(false); timer.clear(); if (sending) timer.schedule(() => spinnerShown.set(true), 400); }); });
  return <>
    <If when={state() === 'failed'}><Button testID={`user-send-retry-${props.messageID}`} class="h-6 w-6 min-h-0 min-w-0 items-center justify-center rounded-full" hitSlop={10} accessibilityLabel={t('chat.message.sendFailedRetryAria')} onPress={() => { if (props.body.current()) { chatPressFeedback(); props.body.onRetrySend?.(); } }}><Icon name="error-warning-fill" size={18} color={token('destructive')} /></Button></If>
    <If when={state() === 'sending' && spinnerShown()}><View testID={`user-send-pending-${props.messageID}`} accessible accessibilityLabel={t('chat.chatInput.actions.sendingMessageAria')} class="h-6 w-6 items-center justify-center"><View class={props.body.current() && (platform?.desktop === true ? lifecycle() !== 'background' : lifecycle() === 'active') && !reduceMotion() ? 'animate-spin' : ''}><Icon name="loader-4" size={14} color={token('muted-foreground')} /></View></View></If>
  </>;
}

function SessionUserAttachmentsBubble(props: { body: BodyProps; texts: NativeBodyPart[]; files: NativeBodyPart[]; filesHidden: boolean; onClamp: UserClamp }) {
  const id = () => props.body.row.head.id, hidden = () => props.body.sendFlight?.hidesBubble(id()) === true, images = computed(() => props.files.filter(p => nativeAttachmentImage(p.source))), otherFiles = computed(() => props.files.filter(p => !nativeAttachmentImage(p.source)));
  let view: ViewRef | null = null; const land = () => { if (view) props.body.sendFlight?.destination(id(), view); };
  return <View class="items-end"><View class="flex-row items-center gap-2"><UserSendMark body={props.body} messageID={id()} />
    <View testID="user-attachments-bubble" class={nativeSessionUserBubbleClass} ref={hidden() ? next => { view = next; land(); } : undefined} onLayout={hidden() ? land : undefined} accessibilityElementsHidden={hidden()} style={userBubbleStyle(props.body, hidden(), props.body.sendFlight?.textTranslation(id()), id())}>
      <Each of={props.texts} key={p => p.key}>{p => <UserText part={p()} body={props.body} enabled={collapsePreference(props.body) === true} current={props.body.current} onClamp={props.onClamp} />}</Each>
      <If when={!props.filesHidden}><View class="mt-1.5 gap-1.5">
        <If when={otherFiles().length > 0}><View class="flex-row flex-wrap gap-1.5"><Each of={otherFiles()} key={p => p.key}>{p => <AttachmentPart part={p()} body={props.body} messageThumbnail />}</Each></View></If>
        <If when={images().length > 0}><View testID="user-attachment-grid" class="flex-row flex-wrap gap-2"><Each of={images()} key={p => p.key}>{p => <AttachmentPart part={p()} body={props.body} messageThumbnail />}</Each></View></If>
      </View></If>
    </View>
  </View></View>;
}

function Part(props: { part: NativeBodyPart; body: BodyProps; inActivity: boolean; filesHidden: boolean; onClamp: UserClamp; joinedBefore?: boolean; joinedAfter?: boolean }) {
  const contact = () => props.body.target.kind === 'assistant', role = () => nativeMessageRole(props.body.row.head) === 'user' && (!contact() || props.body.row.head.contextRaw?.role !== 'peer') ? 'user' as const : 'assistant' as const;
  const seed = () => text(props.body.contactBot?.avatarSeed) || props.body.target.id;
  const contactStyles = computed(() => { const root = assistantContactTextStyle(role() === 'user', seed()); return { ...stableTranscriptMarkdownStyles(role()), root, paragraph: { fontSize: root.fontSize, lineHeight: root.lineHeight, marginTop: 0, marginBottom: 7 } }; });
  const contactTextStyle = computed(() => ({ ...assistantContactTextStyle(role() === 'user', seed()), width: '100%' as const, flexShrink: 0 }));
  const contactSessionRefContext = computed(() => (contact() && role() === 'user' ? nativeAssistantSessionReferenceContext(text(props.part.source.text), props.body.sessions?.()) : undefined));
  const contactToneColor = computed(() => (contact() && role() === 'user' ? assistantContactTextStyle(true, seed()).color : undefined));
  const renderImage = (image: TextViewImage) => <MarkdownImage image={image} body={props.body} part={props.part} maxWidth={markdownImageMaxWidth(props.body, contact() ? { contact: true, outgoing: role() === 'user' } : undefined)} />;
  const flightHidden = () => role() === 'user' && props.body.sendFlight?.hidesBubble(props.part.messageID) === true, flightTranslation = () => role() === 'user' ? props.body.sendFlight?.textTranslation(props.part.messageID) : undefined, fileFlightHidden = () => !contact() && flightHidden() && !props.body.row.head.text.trim();
  let flightView: ViewRef | null = null; const layoutGate = createSendFlightLayoutGate();
  // A collapsed message's footprint is final only after its disclosure control has laid out.
  const landFlight = () => { if (flightView && flightHidden() && layoutGate.ready(props.part.key, props.part.source.type === 'text' && collapsePreference(props.body) === true)) props.body.sendFlight?.destination(props.part.messageID, flightView); };
  const registerFlight = (view: ViewRef | null) => { flightView = view; landFlight(); };
  const createdAt = () => { const s = props.body.row.messages.find(m => m.id === props.part.messageID), ts = s?.time?.created ?? s?.contextRaw?.createdAt; return typeof ts === 'number' && Number.isFinite(ts) ? ts : undefined; };
  const shellAction = computed(() => !contact() && role() === 'user' ? readNativeShellAction(props.part.source) : null);
  const shellMessage = () => props.body.row.messages.find(m => m.id === props.part.messageID);
  return <View>
    <If when={props.part.source.type === 'reasoning'}><Reasoning part={props.part} body={props.body} inActivity={props.inActivity} /></If>
    <If when={props.part.source.type === 'text' && !!shellAction()}><NativeUserShellCard partKey={props.part.key} action={shellAction()!} message={shellMessage()} current={props.body.current} /></If>
    <If when={props.part.source.type === 'text' && !shellAction()}><If when={contact()} else={<View class={role() === 'user' ? 'flex-row items-center justify-end gap-2' : ''}>
      <If when={role() === 'user'}><UserSendMark body={props.body} messageID={props.part.messageID} /></If>
      <View class={role() === 'user' ? nativeSessionUserBubbleClass : ''} testID={role() === 'user' ? 'session-user-text-bubble' : undefined} ref={flightHidden() ? registerFlight : undefined} onLayout={flightHidden() ? landFlight : undefined} accessibilityElementsHidden={flightHidden()} style={role() === 'user' ? userBubbleStyle(props.body, flightHidden(), flightTranslation(), props.part.messageID) : undefined}>
        <If when={role() === 'user'} else={<NativeMessageText testID={`body-part-${props.part.key}`} markdown={text(props.part.source.text)} searchHighlight={partSearchHighlight(props.body, props.part)} selectable onQuoteSelection={props.body.onQuoteSelection} links={markdownLinks(props.body)} onLinkPress={event => openMarkdownLink(props.body, event.url)} options={markdownOptions(props.body)} renderImage={renderImage} current={props.body.current} speech={props.body.target.remote ? undefined : props.body.speech} speechMessageID={props.part.messageID} speechFollow={props.body.target.remote ? undefined : props.body.speechFollow} streamFade={props.body.streaming === true && props.part.messageID === props.body.row.tail.id && typeof record(props.part.source.time).end !== 'number' && (!props.inActivity || nativeAppearance.current()?.chatRenderMode !== 'sorted')} streamFadeInitial={props.body.streamFadeInitial} streamFadeKey={props.part.key} class="text-foreground" style={stableMarkdownTextStyle('assistant-markdown')} styles={stableTranscriptMarkdownStyles('assistant')} codeBlockActions={CODE_BLOCK_ACTIONS} />}>
          <UserText part={props.part} body={props.body} enabled={collapsePreference(props.body) === true} current={props.body.current} onClamp={props.onClamp} onFlightReady={flightHidden() ? key => { layoutGate.markReady(key); landFlight(); } : undefined} />
        </If>
      </View>
    </View>}><AssistantTextBubble outgoing={role() === 'user'} seed={seed()} createdAt={createdAt()} joinedBefore={props.joinedBefore} joinedAfter={props.joinedAfter} media={role() === 'assistant' && /^!\[(?:\\.|[^\]\\\n])*\]\(\s*(?:<[^>\n]+>|[^\s()]+)(?:\s+"[^"\n]*")?\s*\)$/.test(text(props.part.source.text).trim())} plainText={!contactSessionRefContext() && (role() === 'user' || (platform?.desktop && isSimpleContactPlainText(text(props.part.source.text)))) ? text(props.part.source.text) : undefined} searchHighlight={partSearchHighlight(props.body, props.part)} textID={`body-part-${props.part.key}`} streamFade={role() === 'assistant' && props.body.streaming === true && props.part.messageID === props.body.row.tail.id} streamFadeKey={props.part.key} current={props.body.current} hidden={flightHidden()} flightTranslation={flightTranslation()} flightOpacity={role() === 'user' ? props.body.sendFlight?.textOpacity?.(props.part.messageID) : undefined} onFlightLayout={view => props.body.sendFlight?.destination(props.part.messageID, view)}>
      <NativeMessageText testID={`body-part-${props.part.key}`} markdown={text(props.part.source.text)} searchHighlight={partSearchHighlight(props.body, props.part)} selectable links={markdownLinks(props.body)} onLinkPress={event => openMarkdownLink(props.body, event.url)} options={markdownOptions(props.body)} referenceContext={contactSessionRefContext()} referenceToneColor={contactToneColor()} onOpenSession={props.body.onOpenSession} renderImage={renderImage} current={props.body.current} streamFade={role() === 'assistant' && props.body.streaming === true && props.part.messageID === props.body.row.tail.id} streamFadeInitial={props.body.streamFadeInitial} streamFadeKey={props.part.key} style={contactTextStyle()} styles={contactStyles()} codeBlockActions={CODE_BLOCK_ACTIONS} />
    </AssistantTextBubble></If></If>
    <If when={props.part.source.type === 'tool'}><Tool part={props.part} body={props.body} /></If>
    <If when={!props.body.target.remote && props.part.source.type === 'card'}>{props.body.renderCard(props.part.source)}</If>
    <If when={isSessionCompactionCard(props.part.projection) ? props.part.projection : null}>{part => <CompactionSeparator part={part()} body={props.body} />}</If>
    <If when={visibleAttachment(props.part) && !(role() === 'user' && props.filesHidden)}><View ref={fileFlightHidden() ? registerFlight : undefined} onLayout={fileFlightHidden() ? landFlight : undefined} accessibilityElementsHidden={fileFlightHidden()} style={{ opacity: fileFlightHidden() ? 0 : undefined, transform: !props.body.row.head.text.trim() ? flightTranslation() : undefined }}><AttachmentPart part={props.part} body={props.body} /></View></If>
    <If when={props.part.source.type === 'skill'}><NativeMessageReference decoration={{ kind: 'skill', label: text(props.part.source.name) || text(props.part.source.id), icon: 'book-open', className: '', skillName: text(props.part.source.name) || text(props.part.source.id) }} onOpenSkill={props.body.target.remote ? undefined : props.body.onOpenSkill} /></If>
  </View>;
}

function CompactionSeparator(props: { part: SessionCompactionPart; body: BodyProps }) {
  const local = useKeyedSignal(() => props.part.id, () => false), expanded = computed(() => props.body.compactionDisclosure?.expanded(props.part.id) ?? local.get()), failed = () => props.part.status === 'failed', running = () => props.part.status === 'running', summary = () => failed() ? '' : text(props.part.summary).trim();
  const label = () => t(failed() ? 'chat.activity.compactionFailed' : running() ? 'chat.activity.compacting' : 'chat.activity.compactionCompleted');
  return <View testID={`compaction-${props.part.messageID}`}>
    <View class="min-h-7 flex-row items-center gap-3" accessibilityLiveRegion={running() ? 'polite' : undefined}>
      <View class="flex-1 border-t" style={{ borderColor: token('border') }} accessibilityElementsHidden />
      <If when={!!summary()} else={<Text class="text-muted-foreground" accessibilityLabel={(failed() ? resolveAssistantErrorPresentation(props.part.error, t)?.text : undefined) ?? label()} style={metaStyle({ opacity: failed() ? 0.85 : 1 })}>{label()}</Text>}>
        <View role="button" accessible testID={`compaction-toggle-${props.part.messageID}`} class="min-h-7 px-2 flex-row items-center gap-1 rounded-lg" activeStyle={{ backgroundColor: `color-mix(in srgb, ${token('foreground')} 6%, transparent)` }} accessibilityLabel={label()} accessibilityState={{ expanded: expanded() }} onPress={() => { if (!props.body.current()) return; chatPressFeedback(); if (props.body.compactionDisclosure) props.body.compactionDisclosure.toggle(props.part.id); else local.set(!expanded()); }}><Text style={{ ...nativeChatTextStyle('meta'), color: token('muted-foreground') }}>{label()}</Text><View accessible={false} style={{ transform: [{ rotate: expanded() ? 180 : 0 }] }}><Icon name="arrow-down-s" size={16} color={token('muted-foreground')} /></View></View>
      </If><View class="flex-1 border-t" style={{ borderColor: token('border') }} accessibilityElementsHidden />
    </View>
    <If when={expanded() && !!summary()}><View class="py-2"><NativeMessageText testID={`compaction-summary-${props.part.messageID}`} markdown={summary()} selectable links={markdownLinks(props.body)} onLinkPress={event => openMarkdownLink(props.body, event.url)} options={markdownOptions(props.body, running())} current={props.body.current} renderImage={image => <MarkdownImage image={image} body={props.body} messageID={props.part.messageID} maxWidth={markdownImageMaxWidth(props.body)} />} streamFade={running()} streamFadeKey={`compaction:${props.part.id}`} class="text-foreground" style={stableMarkdownTextStyle('assistant')} styles={stableTranscriptMarkdownStyles('assistant')} codeBlockActions={CODE_BLOCK_ACTIONS} /></View></If>
  </View>;
}

const Nodes = (props: { nodes: NativeBodyNode[]; body: BodyProps; inActivity?: boolean; filesHidden?: boolean; onClamp?: UserClamp; replyNodes?: ReadonlyMap<string, string> }) =>
  <NativeVirtualRows each={props.nodes} rowKey={n => n.key} estimatedHeight={48}>{node => <View class={node().kind !== 'part' || (node() as Extract<NativeBodyNode, { kind: 'part' }>).part.source.type === 'tool' || props.inActivity && (node() as Extract<NativeBodyNode, { kind: 'part' }>).part.source.type === 'text' ? 'py-1' : ''}>
    <If when={props.replyNodes?.has(node().key) === true}><Text testID={`assistant-reply-origin-${node().key}`} class="self-start px-1 text-muted-foreground" accessibilityLabel={`${t('chat.message.conversationQuotesLabel')}: ${props.replyNodes?.get(node().key) || t('chat.fileAttachment.fileFallback')}`} style={metaStyle({ maxWidth: '84%', numberOfLines: 1, textOverflow: 'ellipsis' })}>{props.replyNodes?.get(node().key) || t('chat.fileAttachment.fileFallback')}</Text></If>
    <If when={node().kind !== 'part'} else={<Part part={(node() as Extract<NativeBodyNode, { kind: 'part' }>).part} body={props.body} inActivity={props.inActivity === true} filesHidden={props.filesHidden === true} onClamp={(k, v) => props.onClamp?.(k, v)} />}><GroupRow node={node() as GroupNode} body={props.body} /></If>
  </View>}</NativeVirtualRows>;

/** One body owner per real assistant run; content order and source identities remain authoritative. */
export function NativeTranscriptBody(props: BodyProps) {
  if (untracked(() => props.sessionGallery)) {
    return <TranscriptBodyWithGallery {...props} imageGallery={() => props.sessionGallery!} retained={untracked(() => props.retained) ?? createNativeRetainedState()} />;
  }
  const galleries = new Map<string, NativeMessageImageGallery>();
  let galleryRowKey = untracked(() => props.row.key);
  const syncGalleryRow = (rowKey: string) => { if (galleryRowKey !== rowKey) { galleries.clear(); galleryRowKey = rowKey; } };
  effect(() => { syncGalleryRow(props.row.key); });
  return <TranscriptBodyWithGallery {...props} imageGallery={id => { if (props.sessionGallery) return props.sessionGallery; syncGalleryRow(untracked(() => props.row.key)); return galleries.get(id) ?? galleries.set(id, new Set()).get(id)!; }} retained={untracked(() => props.retained) ?? createNativeRetainedState()} />;
}

const TranscriptBodyWithGallery = (props: BodyProps) => props.target.kind === 'assistant' ? <ContactBody body={props} /> : <SessionBody {...props} />;
const isContactBubblePart = (part: NativeBodyPart | undefined) => part?.source.type === 'text' || part?.source.type === 'card';
function ContactBody(props: { body: BodyProps }) {
  const body = props.body, message = () => body.row.head, parts = computed(() => contactParts(message())), excerpt = () => body.row.contactReplies?.get(message().id);
  const outgoing = () => message().role === 'user' && message().contextRaw?.role !== 'peer';
  const showSendMark = () => outgoing() && !!body.userSendState;
  const content = () => <>
    <If when={message().contextRaw?.role === 'peer'}><Text class="px-1" style={{ ...nativeChatTextStyle('meta'), color: token('muted-foreground') }}>{t('assistants.contact.peer.from', { name: text(message().contextRaw?.fromAssistantName) || text(message().contextRaw?.fromAssistantID) })}</Text></If>
    <If when={excerpt() !== undefined}><Text testID={`assistant-reply-origin-${parts()[0]?.key}`} class="px-1 text-muted-foreground" style={metaStyle({ numberOfLines: 1 })}>{excerpt() ? t('assistants.contact.turn.replyTo', { excerpt: excerpt()! }) : t('assistants.contact.turn.replyToAttachment')}</Text></If>
    <Each of={parts()} key={p => p.key}>{(p, i) => <Part part={p()} body={body} inActivity={false} filesHidden={false} onClamp={() => {}} joinedBefore={i() === 0 ? body.row.contact?.joinedBefore : isContactBubblePart(parts()[i() - 1])} joinedAfter={i() === parts().length - 1 ? body.row.contact?.joinedAfter : isContactBubblePart(parts()[i() + 1])} />}</Each>
  </>;
  return <View class="gap-2" testID={`turn-body-${body.row.key}`}>
    <If when={!!message().error} else={
      <If when={showSendMark()} else={content()}>
        <View class="flex-row items-center justify-end gap-2">
          <UserSendMark body={body} messageID={message().id} />
          <View class="gap-2 min-w-0" style={{ flexShrink: 1 }}>{content()}</View>
        </View>
      </If>
    }><Text role="alert" class="self-center text-center" style={{ color: token('muted-foreground'), fontSize: 11, lineHeight: 16 }}>{t('assistants.contact.sendFailed')}</Text></If>
  </View>;
}

function SessionBody(props: BodyProps) {
  const plan = computed(() => { const a = nativeAppearance.current(); return nativeBodyPlan(props.row, { live: props.live, showReasoning: nativeAppearance.showReasoningTraces(), mode: a?.chatRenderMode, activityMode: a?.activityRenderMode }); });
  const userAttachments = computed(() => {
    if (nativeMessageRole(props.row.head) !== 'user') return null;
    const files: NativeBodyPart[] = [], texts: NativeBodyPart[] = [], remaining: NativeBodyNode[] = [];
    for (const n of plan().inline) { if (n.kind === 'part' && visibleAttachment(n.part)) files.push(n.part); else if (n.kind === 'part' && n.part.source.type === 'text' && !readNativeShellAction(n.part.source)) texts.push(n.part); else remaining.push(n); }
    return files.length ? { files, texts, remaining } : null;
  });
  const replyNodes = computed(() => {
    const replies = props.row.contactReplies; if (!replies?.size) return undefined;
    const placed = new Set<string>(), excerpts = new Map<string, string>();
    for (const n of [...plan().inline, ...plan().activity]) if (n.kind === 'part') { const id = n.part.messageID, ex = replies.get(id); if (ex !== undefined && !placed.has(id)) { placed.add(id); excerpts.set(n.key, ex); } }
    return excerpts;
  });
  const turnID = () => props.row.turn?.turnId ?? props.row.key;
  // An explicit choice survives a new streamed part/default change, but never another virtualized identity.
  const choice = useKeyedSignal(turnID, () => plan().defaultExpanded), userClamps = useKeyedSignal<readonly string[]>(() => props.row.key, () => []), requested = useKeyedSignal<readonly string[]>(turnID, () => []);
  const setUserClamp = (key: string, value: boolean) => { const active = new Set(plan().inline.filter(n => n.kind === 'part').map(n => n.key)), keys = userClamps.get().filter(e => active.has(e)); if (keys.includes(key) !== value || !userClamps.has()) userClamps.set(value ? [...keys, key] : keys.filter(e => e !== key)); };
  const searchForcesActivityExpand = () => {
    const sh = props.searchHighlight;
    if (!sh?.isActiveRow || !plan().hasActivity) return false;
    if (plan().foldInline) return true;
    const targetPartKey = sh.activePartKey;
    return Boolean(targetPartKey && plan().activity.some(node => nodeContainsPartKey(node, targetPartKey)));
  };
  const filesHidden = () => userClamps.has() && plan().inline.some(n => n.kind === 'part' && userClamps.get().includes(n.key)), expanded = () => plan().locked || searchForcesActivityExpand() || (props.activityChoice ?? choice.get()), agents = () => plan().active ? plan().header.agents.active : plan().header.agents.all;
  const requestOutput = (automatic = false, retryErrorsOnly = false) => { if (!props.current() || plan().active || !props.activityMaterialization) return; const prev = requested.get(), ids = unique([...prev, ...plan().materializationMessageIDs]); if (!requested.has() || ids.length !== prev.length) requested.set(ids); void props.activityMaterialization.request(ids, { automatic, retryErrorsOnly }); };
  const fill = () => props.activityMaterialization?.state(requested.get());
  effect(() => { const shouldFill = expanded() && !plan().active && props.current(); plan().materializationMessageIDs; if (shouldFill) untracked(() => requestOutput(true)); });
  const restart = () => isRestartNotice(nativeMessageEntry(props.row.head).info), activityHeader = () => plan().hasActivity && (!plan().locked || plan().compaction), activityNodes = () => plan().hasActivity && expanded() ? plan().activity : [], inlineVisible = () => !plan().foldInline || expanded(), fillVisible = () => plan().hasActivity && expanded() && !activityNodes().length && (fill()?.loading || fill()?.empty);
  // Smoothly collapse live-expanded Activity when a turn auto-settles so List contentHeight and the scrollbar
  // glide rather than jumping in a single frame. Manual toggles remain immediate.
  const ACTIVITY_COLLAPSE_DURATION_MS = 300, ACTIVITY_HEADER_HEIGHT = 32;
  // Keep the live keyed subtree mounted through settlement. Only the clip changes per frame.
  const renderedActivity = signal<NativeBodyNode[]>([]);
  const collapseState = signal<{ height: number; opacity: number } | null>(null);
  let activityMeasuredHeight = 0, lastTrackedTurnID = '', wasLiveExpanded = false;
  let collapseFrame: number | undefined, collapseNotified = false;
  const stopActivityCollapse = (keepNodes = false) => {
    if (collapseFrame !== undefined) { cancelAnimationFrame(collapseFrame); collapseFrame = undefined; }
    if (!keepNodes && untracked(renderedActivity).length) renderedActivity.set([]);
    if (untracked(collapseState) !== null) collapseState.set(null);
    if (collapseNotified) { collapseNotified = false; props.onActivityCollapsingChange?.(false); }
  };
  cleanup(() => stopActivityCollapse());
  effect(() => {
    const id = turnID(), currentPlan = plan(), isExpanded = expanded(), userChoice = props.activityChoice;
    const canAnimate = props.current() && !reduceMotion() && !androidMotionInFlight();
    untracked(() => {
      if (id !== lastTrackedTurnID) {
        stopActivityCollapse();
        lastTrackedTurnID = id;
        activityMeasuredHeight = 0;
        wasLiveExpanded = false;
      }
      if (currentPlan.hasActivity && isExpanded) {
        if (collapseState() !== null) stopActivityCollapse(true);
        renderedActivity.set(currentPlan.activity);
        if (currentPlan.locked || currentPlan.active) wasLiveExpanded = true;
        return;
      }
      if (currentPlan.hasActivity && !isExpanded && wasLiveExpanded && userChoice === undefined && !currentPlan.locked && !currentPlan.active) {
        wasLiveExpanded = false;
        const startHeight = Math.max(0, activityMeasuredHeight - ACTIVITY_HEADER_HEIGHT);
        if (!canAnimate || startHeight < 4 || !renderedActivity().length) { stopActivityCollapse(); return; }
        const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
        if (!collapseNotified) { collapseNotified = true; props.onActivityCollapsingChange?.(true); }
        collapseState.set({ height: startHeight, opacity: 1 });
        const step = () => {
          collapseFrame = undefined;
          if (turnID() !== id || !props.current() || reduceMotion() || androidMotionInFlight()) { stopActivityCollapse(); return; }
          const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
          const progress = Math.min(1, Math.max(0, (now - startedAt) / ACTIVITY_COLLAPSE_DURATION_MS));
          const eased = 1 - Math.pow(1 - progress, 3);
          const nextHeight = Math.max(0, Math.round(startHeight * (1 - eased)));
          const nextOpacity = Math.max(0, 1 - Math.min(1, progress * 1.35));
          if (progress >= 1 || nextHeight <= 0) { stopActivityCollapse(); return; }
          collapseState.set({ height: nextHeight, opacity: nextOpacity });
          collapseFrame = requestAnimationFrame(step);
        };
        collapseFrame = requestAnimationFrame(step);
        return;
      }
      wasLiveExpanded = false;
      if (!currentPlan.hasActivity || !canAnimate || userChoice !== undefined || !collapseNotified) stopActivityCollapse();
    });
  });
  const isMarkdown = (n: NativeBodyNode | undefined) => n?.kind === 'part' && (n.part.source.type === 'text' || n.part.source.type === 'reasoning' && nativeAppearance.current()?.collapsibleThinkingBlocks === false);
  const firstMarkdown = () => props.hasTurnHeader && !restart() && !activityHeader() && !activityNodes().length && !fillVisible() && inlineVisible() && isMarkdown(plan().inline[0]);
  const hasRenderedBody = () => restart() || activityHeader() || activityNodes().length > 0 || fillVisible() || (inlineVisible() && plan().inline.length > 0);
  const replyChromeInset = () => !props.trailingReplyChrome || !hasRenderedBody() ? 0 : (inlineVisible() && plan().inline.at(-1) ? (isMarkdown(plan().inline.at(-1)) ? 4 : 0) : (fillVisible() || activityNodes().length > 0 || activityHeader() ? 0 : 4));
  return <View testID={`turn-body-${props.row.key}`} class={props.row.head.role === 'assistant' || restart() ? '' : 'gap-2'} style={{ paddingTop: firstMarkdown() ? 6 : 0, paddingBottom: replyChromeInset() }}>
    <If when={restart()}><View testID={`restart-notice-${props.row.key}`} class="py-1.5 flex-row items-center gap-1.5"><View class="h-5 items-center justify-center"><Icon name="restart" size={14} color={token('muted-foreground')} /></View><Text class="text-muted-foreground shrink min-w-0" style={metaStyle({ lineHeight: Math.max(20, nativeChatTextStyle('meta').fontSize ?? 13), numberOfLines: 1 })}>{t('chat.response.continuingAfterRestart')}</Text></View></If>
    <If when={plan().hasActivity}>
      <If when={activityHeader()}><Button testID={`body-activity-${props.row.key}`} class={`my-1 -mx-2 px-2 ${rowToggleBtn}`} hitSlop={8} accessibilityLabel={t(expanded() ? 'chat.activity.collapseAria' : 'chat.activity.expandAria')} disabled={plan().locked} onPress={() => { if (!props.current() || plan().locked) return; if (!expanded()) requestOutput(); if (props.onToggleActivity) props.onToggleActivity(turnID(), !expanded()); else choice.set(!expanded()); }}>
        <If when={plan().compaction}><Icon name="fold-vertical" size={14} color={nativeToolPaletteTokens()?.icon ?? token('muted-foreground')} /></If>
        <NativeShimmerText class={plan().compaction && platform?.desktop === true ? 'text-muted-foreground font-semibold' : 'text-muted-foreground'} active={plan().active} text={plan().compaction ? t(plan().active ? 'chat.activity.compacting' : 'chat.activity.compactionCompleted') : plan().durationMs !== undefined ? t('chat.activity.completed', { duration: formatActivityDuration(plan().durationMs!) }) : t('chat.activity.completedStatus')} shimmerBaseColor={plan().compaction && plan().active ? (nativeAgentPaletteTokens()['--status-info'] ?? nativeToolPaletteTokens()?.mutedForeground) : nativeToolPaletteTokens()?.mutedForeground} highlightColor={nativeToolPaletteTokens()?.foreground} style={{
          ...(plan().compaction ? (platform?.desktop === true ? nativeChatTextStyle('uiLabel') : nativeToolLabelStyle()) : summaryStyle()),
          color: plan().compaction ? (plan().active ? nativeAgentPaletteTokens()['--status-info'] : (nativeToolPaletteTokens()?.foreground ?? token('foreground'))) : (nativeToolPaletteTokens()?.mutedForeground ?? token('muted-foreground')),
          opacity: plan().compaction && !plan().active ? 0.85 : undefined, flexShrink: 1, minWidth: 0, numberOfLines: 1,
        }} current={props.current} />
        <If when={!plan().locked && !plan().compaction}><NativeToolChevron testID={`body-activity-arrow-${props.row.key}`} expanded={expanded()} /></If>
        <If when={plan().compaction && !plan().active && plan().durationMs !== undefined}><Text class="text-muted-foreground" style={metaStyle({ color: nativeToolPaletteTokens()?.mutedForeground ?? token('muted-foreground') })}>{formatActivityDuration(plan().durationMs!)}</Text></If>
        <If when={agents().length > 0 || plan().header.diffs.added > 0 || plan().header.diffs.removed > 0 || (!plan().locked && plan().compaction)}><View class="flex-1" /></If>
        <If when={agents().length > 0}><View testID={`activity-agents-${props.row.key}`} class="flex-row items-center gap-1.5" style={{ maxWidth: activityAgentsMaxWidth(props) }}><NativeAgentAvatarStack items={agents().slice(0, 2).map(s => ({ key: s, seed: s, testID: `activity-agent-${s}` }))} size={12} radius={3} ringWidth={2} overlap={-6} ringColor={String(token('background'))} /><Text class="text-muted-foreground" style={metaStyle({ color: nativeToolPaletteTokens()?.mutedForeground ?? token('muted-foreground'), numberOfLines: 1, flexShrink: 1 })}>{t(plan().active ? 'chat.activity.agentsWorking' : 'chat.activity.agentsInvolved', { count: agents().length })}</Text></View></If>
        <NativeDiffCounts added={plan().header.diffs.added} removed={plan().header.diffs.removed} style={nativeChatTextStyle('meta')} slashColor={nativeToolPaletteTokens()?.description} gap />
        <If when={!plan().locked && plan().compaction}><NativeToolChevron testID={`body-activity-arrow-${props.row.key}`} expanded={expanded()} size={12} /></If>
      </Button></If>
      <If when={renderedActivity().length > 0}>
        <View testID={collapseState() ? `body-activity-collapsing-${props.row.key}` : undefined}
          style={collapseState() ? { ...collapseState()!, overflow: 'hidden', pointerEvents: 'none' } : undefined}
          accessibilityElementsHidden={!!collapseState()}>
          <View style={{ flexShrink: 0 }} onLayout={event => { if (event.bounds.size.height > 0) activityMeasuredHeight = event.bounds.size.height; }}>
            <Nodes nodes={renderedActivity()} body={props} inActivity replyNodes={replyNodes()} />
          </View>
        </View>
      </If>
      <If when={fillVisible()}><View testID={`activity-fill-${props.row.key}`} class="min-h-9 flex-row items-center gap-2"><If when={fill()?.loading} else={<Text style={{ ...nativeChatTextStyle('meta'), color: token('muted-foreground') }}>{t('chat.toolOutputDialog.noOutputProduced')}</Text>}><NativeToolOrb current={props.current} /></If></View></If>
    </If>
    <If when={inlineVisible()}><If when={userAttachments()} else={<Nodes nodes={plan().inline} body={props} filesHidden={filesHidden()} onClamp={setUserClamp} replyNodes={replyNodes()} />}>{g => <><SessionUserAttachmentsBubble body={props} texts={g().texts} files={g().files} filesHidden={filesHidden()} onClamp={setUserClamp} /><Nodes nodes={g().remaining} body={props} replyNodes={replyNodes()} /></>}</If></If>
    <If when={!props.target.remote && !!props.autoRead && !!props.autoReadScope && props.autoRead.state().running}><NativeAutoReadBody autoRead={props.autoRead!} scope={props.autoReadScope!} sessionID={props.target.id} row={props.row} plan={plan()} streaming={props.streaming === true} /></If>
  </View>;
}
