import { colorScheme, computed, lifecycle, platform, reduceMotion, Scroll, Text, token, View, type JSX, type ViewRef } from 'nsh';
import { Button } from 'nsh/base';
import { buildMessageReferenceParts } from '../ui/src/lib/messages/references/detect';
import { splitQuotedConversationMessage } from '../ui/src/stores/composerQuotes';
import { nativeAppearance } from './appearance';
import { nativeAttachmentImage, nativeAttachmentName } from './attachment-presentation';
import { restoreAttachmentCitations } from './composer-attachments';
import { referenceChipColors } from './composer-inline-chips';
import { t } from './i18n';
import { list, record, text, type Row } from './model';
import { nativeReferenceLabel } from './message-references';
import type { createChat } from './state';
import { Icon } from './Icon';

type Chat = ReturnType<typeof createChat>;
type QueueChat = Pick<Chat, 'inbox' | 'pendingInboxAdmission' | 'queueError' | 'active' | 'queueBusy' | 'sending' | 'compactionBarrier' | 'editInbox' | 'steerInbox' | 'cancelInbox'>;
const action = 'min-h-11 px-3 py-2 rounded-xl bg-secondary active:bg-accent disabled:opacity-40 items-center justify-center';
const desktopAction = 'h-7 px-2.5 rounded-md text-xs bg-secondary hover:bg-accent disabled:opacity-40 items-center justify-center self-start';
const actionLabel = { fontSize: 11, lineHeight: 11, fontWeight: '500' } as const, previewStyle = { numberOfLines: 1, lineHeight: 20 } as const;
const statusText = { queuing: ['chat.queuedMessage.queuing', 'chat.queuedMessage.queuingAria'], compacting: ['chat.queuedMessage.waitingForCompaction', 'chat.queuedMessage.waitingForCompactionAria'], steering: ['chat.queuedMessage.sending', 'chat.queuedMessage.sendingAria'] } as const;

function QueuePreview(props: { id: string; payload: unknown; onSource: (view: ViewRef | null) => void }) {
  const preview = computed(() => {
    const payload = record(props.payload), raw = text(payload.text), quoted = splitQuotedConversationMessage(raw), source = quoted ? (quoted.body.trim() || quoted.quotes[0] || '') : raw;
    const nl = source.search(/[\r\n\u2028\u2029]/), line = nl < 0 ? source : `${source.slice(0, nl)}...`, files = list(payload.files);
    const citations = line.includes('[') ? files.flatMap(f => { const name = nativeAttachmentName(f).trim(); if (!name) return []; const src = record(f.source); return [{ name, uri: text(f.uri) || (src.type === 'uri' ? text(src.uri) : ''), mime: text(f.mime), image: nativeAttachmentImage(f) }]; }) : [];
    const parts = buildMessageReferenceParts(restoreAttachmentCitations(line, citations), { citationIcons: new Map(citations.map(f => [f.name.toLowerCase(), f.image ? 'image' as const : 'attachment' as const])), allowPathHeuristics: true });
    return { line, parts: parts ?? [], label: parts?.map(p => p.type === 'text' ? p.text : nativeReferenceLabel(p.decoration)).join('') ?? line, attachmentCount: parts?.some(p => p.type === 'reference' && (p.decoration.kind === 'image' || p.decoration.kind === 'attachment')) ? 0 : files.length };
  });
  const colors = computed(() => { const s = colorScheme(); return referenceChipColors(nativeAppearance.current()?.webTheme?.[s], s === 'dark'); });
  return <View ref={props.onSource} class="flex-1 min-w-0 flex-row items-center gap-1" accessibilityLabel={preview().label || t('chat.queuedMessage.empty')}>
    <View testID={`queue-preview-${props.id}`} class="flex-1 min-w-0 flex-row items-center overflow-hidden">
      <If when={preview().parts.length > 0} else={<Text class="flex-1 min-w-0 text-xs text-foreground" style={previewStyle}>{preview().line || t('chat.queuedMessage.empty')}</Text>}>
        <Each of={preview().parts} key={(_p, i) => i}>{part => {
          const dec = () => { const v = part(); return v.type === 'reference' ? v.decoration : undefined; }, color = () => dec()?.kind === 'skill' ? colors().skill : colors().primary;
          return <If when={!!dec()} else={<Text class="min-w-0 shrink text-xs text-foreground" style={previewStyle}>{part().type === 'text' ? (part() as { text: string }).text : ''}</Text>}>
            <View testID={`queue-reference-${dec()?.kind}`} class="min-w-0 shrink flex-row items-center gap-0.5"><If when={!!dec()?.icon}><View class="shrink-0"><Icon name={dec()!.icon!} size={12} color={color()} /></View></If><Text class="min-w-0 shrink text-xs" style={{ ...previewStyle, color: color() }}>{nativeReferenceLabel(dec()!)}</Text></View>
          </If>;
        }}</Each>
      </If>
    </View>
    <If when={preview().attachmentCount > 0}><View class="flex-row items-center gap-0.5" style={{ flexShrink: 0 }}><Icon name="attachment-2" size={11} color={token('muted-foreground')} /><Text class="text-xs text-muted-foreground" style={{ lineHeight: 16 }}>{preview().attachmentCount}</Text></View></If>
  </View>;
}

export function NativeChatQueue(props: { chat: QueueChat; visible?: boolean; onEdited?: () => void; trailing?: JSX.Element; trailingVisible?: boolean; heldSource?: { item: Row; index: number } | null; onFlightSource?: (id: string, view: ViewRef | null, list: () => ViewRef | null) => void }) {
  const { chat } = props, disabled = () => !!chat.queueBusy() || chat.sending() || !chat.active();
  const items = computed(() => {
    const pending = chat.pendingInboxAdmission(), listItems = pending ? [...chat.inbox(), pending] : chat.inbox(), held = props.heldSource;
    if (!held || listItems.some(i => i.id === held.item.id)) return listItems;
    const at = Math.min(listItems.length, Math.max(0, held.index));
    return [...listItems.slice(0, at), held.item, ...listItems.slice(at)];
  });
  const hasQueue = () => items().length > 0 || !!chat.queueError();
  let listView: ViewRef | null = null; const viewport = () => listView;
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
                <QueuePreview id={id} payload={item().payload} onSource={v => props.onFlightSource?.(id, v, viewport)} />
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
  return (
    <If when={!!props.chat.queueEdit()}><View testID="queue-edit-recovery" class="gap-2"><Text role="alert" class="text-xs text-muted-foreground">{t('chat.chatInput.toast.queueOperationStatusUnknown')}</Text><Button testID="queue-edit-retry" class={desktop ? desktopAction : action} disabled={!!props.chat.queueBusy() || props.chat.sending() || !props.chat.active()} onPress={async () => { const edit = props.chat.queueEdit(); if (edit && await props.chat.editInbox(edit.id)) props.onEdited?.(); }}><Text class={desktop ? 'text-xs text-foreground' : 'text-foreground'}>{t('chat.questionDelegate.retry')}</Text></Button></View></If>
  );
}
