import { cleanup, computed, effect, lifecycle, reduceMotion, Scroll, signal, Text, token, untracked, View, windowSize, type JSX, type Signal, type ViewRef } from 'nsh';
import { Button, type TextViewImage, type TextViewRef } from 'nsh/base';
import { chatPressFeedback } from './chat-haptics';
import { nativeAppearance, nativeAgentPaletteTokens, nativeChatTextStyle, nativeToolPaletteTokens, nativeToolRailStyle } from './appearance';
import { t } from './i18n';
import { record, text, type ChatTarget, type Row } from './model';
import { Icon } from './Icon';
import { NativeToolChevron, NativeToolOrb, NativeToolRow, nativeToolLabelStyle, type NativeToolRowProps } from './transcript-tools';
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
import { NativeAgentAvatar } from './chat-identity';
import { NativeFlipUpText, NativeShimmerText } from './text-motion';
import type { ActivityMaterialization } from './transcript-materialization';
import { AssistantTextBubble, assistantContactTextStyle } from './assistants-bubble';
import { NativeConversationMessageText, NativeMessageText, NativeMessageReference } from './message-text';
import { nativeMessageReferenceContext } from './message-references';
import { NativeAttachmentCard } from './attachment-card';
import { NativeImageLoadingPlaceholder } from './image-loading-placeholder';
import type { NativeMessageImageGallery } from './native-image-preview';
import { nativeAttachmentImage } from './attachment-presentation';
import { isCodeSelectionFilePart } from '../ui/src/components/chat/attachmentCitations';
import { NativeVirtualRows } from './virtual-rows';
import { nativeSessionUserBubbleClass, nativeSessionUserBubbleStyle, type createNativeSendFlight } from './assistants-send-flight';
import { createSendFlightLayoutGate } from './send-flight-plan';

type ProcessNode = Extract<NativeBodyNode, { kind: 'process' }>;
type ToolGroupNode = Extract<NativeBodyNode, { kind: 'process' | 'skill' }>;
type AgentGroupNode = Extract<NativeBodyNode, { kind: 'agents' }>;
export function createNativeCompactionDisclosure() {
  const expanded = signal<ReadonlySet<string>>(new Set());
  return {
    expanded: (id: string) => expanded().has(id),
    toggle: (id: string) => {
      const next = new Set(expanded());
      if (next.has(id)) next.delete(id);
      else next.add(id);
      expanded.set(next);
    },
  };
}

