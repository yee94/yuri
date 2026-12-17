import { cleanup, Clipboard, computed, effect, lifecycle, platform, signal, Storage, Text, View, type Signal, type ViewStyle } from 'nsh';
import { token } from './appearance-colors';
import { Button } from 'nsh/base';
import { createActive, createTimeout } from './kit';
import { feedbackErrorKey } from './error-feedback';
import { NativeToast, NoticeBadge, noticeSurfaceStyle, UndoCountdown, type ToastMessage } from './error-notice';
import { t } from './i18n';
import { record, type Attachment, type ChatTarget, type Message } from './model';
import { query } from './runtime';
import { app, captureHostRequest } from './state';
import { nativeUserCopyText } from './transcript-body-model';
import type { PageOperation } from './page-operations';
import { Icon } from './Icon';
import { NativeTurnMetrics } from './transcript-tools-turn';
import { NativeUserTimestamp } from './transcript-time';
import { createTranscriptActions, nativeEditFiles, nativeRevertFrom, type NativeEditDraft, type NativeRevert, type NativeSessionHistorySnapshot, type NativeSessionHistoryReceipt } from './transcript-actions-core';
import { stashCopiedMessageForComposer } from './composer-clipboard';
import { composerSourceFromMessage, restoreNativeComposer } from './composer-restoration';
import { historyDraftSnapshot, replaceHistoryDraft, sameHistoryDraft, type HistoryDraftSnapshot } from './transcript-actions-backup';
import type { ReferenceScope, ScopedReferenceDocument } from './composer-references';
import { NativeSpeechAction, type NativeSpeech } from './speech';
import { nativeAppearance } from './appearance';
import { nativeAssistantTps } from './chat-preferences-core';
import { inNativeSessionActionStorageLane } from './transcript-actions-storage';
import { hasVisibleText } from '../ui/src/components/chat/message/partUtils';
import {
  DESKTOP_ICON_SPRING_ACTIVE_STYLE,
  DesktopConfirmPop,
  DesktopSpinner,
  desktopIconSpringHoverStyle,
  desktopSpringTransition,
} from './desktop-motion';
import { desktopPalette } from './desktop-theme';

const revertSecondaryPill = 'shrink-0 h-7 px-2.5 rounded-full bg-secondary hover:bg-accent active:bg-accent disabled:opacity-40 flex-row items-center justify-center gap-1';
const revertPrimaryPill = 'shrink-0 h-8 pl-3 pr-2.5 rounded-full bg-primary flex-row items-center justify-center gap-1.5 hover:opacity-90 active:opacity-90 disabled:opacity-40';
const iconAction = 'h-6 w-6 items-center justify-center rounded-lg active:bg-accent disabled:opacity-50', REVERT_UNDO_MS = 10_000, actionIconSize = () => platform?.desktop === true || platform.os === 'android' ? 14 : 16;

export type NativeRevertedItem = { id: string; message: Message; text: string };
export type HistoryNoticeAction = 'edit' | 'revert' | 'fork' | 'redo' | 'copy' | 'history';

