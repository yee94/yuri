import { colorScheme, computed, lifecycle, platform, reduceMotion, Scroll, Text, token, View, type JSX, type ViewRef, type ViewStyle } from 'nsh';
import { Button } from 'nsh/base';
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
import type { createChat } from './state';
import { Icon } from './Icon';
import { NativeAgentAvatar } from './agent-avatar';

type Chat = ReturnType<typeof createChat>;
type QueueChat = Pick<Chat, 'inbox' | 'pendingInboxAdmission' | 'queueError' | 'active' | 'queueBusy' | 'sending' | 'compactionBarrier' | 'editInbox' | 'steerInbox' | 'cancelInbox'>;
const action = 'min-h-11 px-3 py-2 rounded-xl bg-secondary active:bg-accent disabled:opacity-40 items-center justify-center';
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

export function NativeChatQueue(props: { chat: QueueChat; visible?: boolean; docked?: boolean; sessions?: () => readonly NativeMessageReferenceSession[]; onEdited?: () => void; trailing?: JSX.Element; trailingVisible?: boolean; heldSource?: { item: Row; index: number } | null; onFlightSource?: (id: string, view: ViewRef | null, list: () => ViewRef | null) => void }) {
  const { chat } = props, disabled = () => !!chat.queueBusy() || chat.sending() || !chat.active();
  const desktop = platform?.desktop === true;
  const items = computed(() => {
    const pending = chat.pendingInboxAdmission(), listItems = pending ? [...chat.inbox(), pending] : chat.inbox(), held = props.heldSource;
    if (!held || listItems.some(i => i.id === held.item.id)) return listItems;
    const at = Math.min(listItems.length, Math.max(0, held.index));
    return [...listItems.slice(0, at), held.item, ...listItems.slice(at)];
  });
  const hasQueue = () => items().length > 0 || !!chat.queueError();
  let listView: ViewRef | null = null; const viewport = () => listView;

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
      const dark = colorScheme() === 'dark';
      return platform.os === 'macos'
        ? {
            marginHorizontal: 14,
            marginBottom: -dockOverlap,
            zIndex: 0,
            borderRadius: 16,
            borderCurve: 'continuous',
            borderWidth: 0,
            backgroundColor: 'transparent',
            glassEffect: 'regular',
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
            backgroundColor: dark ? 'rgba(28, 28, 32, 0.78)' : 'rgba(248, 248, 250, 0.86)',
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
            <If when={!!chat.queueError()}>
              <Text role="alert" style={{ paddingHorizontal: 8, paddingVertical: 4, fontSize: 12, lineHeight: 16, color: p().error }}>
                {t('chat.chatInput.toast.queueOperationFailed')}
              </Text>
            </If>
            <Scroll testID="chat-queue-list" ref={v => { listView = v; }} style={{ maxHeight: 160 }} keyboardShouldPersistTaps="always">
              <View style={{ gap: 2 }}>
                <Each of={items()} key={i => text(i.id)}>{item => {
                  const id = text(item().id), queuing = () => item() === chat.pendingInboxAdmission(), status = () => queuing() ? 'queuing' : chat.compactionBarrier() ? 'compacting' : item().delivery === 'steer' ? 'steering' : null, held = () => props.heldSource?.item.id === id;
                  return <View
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
                    }}
                    hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                  >
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2, flexShrink: 0 }}>
                      <Button
                        testID={`queue-reorder-disabled-${text(item().id)}`}
                        disabled
                        accessibilityLabel={t('chat.queuedMessage.reorderAria')}
                        style={{ width: 14, height: 26, borderRadius: 6, alignItems: 'center', justifyContent: 'center', opacity: 0.38 }}
                      >
                        <Icon name="draggable" size={12} color={p().mutedForeground} />
                      </Button>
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
                    <QueuePreview id={id} payload={item().payload} desktop sessions={props.sessions} onSource={v => props.onFlightSource?.(id, v, viewport)} />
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
          <If when={!!chat.queueError()}><Text role="alert" class="px-1 text-xs text-muted-foreground">{t('chat.chatInput.toast.queueOperationFailed')}</Text></If>
          <Scroll testID="chat-queue-list" ref={v => { listView = v; }} class="max-h-48" keyboardShouldPersistTaps="always">
            <Each of={items()} key={i => text(i.id)}>{item => {
              const id = text(item().id), queuing = () => item() === chat.pendingInboxAdmission(), status = () => queuing() ? 'queuing' : chat.compactionBarrier() ? 'compacting' : item().delivery === 'steer' ? 'steering' : null, held = () => props.heldSource?.item.id === id;
              return <View testID={`queue-row-${text(item().id)}`} class="flex-row min-w-0 items-center gap-1 py-0.5" accessibilityElementsHidden={held()} style={held() ? { pointerEvents: 'none' } : undefined}>
                <Button testID={`queue-reorder-disabled-${text(item().id)}`} disabled accessibilityLabel={t('chat.queuedMessage.reorderAria')} class="items-center justify-center" style={{ width: 12, height: 28, flexShrink: 0, opacity: .5 }}><Icon name="draggable" size={12} color={token('muted-foreground')} /></Button>
                <Button testID={`queue-remove-${text(item().id)}`} class="items-center justify-center disabled:opacity-50" style={{ width: 12, height: 28, flexShrink: 0 }} disabled={queuing() || disabled()} accessibilityLabel={t('chat.queuedMessage.removeAria')} onPress={() => { void chat.cancelInbox(text(item().id)); }}><Icon name="delete-bin" size={12} color={token('muted-foreground')} /></Button>
                <QueuePreview id={id} payload={item().payload} sessions={props.sessions} onSource={v => props.onFlightSource?.(id, v, viewport)} />
                <If when={status()} else={<View class="flex-row items-center gap-1.5" style={{ flexShrink: 0 }}>
                  <Button testID={`queue-edit-${text(item().id)}`} class="flex-row items-center gap-1.5 disabled:opacity-50" style={{ height: 28 }} disabled={disabled()} accessibilityLabel={t('chat.queuedMessage.edit')} onPress={async () => { if (await chat.editInbox(id)) props.onEdited?.(); }}><Icon name="pencil" size={12} color={token('muted-foreground')} /><Text class="text-muted-foreground" style={{ ...actionLabel, textTransform: 'capitalize' }}>{t('chat.queuedMessage.edit')}</Text></Button>
                  <Button testID={`queue-steer-${text(item().id)}`} class="flex-row items-center gap-1.5 disabled:opacity-50" style={{ height: 28 }} disabled={disabled()} accessibilityLabel={t('chat.queuedMessage.send')} onPress={() => { void chat.steerInbox(id); }}><Icon name="corner-down-left" size={12} color={token('muted-foreground')} /><Text class="text-muted-foreground" style={{ ...actionLabel, textTransform: 'capitalize' }}>{t('chat.queuedMessage.send')}</Text></Button>
                </View>}>
                  <View testID={`queue-${status()}-${text(item().id)}`} class="flex-row items-center gap-1" style={{ height: 28, maxWidth: '60%', flexShrink: 0 }} accessibilityLabel={t(statusText[status()!][1])}>
                    <View style={{ animationName: props.visible !== false && chat.active() && lifecycle() === 'active' && !reduceMotion() ? 'spin' : 'none', animationDuration: 1000, animationTimingFunction: 'linear', animationIterationCount: 'infinite' }}><Icon name="loader-4" size={12} color={token('muted-foreground')} /></View>
                    <Text class="min-w-0 shrink text-muted-foreground" style={{ ...actionLabel, numberOfLines: 1 }}>{t(statusText[status()!][0])}</Text>
                  </View>
                </If>
              </View>;
            }}</Each>
          </Scroll>
        </View></If>
        <If when={hasQueue() && props.trailingVisible}><View testID="chat-queue-goal-divider" class="my-0.5 border-t border-border/40" /></If>
        <If when={props.trailingVisible}>{props.trailing}</If>
      </View>
      <If when={hasQueue()}><View accessible={false} style={{ height: 16, pointerEvents: 'none' }} /></If>
    </View>
  </If>;
}

