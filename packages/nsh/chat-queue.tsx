import { batch, cleanup, computed, effect, lifecycle, Overlay, platform, reduceMotion, Scroll, signal, Text, untracked, View, type GestureResponderEvent, type JSX, type ScrollEvent, type ScrollRef, type ViewRef, type ViewStyle } from 'nsh';
import { colorScheme, token } from './appearance-colors';
import { hasMacGlass } from './glass-surface';
import { Button } from 'nsh/base';
import { Haptics } from 'nsh/mobile';
import { buildMessageReferenceParts } from '../ui/src/lib/messages/references/detect';
import { splitQuotedConversationMessage } from '../ui/src/stores/composerQuotes';
import { nativeAppearance } from './appearance';
import { nativeAttachmentImage, nativeAttachmentName } from './attachment-presentation';
import { restoreAttachmentCitations } from './composer-attachments';
import { referenceChipColors } from './composer-inline-chips';
import {
  desktopColorWithAlpha,
  desktopGlassActiveFill,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopGlassPillStyle,
  desktopPalette,
} from './desktop-theme';
import { t } from './i18n';
import { list, record, text, type Row } from './model';
import { nativeMessageReferenceContext, nativeReferenceLabel, nativeSessionMentionsFromText, stripNativeSessionMentionInstruction, type NativeMessageReferenceSession } from './message-references';
import { createProjectsSessionDrag, type ProjectsOrderScroll, type ProjectsSessionDragProjection, type ProjectsSessionGeometry } from './projects-order-touch';
import type { createChat } from './state';
import { Icon } from './Icon';
import { NativeAgentAvatar } from './agent-avatar';

type Chat = ReturnType<typeof createChat>;
type QueueChat = Pick<Chat, 'inbox' | 'pendingInboxAdmission' | 'active' | 'queueBusy' | 'sending' | 'compactionBarrier' | 'editInbox' | 'steerInbox' | 'cancelInbox'> & Partial<Pick<Chat, 'reorderInbox'>>;
const actionLabel = { fontSize: 11, lineHeight: 11, fontWeight: '500' } as const, previewStyle = { numberOfLines: 1, lineHeight: 20 } as const;
const desktopActionLabel = { fontSize: 12, lineHeight: 14, fontWeight: '500' } as const;
const desktopPreviewBase = { fontSize: 13, lineHeight: 18, numberOfLines: 1, textOverflow: 'ellipsis' } as const;
const desktopBtnTransition = {
  transitionProperty: 'background-color, border-color, color, opacity, transform',
  transitionDuration: '150ms' as const,
  transitionTimingFunction: 'ease-out',
} as const;
const desktopSpringBtnTransition = (): ViewStyle =>
  reduceMotion()
    ? { transitionProperty: 'background-color, border-color, color, opacity', transitionDuration: '100ms', transitionTimingFunction: 'ease-out' }
    : { transitionProperty: 'background-color, border-color, color, opacity, transform, box-shadow', transitionTimingFunction: 'spring(560, 44)' };
const desktopPillHover = (prominent: boolean): ViewStyle => {
  const dark = colorScheme() === 'dark';
  return {
    backgroundColor: prominent ? desktopGlassActiveFill() : desktopGlassHoverFill(),
    ...(prominent
      ? {
          borderColor: dark ? 'rgba(255, 255, 255, 0.20)' : 'rgba(15, 23, 42, 0.12)',
          boxShadow: dark
            ? '0 2px 10px rgba(0, 0, 0, 0.22)'
            : '0 2px 8px rgba(15, 23, 42, 0.07)',
        }
      : {}),
  };
};
const desktopIconHover = (): ViewStyle => ({
  backgroundColor: desktopGlassHoverFill(),
});
const desktopPressActive: ViewStyle = { transform: [{ scale: 0.97 }] };
const desktopIconPressActive: ViewStyle = { transform: [{ scale: 0.96 }] };
const statusText = { queuing: ['chat.queuedMessage.queuing', 'chat.queuedMessage.queuingAria'], compacting: ['chat.queuedMessage.waitingForCompaction', 'chat.queuedMessage.waitingForCompactionAria'], steering: ['chat.queuedMessage.sending', 'chat.queuedMessage.sendingAria'] } as const;