/** Liquid Glass revert undo bar with a finite countdown ring; server revert remains restorable after the countdown ends. */
export function NativeRevertIndicator(props: { revert: () => NativeRevert | null; items: () => readonly NativeRevertedItem[]; fileSummary: () => string; busy: () => boolean; collapsed: () => boolean; onToggleCollapsed: () => void; onRedo: () => void; onFork: (item: NativeRevertedItem) => void; onRestore: (messageID: string) => void }) {
  const undoDeadline = signal<number | null>(null), timer = createTimeout();
  let lastMarker: string | null = null;
  effect(() => {
    const marker = props.revert()?.messageID ?? null;
    if (!marker) { lastMarker = null; undoDeadline.set(null); timer.clear(); return; }
    if (marker !== lastMarker) { lastMarker = marker; const deadline = Date.now() + REVERT_UNDO_MS; undoDeadline.set(deadline); timer.schedule(() => { if (undoDeadline() === deadline) undoDeadline.set(null); }, REVERT_UNDO_MS); }
  });
  const expanded = () => props.items().length > 0 && !props.collapsed(), title = () => props.items().length > 0 ? `${t('chat.revertPopover.title')} · ${props.items().length}` : t('chat.revertPopover.title');
  const header = () => <><NoticeBadge kind="warning" icon="arrow-go-back" compact /><View class="flex-1 min-w-0"><Text class="text-sm font-semibold" style={{ color: token('foreground'), numberOfLines: 1 }}>{title()}</Text><If when={!!props.fileSummary()}><Text class="text-xs" style={{ color: token('muted-foreground'), numberOfLines: 1 }}>{`${t('chat.revertPopover.files')}: ${props.fileSummary()}`}</Text></If></View><If when={props.items().length > 0}><Icon name={props.collapsed() ? 'arrow-down-s' : 'arrow-up-s'} size={15} color={token('muted-foreground')} /></If></>;
  return <View class="px-3 pb-1.5"><View testID="history-revert-indicator" style={noticeSurfaceStyle(expanded() ? 22 : 999)}>
    <View class="flex-row items-center" style={{ paddingLeft: 10, paddingRight: 8, paddingVertical: 7, gap: 8, minHeight: 46 }}>
      <If when={props.items().length > 0} else={<View class="flex-1 min-w-0 flex-row items-center gap-2">{header()}</View>}><Button testID="history-revert-toggle" class="flex-1 min-w-0 flex-row items-center gap-2 active:opacity-80" onPress={props.onToggleCollapsed}>{header()}</Button></If>
      <Button testID="history-redo" class={revertPrimaryPill} accessibilityLabel={t('chat.revertIndicator.redoAria')} disabled={props.busy()} onPress={props.onRedo}><Text class="text-xs font-semibold" style={{ color: token('primary-foreground') }}>{t('chat.revertIndicator.redo')}</Text><If when={!!undoDeadline() && !props.busy() ? undoDeadline() : null} else={<Icon name="arrow-go-forward" size={13} color={token('primary-foreground')} />}>{deadline => <UndoCountdown deadline={deadline()} duration={REVERT_UNDO_MS} />}</If></Button>
    </View>
    <If when={expanded()}><View style={{ height: 0.5, backgroundColor: token('border'), marginHorizontal: 12, opacity: 0.6 }} /><View class="px-3 pt-2 pb-2.5 gap-2"><Each of={props.items()}>{item => <View class="flex-row items-center gap-2">
      <Text class="flex-1 min-w-0 text-xs" style={{ color: token('foreground'), numberOfLines: 1 }}>{item().text}</Text>
      <Button testID={`history-revert-fork-${item().id}`} class={revertSecondaryPill} disabled={props.busy()} onPress={() => props.onFork(item())}><Icon name="git-branch" size={12} color={token('foreground')} /><Text class="text-xs font-medium" style={{ color: token('foreground') }}>{t('chat.revertPopover.fork')}</Text></Button>
      <Button testID={`history-revert-restore-${item().id}`} class={revertSecondaryPill} disabled={props.busy()} onPress={() => props.onRestore(item().id)}><Icon name="arrow-go-forward" size={12} color={token('foreground')} /><Text class="text-xs font-medium" style={{ color: token('foreground') }}>{t('chat.revertPopover.restore')}</Text></Button>
    </View>}</Each></View></If>
  </View></View>;
}

const historyActionNotice = (failure: unknown, kind: HistoryNoticeAction = 'history'): ToastMessage => failure instanceof Error && failure.message === 'Session is running' ? { kind: 'warning', title: t('chat.revert.toast.busy') } : { kind: 'error', title: t(kind === 'fork' ? 'chat.fork.toast.failed' : kind === 'revert' || kind === 'redo' ? 'chat.revert.toast.failed' : feedbackErrorKey(failure)) };
const ActionIcon = (props: { testID: string; icon: 'arrow-go-back' | 'edit' | 'git-branch' | 'file-copy' | 'check' | 'close'; label: string; disabled?: boolean; onPress: () => void }) =>
  <Button testID={props.testID} class={iconAction} hitSlop={10} accessibilityLabel={props.label} disabled={props.disabled} onPress={props.onPress}><Icon name={props.icon} size={actionIconSize()} color={token('muted-foreground')} /></Button>;
const CopyAction = (props: { id: string; copied: () => boolean; disabled?: boolean; onPress: () => void }) =>
  <ActionIcon testID={`history-copy-${props.id}`} icon={props.copied() ? 'check' : 'file-copy'} label={t(props.copied() ? 'chat.messageBody.shellCommand.copied' : 'chat.messageBody.actions.copyMessage')} disabled={props.disabled} onPress={props.onPress} />;

function copyableUserFiles(files: readonly import('./model').Row[]): Attachment[] {
  const result: Attachment[] = [];
  for (const file of files) {
    if (file.slim === true) continue;
    const mime = typeof file.mime === 'string' && file.mime.trim() ? file.mime.trim() : 'application/octet-stream';
    const src = record(file.source);
    const uri = (typeof file.uri === 'string' && file.uri.trim())
      || (src.type === 'uri' && typeof src.uri === 'string' && src.uri.trim())
      || (typeof file.url === 'string' && file.url.trim())
      || (typeof file.data === 'string' && file.data ? `data:${mime};base64,${file.data}` : '');
    const name = (typeof file.name === 'string' && file.name.trim()) || (typeof file.filename === 'string' && file.filename.trim()) || '';
    if (!uri || !name) continue;
    result.push({ uri, name, mime });
  }
  return result;
}