type BodyProps = Omit<NativeToolRowProps, 'tool' | 'onOpenDiff' | 'materializeReadImage' | 'materializeTool' | 'disclosure' | 'agentGroup'> & {
  speech?: import('./speech').NativeSpeech;
  speechFollow?: ReturnType<typeof import('./speech').createNativeSpeechFollow>;
  onOpenDiff?: (path: string | undefined, target: ChatTarget, messageID: string, files: NativeToolFile[]) => void;
  autoRead?: NativeAutoRead;
  autoReadScope?: string;
  streaming?: boolean;
  row: NativeBodyRow;
  live?: boolean;
  hasTurnHeader?: boolean;
  trailingReplyChrome?: boolean;
  collapsibleUserMessages?: boolean | null;
  activityChoice?: boolean;
  activityMaterialization?: ActivityMaterialization;
  onToggleActivity?: (turnID: string, expanded: boolean) => void;
  compactionDisclosure?: ReturnType<typeof createNativeCompactionDisclosure>;
  renderCard: (card: Row) => JSX.Element;
  contactBot?: Row;
  sendFlight?: Pick<ReturnType<typeof createNativeSendFlight>, 'hidesBubble' | 'destination' | 'textTranslation'>;
  onOpenAttachment?: (file: Row) => void;
  stagedAttachmentPreview?: boolean;
  /** Delivery mark beside the row's own user bubble. */
  userSendState?: 'sending' | 'failed';
  onRetrySend?: () => void;
  onOpenSkill?: (name: string) => void;
  onOpenLink?: (href: string) => void;
  onQuoteSelection?: (source: TextViewRef, text: string) => void;
  imageGallery?: (messageID: string) => NativeMessageImageGallery;
  retained?: NativeRetainedState;
};
/** Row state by key, outliving the virtualized rows that show it. A chat owns one, so it also survives whole turns leaving the List. */
export type NativeRetainedState = <T>(key: string, create: () => Signal<T>) => Signal<T>;
const maxRetainedRowStates = 512;
export function createNativeRetainedState(limit = maxRetainedRowStates): NativeRetainedState {
  const states = new Map<string, Signal<unknown>>();
  return <T,>(key: string, create: () => Signal<T>) => {
    const existing = states.get(key) as Signal<T> | undefined;
    if (existing) {
      states.delete(key);
      states.set(key, existing as Signal<unknown>);
      return existing;
    }
    const fresh = create();
    const retain = () => {
      states.delete(key);
      states.set(key, wrapped as Signal<unknown>);
      if (states.size > limit) {
        const oldest = states.keys().next().value;
        if (oldest !== undefined) states.delete(oldest);
      }
    };
    const wrapped = Object.assign(() => fresh(), {
      set(value: T) { retain(); fresh.set(value); },
      update(fn: (value: T) => T) { retain(); fresh.update(fn); },
    }) as Signal<T>;
    return wrapped;
  };
}
function imageGalleryOrder(body: BodyProps, part: NativeBodyPart) {
  const message = body.row.messages.find(message => message.id === part.messageID);
  return message ? nativeMessageEntry(message).parts.findIndex(entry => entry.id === part.projection.id) : 0;
}
function markdownLinks(body: BodyProps) {
  return body.target.remote || body.onOpenLink ? 'report' : 'open';
}
function markdownOptions(body: BodyProps, streaming = true) {
  return body.target.remote ? { ...nativeRemoteTranscriptMarkdownOptions, links: !!body.onOpenLink, streaming } : { streaming };
}
function openMarkdownLink(body: BodyProps, href: string) {
  body.onOpenLink?.(href);
}
function summary(node: ProcessNode) {
  return PROCESS_TOOL_COUNT_ORDER.filter(key => node.counts[key] > 0).map(key => {
    const count = node.counts[key];
    switch (key) {
      case 'search': return t(count === 1 ? 'chat.contextGroup.searchSingle' : 'chat.contextGroup.searchPlural', { count });
      case 'read': return t(count === 1 ? 'chat.contextGroup.readSingle' : 'chat.contextGroup.readPlural', { count });
      case 'list': return t(count === 1 ? 'chat.contextGroup.listSingle' : 'chat.contextGroup.listPlural', { count });
      case 'edit': return t(count === 1 ? 'chat.usedGroup.editSingle' : 'chat.usedGroup.editPlural', { count });
      case 'command': return t(count === 1 ? 'chat.usedGroup.commandSingle' : 'chat.usedGroup.commandPlural', { count });
      default: return t(count === 1 ? 'chat.usedGroup.otherSingle' : 'chat.usedGroup.otherPlural', { count });
    }
  }).join(', ');
}
function DiffTotals(props: { added: number; removed: number }) {
  return <If when={props.added > 0 || props.removed > 0}><View class="flex-row items-center gap-0.5">
    <If when={props.added > 0}><Text class="text-success" style={nativeChatTextStyle('meta')}>+{props.added}</Text></If>
    <If when={props.added > 0 && props.removed > 0}><Text class="text-muted-foreground" style={{ ...nativeChatTextStyle('meta'), color: nativeToolPaletteTokens()?.description }}>/</Text></If>
    <If when={props.removed > 0}><Text class="text-destructive" style={nativeChatTextStyle('meta')}>-{props.removed}</Text></If>
  </View></If>;
}
function ToolGroup(props: { node: ToolGroupNode; body: BodyProps }) {
  const create = () => signal(false);
  const expandedSignal = computed(() => props.body.retained?.(`group:${props.node.key}`, create) ?? create());
  const expanded = () => expandedSignal()();
  const palette = nativeToolPaletteTokens;
  const skill = () => props.node.kind === 'skill';
  const description = () => {
    const node = props.node;
    if (node.kind === 'process') return summary(node);
    const { joinedVisible, hiddenCount, visibleNames } = node.names;
    return hiddenCount > 0 ? t('chat.skillGroup.summaryOverflow', {
      names: joinedVisible,
      count: hiddenCount,
      total: visibleNames.length + hiddenCount,
    }) : joinedVisible;
  };
  const diffs = () => props.node.kind === 'process' ? props.node.diffs : undefined;
  return <View>
    <Button testID={`body-${props.node.key}`} class="min-h-6 py-0.5 flex-row items-center gap-1.5 rounded-lg active:bg-foreground/6" hitSlop={8}
      accessibilityLabel={t(skill() ? expanded() ? 'chat.skillGroup.collapseAria' : 'chat.skillGroup.expandAria' : expanded() ? 'chat.usedGroup.collapseAria' : 'chat.usedGroup.expandAria')}
      onPress={() => { if (props.body.current()) { chatPressFeedback(); expandedSignal().set(!expanded()); } }}>
      <View class="items-center justify-center" style={{ width: 16, height: 16 }}><If when={props.node.active} else={<Icon name={skill() ? 'book' : 'search'} size={13} color={palette()?.icon ?? token('muted-foreground')} />}><NativeToolOrb current={props.body.current} color={palette()?.icon} /></If></View>
      <NativeShimmerText testID={`body-${props.node.key}-${props.node.active ? 'active' : 'settled'}`} class="text-muted-foreground font-medium" active={props.node.active}
        text={t(skill() ? 'chat.tools.display.skill' : props.node.active ? 'chat.usedGroup.running' : 'chat.usedGroup.used')} style={{ ...nativeToolLabelStyle(), color: palette()?.title, flexShrink: 0 }} current={props.body.current} />
      <NativeFlipUpText class="flex-1 min-w-0" active={props.node.active} text={description()} current={props.body.current}
        style={{ ...nativeToolLabelStyle(), color: palette()?.description ?? token('muted-foreground'), numberOfLines: 1 }} />
      <DiffTotals added={diffs()?.added ?? 0} removed={diffs()?.removed ?? 0} />
      <NativeToolChevron expanded={expanded()} />
    </Button>
    <If when={expanded()}><View class="ml-2 pl-3 pt-2 border-l gap-2" style={nativeToolRailStyle()}>
      <NativeVirtualRows each={props.node.parts} rowKey={part => part.key} estimatedHeight={24} gap={8}>{part => <Tool part={part()} body={props.body} />}</NativeVirtualRows>
    </View></If>
  </View>;
}
/** Parallel subagents read as one delegation: a counted header over rail-indented rows, open by default. */
function AgentGroup(props: { node: AgentGroupNode; body: BodyProps }) {
  const create = () => signal(true);
  const expandedSignal = computed(() => props.body.retained?.(`group:${props.node.key}`, create) ?? create());
  const expanded = () => expandedSignal()();
  const palette = nativeToolPaletteTokens;
  // Child identity, not call count: a resumed call to the same child paints one face.
  const members = computed(() => {
    const byID = new Map<string, { id: string; seed?: string; busy: boolean }>();
    for (const part of props.node.parts) {
      const details = nativeToolDetails(part.source), id = details.sessionID || part.key;
      const busy = !['error', 'failed'].includes(details.status) && (details.active || !props.body.target.remote && !!details.sessionID && props.body.childExecuting?.(details.sessionID) === true);
      const known = byID.get(id);
      if (known) known.busy ||= busy;
      else byID.set(id, { id, seed: details.sessionID || details.agent, busy });
    }
    return [...byID.values()];
  });
  const busyCount = () => members().filter(member => member.busy).length;
  const label = () => t(busyCount() > 0 ? 'chat.activity.agentsWorking' : 'chat.activity.agentsInvolved', { count: busyCount() > 0 ? busyCount() : members().length });
  return <View>
    <Button testID={`body-${props.node.key}`} class="min-h-6 py-0.5 flex-row items-center gap-1.5 rounded-lg active:bg-foreground/6" hitSlop={8}
      accessibilityLabel={t(expanded() ? 'chat.usedGroup.collapseAria' : 'chat.usedGroup.expandAria')}
      onPress={() => { if (props.body.current()) { chatPressFeedback(); expandedSignal().set(!expanded()); } }}>
      <View class="items-center justify-center" style={{ width: 16, height: 16 }}><If when={busyCount() > 0} else={<Icon name="ai-agent" size={14} color={palette()?.icon ?? token('muted-foreground')} />}><NativeToolOrb current={props.body.current} color={palette()?.icon} /></If></View>
      <NativeShimmerText testID={`body-${props.node.key}-${busyCount() > 0 ? 'active' : 'settled'}`} class="text-muted-foreground font-medium" active={busyCount() > 0}
        text={label()} style={{ ...nativeToolLabelStyle(), color: palette()?.title, flexShrink: 1, minWidth: 0, numberOfLines: 1 }} current={props.body.current} />
      <View class="flex-1" />
      <If when={!expanded()}><View class="flex-row gap-0.5"><Each of={members().slice(0, 3)} key={member => member.id}>{member => <NativeAgentAvatar name={member().seed} size={12} />}</Each></View></If>
      <NativeToolChevron expanded={expanded()} />
    </Button>
    <If when={expanded()}><View class="ml-2 pl-3 pt-2 border-l gap-2" style={nativeToolRailStyle()}>
      <NativeVirtualRows each={props.node.parts} rowKey={part => part.key} estimatedHeight={24} gap={8}>{part => <Tool part={part()} body={props.body} agentGroup />}</NativeVirtualRows>
    </View></If>
  </View>;
}
function Tool(props: { part: NativeBodyPart; body: BodyProps; agentGroup?: boolean }) {
  async function materializeReadImage() {
    const messageID = props.part.messageID, partID = props.part.source.id;
    if (typeof partID !== 'string' || !partID) return;
    await props.body.activityMaterialization?.request([messageID]);
    return props.body.row.messages.find(message => message.id === messageID)?.content?.find(part => part.id === partID && part.slim !== true);
  }
  async function materializeTool() {
    await props.body.activityMaterialization?.request([props.part.messageID]);
  }
  const disclosure = computed(() => props.body.retained?.(`tool:${props.part.key}`, () => signal(false)));
  return <NativeToolRow disclosure={disclosure()} tool={props.part.source} target={props.body.target} current={props.body.current} childExecuting={props.body.childExecuting} agentGroup={props.agentGroup}
    onOpenChat={target => props.body.onOpenChat?.(target)} onOpenFile={props.body.onOpenFile}
    onOpenReadImageFile={props.body.onOpenReadImageFile} materializeReadImage={props.body.activityMaterialization ? materializeReadImage : undefined}
    materializeTool={props.body.activityMaterialization ? materializeTool : undefined}
    onOpenLink={props.body.onOpenLink}
    onOpenDiff={(path, target, files) => props.body.onOpenDiff?.(path, target, props.part.messageID, files)}
    onError={props.body.onError} />;
}
function Reasoning(props: { part: NativeBodyPart; body: BodyProps; inActivity: boolean }) {
  const presentation = computed(() => nativeReasoningPresentation(text(props.part.source.text), nativeAppearance.current()?.collapsibleThinkingBlocks, props.inActivity));
  return <If when={!!presentation().content.trim()}>
    <If when={presentation().collapsible} else={<NativeMessageText testID={`body-part-${props.part.key}`} markdown={presentation().content} selectable links={markdownLinks(props.body)} onLinkPress={event => openMarkdownLink(props.body, event.url)} options={markdownOptions(props.body)}
      current={props.body.current} renderImage={image => <MarkdownImage image={image} body={props.body} part={props.part} />}
      class="text-muted-foreground" style={nativeChatTextStyle('markdown')} styles={nativeTranscriptMarkdownStyles('assistant', false, token('muted-foreground'))} codeBlockActions={[{ id: 'copy' }]} />}>
      <CollapsibleReasoning part={props.part} body={props.body} content={presentation().content} />
    </If>
  </If>;
}
function CollapsibleReasoning(props: { part: NativeBodyPart; body: BodyProps; content: string }) {
  const palette = nativeToolPaletteTokens;
  const content = () => props.content;
  const preview = computed(() => getReasoningSummary(content()));
  const streaming = () => nativeAppearance.current()?.chatRenderMode === 'live' && props.body.streaming === true && props.part.messageID === props.body.row.tail.id && typeof record(props.part.source.time).end !== 'number';
  const create = () => signal<{ key: string; expansion: ReasoningExpansionState }>({ key: props.part.key, expansion: initialReasoningExpansion(undefined, streaming()) });
  const choiceSignal = computed(() => props.body.retained?.(`reasoning:${props.part.key}`, create) ?? create());
  effect(() => {
    const key = props.part.key, active = streaming(), choice = choiceSignal();
    untracked(() => {
      const previous = choice();
      const next = previous.key === key ? reconcileReasoningExpansion(previous.expansion, active) : initialReasoningExpansion(undefined, active);
      if (previous.key !== key || previous.expansion !== next) choice.set({ key, expansion: next });
    });
  });
  const expanded = () => choiceSignal()().key === props.part.key && choiceSignal()().expansion.expanded;
  const body = () => <NativeMessageText testID={`body-part-${props.part.key}`} markdown={content()} selectable links={markdownLinks(props.body)} onLinkPress={event => openMarkdownLink(props.body, event.url)} options={markdownOptions(props.body)}
    current={props.body.current} renderImage={image => <MarkdownImage image={image} body={props.body} part={props.part} />}
    class="text-muted-foreground" style={nativeChatTextStyle('markdown')} styles={nativeTranscriptMarkdownStyles('assistant', false, token('muted-foreground'))} codeBlockActions={[{ id: 'copy' }]} />;
  return <If when={!!content()}><View class="py-1">
    <Button testID={`body-reasoning-${props.part.key}`} class="min-h-6 py-0.5 flex-row items-center gap-1.5 rounded-lg active:bg-foreground/6" hitSlop={8}
      accessibilityLabel={t(expanded() ? 'chat.reasoningTrace.collapseAria' : 'chat.reasoningTrace.expandAria')}
      onPress={() => { if (props.body.current()) { chatPressFeedback(); choiceSignal().set({ key: props.part.key, expansion: { expanded: !expanded(), source: 'user' } }); } }}>
      <Icon name={expanded() ? 'arrow-down-s' : 'brain-ai-3'} size={14} color={palette()?.icon ?? token('muted-foreground')} />
      <NativeShimmerText class="text-muted-foreground font-medium" active={streaming()} text={t(streaming() || expanded() ? 'chat.reasoningTrace.thinking' : 'chat.reasoningTrace.thought')} style={{ ...nativeToolLabelStyle(), color: palette()?.title, flexShrink: 0 }} current={props.body.current} />
      <If when={!streaming() && !expanded()}><Text class="text-muted-foreground flex-1" style={{ ...nativeToolLabelStyle(), color: palette()?.description, opacity: 0.8, minWidth: 0, numberOfLines: 1 }}>{preview()}</Text></If>
    </Button>
    <If when={expanded()}><View class="ml-2 pl-3 border-l pt-0.5 pb-1" style={nativeToolRailStyle()}>
      <If when={streaming()} else={<Scroll style={{ maxHeight: 320 }}>{body()}</Scroll>}>{body()}</If>
    </View></If>
  </View></If>;
}
type UserClamp = (key: string, value: boolean) => void;
function MarkdownImage(props: { image: TextViewImage; body: BodyProps; part?: NativeBodyPart; messageID?: string }) {
  return <NativeAttachmentCard file={{ type: 'file', url: props.image.src, filename: props.image.alt, mime: 'image/*' }}
    target={props.body.target} current={props.body.current} messageGallery={props.body.imageGallery?.(props.part?.messageID ?? props.messageID ?? '')}
    galleryOrder={props.part ? imageGalleryOrder(props.body, props.part) : 0} />;
}
function collapsePreference(props: BodyProps): boolean | null {
  if (props.collapsibleUserMessages !== undefined) return props.collapsibleUserMessages;
  const snapshot = nativeAppearance.current();
  if (!snapshot || !('collapsibleUserMessages' in snapshot)) return null;
  return typeof snapshot.collapsibleUserMessages === 'boolean' ? snapshot.collapsibleUserMessages : null;
}
function UserText(props: { part: NativeBodyPart; body: BodyProps; enabled: boolean; current: () => boolean; onClamp: UserClamp; onFlightReady?: (key: string) => void }) {
  const choice = signal<{ key: string; expanded: boolean } | null>(null);
  const measured = signal<{ key: string; height: number } | null>(null);
  const expanded = () => props.enabled && choice()?.key === props.part.key && choice()!.expanded;
  const limit = () => { const height = nativeChatTextStyle('user').lineHeight; return height === undefined ? undefined : height * 10; };
  const overflow = () => {
    const value = measured(), height = limit();
    return value?.key === props.part.key && height !== undefined && value.height > height + .5;
  };
  const clamped = () => props.enabled && !expanded();
  const preview = () => clamped() && overflow();
  effect(() => {
    if (!props.enabled) untracked(() => choice.set(null));
    const key = props.part.key, hidden = preview();
    untracked(() => props.onClamp(key, hidden));
  });
  return <View style={{ position: 'relative', paddingBottom: expanded() ? 12 : 0 }}>
    <View testID={`user-text-viewport-${props.part.key}`} style={{ maxHeight: clamped() ? limit() : undefined, overflow: clamped() ? 'hidden' : 'visible' }}>
      <NativeConversationMessageText testID={`body-part-${props.part.key}`} markdown={text(props.part.source.text)} selectable onQuoteSelection={props.body.onQuoteSelection} links={markdownLinks(props.body)} onLinkPress={event => openMarkdownLink(props.body, event.url)} options={markdownOptions(props.body, false)}
        referenceContext={nativeMessageReferenceContext(props.body.row.messages.find(message => message.id === props.part.messageID) ? nativeMessageEntry(props.body.row.messages.find(message => message.id === props.part.messageID)!).parts : [], text(props.part.source.text))}
        onOpenSkill={props.body.target.remote ? undefined : props.body.onOpenSkill}
        onOpenReferenceFile={!props.body.target.remote && props.body.onOpenFile ? path => { if (!props.body.target.remote) props.body.onOpenFile?.(path, props.body.target); } : undefined}
        current={props.current} renderImage={image => <MarkdownImage image={image} body={props.body} part={props.part} />}
        class="text-foreground" style={{ ...nativeChatTextStyle('user'), flexShrink: 0 }} styles={nativeTranscriptMarkdownStyles('user', clamped())}
        onLayout={props.enabled || props.onFlightReady ? event => {
          const height = event.bounds.size.height;
          if (!(height > 0)) return;
          const key = props.part.key;
          measured.set({ key, height });
          if (!preview()) props.onFlightReady?.(key);
        } : undefined}
        codeBlockActions={[{ id: 'copy' }]} />
      <If when={preview()}><View accessible={false} accessibilityElementsHidden style={{ position: 'absolute', bottom: 0, left: 0, right: 0,
        height: nativeChatTextStyle('user').lineHeight, pointerEvents: 'none',
        backgroundImage: `linear-gradient(to bottom, transparent, ${nativeSessionUserBubbleStyle().backgroundColor ?? token('chat-user')})` }} /></If>
    </View>
    <If when={preview()}><Button testID={`user-show-more-${props.part.key}`} class="min-h-0 flex-row items-center gap-1" style={{ alignSelf: 'flex-start' }}
      accessibilityLabel={t('chat.message.userText.showMore')} onPress={() => { if (props.current()) choice.set({ key: props.part.key, expanded: true }); }}>
      <Text class="text-muted-foreground" style={{ ...nativeChatTextStyle('user'), color: token('muted-foreground') }}>{t('chat.message.userText.showMore')}</Text>
      <View style={{ width: 14, height: 14, flexShrink: 0 }} onLayout={props.onFlightReady ? () => props.onFlightReady?.(props.part.key) : undefined}><Icon name="arrow-down-s" size={14} /></View>
    </Button></If>
    <If when={expanded()}><Button testID={`user-collapse-${props.part.key}`} class="min-h-0 min-w-0 bg-card rounded-sm items-center justify-center" style={{ position: 'absolute', top: 0, right: 0, width: 18, height: 18, padding: 2 }} hitSlop={8}
      accessibilityLabel={t('chat.message.userText.collapseAria')} onPress={() => { if (props.current()) choice.set({ key: props.part.key, expanded: false }); }}>
      <Icon name="arrow-up-s" size={14} />
    </Button></If>
  </View>;
}
function AttachmentPart(props: { part: NativeBodyPart; body: BodyProps; messageThumbnail?: boolean }) {
  const slim = () => props.part.source.slim === true;
  const image = () => nativeAttachmentImage(props.part.source);
  const ids = () => [props.part.messageID];
  const fill = () => props.body.activityMaterialization?.state(ids());
  effect(() => {
    if (slim() && props.body.current() && props.body.activityMaterialization) untracked(() => {
      void props.body.activityMaterialization?.request(ids(), { automatic: true });
    });
  });
  return <If when={slim()} else={<NativeAttachmentCard file={props.part.source} target={props.body.target} current={props.body.current} messageThumbnail={props.messageThumbnail}
    stagedAttachmentPreview={props.body.stagedAttachmentPreview}
    messageGallery={props.body.imageGallery?.(props.part.messageID)} galleryOrder={imageGalleryOrder(props.body, props.part)}
    onOpen={props.body.onOpenAttachment ? () => props.body.onOpenAttachment?.(props.part.source) : undefined} />}>
    <View testID="message-attachment-materializing" class={`items-center justify-center ${props.messageThumbnail && image() ? 'w-24 max-w-full overflow-hidden rounded-lg border border-border/40 bg-muted/10' : 'w-full overflow-hidden rounded-xl bg-secondary'}`} style={{ height: image() ? props.messageThumbnail ? 96 : 160 : 44 }}>
      <If when={image() && props.body.current() && !!props.body.activityMaterialization && !fill()?.failed && !fill()?.empty}>
        <NativeImageLoadingPlaceholder active={props.body.current()} />
      </If>
      <If when={!image() || fill()?.failed || fill()?.empty}>
        <Text class="text-xs text-muted-foreground">{fill()?.loading ? '' : t('mobile.files.error.readUnavailable')}</Text>
        <If when={!fill()?.loading && !!props.body.activityMaterialization}><Button class="min-h-8 px-2" onPress={() => { if (props.body.current()) void props.body.activityMaterialization?.request(ids()); }}><Text class="text-xs text-foreground">{t('chat.questionDelegate.retry')}</Text></Button></If>
      </If>
    </View>
  </If>;
}
function visibleAttachment(part: NativeBodyPart) {
  return part.source.type === 'file' && !isCodeSelectionFilePart({ filename: text(part.source.filename), mime: text(part.source.mime) });
}