export function NativeQueueEditRecovery(props: { chat: Chat; onEdited?: () => void }) {
  const desktop = platform?.desktop === true;
  if (desktop) {
    const p = () => desktopPalette();
    const curve = platform.os === 'macos' ? { borderCurve: 'continuous' as const } : {};
    return (
      <If when={!!props.chat.queueEdit()}>
        <View
          testID="queue-edit-recovery"
          style={{
            width: '100%',
            ...desktopGlassPillStyle(14),
            ...curve,
            paddingHorizontal: 14,
            paddingVertical: 8,
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
          }}
        >
          <Text role="alert" style={{ flex: 1, minWidth: 0, fontSize: 12, lineHeight: 16, color: p().mutedForeground }}>
            {t('chat.chatInput.toast.queueOperationStatusUnknown')}
          </Text>
          <Button
            testID="queue-edit-retry"
            class="disabled:opacity-40"
            style={{
              height: 26,
              paddingHorizontal: 10,
              borderRadius: 999,
              borderWidth: 0.5,
              borderColor: colorScheme() === 'dark' ? 'rgba(255, 255, 255, 0.10)' : 'rgba(15, 23, 42, 0.06)',
              backgroundColor: desktopGlassInsetFill(),
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
              ...desktopSpringBtnTransition(),
            }}
            hoverStyle={desktopPillHover(true)}
            activeStyle={desktopPressActive}
            disabled={!!props.chat.queueBusy() || props.chat.sending() || !props.chat.active()}
            onPress={async () => { const edit = props.chat.queueEdit(); if (edit && await props.chat.editInbox(edit.id)) props.onEdited?.(); }}
          >
            <Text style={{ ...desktopActionLabel, color: p().foreground }}>{t('chat.questionDelegate.retry')}</Text>
          </Button>
        </View>
      </If>
    );
  }
  return (
    <If when={!!props.chat.queueEdit()}><View testID="queue-edit-recovery" class="gap-2"><Text role="alert" class="text-xs text-muted-foreground">{t('chat.chatInput.toast.queueOperationStatusUnknown')}</Text><Button testID="queue-edit-retry" class={action} disabled={!!props.chat.queueBusy() || props.chat.sending() || !props.chat.active()} onPress={async () => { const edit = props.chat.queueEdit(); if (edit && await props.chat.editInbox(edit.id)) props.onEdited?.(); }}><Text class="text-foreground">{t('chat.questionDelegate.retry')}</Text></Button></View></If>
  );
}