function stashUserMessageForCopy(
  copiedText: string,
  msg: Message,
  directory: string,
  sessions?: readonly { id: string; title?: string }[],
): void {
  try {
    const restored = restoreNativeComposer({
      ...composerSourceFromMessage(record(msg.contextRaw), msg),
      files: copyableUserFiles(msg.files),
      directory,
      sessions,
    });
    stashCopiedMessageForComposer(copiedText, restored);
  } catch { /* Plain text copy still succeeds if an attachment is non-restorable. */ }
}

/** Session user footer while a new session is still being created: server actions stay disabled, while local copy works once landed. */
export function NativeProvisionalUserActions(props: { message: () => Message; concealed?: boolean }) {
  const copied = signal(false), alive = createActive(() => true, false);
  effect(() => { props.message().id; copied.set(false); });
  return <View class="gap-2" accessibilityElementsHidden={props.concealed} style={props.concealed ? { pointerEvents: 'none' as const, opacity: 0 } : undefined}><View testID={`history-actions-${props.message().id}-provisional`} class="flex-row items-center justify-end gap-2">
    <If when={!!props.message().time?.created}><NativeUserTimestamp created={props.message().time!.created!} /></If>
    <ActionIcon testID={`history-revert-${props.message().id}`} icon="arrow-go-back" label={t('chat.messageBody.actions.revert')} disabled onPress={() => {}} />
    <ActionIcon testID={`history-edit-${props.message().id}`} icon="edit" label={t('chat.messageBody.actions.edit')} disabled onPress={() => {}} />
    <ActionIcon testID={`history-fork-${props.message().id}`} icon="git-branch" label={t('chat.messageBody.actions.fork')} disabled onPress={() => {}} />
    <If when={!!(props.message().text || props.message().error)}><CopyAction id={props.message().id} copied={copied} disabled={!!props.concealed} onPress={() => { const msg = props.message(); const content = nativeUserCopyText(msg) || msg.text || msg.error; if (content) { stashUserMessageForCopy(content, msg, ''); void Clipboard.writeText(content).then(() => { if (alive()) copied.set(true); }, () => {}); } }} /></If>
  </View></View>;
}

/** Footer of a prompt that never reached the Host: only local actions apply, with the same geometry as `NativeMessageActions`. */
export function NativeFailedUserActions(props: { message: () => Message; editDisabled?: boolean; onEdit: () => void }) {
  const copied = signal(false); effect(() => { props.message().id; copied.set(false); });
  return <View class="gap-2"><View testID={`history-actions-${props.message().id}-failed`} class="flex-row items-center justify-end gap-2">
    <If when={!!props.message().time?.created}><NativeUserTimestamp created={props.message().time!.created!} /></If>
    <ActionIcon testID={`history-edit-${props.message().id}`} icon="edit" label={t('chat.messageBody.actions.edit')} disabled={props.editDisabled} onPress={props.onEdit} />
    <If when={!!props.message().text}><CopyAction id={props.message().id} copied={copied} onPress={() => { const msg = props.message(); const content = nativeUserCopyText(msg); if (content) { stashUserMessageForCopy(content, msg, ''); void Clipboard.writeText(content).then(() => copied.set(true), () => {}); } }} /></If>
  </View></View>;
}

type HistoryActionIconName = 'arrow-go-back' | 'edit' | 'git-branch' | 'file-copy' | 'check';

function HistoryActionButton(p: {
  kind: 'copy' | 'revert' | 'edit' | 'fork';
  desktop?: boolean;
  actionClass: string;
  actionStyle?: ViewStyle;
  hoverStyle: () => ViewStyle | undefined;
  activeStyle: () => ViewStyle | undefined;
  hitSlop: number;
  iconSize: number;
  footerColor: () => string;
  testID: () => string;
  icon: () => HistoryActionIconName;
  label: () => string;
  disabled: () => boolean;
  confirmed: () => boolean;
  spinning: () => boolean;
  onPress: () => void;
}) {
  const color = () => (p.desktop && p.confirmed() ? desktopPalette().success : p.footerColor());
  return (
    <Button
      testID={p.testID()}
      class={p.actionClass}
      style={p.actionStyle}
      hoverStyle={p.hoverStyle()}
      activeStyle={p.activeStyle()}
      hitSlop={p.hitSlop}
      accessibilityLabel={p.label()}
      disabled={p.disabled()}
      onPress={p.onPress}
    >
      <If
        when={p.spinning()}
        else={
          <If when={p.desktop === true && p.kind === 'copy'} else={<Icon name={p.icon()} size={p.iconSize} color={color()} />}>
            <DesktopConfirmPop active={p.confirmed}>
              <Icon name={p.icon()} size={p.iconSize} color={color()} />
            </DesktopConfirmPop>
          </If>
        }
      >
        <DesktopSpinner size={14} color={p.footerColor()} />
      </If>
    </Button>
  );
}