const userSendSpinnerDelay = 400;
/** WeChat-style mark left of an outgoing bubble: a delayed spinner while it is delivered, a red badge that resends after a failure. */
function UserSendMark(props: { body: BodyProps; messageID: string }) {
  const state = () => props.body.row.head.id === props.messageID ? props.body.userSendState : undefined;
  const spinnerShown = signal(false);
  effect(() => {
    const sending = state() === 'sending';
    untracked(() => spinnerShown.set(false));
    if (!sending) return;
    // Fast sends land before the spinner would flash.
    const timer = setTimeout(() => spinnerShown.set(true), userSendSpinnerDelay);
    cleanup(() => clearTimeout(timer));
  });
  return <>
    <If when={state() === 'failed'}>
      <Button testID={`user-send-retry-${props.messageID}`} class="h-6 w-6 min-h-0 min-w-0 items-center justify-center rounded-full" hitSlop={10}
        accessibilityLabel={t('chat.message.sendFailedRetryAria')} onPress={() => { if (props.body.current()) { chatPressFeedback(); props.body.onRetrySend?.(); } }}>
        <Icon name="error-warning-fill" size={18} color={token('destructive')} />
      </Button>
    </If>
    <If when={state() === 'sending' && spinnerShown()}>
      <View testID={`user-send-pending-${props.messageID}`} accessible accessibilityLabel={t('chat.chatInput.actions.sendingMessageAria')} class="h-6 w-6 items-center justify-center">
        <View class={props.body.current() && lifecycle() === 'active' && !reduceMotion() ? 'animate-spin' : ''}><Icon name="loader-4" size={14} color={token('muted-foreground')} /></View>
      </View>
    </If>
  </>;
}