function QueuePreview(props: { id: string; payload: unknown; desktop?: boolean; sessions?: () => readonly NativeMessageReferenceSession[]; onSource: (view: ViewRef | null) => void }) {
  const preview = computed(() => {
    const payload = record(props.payload), raw = text(payload.text), stripped = stripNativeSessionMentionInstruction(raw), quoted = splitQuotedConversationMessage(stripped), source = quoted ? (quoted.body.trim() || quoted.quotes[0] || '') : stripped;
    const nl = source.search(/[\r\n\u2028\u2029]/), line = nl < 0 ? source : `${source.slice(0, nl)}...`, files = list(payload.files);
    const citations = line.includes('[') ? files.flatMap(f => { const name = nativeAttachmentName(f).trim(); if (!name) return []; const src = record(f.source); return [{ name, uri: text(f.uri) || (src.type === 'uri' ? text(src.uri) : ''), mime: text(f.mime), image: nativeAttachmentImage(f) }]; }) : [];
    const sessionContext = line.includes('@') ? nativeSessionMentionsFromText(raw, line, props.sessions?.()) : {};
    const { agentNames, filePaths } = nativeMessageReferenceContext(files.map(f => ({ ...f, type: 'file' }) as never), line, { agents: payload.agents });
    const parts = buildMessageReferenceParts(restoreAttachmentCitations(line, citations), {
      agentNames, filePaths,
      citationIcons: new Map(citations.map(f => [f.name.toLowerCase(), f.image ? 'image' as const : 'attachment' as const])),
      ...sessionContext,
      allowPathHeuristics: true,
    });
    return { line, parts: parts ?? [], label: parts?.map(p => p.type === 'text' ? p.text : nativeReferenceLabel(p.decoration)).join('') ?? line, attachmentCount: parts?.some(p => p.type === 'reference' && (p.decoration.kind === 'image' || p.decoration.kind === 'attachment')) ? 0 : files.length };
  });
  const colors = computed(() => { const s = colorScheme(); return referenceChipColors(nativeAppearance.current()?.webTheme?.[s], s === 'dark'); });
  const textStyle = () => props.desktop ? { ...desktopPreviewBase, color: desktopPalette().foreground } : previewStyle;
  return <View ref={props.onSource} class={props.desktop ? 'flex-1 min-w-0 flex-row items-center' : 'flex-1 min-w-0 flex-row items-center gap-1'} style={props.desktop ? { gap: 6 } : undefined} accessibilityLabel={preview().label || t('chat.queuedMessage.empty')}>
    <View testID={`queue-preview-${props.id}`} class="flex-1 min-w-0 flex-row items-center overflow-hidden">
      <If when={preview().parts.length > 0} else={<Text class={props.desktop ? 'flex-1 min-w-0' : 'flex-1 min-w-0 text-xs text-foreground'} style={textStyle()}>{preview().line || t('chat.queuedMessage.empty')}</Text>}>
        <Each of={preview().parts} key={(_p, i) => i}>{part => {
          const dec = () => { const v = part(); return v.type === 'reference' ? v.decoration : undefined; }, color = () => dec()?.kind === 'skill' ? colors().skill : colors().primary;
          const agentName = () => dec()?.kind === 'agent' ? (dec()!.agentName || nativeReferenceLabel(dec()!)).replace(/^@/, '').trim() : '';
          const iconSize = () => props.desktop ? 13 : 12;
          return <If when={!!dec()} else={<Text class={props.desktop ? 'min-w-0 shrink' : 'min-w-0 shrink text-xs text-foreground'} style={textStyle()}>{part().type === 'text' ? (part() as { text: string }).text : ''}</Text>}>
            <View testID={`queue-reference-${dec()?.kind}`} class="min-w-0 shrink flex-row items-center" style={{ gap: props.desktop ? 3 : 2 }}><If when={!!agentName()} else={<If when={!!dec()?.icon}><View class="shrink-0"><Icon name={dec()!.icon!} size={iconSize()} color={color()} /></View></If>}><View class="shrink-0"><NativeAgentAvatar name={agentName()} size={iconSize()} radius={2} fallback={<Icon name="ai-agent" size={iconSize()} color={color()} />} /></View></If><Text class={props.desktop ? 'min-w-0 shrink' : 'min-w-0 shrink text-xs'} style={{ ...(props.desktop ? desktopPreviewBase : previewStyle), color: color() }}>{nativeReferenceLabel(dec()!)}</Text></View>
          </If>;
        }}</Each>
      </If>
    </View>
    <If when={preview().attachmentCount > 0}>
      <If
        when={!!props.desktop}
        else={
          <View class="flex-row items-center gap-0.5" style={{ flexShrink: 0 }}>
            <Icon name="attachment-2" size={11} color={token('muted-foreground')} />
            <Text class="text-xs text-muted-foreground" style={{ lineHeight: 16 }}>{preview().attachmentCount}</Text>
          </View>
        }
      >
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 3, height: 20, paddingHorizontal: 6, borderRadius: 999, backgroundColor: desktopGlassInsetFill(), flexShrink: 0 }}>
          <Icon name="attachment-2" size={11} color={desktopPalette().mutedForeground} />
          <Text style={{ fontSize: 11, lineHeight: 13, fontWeight: '500', color: desktopPalette().mutedForeground, fontVariant: ['tabular-nums'] }}>{preview().attachmentCount}</Text>
        </View>
      </If>
    </If>
  </View>;
}

