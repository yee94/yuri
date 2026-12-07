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
const actionLabel = { fontSize: 11, lineHeight: 11, fontWeight: '500' } as const;
const composerOverlap = 16;
const previewStyle = { numberOfLines: 1, lineHeight: 20 } as const;

function QueuePreview(props: { id: string; payload: unknown; onSource: (view: ViewRef | null) => void }) {
  const preview = computed(() => {
    const payload = record(props.payload);
    const rawSource = text(payload.text);
    const quoted = splitQuotedConversationMessage(rawSource);
    const source = quoted ? (quoted.body.trim() || quoted.quotes[0] || '') : rawSource;
    const newline = source.search(/[\r\n\u2028\u2029]/);
    const line = newline < 0 ? source : source.slice(0, newline) + '...';
    const files = list(payload.files);
    const citations = line.includes('[') ? files.flatMap(file => {
      const name = nativeAttachmentName(file).trim();
      if (!name) return [];
      const fileSource = record(file.source);
      const uri = text(file.uri) || (fileSource.type === 'uri' ? text(fileSource.uri) : '');
      return [{ name, uri, mime: text(file.mime), image: nativeAttachmentImage(file) }];
    }) : [];
    const citationIcons = new Map(citations.map(file => [file.name.toLowerCase(), file.image ? 'image' as const : 'attachment' as const]));
    const parts = buildMessageReferenceParts(restoreAttachmentCitations(line, citations), { citationIcons, allowPathHeuristics: true });
    const label = parts?.map(part => part.type === 'text' ? part.text : nativeReferenceLabel(part.decoration)).join('') ?? line;
    const hasInlineAttachment = parts?.some(part => part.type === 'reference' && (part.decoration.kind === 'image' || part.decoration.kind === 'attachment'));
    return { line, parts: parts ?? [], label, attachmentCount: hasInlineAttachment ? 0 : files.length };
  });
  const colors = computed(() => {
    const scheme = colorScheme();
    return referenceChipColors(nativeAppearance.current()?.webTheme?.[scheme], scheme === 'dark');
  });
  return <View ref={props.onSource} class="flex-1 min-w-0 flex-row items-center gap-1" accessibilityLabel={preview().label || t('chat.queuedMessage.empty')}>
    <View testID={`queue-preview-${props.id}`} class="flex-1 min-w-0 flex-row items-center overflow-hidden">
      <If when={preview().parts.length > 0} else={<Text class="flex-1 min-w-0 text-xs text-foreground" style={previewStyle}>{preview().line || t('chat.queuedMessage.empty')}</Text>}>
        <Each of={preview().parts} key={(_part, index) => index}>{part => {
          const plainText = () => {
            const value = part();
            return value.type === 'text' ? value.text : '';
          };
          const decoration = () => {
            const value = part();
            return value.type === 'reference' ? value.decoration : undefined;
          };
          const icon = () => decoration()?.icon;
          const color = () => decoration()?.kind === 'skill' ? colors().skill : colors().primary;
          return <If when={!!decoration()} else={<Text class="min-w-0 shrink text-xs text-foreground" style={previewStyle}>{plainText()}</Text>}>
            <View testID={`queue-reference-${decoration()?.kind}`} class="min-w-0 shrink flex-row items-center gap-0.5">
              <If when={!!icon()}><View class="shrink-0"><Icon name={icon()!} size={12} color={color()} /></View></If>
              <Text class="min-w-0 shrink text-xs" style={{ ...previewStyle, color: color() }}>{decoration() ? nativeReferenceLabel(decoration()!) : ''}</Text>
            </View>
          </If>;
        }}</Each>
      </If>
    </View>
    <If when={preview().attachmentCount > 0}><View class="shrink-0 flex-row items-center gap-0.5" accessibilityLabel={t('chat.queuedMessage.attachments', { count: preview().attachmentCount })}><Icon name="attachment-2" size={12} color={token('muted-foreground')} /><Text class="text-xs text-muted-foreground">{preview().attachmentCount}</Text></View></If>
  </View>;
}