function SessionUserAttachmentsBubble(props: { body: BodyProps; texts: NativeBodyPart[]; files: NativeBodyPart[]; filesHidden: boolean; onClamp: UserClamp }) {
  const hidden = () => props.body.sendFlight?.hidesBubble(props.body.row.head.id) === true;
  const translation = () => props.body.sendFlight?.textTranslation(props.body.row.head.id);
  const images = computed(() => props.files.filter(part => nativeAttachmentImage(part.source)));
  const otherFiles = computed(() => props.files.filter(part => !nativeAttachmentImage(part.source)));
  let view: ViewRef | null = null;
  const land = () => { if (view) props.body.sendFlight?.destination(props.body.row.head.id, view); };
  return <View class="items-end">
    <View class="flex-row items-center gap-2">
      <UserSendMark body={props.body} messageID={props.body.row.head.id} />
      <View testID="user-attachments-bubble" class={nativeSessionUserBubbleClass}
        ref={hidden() ? next => { view = next; land(); } : undefined} onLayout={hidden() ? land : undefined} accessibilityElementsHidden={hidden()}
        style={{ ...nativeSessionUserBubbleStyle(), width: 'max-content', maxWidth: Math.max(0, windowSize().width - 24) * .85, opacity: hidden() ? 0 : undefined, transform: translation() }}>
        <Each of={props.texts} key={part => part.key}>{part => <UserText part={part()} body={props.body} enabled={collapsePreference(props.body) === true} current={props.body.current} onClamp={props.onClamp} />}</Each>
        <If when={!props.filesHidden}><View class="mt-1.5 gap-1.5">
          <If when={otherFiles().length > 0}><View class="flex-row flex-wrap gap-1.5"><Each of={otherFiles()} key={part => part.key}>{part => <AttachmentPart part={part()} body={props.body} messageThumbnail />}</Each></View></If>
          <If when={images().length > 0}><View testID="user-attachment-grid" class="flex-row flex-wrap gap-2">
            <Each of={images()} key={part => part.key}>{part => <AttachmentPart part={part()} body={props.body} messageThumbnail />}</Each>
          </View></If>
        </View></If>
      </View>
    </View>
  </View>;
}
function Part(props: { part: NativeBodyPart; body: BodyProps; inActivity: boolean; filesHidden: boolean; onClamp: UserClamp; joinedBefore?: boolean; joinedAfter?: boolean }) {
  const contact = () => props.body.target.kind === 'assistant';
  const role = () => nativeMessageRole(props.body.row.head) === 'user' && (!contact() || props.body.row.head.contextRaw?.role !== 'peer') ? 'user' as const : 'assistant' as const;
  const seed = () => text(props.body.contactBot?.avatarSeed) || props.body.target.id;
  const contactStyles = () => {
    const root = assistantContactTextStyle(role() === 'user', seed());
    return { ...nativeTranscriptMarkdownStyles(role()), root, paragraph: { fontSize: root.fontSize, lineHeight: root.lineHeight, marginTop: 0, marginBottom: 7 } };
  };
  const renderImage = (image: TextViewImage) => <MarkdownImage image={image} body={props.body} part={props.part} />;
  const flightHidden = () => role() === 'user' && props.body.sendFlight?.hidesBubble(props.part.messageID) === true;
  const flightTranslation = () => role() === 'user' ? props.body.sendFlight?.textTranslation(props.part.messageID) : undefined;
  const fileFlightHidden = () => !contact() && flightHidden() && !props.body.row.head.text.trim();
  let flightView: ViewRef | null = null;
  const layoutGate = createSendFlightLayoutGate();
  function landFlight() {
    if (!flightView || !flightHidden()) return;
    // A collapsed message's footprint is final only after its disclosure control has laid out.
    if (!layoutGate.ready(props.part.key, props.part.source.type === 'text' && collapsePreference(props.body) === true)) return;
    props.body.sendFlight?.destination(props.part.messageID, flightView);
  }
  function registerFlight(view: ViewRef | null) {
    flightView = view;
    landFlight();
  }
  const createdAt = () => {
    const source = props.body.row.messages.find(message => message.id === props.part.messageID);
    const time = source?.time?.created ?? source?.contextRaw?.createdAt;
    return typeof time === 'number' && Number.isFinite(time) ? time : undefined;
  };
  return <View>
    <If when={props.part.source.type === 'reasoning'}><Reasoning part={props.part} body={props.body} inActivity={props.inActivity} /></If>
    <If when={props.part.source.type === 'text'}>
      <If when={contact()} else={
      <View class={role() === 'user' ? 'flex-row items-center justify-end gap-2' : ''}>
        <If when={role() === 'user'}><UserSendMark body={props.body} messageID={props.part.messageID} /></If>
        <View class={role() === 'user' ? nativeSessionUserBubbleClass : ''}
          testID={role() === 'user' ? 'session-user-text-bubble' : undefined}
          ref={flightHidden() ? registerFlight : undefined} onLayout={flightHidden() ? landFlight : undefined} accessibilityElementsHidden={flightHidden()}
          style={role() === 'user' ? { ...nativeSessionUserBubbleStyle(), width: 'max-content', maxWidth: Math.max(0, windowSize().width - 24) * .85, opacity: flightHidden() ? 0 : undefined, transform: flightTranslation() } : undefined}>
          <If when={role() === 'user'} else={<NativeMessageText testID={`body-part-${props.part.key}`} markdown={text(props.part.source.text)} selectable onQuoteSelection={props.body.onQuoteSelection} links={markdownLinks(props.body)} onLinkPress={event => openMarkdownLink(props.body, event.url)} options={markdownOptions(props.body)} renderImage={renderImage} current={props.body.current}
            speech={props.body.target.remote ? undefined : props.body.speech} speechMessageID={props.part.messageID} speechFollow={props.body.target.remote ? undefined : props.body.speechFollow}
            class="text-foreground"
            style={nativeChatTextStyle('markdown')} styles={nativeTranscriptMarkdownStyles('assistant')} codeBlockActions={[{ id: 'copy' }]} />}>
            <UserText part={props.part} body={props.body} enabled={collapsePreference(props.body) === true} current={props.body.current} onClamp={props.onClamp}
              onFlightReady={flightHidden() ? key => { layoutGate.markReady(key); landFlight(); } : undefined} />
          </If>
        </View>
      </View>
      }><AssistantTextBubble outgoing={role() === 'user'} seed={seed()} createdAt={createdAt()} joinedBefore={props.joinedBefore} joinedAfter={props.joinedAfter}
        media={role() === 'assistant' && /^!\[(?:\\.|[^\]\\\n])*\]\(\s*(?:<[^>\n]+>|[^\s()]+)(?:\s+"[^"\n]*")?\s*\)$/.test(text(props.part.source.text).trim())}
        plainText={role() === 'user' ? text(props.part.source.text) : undefined} textID={`body-part-${props.part.key}`}
        hidden={flightHidden()} flightTranslation={flightTranslation()} onFlightLayout={view => props.body.sendFlight?.destination(props.part.messageID, view)}>
        <NativeMessageText testID={`body-part-${props.part.key}`} markdown={text(props.part.source.text)} selectable links={markdownLinks(props.body)} onLinkPress={event => openMarkdownLink(props.body, event.url)} options={markdownOptions(props.body)} renderImage={renderImage} current={props.body.current} style={{ ...assistantContactTextStyle(false, seed()), width: '100%', flexShrink: 0 }} styles={contactStyles()} codeBlockActions={[{ id: 'copy' }]} />
      </AssistantTextBubble></If>
    </If>
    <If when={props.part.source.type === 'tool'}><Tool part={props.part} body={props.body} /></If>
    <If when={!props.body.target.remote && props.part.source.type === 'card'}>{props.body.renderCard(props.part.source)}</If>
    <If when={isSessionCompactionCard(props.part.projection) ? props.part.projection : null}>{part =>
      <CompactionSeparator part={part()} body={props.body} />
    }</If>
    <If when={visibleAttachment(props.part) && !(role() === 'user' && props.filesHidden)}>
      <View ref={fileFlightHidden() ? registerFlight : undefined} onLayout={fileFlightHidden() ? landFlight : undefined}
        accessibilityElementsHidden={fileFlightHidden()} style={{ opacity: fileFlightHidden() ? 0 : undefined, transform: !props.body.row.head.text.trim() ? flightTranslation() : undefined }}>
        <AttachmentPart part={props.part} body={props.body} />
      </View>
    </If>
    <If when={props.part.source.type === 'skill'}><NativeMessageReference decoration={{ kind: 'skill', label: text(props.part.source.name) || text(props.part.source.id), icon: 'book-open', className: '', skillName: text(props.part.source.name) || text(props.part.source.id) }} onOpenSkill={props.body.target.remote ? undefined : props.body.onOpenSkill} /></If>
  </View>;
}
function CompactionSeparator(props: { part: SessionCompactionPart; body: BodyProps }) {
  const local = signal<{ id: string; expanded: boolean } | null>(null);
  const expanded = computed(() => props.body.compactionDisclosure?.expanded(props.part.id) ?? (local()?.id === props.part.id && local()!.expanded));
  const failed = () => props.part.status === 'failed';
  const running = () => props.part.status === 'running';
  const label = () => t(failed() ? 'chat.activity.compactionFailed' : running() ? 'chat.activity.compacting' : 'chat.activity.compactionCompleted');
  const failure = () => failed() ? resolveAssistantErrorPresentation(props.part.error, t) : undefined;
  const summary = () => failed() ? '' : text(props.part.summary).trim();
  return <View testID={`compaction-${props.part.messageID}`}>
    <View class="min-h-7 flex-row items-center gap-3" accessibilityLiveRegion={running() ? 'polite' : undefined}>
      <View class="flex-1 border-t border-border" accessibilityElementsHidden />
      <If when={!!summary()} else={<Text class="text-muted-foreground"
        accessibilityLabel={failure()?.text ?? label()} style={{ ...nativeChatTextStyle('meta'), opacity: failed() ? 0.85 : 1 }}>{label()}</Text>}>
        <View role="button" accessible testID={`compaction-toggle-${props.part.messageID}`} class="min-h-7 px-2 flex-row items-center gap-1 rounded-lg active:bg-foreground/6"
          accessibilityLabel={label()} accessibilityState={{ expanded: expanded() }} onPress={() => {
            if (!props.body.current()) return;
            chatPressFeedback();
            if (props.body.compactionDisclosure) props.body.compactionDisclosure.toggle(props.part.id);
            else local.set({ id: props.part.id, expanded: !expanded() });
          }}>
          <Text class="text-muted-foreground" style={nativeChatTextStyle('meta')}>{label()}</Text>
          <View accessible={false} style={{ transform: [{ rotate: expanded() ? 180 : 0 }] }}>
            <Icon name="arrow-down-s" size={16} color={token('muted-foreground')} />
          </View>
        </View>
      </If>
      <View class="flex-1 border-t border-border" accessibilityElementsHidden />
    </View>
    <If when={expanded() && !!summary()}><View class="py-2">
      <NativeMessageText testID={`compaction-summary-${props.part.messageID}`} markdown={summary()} selectable
        links={markdownLinks(props.body)} onLinkPress={event => openMarkdownLink(props.body, event.url)}
        options={markdownOptions(props.body, running())} current={props.body.current} renderImage={image => <MarkdownImage image={image} body={props.body} messageID={props.part.messageID} />}
        class="text-foreground" style={nativeChatTextStyle('assistant')} styles={nativeTranscriptMarkdownStyles('assistant')} codeBlockActions={[{ id: 'copy' }]} />
    </View></If>
  </View>;
}

function Nodes(props: { nodes: NativeBodyNode[]; body: BodyProps; inActivity?: boolean; filesHidden?: boolean; onClamp?: UserClamp; replyNodes?: ReadonlyMap<string, string> }) {
  const joins = computed(() => {
    if (props.body.target.kind !== 'assistant') return new Map<string, { before: boolean; after: boolean }>();
    const isText = (node?: NativeBodyNode) => node?.kind === 'part' && node.part.source.type === 'text';
    return new Map(props.nodes.map((node, index) => [node.key, { before: isText(props.nodes[index - 1]), after: isText(props.nodes[index + 1]) }]));
  });
  const block = (node: NativeBodyNode) => node.kind !== 'part' || node.part.source.type === 'tool' || props.inActivity && node.part.source.type === 'text';
  return <NativeVirtualRows each={props.nodes} rowKey={node => node.key} estimatedHeight={48}>{node => <View class={block(node()) ? 'py-1' : ''}>
    <If when={props.replyNodes?.has(node().key) === true}>
      <Text testID={`assistant-reply-origin-${node().key}`} class="self-start px-1 text-muted-foreground"
        accessibilityLabel={`${t('chat.message.conversationQuotesLabel')}: ${props.replyNodes?.get(node().key) || t('chat.fileAttachment.fileFallback')}`}
        style={{ ...nativeChatTextStyle('meta'), maxWidth: '84%', numberOfLines: 1, textOverflow: 'ellipsis' }}>
        {props.replyNodes?.get(node().key) || t('chat.fileAttachment.fileFallback')}
      </Text>
    </If>
    <If when={node().kind === 'process' || node().kind === 'skill'}><ToolGroup node={node() as ToolGroupNode} body={props.body} /></If>
    <If when={node().kind === 'agents'}><AgentGroup node={node() as AgentGroupNode} body={props.body} /></If>
    <If when={node().kind === 'part'}><Part part={(node() as Extract<NativeBodyNode, { kind: 'part' }>).part} body={props.body} inActivity={props.inActivity === true} filesHidden={props.filesHidden === true} joinedBefore={joins().get(node().key)?.before} joinedAfter={joins().get(node().key)?.after} onClamp={(key, value) => props.onClamp?.(key, value)} /></If>
  </View>}</NativeVirtualRows>;
}
/** One body owner per real assistant run; content order and source identities remain authoritative. */
export function NativeTranscriptBody(props: BodyProps) {
  const galleries = new Map<string, NativeMessageImageGallery>();
  let galleryRowKey = untracked(() => props.row.key);
  const syncGalleryRow = (rowKey: string) => {
    if (galleryRowKey === rowKey) return;
    galleries.clear();
    galleryRowKey = rowKey;
  };
  effect(() => { syncGalleryRow(props.row.key); });
  const imageGallery = (messageID: string) => {
    syncGalleryRow(untracked(() => props.row.key));
    const existing = galleries.get(messageID);
    if (existing) return existing;
    const gallery: NativeMessageImageGallery = new Set();
    galleries.set(messageID, gallery);
    return gallery;
  };
  const retained = untracked(() => props.retained) ?? createNativeRetainedState();
  return <TranscriptBodyWithGallery {...props} imageGallery={imageGallery} retained={retained} />;
}

function TranscriptBodyWithGallery(props: BodyProps) {
  if (props.target.kind === 'assistant') return <ContactBody body={props} />;
  return <SessionBody {...props} />;
}

function isContactBubblePart(part: NativeBodyPart | undefined) {
  return part?.source.type === 'text' || part?.source.type === 'card';
}

function ContactBody(props: { body: BodyProps }) {
  const body = props.body;
  const message = () => body.row.head;
  const parts = computed(() => contactParts(message()));
  const peer = () => message().contextRaw?.role === 'peer';
  const excerpt = () => body.row.contactReplies?.get(message().id);
  return <View class="gap-2" testID={`turn-body-${body.row.key}`}>
    <If when={!!message().error} else={<>
      <If when={peer()}><Text class="px-1 text-muted-foreground" style={nativeChatTextStyle('meta')}>{t('assistants.contact.peer.from', { name: text(message().contextRaw?.fromAssistantName) || text(message().contextRaw?.fromAssistantID) })}</Text></If>
      <If when={excerpt() !== undefined}><Text testID={`assistant-reply-origin-${parts()[0]?.key}`} class="px-1 text-muted-foreground" style={{ ...nativeChatTextStyle('meta'), numberOfLines: 1 }}>
        {excerpt() ? t('assistants.contact.turn.replyTo', { excerpt: excerpt()! }) : t('assistants.contact.turn.replyToAttachment')}
      </Text></If>
      <Each of={parts()} key={part => part.key}>{(part, index) => <Part part={part()} body={body} inActivity={false} filesHidden={false} onClamp={() => {}}
        joinedBefore={index() === 0 ? body.row.contact?.joinedBefore : isContactBubblePart(parts()[index() - 1])}
        joinedAfter={index() === parts().length - 1 ? body.row.contact?.joinedAfter : isContactBubblePart(parts()[index() + 1])} />}</Each>
    </>}><Text role="alert" class="self-center text-center text-muted-foreground" style={{ fontSize: 11, lineHeight: 16 }}>{t('assistants.contact.sendFailed')}</Text></If>
  </View>;
}

function SessionBody(props: BodyProps) {
  const plan = computed(() => { const appearance = nativeAppearance.current(); return nativeBodyPlan(props.row, {
    live: props.live, showReasoning: nativeAppearance.showReasoningTraces(), mode: appearance?.chatRenderMode, activityMode: appearance?.activityRenderMode,
  }); });
  const userAttachments = computed(() => {
    if (nativeMessageRole(props.row.head) !== 'user') return null;
    const files: NativeBodyPart[] = [], texts: NativeBodyPart[] = [], remaining: NativeBodyNode[] = [];
    for (const node of plan().inline) {
      if (node.kind === 'part' && visibleAttachment(node.part)) files.push(node.part);
      else if (node.kind === 'part' && node.part.source.type === 'text') texts.push(node.part);
      else remaining.push(node);
    }
    return files.length ? { files, texts, remaining } : null;
  });
  const replyNodes = computed(() => {
    const replies = props.row.contactReplies;
    if (!replies?.size) return undefined;
    const placed = new Set<string>();
    const excerpts = new Map<string, string>();
    for (const node of [...plan().inline, ...plan().activity]) {
      if (node.kind !== 'part') continue;
      const id = node.part.messageID, excerpt = replies.get(id);
      if (excerpt === undefined || placed.has(id)) continue;
      placed.add(id);
      excerpts.set(node.key, excerpt);
    }
    return excerpts;
  });
  // An explicit choice survives a new streamed part/default change, but never another virtualized identity.
  const choice = signal<{ key: string; expanded: boolean } | null>(null);
  const userClamps = signal<{ row: string; keys: string[] }>({ row: props.row.key, keys: [] });
  function setUserClamp(key: string, value: boolean) {
    const row = props.row.key, current = userClamps();
    const active = new Set(plan().inline.filter(node => node.kind === 'part').map(node => node.key));
    const keys = current.row === row ? current.keys.filter(entry => active.has(entry)) : [];
    if (keys.includes(key) === value && current.row === row) return;
    userClamps.set({ row, keys: value ? [...keys, key] : keys.filter(entry => entry !== key) });
  }
  const filesHidden = () => userClamps().row === props.row.key && plan().inline.some(node => node.kind === 'part' && userClamps().keys.includes(node.key));
  const turnID = () => props.row.turn?.turnId ?? props.row.key;
  const expanded = () => plan().locked || (props.activityChoice ?? (choice()?.key === turnID() ? choice()!.expanded : plan().defaultExpanded));
  const agents = () => plan().active ? plan().header.agents.active : plan().header.agents.all;
  const requested = signal<{ turn: string; ids: readonly string[] }>({ turn: turnID(), ids: [] });
  const requestedIDs = () => requested().turn === turnID() ? requested().ids : [];
  function requestOutput(automatic = false, retryErrorsOnly = false) {
    if (!props.current() || plan().active || !props.activityMaterialization) return;
    const ids = [...new Set([...requestedIDs(), ...plan().materializationMessageIDs])];
    if (requested().turn !== turnID() || ids.length !== requestedIDs().length) requested.set({ turn: turnID(), ids });
    void props.activityMaterialization.request(ids, { automatic, retryErrorsOnly });
  }
  const fill = () => props.activityMaterialization?.state(requestedIDs());
  effect(() => {
    const shouldFill = expanded() && !plan().active && props.current();
    plan().materializationMessageIDs;
    if (shouldFill) untracked(() => requestOutput(true));
  });
  const restart = () => isRestartNotice(nativeMessageEntry(props.row.head).info);
  const activityHeader = () => plan().hasActivity && (!plan().locked || plan().compaction);
  const activityNodes = () => plan().hasActivity && expanded() ? plan().activity : [];
  const inlineVisible = () => !plan().foldInline || expanded();
  const fillVisible = () => plan().hasActivity && expanded() && (fill()?.loading || fill()?.failed || fill()?.empty);
  const isMarkdown = (node: NativeBodyNode | undefined) => node?.kind === 'part' && (
    node.part.source.type === 'text' || node.part.source.type === 'reasoning' && nativeAppearance.current()?.collapsibleThinkingBlocks === false
  );
  const firstMarkdown = () => props.hasTurnHeader && !restart() && !activityHeader() && activityNodes().length === 0 && !fillVisible()
    && inlineVisible() && isMarkdown(plan().inline[0]);
  const replyChromeInset = () => {
    if (!props.trailingReplyChrome) return 0;
    const inline = inlineVisible() ? plan().inline.at(-1) : undefined;
    if (inline) return isMarkdown(inline) ? 4 : 0;
    return fillVisible() || activityNodes().length > 0 || activityHeader() ? 0 : 4;
  };
  return <View testID={`turn-body-${props.row.key}`} class={props.row.head.role === 'assistant' || restart() ? '' : 'gap-2'}
    style={{ paddingTop: firstMarkdown() ? 6 : 0, paddingBottom: replyChromeInset() }}>
    <If when={restart()}><View testID={`restart-notice-${props.row.key}`} class="py-1.5 flex-row items-center gap-1.5"><View class="h-5 items-center justify-center"><Icon name="restart" size={14} color={token('muted-foreground')} /></View><Text class="text-muted-foreground shrink min-w-0" style={{ ...nativeChatTextStyle('meta'), lineHeight: Math.max(20, nativeChatTextStyle('meta').fontSize ?? 13), numberOfLines: 1 }}>{t('chat.response.continuingAfterRestart')}</Text></View></If>
    <If when={plan().hasActivity}>
      <If when={activityHeader()}><Button testID={`body-activity-${props.row.key}`} class="my-1 min-h-6 py-0.5 -mx-2 px-2 flex-row items-center gap-1.5 rounded-lg active:bg-foreground/6" hitSlop={8}
        accessibilityLabel={t(expanded() ? 'chat.activity.collapseAria' : 'chat.activity.expandAria')}
        disabled={plan().locked} onPress={() => { if (!props.current() || plan().locked) return; if (!expanded()) requestOutput(); if (props.onToggleActivity) props.onToggleActivity(turnID(), !expanded()); else choice.set({ key: turnID(), expanded: !expanded() }); }}>
        <If when={plan().compaction}><Icon name="fold-vertical" size={14} color={nativeToolPaletteTokens()?.icon ?? token('muted-foreground')} /></If>
        <NativeShimmerText class="text-muted-foreground" active={plan().active} text={plan().compaction ? t(plan().active ? 'chat.activity.compacting' : 'chat.activity.compactionCompleted') : plan().durationMs !== undefined ? t('chat.activity.completed', { duration: formatActivityDuration(plan().durationMs!) }) : t('chat.activity.completedStatus')}
          style={{ ...nativeToolLabelStyle(), color: plan().compaction ? (plan().active ? nativeAgentPaletteTokens()['--status-info'] : token('foreground')) : (nativeToolPaletteTokens()?.mutedForeground ?? token('muted-foreground')), opacity: plan().compaction && !plan().active ? 0.85 : undefined, flexShrink: 1, minWidth: 0, numberOfLines: 1 }} current={props.current} />
        <If when={!plan().locked && !plan().compaction}><NativeToolChevron testID={`body-activity-arrow-${props.row.key}`} expanded={expanded()} /></If>
        <If when={plan().compaction && !plan().active && plan().durationMs !== undefined}><Text class="text-muted-foreground" style={nativeChatTextStyle('meta')}>{formatActivityDuration(plan().durationMs!)}</Text></If>
        <If when={agents().length > 0 || plan().header.diffs.added > 0 || plan().header.diffs.removed > 0 || (!plan().locked && plan().compaction)}><View class="flex-1" /></If>
        <If when={agents().length > 0}><View testID={`activity-agents-${props.row.key}`} class="flex-row items-center gap-1" style={{ maxWidth: windowSize().width * .4 }}>
          <View class="flex-row gap-0.5"><Each of={agents().slice(0, 2)} key={seed => seed}>{seed => <View testID={`activity-agent-${seed()}`}><NativeAgentAvatar name={seed()} size={12} /></View>}</Each></View>
          <Text class="text-muted-foreground" style={{ ...nativeChatTextStyle('meta'), numberOfLines: 1, flexShrink: 1 }}>{t(plan().active ? 'chat.activity.agentsWorking' : 'chat.activity.agentsInvolved', { count: agents().length })}</Text>
        </View></If>
        <DiffTotals added={plan().header.diffs.added} removed={plan().header.diffs.removed} />
        <If when={!plan().locked && plan().compaction}><NativeToolChevron testID={`body-activity-arrow-${props.row.key}`} expanded={expanded()} size={12} /></If>
      </Button></If>
      <If when={activityNodes().length > 0}><View><Nodes nodes={activityNodes()} body={props} inActivity replyNodes={replyNodes()} /></View></If>
      <If when={fillVisible()}><View testID={`activity-fill-${props.row.key}`} role={fill()?.failed ? 'alert' : undefined} class="min-h-9 ml-5 flex-row items-center gap-2">
        <If when={fill()?.loading} else={<If when={fill()?.failed} else={<Text class="text-muted-foreground" style={nativeChatTextStyle('meta')}>{t('chat.toolOutputDialog.noOutputProduced')}</Text>}>
          <Text class="text-muted-foreground flex-1" style={nativeChatTextStyle('meta')}>{t('chat.activity.outputLoadFailed')}</Text>
          <Button testID={`activity-fill-retry-${props.row.key}`} class="min-h-9 px-2 rounded-lg active:bg-accent" onPress={() => requestOutput(false, true)}><Text class="text-foreground" style={nativeChatTextStyle('meta')}>{t('chat.activity.outputRetry')}</Text></Button>
        </If>}><NativeToolOrb current={props.current} /></If>
      </View></If>
    </If>
    <If when={inlineVisible()}>
      <If when={userAttachments()} else={<Nodes nodes={plan().inline} body={props} filesHidden={filesHidden()} onClamp={setUserClamp} replyNodes={replyNodes()} />}>
        {group => <>
          <SessionUserAttachmentsBubble body={props} texts={group().texts} files={group().files} filesHidden={filesHidden()} onClamp={setUserClamp} />
          <Nodes nodes={group().remaining} body={props} replyNodes={replyNodes()} />
        </>}
      </If>
    </If>
    <If when={!props.target.remote && !!props.autoRead && !!props.autoReadScope}><NativeAutoReadBody autoRead={props.autoRead!} scope={props.autoReadScope!} sessionID={props.target.id} row={props.row} plan={plan()} streaming={props.streaming === true} /></If>
  </View>;
}