function queueOverlayLabel(payload: unknown): string {
  const raw = text(record(payload).text);
  const stripped = stripNativeSessionMentionInstruction(raw);
  const quoted = splitQuotedConversationMessage(stripped);
  const source = quoted ? (quoted.body.trim() || quoted.quotes[0] || '') : stripped;
  const nl = source.search(/[\r\n\u2028\u2029]/);
  const line = nl < 0 ? source : `${source.slice(0, nl)}...`;
  return line || t('chat.queuedMessage.empty');
}

export function NativeChatQueue(props: { chat: QueueChat; zoom?: () => number; visible?: boolean; docked?: boolean; sessions?: () => readonly NativeMessageReferenceSession[]; onEdited?: () => void; trailing?: JSX.Element; trailingVisible?: boolean; heldSource?: { item: Row; index: number } | null; onFlightSource?: (id: string, view: ViewRef | null, list: () => ViewRef | null) => void }) {
  const { chat } = props, disabled = () => !!chat.queueBusy() || chat.sending() || !chat.active();
  const desktop = platform?.desktop === true;
  const items = computed(() => {
    const pending = chat.pendingInboxAdmission(), listItems = pending ? [...chat.inbox(), pending] : chat.inbox(), held = props.heldSource;
    if (!held || listItems.some(i => i.id === held.item.id)) return listItems;
    const at = Math.min(listItems.length, Math.max(0, held.index));
    return [...listItems.slice(0, at), held.item, ...listItems.slice(at)];
  });
  const hasQueue = () => items().length > 0;
  const reorderableIds = computed(() => {
    const pending = chat.pendingInboxAdmission(), heldID = props.heldSource?.item.id;
    return items().filter(i => i !== pending && i.delivery === 'queue' && text(i.id) && text(i.id) !== heldID).map(i => text(i.id));
  });
  const canReorder = () => typeof chat.reorderInbox === 'function' && !disabled() && !chat.compactionBarrier() && props.visible !== false && reorderableIds().length >= 2;
  const rowDraggable = (id: string) => canReorder() && reorderableIds().includes(id);

  let listView: ScrollRef | null = null; const viewport = () => listView;
  let scrollOffset = 0, scrollMax = 0, dragGeneration = 0;
  const geometry: ProjectsSessionGeometry = new Map();
  const dragging = signal(false);
  const overlay = signal<ProjectsSessionDragProjection | null>(null);
  const draggedID = signal<string | null>(null);
  const shifts = signal<ReadonlyMap<string, number>>(new Map());
  // Page positions use window points. Bounds and scroll commands use local points.
  const zoom = () => props.zoom?.() ?? 1;
  let scale = 1;
  const dragScroll: ProjectsOrderScroll = {
    async viewport() {
      const m = await listView?.measure();
      return m ? { top: m.pagePosition.y, height: m.bounds.size.height * scale } : null;
    },
    offset: () => scrollOffset * scale,
    max: () => scrollMax * scale,
    scrollTo: y => listView?.scrollTo({ y: y / scale, animated: false }),
    claim() {
      if (untracked(dragging)) return null;
      dragging.set(true);
      let released = false;
      return () => {
        if (!released) {
          released = true;
          dragging.set(false);
        }
      };
    },
  };
  const drag = createProjectsSessionDrag({
    ids: () => [...reorderableIds()],
    geometry,
    current: () => canReorder() && zoom() === scale,
    pageScale: () => scale,
    generation: () => dragGeneration,
    scroll: dragScroll,
    batch,
    activation: desktop ? 'auto' : 'hold',
    distancePx: 5,
    holdMs: 200,
    changed(proj) {
      const wasActive = untracked(overlay) !== null;
      batch(() => {
        overlay.set(proj);
        const nextId = proj?.id ?? null;
        if (untracked(draggedID) !== nextId) draggedID.set(nextId);
        const nextShifts = proj?.shifts ?? new Map<string, number>();
        if (untracked(shifts) !== nextShifts) shifts.set(nextShifts);
      });
      if (!desktop && !wasActive && proj) Haptics.impact('light');
    },
    commit(activeId, overId) {
      void chat.reorderInbox?.(activeId, overId);
    },
  });
  const startDrag = (id: string, e: GestureResponderEvent, mode?: 'distance') => {
    if (!rowDraggable(id)) return;
    scale = zoom();
    drag.start(id, e, mode);
  };
  const finishDrag = (id: string, e: GestureResponderEvent) => {
    const wasClaimed = drag.claimed(id);
    drag.finish(id, e);
    if (!desktop && wasClaimed) Haptics.impact('light');
  };
  const handleDragHandlers = (id: string) => ({
    onTouchStartCapture: (e: GestureResponderEvent) => startDrag(id, e, 'distance'),
    onTouchMoveCapture: (e: GestureResponderEvent) => drag.move(id, e),
    onTouchEndCapture: (e: GestureResponderEvent) => finishDrag(id, e),
    onTouchCancelCapture: () => drag.cancel(),
    onStartShouldSetResponder: () => rowDraggable(id),
    onMoveShouldSetResponderCapture: () => drag.claimed(id),
    onResponderGrant: () => rowDraggable(id) || drag.claimed(id),
    onResponderMove: (e: GestureResponderEvent) => drag.move(id, e),
    onResponderRelease: (e: GestureResponderEvent) => finishDrag(id, e),
    onResponderTerminate: () => drag.cancel(),
    onResponderTerminationRequest: () => !rowDraggable(id),
  });
  const previewDragHandlers = (id: string) => ({
    onTouchStartCapture: (e: GestureResponderEvent) => startDrag(id, e),
    onTouchMoveCapture: (e: GestureResponderEvent) => drag.move(id, e),
    onTouchEndCapture: (e: GestureResponderEvent) => finishDrag(id, e),
    onTouchCancelCapture: () => drag.cancel(),
    onMoveShouldSetResponderCapture: () => drag.claimed(id),
    onResponderGrant: () => drag.claimed(id),
    onResponderMove: (e: GestureResponderEvent) => drag.move(id, e),
    onResponderRelease: (e: GestureResponderEvent) => finishDrag(id, e),
    onResponderTerminate: () => drag.cancel(),
    onResponderTerminationRequest: () => !drag.claimed(id),
  });
  const onListScroll = (e: ScrollEvent) => {
    scrollOffset = Math.max(0, e.offset.y);
    scrollMax = Math.max(0, e.contentSize.height - e.size.height);
  };
  const draggedItem = computed(() => {
    const id = draggedID();
    return id ? items().find(i => text(i.id) === id) ?? null : null;
  });
  effect(() => {
    const members = reorderableIds(), admitted = canReorder();
    untracked(() => {
      // Admission changes drag eligibility without remounting the keyed row.
      const keep = new Set(items().map(item => text(item.id)));
      for (const key of geometry.keys()) if (!keep.has(key)) geometry.delete(key);
      if (!admitted) { dragGeneration++; drag.cancel(); }
      else drag.reconcile(members);
    });
  });
  cleanup(() => { drag.dispose(); geometry.clear(); listView = null; });
  const rowDragStyle = (id: string): ViewStyle => {
    const activeId = draggedID();
    if (!activeId) return {};
    if (activeId === id) return { opacity: 0.3 };
    const shift = shifts().get(id) ?? 0;
    return {
      transform: [{ translateY: shift }],
      transitionProperty: 'transform',
      transitionDuration: reduceMotion() ? 0 : 180,
    };
  };

  if (desktop) {
    const p = () => desktopPalette();
    const docked = props.docked !== false;
    const dockOverlap = 20;
    const curve = platform.os === 'macos' ? { borderCurve: 'continuous' as const } : {};
    const steerBorder = () => colorScheme() === 'dark' ? 'rgba(255, 255, 255, 0.10)' : 'rgba(15, 23, 42, 0.06)';
    const desktopTraySurface = (): ViewStyle => {
      if (!docked) {
        return {
          width: '100%',
          ...desktopGlassPillStyle(16),
          ...curve,
          paddingHorizontal: 6,
          paddingVertical: 5,
          overflow: 'hidden',
        };
      }
      const palette = p(), dark = palette.dark;
      const fill = desktopColorWithAlpha(palette.elevated, dark ? 0.78 : 0.86);
      return hasMacGlass()
        ? {
            marginHorizontal: 14,
            marginBottom: -dockOverlap,
            zIndex: 0,
            borderRadius: 16,
            borderCurve: 'continuous',
            borderWidth: 0,
            backgroundColor: 'transparent',
            glassEffect: dark ? 'regular' : 'clear',
            glassTintColor: fill,
            backdropFilter: 'blur(22px) saturate(1.4)',
            boxShadow: dark
              ? '0 -1px 12px rgba(0, 0, 0, 0.14)'
              : '0 -1px 10px rgba(15, 23, 42, 0.045)',
            paddingHorizontal: 6,
            paddingTop: 5,
            overflow: 'hidden',
          }
        : {
            marginHorizontal: 14,
            marginBottom: -dockOverlap,
            zIndex: 0,
            borderTopLeftRadius: 14,
            borderTopRightRadius: 14,
            borderBottomLeftRadius: 0,
            borderBottomRightRadius: 0,
            borderWidth: 0.5,
            borderBottomWidth: 0,
            borderColor: dark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(15, 23, 42, 0.07)',
            backgroundColor: fill,
            backdropFilter: 'blur(20px) saturate(1.35)',
            paddingHorizontal: 6,
            paddingTop: 5,
            overflow: 'hidden',
          };
    };
    return <If when={hasQueue() || !!props.trailingVisible}>
      <View testID="chat-queue-shell" style={desktopTraySurface()}>
        <View style={{ gap: 2, ...(docked ? { paddingBottom: 5 } : {}) }}>
          <If when={hasQueue()}><View testID="chat-queue" style={{ gap: 2 }}>
            <Scroll
              testID="chat-queue-list"
              ref={v => { listView = v; }}
              style={{ maxHeight: 160 }}
              keyboardShouldPersistTaps="always"
              scrollable={!dragging()}
              scrollEventThrottle={16}
              onScroll={onListScroll}
              onScrollDragStart={() => { if (!untracked(dragging)) drag.cancel(); }}
              onTouchStartCapture={e => { if (e.touches.length > 1) drag.cancel(); }}
            >
              <View style={{ gap: 2 }}>
                <Each of={items()} key={i => text(i.id)}>{item => {
                  const id = text(item().id), queuing = () => item() === chat.pendingInboxAdmission(), status = () => queuing() ? 'queuing' : chat.compactionBarrier() ? 'compacting' : item().delivery === 'steer' ? 'steering' : null, held = () => props.heldSource?.item.id === id;
                  let rowNode: ViewRef | null = null;
                  const bindRow = (node: ViewRef | null) => {
                    if (node) { rowNode = node; geometry.set(id, node); }
                    else if (rowNode && geometry.get(id) === rowNode) { geometry.delete(id); rowNode = null; }
                  };
                  const canDrag = () => rowDraggable(id);
                  return <View
                    ref={bindRow}
                    testID={`queue-row-${text(item().id)}`}
                    accessibilityElementsHidden={held()}
                    style={{
                      flexDirection: 'row',
                      minWidth: 0,
                      minHeight: 30,
                      alignItems: 'center',
                      gap: 8,
                      paddingHorizontal: 8,
                      paddingVertical: 2,
                      borderRadius: 10,
                      ...desktopBtnTransition,
                      ...(held() ? { pointerEvents: 'none' as const } : {}),
                      ...rowDragStyle(id),
                    }}
                    hoverStyle={dragging() ? undefined : { backgroundColor: desktopGlassHoverFill() }}
                  >
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2, flexShrink: 0 }}>
                      <View
                        testID={`queue-reorder-${text(item().id)}`}
                        accessible
                        accessibilityLabel={t('chat.queuedMessage.reorderAria')}
                        style={{
                          width: 18,
                          height: 26,
                          borderRadius: 6,
                          alignItems: 'center',
                          justifyContent: 'center',
                          opacity: canDrag() ? 0.72 : 0.32,
                          cursor: canDrag() ? (draggedID() === id ? 'grabbing' : 'grab') : 'default',
                          ...desktopBtnTransition,
                        }}
                        hoverStyle={canDrag() && !dragging() ? { backgroundColor: desktopGlassHoverFill(), opacity: 1 } : undefined}
                        {...handleDragHandlers(id)}
                      >
                        <Icon name="draggable" size={12} color={p().mutedForeground} />
                      </View>
                      <Button
                        testID={`queue-remove-${text(item().id)}`}
                        class="disabled:opacity-40"
                        style={{ width: 26, height: 26, borderRadius: 7, alignItems: 'center', justifyContent: 'center', ...desktopSpringBtnTransition() }}
                        hoverStyle={desktopIconHover()}
                        activeStyle={desktopIconPressActive}
                        disabled={queuing() || disabled()}
                        accessibilityLabel={t('chat.queuedMessage.removeAria')}
                        onPress={() => { void chat.cancelInbox(text(item().id)); }}
                      >
                        <Icon name="delete-bin" size={13} color={p().mutedForeground} />
                      </Button>
                    </View>
                    <View
                      style={{
                        flex: 1,
                        minWidth: 0,
                        flexDirection: 'row',
                        alignItems: 'center',
                        ...(canDrag() ? { cursor: draggedID() === id ? 'grabbing' : 'grab' } : {}),
                      }}
                      {...previewDragHandlers(id)}
                    >
                      <QueuePreview id={id} payload={item().payload} desktop sessions={props.sessions} onSource={v => props.onFlightSource?.(id, v, viewport)} />
                    </View>
                    <If when={status()} else={<View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                      <Button
                        testID={`queue-edit-${text(item().id)}`}
                        class="disabled:opacity-40"
                        style={{
                          height: 26,
                          paddingHorizontal: 9,
                          borderRadius: 999,
                          flexDirection: 'row',
                          alignItems: 'center',
                          gap: 4,
                          backgroundColor: 'transparent',
                          ...desktopSpringBtnTransition(),
                        }}
                        hoverStyle={desktopPillHover(false)}
                        activeStyle={desktopPressActive}
                        disabled={disabled()}
                        accessibilityLabel={t('chat.queuedMessage.edit')}
                        onPress={async () => { if (await chat.editInbox(id)) props.onEdited?.(); }}
                      >
                        <Icon name="pencil" size={12} color={p().mutedForeground} />
                        <Text style={{ ...desktopActionLabel, color: desktopColorWithAlpha(p().foreground, 0.78), textTransform: 'capitalize' }}>
                          {t('chat.queuedMessage.edit')}
                        </Text>
                      </Button>
                      <Button
                        testID={`queue-steer-${text(item().id)}`}
                        class="disabled:opacity-40"
                        style={{
                          height: 26,
                          paddingHorizontal: 10,
                          borderRadius: 999,
                          borderWidth: 0.5,
                          borderColor: steerBorder(),
                          flexDirection: 'row',
                          alignItems: 'center',
                          gap: 4,
                          backgroundColor: desktopGlassInsetFill(),
                          ...desktopSpringBtnTransition(),
                        }}
                        hoverStyle={desktopPillHover(true)}
                        activeStyle={desktopPressActive}
                        disabled={disabled()}
                        accessibilityLabel={t('chat.queuedMessage.send')}
                        onPress={() => { void chat.steerInbox(id); }}
                      >
                        <Icon name="corner-down-left" size={12} color={p().foreground} />
                        <Text style={{ ...desktopActionLabel, color: p().foreground, textTransform: 'capitalize' }}>
                          {t('chat.queuedMessage.send')}
                        </Text>
                      </Button>
                    </View>}>
                      <View
                        testID={`queue-${status()}-${text(item().id)}`}
                        style={{
                          height: 26,
                          paddingHorizontal: 10,
                          borderRadius: 999,
                          backgroundColor: desktopGlassInsetFill(),
                          flexDirection: 'row',
                          alignItems: 'center',
                          gap: 5,
                          maxWidth: '50%',
                          flexShrink: 0,
                        }}
                        accessibilityLabel={status() ? t(statusText[status()!][1]) : ''}
                      >
                        <View style={{ animationName: props.visible !== false && chat.active() && lifecycle() === 'active' && !reduceMotion() ? 'spin' : 'none', animationDuration: 1000, animationTimingFunction: 'linear', animationIterationCount: 'infinite' }}>
                          <Icon name="loader-4" size={12} color={p().mutedForeground} />
                        </View>
                        <Text style={{ ...desktopActionLabel, color: p().mutedForeground, numberOfLines: 1, flexShrink: 1 }}>
                          {status() ? t(statusText[status()!][0]) : ''}
                        </Text>
                      </View>
                    </If>
                  </View>;
                }}</Each>
              </View>
            </Scroll>
            <If when={overlay() !== null}>
              <Overlay
                testID="chat-queue-drag-overlay"
                onCancel={drag.cancel}
                style={{
                  position: 'absolute',
                  top: overlay()?.y ?? 0,
                  left: overlay()?.x ?? 0,
                  width: overlay()?.width ?? 0,
                  height: overlay()?.height ?? 0,
                  pointerEvents: 'none',
                }}
              >
                <View
                  style={{
                    flex: 1,
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 8,
                    paddingHorizontal: 8,
                    borderRadius: 10,
                    borderWidth: 1,
                    borderColor: p().border,
                    backgroundColor: p().elevated,
                    boxShadow: colorScheme() === 'dark' ? '0 4px 16px rgba(0, 0, 0, 0.36)' : '0 4px 14px rgba(15, 23, 42, 0.12)',
                  }}
                >
                  <Icon name="draggable" size={12} color={p().mutedForeground} />
                  <Text style={{ ...desktopPreviewBase, flex: 1, minWidth: 0, color: p().foreground }}>
                    {queueOverlayLabel(draggedItem()?.payload)}
                  </Text>
                </View>
              </Overlay>
            </If>
          </View></If>
          <If when={hasQueue() && props.trailingVisible}>
            <View testID="chat-queue-goal-divider" style={{ height: 0.5, backgroundColor: desktopGlassDividerColor(), marginHorizontal: 8, marginVertical: 3 }} />
          </If>
          <If when={props.trailingVisible}>{props.trailing}</If>
        </View>
        <If when={docked}>
          <View testID="chat-queue-dock-overlap" accessible={false} style={{ height: dockOverlap, pointerEvents: 'none' }} />
        </If>
      </View>
    </If>;
  }

  return <If when={hasQueue() || !!props.trailingVisible}>
    <View testID="chat-queue-shell" class="mx-2 rounded-t-2xl bg-card/85 px-2.5 pt-1.5 border border-b-0 border-border/50" style={{ marginBottom: -16 }}>
      <View class="gap-1 pb-1.5">
        <If when={hasQueue()}><View testID="chat-queue">
          <Scroll
            testID="chat-queue-list"
            ref={v => { listView = v; }}
            class="max-h-48"
            keyboardShouldPersistTaps="always"
            scrollable={!dragging()}
            scrollEventThrottle={16}
            onScroll={onListScroll}
            onScrollDragStart={() => { if (!untracked(dragging)) drag.cancel(); }}
            onTouchStartCapture={e => { if (e.touches.length > 1) drag.cancel(); }}
          >
            <Each of={items()} key={i => text(i.id)}>{item => {
              const id = text(item().id), queuing = () => item() === chat.pendingInboxAdmission(), status = () => queuing() ? 'queuing' : chat.compactionBarrier() ? 'compacting' : item().delivery === 'steer' ? 'steering' : null, held = () => props.heldSource?.item.id === id;
              let rowNode: ViewRef | null = null;
              const bindRow = (node: ViewRef | null) => {
                if (node) { rowNode = node; geometry.set(id, node); }
                else if (rowNode && geometry.get(id) === rowNode) { geometry.delete(id); rowNode = null; }
              };
              const canDrag = () => rowDraggable(id);
              return <View
                ref={bindRow}
                testID={`queue-row-${text(item().id)}`}
                class="flex-row min-w-0 items-center gap-1 py-0.5"
                accessibilityElementsHidden={held()}
                style={{ ...(held() ? { pointerEvents: 'none' as const } : {}), ...rowDragStyle(id) }}
              >
                <View
                  testID={`queue-reorder-${text(item().id)}`}
                  accessible
                  accessibilityLabel={t('chat.queuedMessage.reorderAria')}
                  class="items-center justify-center"
                  style={{ width: 20, height: 28, flexShrink: 0, opacity: canDrag() ? .85 : .4 }}
                  {...handleDragHandlers(id)}
                >
                  <Icon name="draggable" size={12} color={token('muted-foreground')} />
                </View>
                <Button testID={`queue-remove-${text(item().id)}`} class="items-center justify-center disabled:opacity-50" style={{ width: 14, height: 28, flexShrink: 0 }} disabled={queuing() || disabled()} accessibilityLabel={t('chat.queuedMessage.removeAria')} onPress={() => { void chat.cancelInbox(text(item().id)); }}><Icon name="delete-bin" size={12} color={token('muted-foreground')} /></Button>
                <View class="flex-1 min-w-0 flex-row items-center" {...previewDragHandlers(id)}>
                  <QueuePreview id={id} payload={item().payload} sessions={props.sessions} onSource={v => props.onFlightSource?.(id, v, viewport)} />
                </View>
                <If when={status()} else={<View class="flex-row items-center gap-1.5" style={{ flexShrink: 0 }}>
                  <Button testID={`queue-edit-${text(item().id)}`} class="flex-row items-center gap-1.5 disabled:opacity-50" style={{ height: 28 }} disabled={disabled()} accessibilityLabel={t('chat.queuedMessage.edit')} onPress={async () => { if (await chat.editInbox(id)) props.onEdited?.(); }}><Icon name="pencil" size={12} color={token('muted-foreground')} /><Text class="text-muted-foreground" style={{ ...actionLabel, textTransform: 'capitalize' }}>{t('chat.queuedMessage.edit')}</Text></Button>
                  <Button testID={`queue-steer-${text(item().id)}`} class="flex-row items-center gap-1.5 disabled:opacity-50" style={{ height: 28 }} disabled={disabled()} accessibilityLabel={t('chat.queuedMessage.send')} onPress={() => { void chat.steerInbox(id); }}><Icon name="corner-down-left" size={12} color={token('muted-foreground')} /><Text class="text-muted-foreground" style={{ ...actionLabel, textTransform: 'capitalize' }}>{t('chat.queuedMessage.send')}</Text></Button>
                </View>}>
                  <View testID={`queue-${status()}-${text(item().id)}`} class="flex-row items-center gap-1" style={{ height: 28, maxWidth: '60%', flexShrink: 0 }} accessibilityLabel={status() ? t(statusText[status()!][1]) : ''}>
                    <View style={{ animationName: props.visible !== false && chat.active() && lifecycle() === 'active' && !reduceMotion() ? 'spin' : 'none', animationDuration: 1000, animationTimingFunction: 'linear', animationIterationCount: 'infinite' }}><Icon name="loader-4" size={12} color={token('muted-foreground')} /></View>
                    <Text class="min-w-0 shrink text-muted-foreground" style={{ ...actionLabel, numberOfLines: 1 }}>{status() ? t(statusText[status()!][0]) : ''}</Text>
                  </View>
                </If>
              </View>;
            }}</Each>
          </Scroll>
          <If when={overlay() !== null}>
            <Overlay
              testID="chat-queue-drag-overlay"
              onCancel={drag.cancel}
              style={{
                position: 'absolute',
                top: overlay()?.y ?? 0,
                left: overlay()?.x ?? 0,
                width: overlay()?.width ?? 0,
                height: overlay()?.height ?? 0,
                pointerEvents: 'none',
              }}
            >
              <View class="flex-1 flex-row items-center gap-1.5 rounded-xl border border-border bg-card px-2">
                <Icon name="draggable" size={12} color={token('muted-foreground')} />
                <Text class="flex-1 min-w-0 text-xs text-foreground" style={previewStyle}>
                  {queueOverlayLabel(draggedItem()?.payload)}
                </Text>
              </View>
            </Overlay>
          </If>
        </View></If>
        <If when={hasQueue() && props.trailingVisible}><View testID="chat-queue-goal-divider" class="my-0.5 border-t border-border/40" /></If>
        <If when={props.trailingVisible}>{props.trailing}</If>
      </View>
      <If when={hasQueue()}><View accessible={false} style={{ height: 16, pointerEvents: 'none' }} /></If>
    </View>
  </If>;
}