/** Keep mounted with the chat (not inside the hidden reverted tail) to retain redo. */
export function NativeMessageActions(props: { history: ReturnType<typeof createNativeTranscriptHistory>; message: () => Message; tps?: string; duration?: string; startedAt?: number; timestamp?: string; timestampVisible?: boolean; backgroundCount?: number; current?: () => boolean; speech?: NativeSpeech; provisional?: boolean; concealed?: boolean; desktop?: boolean; class?: string; style?: ViewStyle }) {
  const binding = computed(() => { const options = props.history.props(props.message); return { options, scope: options.scope, actions: createTranscriptActions(options) }; });
  const options = () => binding().options, message = () => props.message(), pending = signal(false), pendingAction = signal<'copy' | 'revert' | 'edit' | 'fork' | null>(null), copied = signal(false), alive = createActive(() => true, false);
  const footerColor = () => token('muted-foreground');
  const isDesktop = props.desktop === true || platform?.desktop === true;
  const iconSize = isDesktop ? 14 : platform.os === 'android' ? 14 : 16;
  const actionClass = props.desktop
    ? 'hover:bg-accent disabled:opacity-50'
    : isDesktop
      ? 'h-6 w-6 items-center justify-center rounded-md hover:bg-accent disabled:opacity-50'
      : iconAction;
  const actionHitSlop = props.desktop ? 4 : 10;
  const actionStyle: ViewStyle | undefined = props.desktop
    ? { width: 24, height: 24, borderRadius: 6, alignItems: 'center', justifyContent: 'center', ...desktopSpringTransition() }
    : undefined;
  const actionHoverStyle = () => (props.desktop ? desktopIconSpringHoverStyle(token('accent')) : undefined);
  const actionActiveStyle = () => (props.desktop ? DESKTOP_ICON_SPRING_ACTIVE_STYLE : undefined);
  const showSpinner = (kind: 'copy' | 'revert' | 'edit' | 'fork') => props.desktop === true && pending() && (pendingAction() === kind || pendingAction() === null);
  // Virtualization/revert may remove this row while the page-owned operation settles.
  // For desktop warm-retained chats, visual button disablement avoids flipping every hidden row
  // on every session switch while `perform()` still strictly enforces `captured.scope.current()`.
  const actionDisabled = () => pending() || !binding().actions.current() || binding().actions.pending();
  const disabled = () =>
    props.desktop === true
      ? pending() || binding().actions.pending() || (props.history.displayCurrent ? !props.history.displayCurrent() : !binding().actions.current())
      : actionDisabled();
  effect(() => { binding(); pending.set(false); pendingAction.set(null); }); effect(() => { message().id; copied.set(false); });
  async function perform(kind: HistoryNoticeAction, work: (captured: ReturnType<typeof binding>) => Promise<void>, captured = binding()) {
    if (actionDisabled() || !captured.scope.current()) return; pending.set(true);
    if (kind === 'copy' || kind === 'revert' || kind === 'edit' || kind === 'fork') pendingAction.set(kind);
    try { await work(captured); } catch (failure) { if (captured.scope.current()) captured.options.onError(failure, kind); } finally { if (alive() && captured === binding()) { pending.set(false); pendingAction.set(null); } }
  }
  const copyConfirmed = () => copied();
  const neverConfirmed = () => false;
  const isUser = () => message().role === 'user', isShellUser = () => isUser() && message().projectionInfo?.nativeType === 'shell', isSession = () => options().target.kind === 'session';
  const isEditCommitting = () => isSession() && isUser() && props.history.committingEdit?.() === message().id;
  const isEditStaged = () => isSession() && isUser() && !isEditCommitting() && props.history.stagedEdit?.() === message().id;
  const historyDisabled = () => disabled() || !!props.provisional;
  return <View class={props.class ? `gap-2 ${props.class}` : 'gap-2'} accessibilityElementsHidden={props.concealed} style={props.concealed || props.style ? { ...props.style, ...(props.concealed ? { pointerEvents: 'none' as const, opacity: 0 } : undefined) } : undefined}>
    <View testID={`history-actions-${message().id}-${message().role}`} class={isUser() && !isShellUser() ? 'flex-row items-center justify-end gap-2' : props.desktop ? 'flex-row items-center gap-2' : 'flex-row flex-wrap items-center gap-2'}>
      <If when={isEditCommitting()}><Text testID={`history-editing-${message().id}`} class="text-xs" style={{ color: token('primary') }}>{t('chat.messageBody.actions.editing')}</Text></If>
      <If when={isEditStaged()}><View testID={`history-edit-staged-${message().id}`} class="flex-row items-center gap-1.5"><Icon name="edit" size={actionIconSize()} color={token('primary')} /><Text class="text-xs" style={{ color: token('primary') }}>{t('chat.messageBody.actions.editStaged')}</Text><ActionIcon testID={`history-edit-cancel-${message().id}`} icon="close" label={t('chat.messageBody.actions.cancelEdit')} onPress={() => { props.history.cancelEdit?.(); }} /></View></If>
      <If when={!isEditCommitting() && !isEditStaged()}>
        <If when={isSession() && isUser() && !!message().time?.created}><NativeUserTimestamp created={message().time!.created!} /></If>
        <If when={!isUser() && !!(message().text || message().error)}>
          <HistoryActionButton
            kind="copy"
            desktop={props.desktop}
            actionClass={actionClass}
            actionStyle={actionStyle}
            hoverStyle={actionHoverStyle}
            activeStyle={actionActiveStyle}
            hitSlop={actionHitSlop}
            iconSize={iconSize}
            footerColor={footerColor}
            testID={() => `history-copy-${message().id}`}
            icon={() => (copied() ? 'check' : 'file-copy')}
            label={() => t(copied() ? 'chat.messageBody.shellCommand.copied' : 'chat.messageBody.actions.copyMessage')}
            disabled={() => disabled() || !!props.concealed || !hasVisibleText(message().text)}
            confirmed={copyConfirmed}
            spinning={() => showSpinner('copy')}
            onPress={() => { const reply = message().text; if (hasVisibleText(reply)) void perform('copy', async c => { await Clipboard.writeText(reply); if (c.scope.current()) copied.set(true); }); }}
          />
        </If>
        <If when={!isUser() && !!props.speech}><NativeSpeechAction speech={props.speech!} messageID={message().id} text={message().text} color={footerColor()} /></If>
        <If when={isSession()}>
          <If when={isUser()}>
            <HistoryActionButton
              kind="revert"
              desktop={props.desktop}
              actionClass={actionClass}
              actionStyle={actionStyle}
              hoverStyle={actionHoverStyle}
              activeStyle={actionActiveStyle}
              hitSlop={actionHitSlop}
              iconSize={iconSize}
              footerColor={footerColor}
              testID={() => `history-revert-${message().id}`}
              icon={() => 'arrow-go-back'}
              label={() => t('chat.messageBody.actions.revert')}
              disabled={() => historyDisabled() || options().scope.busy()}
              confirmed={neverConfirmed}
              spinning={() => showSpinner('revert')}
              onPress={() => { if (!props.provisional) void perform('revert', c => c.actions.revert(true)); }}
            />
          </If>
          <If when={isUser() && !isShellUser() && !!options().onEditDraft}>
            <HistoryActionButton
              kind="edit"
              desktop={props.desktop}
              actionClass={actionClass}
              actionStyle={actionStyle}
              hoverStyle={actionHoverStyle}
              activeStyle={actionActiveStyle}
              hitSlop={actionHitSlop}
              iconSize={iconSize}
              footerColor={footerColor}
              testID={() => `history-edit-${message().id}`}
              icon={() => 'edit'}
              label={() => t('chat.messageBody.actions.edit')}
              disabled={() => historyDisabled() || options().canEditDraft?.() === false}
              confirmed={neverConfirmed}
              spinning={() => showSpinner('edit')}
              onPress={() => { if (!props.provisional) void perform('edit', c => c.actions.edit()); }}
            />
          </If>
          <If when={!!options().onOpenChat}>
            <HistoryActionButton
              kind="fork"
              desktop={props.desktop}
              actionClass={actionClass}
              actionStyle={actionStyle}
              hoverStyle={actionHoverStyle}
              activeStyle={actionActiveStyle}
              hitSlop={actionHitSlop}
              iconSize={iconSize}
              footerColor={footerColor}
              testID={() => `history-fork-${message().id}`}
              icon={() => 'git-branch'}
              label={() => t('chat.messageBody.actions.fork')}
              disabled={historyDisabled}
              confirmed={neverConfirmed}
              spinning={() => showSpinner('fork')}
              onPress={() => { if (!props.provisional) void perform('fork', c => c.actions.fork()); }}
            />
          </If>
        </If>
        <If when={isUser() && !!(message().text || message().error)}>
          <HistoryActionButton
            kind="copy"
            desktop={props.desktop}
            actionClass={actionClass}
            actionStyle={actionStyle}
            hoverStyle={actionHoverStyle}
            activeStyle={actionActiveStyle}
            hitSlop={actionHitSlop}
            iconSize={iconSize}
            footerColor={footerColor}
            testID={() => `history-copy-${message().id}`}
            icon={() => (copied() ? 'check' : 'file-copy')}
            label={() => t(copied() ? 'chat.messageBody.shellCommand.copied' : 'chat.messageBody.actions.copyMessage')}
            disabled={() => disabled() || !!props.concealed}
            confirmed={copyConfirmed}
            spinning={() => showSpinner('copy')}
            onPress={() => { void perform('copy', async c => { const msg = message(); const copiedText = nativeUserCopyText(msg) || msg.error; if (isSession()) { try { const restored = restoreNativeComposer({ ...composerSourceFromMessage(record(msg.contextRaw), msg), files: nativeEditFiles(msg.files.filter(f => f.slim !== true)), directory: c.options.target.directory, sessions: c.options.sessions?.() }); stashCopiedMessageForComposer(copiedText, restored); } catch { /* Plain text copy still succeeds if an attachment is non-restorable. */ } } await Clipboard.writeText(copiedText); if (c.scope.current()) copied.set(true); }); }}
          />
        </If>
        <If when={!isUser() && (!!nativeAssistantTps(props.tps, nativeAppearance.current()?.showAssistantTps) || !!props.duration || (!!props.timestamp && props.timestampVisible !== false) || (props.backgroundCount ?? 0) > 0)}><NativeTurnMetrics messageID={message().id} tps={nativeAssistantTps(props.tps, nativeAppearance.current()?.showAssistantTps)} duration={props.duration} startedAt={props.startedAt} timestamp={props.timestamp} timestampVisible={props.timestampVisible} backgroundCount={props.backgroundCount} current={props.current} /></If>
      </If>
    </View>
  </View>;
}