/** The server inbox is separate from history; draft changes never enumerate it. */
export function NativeChatQueue(props: { chat: QueueChat; trailing?: JSX.Element; trailingVisible?: boolean; heldSource?: { item: Row; index: number } | null; onFlightSource?: (id: string, view: ViewRef | null, list: () => ViewRef | null) => void; onEdited?: () => void; visible?: boolean }) {
  const chat = props.chat;
  let listView: ViewRef | null = null;
  const viewport = () => listView;
  const items = computed(() => {
    const inbox = chat.inbox(), pending = chat.pendingInboxAdmission(), held = props.heldSource;
    const live = pending && !inbox.some(item => item.id === pending.id) ? [...inbox, pending] : inbox;
    if (!held || live.some(item => item.id === held.item.id)) return live;
    return [...live.slice(0, held.index), held.item, ...live.slice(held.index)];
  });
  const hasQueue = () => items().length > 0 || !!chat.queueError();
  const disabled = () => !chat.active() || !!chat.queueBusy() || chat.sending();
  return <If when={hasQueue() || props.trailingVisible}>
    <View testID="chat-queue-shell" class="relative overflow-hidden rounded-[20px] bg-background border border-border/50" style={{
      borderColor: colorScheme() === 'dark' ? 'transparent' : undefined,
      marginHorizontal: hasQueue() ? 8 : 0,
      marginBottom: hasQueue() ? -composerOverlap : 4,
    }}>
      <If when={colorScheme() === 'dark'}><View accessible={false} class="absolute inset-0 bg-foreground" style={{ opacity: .04, pointerEvents: 'none' }} /></If>
      <View class="px-1.5 py-1">
      <If when={hasQueue()}><View testID="chat-queue">
        <If when={!!chat.queueError()}><Text role="alert" class="px-1 text-xs text-destructive">{t('chat.chatInput.toast.queueOperationFailed')}</Text></If>
        <Scroll testID="chat-queue-list" ref={view => { listView = view; }} class="max-h-48" keyboardShouldPersistTaps="always">
          <Each of={items()} key={item => text(item.id)}>{item => {
            const id = text(item().id);
            const queuing = () => item() === chat.pendingInboxAdmission();
            const waiting = () => chat.compactionBarrier();
            const steering = () => item().delivery === 'steer';
            const status = () => queuing() ? 'queuing' : waiting() ? 'compacting' : steering() ? 'steering' : null;
            const statusLabel = () => queuing() ? 'chat.queuedMessage.queuing' : waiting() ? 'chat.queuedMessage.waitingForCompaction' : 'chat.queuedMessage.sending';
            const statusAria = () => queuing() ? 'chat.queuedMessage.queuingAria' : waiting() ? 'chat.queuedMessage.waitingForCompactionAria' : 'chat.queuedMessage.sendingAria';
            const held = () => props.heldSource?.item.id === id;
            return <View testID={`queue-row-${text(item().id)}`} class="flex-row min-w-0 items-center gap-1 py-0.5" accessibilityElementsHidden={held()}
              style={held() ? { pointerEvents: 'none' } : undefined}>
            <Button testID={`queue-reorder-disabled-${text(item().id)}`} disabled accessibilityLabel={t('chat.queuedMessage.reorderAria')} class="items-center justify-center" style={{ width: 12, height: 28, flexShrink: 0, opacity: .5 }}><Icon name="draggable" size={12} color={token('muted-foreground')} /></Button>
             <Button testID={`queue-remove-${text(item().id)}`} class="items-center justify-center disabled:opacity-50" style={{ width: 12, height: 28, flexShrink: 0 }} disabled={queuing() || disabled()} accessibilityLabel={t('chat.queuedMessage.removeAria')} onPress={() => { void chat.cancelInbox(text(item().id)); }}><Icon name="delete-bin" size={12} color={token('muted-foreground')} /></Button>
            <QueuePreview id={id} payload={item().payload} onSource={view => props.onFlightSource?.(id, view, viewport)} />
            <If when={status()} else={
              <View class="flex-row items-center gap-1.5" style={{ flexShrink: 0 }}>
                <Button testID={`queue-edit-${text(item().id)}`} class="flex-row items-center gap-1.5 disabled:opacity-50" style={{ height: 28 }} disabled={disabled()} accessibilityLabel={t('chat.queuedMessage.edit')} onPress={async () => { if (await chat.editInbox(id)) props.onEdited?.(); }}><Icon name="pencil" size={12} color={token('muted-foreground')} /><Text class="text-muted-foreground" style={{ ...actionLabel, textTransform: 'capitalize' }}>{t('chat.queuedMessage.edit')}</Text></Button>
                <Button testID={`queue-steer-${text(item().id)}`} class="flex-row items-center gap-1.5 disabled:opacity-50" style={{ height: 28 }} disabled={disabled()} accessibilityLabel={t('chat.queuedMessage.send')} onPress={() => { void chat.steerInbox(id); }}><Icon name="corner-down-left" size={12} color={token('muted-foreground')} /><Text class="text-muted-foreground" style={{ ...actionLabel, textTransform: 'capitalize' }}>{t('chat.queuedMessage.send')}</Text></Button>
              </View>
            }>
               <View testID={`queue-${status()}-${text(item().id)}`} class="flex-row items-center gap-1" style={{ height: 28, maxWidth: '60%', flexShrink: 0 }}
                 accessibilityLabel={t(statusAria())}>
                <View style={{ animationName: props.visible !== false && chat.active() && lifecycle() === 'active' && !reduceMotion() ? 'spin' : 'none', animationDuration: 1000, animationTimingFunction: 'linear', animationIterationCount: 'infinite' }}><Icon name="loader-4" size={12} color={token('muted-foreground')} /></View>
                 <Text class="min-w-0 shrink text-muted-foreground" style={{ ...actionLabel, numberOfLines: 1 }}>{t(statusLabel())}</Text>
              </View>
            </If>
          </View>;
          }}</Each>
        </Scroll>
      </View></If>
      <If when={hasQueue() && props.trailingVisible}><View testID="chat-queue-goal-divider" class="my-0.5 border-t border-border/40" /></If>
      <If when={props.trailingVisible}>{props.trailing}</If>
      </View>
      <If when={hasQueue()}><View accessible={false} style={{ height: composerOverlap, pointerEvents: 'none' }} /></If>
    </View>
  </If>;
}

export function NativeQueueEditRecovery(props: { chat: Chat; onEdited?: () => void }) {
  const chat = props.chat;
  const desktop = platform?.desktop === true;
  return <If when={!!chat.queueEdit()}><View testID="queue-edit-recovery" class="gap-2">
      <Text role="alert" class="text-xs text-muted-foreground">{t('chat.chatInput.toast.queueOperationStatusUnknown')}</Text>
      <Button testID="queue-edit-retry" class={desktop ? desktopAction : action} disabled={!!chat.queueBusy() || chat.sending() || !chat.active()} onPress={async () => { const edit = chat.queueEdit(); if (edit && await chat.editInbox(edit.id)) props.onEdited?.(); }}><Text class={desktop ? 'text-xs text-foreground' : 'text-foreground'}>{t('chat.questionDelegate.retry')}</Text></Button>
    </View></If>;
}