type HistoryChat = {
  draft: Signal<string>; attachments: Signal<Attachment[]>; messages: () => Message[]; active: () => boolean; busy: () => boolean; sending: () => boolean;
  pendingSend: () => unknown; queueEdit: () => unknown; draftStatus: () => string; load: () => Promise<void>;
  /** Owned/synchronized by createChat when available. */ revert?: Signal<NativeRevert | null>;
  stagedEdit?: Signal<string | null>; committingEdit?: () => string | null; clearStagedEdit?: () => void; historyBusy?: Signal<boolean>;
  referenceDocument: () => ScopedReferenceDocument; referenceScope: ReferenceScope; setReferenceDocument: (next: ScopedReferenceDocument, expected?: ScopedReferenceDocument) => boolean;
  flushDraft: () => Promise<void>; refreshHistory?: (valid?: () => boolean) => Promise<NativeRevert | null>; readonly messageScope?: { generation: number };
  prepareHistoryAction?: (valid: () => boolean) => Promise<void>; historyActionSnapshot?: () => NativeSessionHistorySnapshot; loadOlder?: () => Promise<void>;
  /** createChat captures the complete durable Host/authorization/target tuple. */ readonly historyActionStorageKey?: string | null;
};

/** Page-owned recovery survives row removal/virtualization, never owns server history. */
export function createNativeTranscriptHistory(input: { chat: HistoryChat; target: ChatTarget; current: () => boolean; key: string; storageKey: string; onOpenChat: (target: ChatTarget) => void; onForkStage?: (stage: 'preparing' | 'copying' | 'opening' | null) => void; onFocusComposer?: () => void; onNotify?: (message: ToastMessage) => void; operation?: () => PageOperation | null }) {
  const initialRequest = captureHostRequest(), { chat, target } = input;
  const revert = chat.revert ?? signal<NativeRevert | null>(null), stagedEdit = chat.stagedEdit ?? signal<string | null>(null), committingEdit = chat.committingEdit ?? (() => null);
  const notice = signal<ToastMessage | null>(null), pending = signal(false), dockCollapsed = signal(true), uncertain = signal(false), sessionReceipt = signal<NativeSessionHistoryReceipt | null>(null);
  const reportFailure = (f: unknown, kind: HistoryNoticeAction = 'history') => { const msg = historyActionNotice(f, kind); if (input.onNotify) input.onNotify(msg); else notice.set(msg); };
  let alive = true, releaseHistory: (() => void) | undefined, revision = 0, receiptWrite = 0;
  const current = () => alive && input.current() && chat.active() && (platform?.desktop === true ? lifecycle() !== 'background' : lifecycle() === 'active'), initial = { current, request: initialRequest, generation: 0 }, operation = () => input.operation ? input.operation() : initial;
  const capture = () => { const a = operation(); return { request: a?.request ?? initialRequest, generation: a?.generation ?? -1, current: () => current() && !!a && a === operation() && a.current() }; };
  const dropRelease = () => { releaseHistory?.(); releaseHistory = undefined; };
  effect(() => { operation(); dropRelease(); pending.set(false); revision++; }); effect(() => { revert()?.messageID; dockCollapsed.set(true); }); cleanup(() => { alive = false; dropRelease(); });

  const receiptKey = `nsh:history-action:v1:${chat.historyActionStorageKey ?? input.storageKey}`;
  const receiptReady = inNativeSessionActionStorageLane(receiptKey, () => Storage.getItem(receiptKey)).then(raw => {
    if (!raw || raw === 'null') return;
    const value = record(JSON.parse(raw));
    if (!['undo', 'redo', 'fork'].includes(String(value.action)) || value.status !== 'unknown') throw new Error('Invalid session history receipt');
    sessionReceipt.set({ action: value.action as NativeSessionHistoryReceipt['action'], status: 'unknown' });
  });
  // Keep a failed receipt read observable without creating an unhandled rejection.
  void receiptReady.catch(f => { if (input.current()) reportFailure(f); });
  async function saveSessionReceipt(value: NativeSessionHistoryReceipt | null) {
    const write = ++receiptWrite, previous = sessionReceipt(); if (value) sessionReceipt.set(value);
    try {
      // Persist unknown before issuing a non-idempotent write. A crash never grants replay.
      await inNativeSessionActionStorageLane(receiptKey, () => Storage.setItem(receiptKey, JSON.stringify(value ? { ...value, status: 'unknown' } : null)));
      if (write === receiptWrite) sessionReceipt.set(value);
    } catch (f) { const retained = value ?? previous; if (write === receiptWrite && retained) sessionReceipt.set({ ...retained, status: 'unknown' }); throw f; }
  }
  async function refresh(lane = capture()) {
    const { current, request } = lane; if (!current()) return;
    if (chat.refreshHistory) { await chat.refreshHistory(current); if (current()) uncertain.set(false); return; }
    const started = ++revision, value = record(await request(`/api/session/${encodeURIComponent(target.id)}?${query(target.directory)}`)), session = record(value.data ?? value);
    if (!current() || started !== revision) return;
    if (session.id !== target.id) throw new Error('Invalid session history authority');
    revert.set(session.revert ? nativeRevertFrom(session.revert) : null); uncertain.set(false);
  }
  effect(() => { if (current() && target.kind === 'session' && !chat.revert) void refresh().catch(f => { if (current()) reportFailure(f); }); });

  // The draft an armed edit replaced. Same CAS as Web's stage rollback: newer typing is never overwritten.
  let replaced: { messageID: string; previous: HistoryDraftSnapshot; next: HistoryDraftSnapshot } | undefined;
  const cancelEdit = () => {
    const edit = replaced, armed = stagedEdit(); replaced = undefined;
    if (chat.clearStagedEdit) chat.clearStagedEdit(); else stagedEdit.set(null);
    if (edit && edit.messageID === armed && replaceHistoryDraft(chat, edit.previous, edit.next)) void chat.flushDraft().catch(f => { if (current()) reportFailure(f); });
  };

  function props(message: () => Message | undefined) {
    const lane = capture(), { current, request } = lane, scope = { key: `${input.key}:${lane.generation}`, current, busy: () => chat.busy() || chat.sending(), message };
    let acquired = false;
    const release = () => { if (!acquired) return; acquired = false; const ownsLock = releaseHistory === release; if (ownsLock) releaseHistory = undefined; if (ownsLock && (!chat.messageScope || chat.messageScope.generation === lane.generation)) chat.historyBusy?.set(false); };
    const applyDraft = async (draft: NativeEditDraft, strict: boolean) => {
      if ((!strict && chat.draftStatus() !== 'ready') || chat.sending() || chat.pendingSend() || chat.queueEdit()) { if (strict) throw new Error('消息正在发送或有待恢复操作，未覆盖草稿'); return; }
      const previous = historyDraftSnapshot(chat), references = (draft.references ?? []).map(r => ({ ...r, scope: { ...chat.referenceScope } }));
      const next = { text: draft.text, files: draft.files, references: { text: draft.text, references, scope: { ...chat.referenceScope } } };
      if (!replaceHistoryDraft(chat, next, previous)) { if (strict) throw new Error('草稿已变化，已保留当前输入'); return; }
      try { await chat.flushDraft(); } catch (failure) { replaceHistoryDraft(chat, previous, next); throw failure; }
      if (!current()) return;
      // Switching the edit target keeps the draft from before the first one.
      const original = replaced && replaced.messageID === stagedEdit() && sameHistoryDraft(replaced.next, previous) ? replaced.previous : previous;
      replaced = strict ? { messageID: draft.messageID, previous: original, next } : undefined;
      stagedEdit.set(strict ? draft.messageID : null); if (strict) input.onFocusComposer?.();
    };
    return {
      target, message, scope, send: request,
      sessionHistory: chat.prepareHistoryAction && chat.historyActionSnapshot && chat.loadOlder ? { refresh: async () => { await receiptReady; if (!current()) throw new Error('history_operation_stale'); await chat.prepareHistoryAction!(current); }, waitReceiptReady: async () => { await receiptReady; if (!current()) throw new Error('history_operation_stale'); }, snapshot: chat.historyActionSnapshot, loadOlder: chat.loadOlder, receipt: sessionReceipt, setReceipt: saveSessionReceipt } : undefined,
      sessions: target.remote ? undefined : () => app.sessions(),
      canEditDraft: () => chat.draftStatus() === 'ready' && !chat.pendingSend() && !chat.queueEdit(), onEditDraft: (d: NativeEditDraft) => applyDraft(d, true), onRevertDraft: (d: NativeEditDraft) => applyDraft(d, false),
      onOpenChat: (t: ChatTarget) => { if (current()) input.onOpenChat(t); }, onForkStage: (s: 'preparing' | 'copying' | 'opening' | null) => { if (s === null || current()) input.onForkStage?.(s); },
      onRevert: (v: NativeRevert | null) => { if (current()) { if (v) stagedEdit.set(null); revert.set(v); } }, onChanged: async () => { if (!current()) return; await refresh(lane); if (current()) await chat.load(); },
      onPending: (v: boolean) => { if (!v) { release(); return; } if (!current()) throw new Error('history_operation_stale'); chat.historyBusy?.set(true); acquired = true; releaseHistory = release; },
      onUncertain: () => { if (current()) uncertain.set(true); }, onError: (f: unknown, kind: HistoryNoticeAction = 'history') => { if (current()) reportFailure(f, kind); },
    };
  }
  const revertedItems = () => { const marker = revert()?.messageID, rows = marker ? chat.messages() : [], start = marker ? rows.findIndex(m => m.id === marker) : -1; return start < 0 ? [] : rows.slice(start).filter(m => m.role === 'user' && (!m.projectionInfo?.nativeType || m.projectionInfo.nativeType === 'user')).map(m => ({ id: m.id, message: m, text: nativeUserCopyText(m) || t('chat.revertPopover.noTextContent') })); };
  const revertFileSummary = () => (revert()?.files ?? []).map(f => String(f.file || f.path || '')).filter(Boolean).join(', ');
  const runBarAction = async (kind: 'redo' | 'fork', work: () => Promise<void>) => { const { current } = capture(), started = revision; if (!current() || pending()) return; pending.set(true); try { await work(); } catch (f) { if (current()) reportFailure(f, kind); } finally { if (alive && started === revision) pending.set(false); } };
  const tailActions = () => createTranscriptActions(props(() => undefined as unknown as Message));
  const Indicator = () => <>
    <If when={!committingEdit() && (!!revert() || uncertain())}><NativeRevertIndicator revert={revert} items={revertedItems} fileSummary={revertFileSummary} busy={() => pending() || chat.busy() || chat.sending()} collapsed={dockCollapsed} onToggleCollapsed={() => dockCollapsed.set(!dockCollapsed())} onRedo={() => { void runBarAction('redo', () => tailActions().redo()); }} onFork={item => { void runBarAction('fork', () => createTranscriptActions(props(() => item.message)).fork()); }} onRestore={messageID => { const items = revertedItems(), next = items[items.findIndex(i => i.id === messageID) + 1]; void runBarAction('redo', () => next ? tailActions().revertTo(next.id, true) : tailActions().redo()); }} /></If>
    <If when={!input.onNotify}><NativeToast testID="history-action-toast" active={current()} message={notice()} /></If>
  </>;
  const displayCurrent = () => alive && input.current() && (platform?.desktop === true ? lifecycle() !== 'background' : lifecycle() === 'active');
  // Capture the page-operation at invocation, never manufacture a selected tail row.
  return { props, displayCurrent, Indicator, sessionActions: { undo: () => tailActions().undoTurn(), redo: () => tailActions().redoTurn(), fork: () => tailActions().forkSession() }, sessionReceipt, stagedEdit, committingEdit, cancelEdit };
}
