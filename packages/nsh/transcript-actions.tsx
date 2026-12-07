import { cleanup, Clipboard, computed, effect, lifecycle, platform, signal, Storage, Text, token, View, type Signal, type ViewStyle } from 'nsh';
import { Button } from 'nsh/base';
import { feedbackErrorKey } from './error-feedback';
import { NativeToast, NoticeBadge, noticeSurfaceStyle, UndoCountdown, type ToastMessage } from './error-notice';
import { t } from './i18n';
import { record, type Attachment, type ChatTarget, type Message } from './model';
import { query, type request } from './runtime';
import { captureHostRequest } from './state';
import type { PageOperation } from './page-operations';
import { Icon } from './Icon';
import { NativeTurnMetrics } from './transcript-tools-turn';
import { NativeUserTimestamp } from './transcript-time';
import { createTranscriptActions, nativeRevertFrom, type NativeEditDraft, type NativeRevert, type TranscriptScope, type NativeSessionHistorySnapshot, type NativeSessionHistoryReceipt } from './transcript-actions-core';
import { historyDraftSnapshot, replaceHistoryDraft } from './transcript-actions-backup';
import type { ReferenceScope, ScopedReferenceDocument } from './composer-references';
import { NativeSpeechAction, type NativeSpeech } from './speech';
import { nativeAppearance } from './appearance';
import { nativeAssistantTps } from './chat-preferences-core';
import { inNativeSessionActionStorageLane } from './transcript-actions-storage';
import { hasVisibleText } from '../ui/src/components/chat/message/partUtils';

export type NativeMessageActionOptions = {
  send: typeof request;
  target: ChatTarget;
  message: () => Message;
  scope: TranscriptScope;
  onEditDraft?: (draft: NativeEditDraft) => void | Promise<void>;
  canEditDraft?: () => boolean;
  onPending?: (pending: boolean) => void;
  onUncertain?: () => void;
  onOpenChat?: (target: ChatTarget) => void;
  onRevert?: (revert: NativeRevert | null) => void;
  onChanged?: () => void | Promise<void>;
  onError?: (failure: unknown, kind?: HistoryNoticeAction) => void;
  revert?: () => NativeRevert | null;
  tps?: string;
  duration?: string;
};
const revertSecondaryPill = 'shrink-0 h-7 px-2.5 rounded-full bg-secondary active:bg-accent disabled:opacity-40 flex-row items-center justify-center gap-1';
const revertPrimaryPill = 'shrink-0 h-8 pl-3 pr-2.5 rounded-full bg-primary flex-row items-center justify-center gap-1.5 active:opacity-90 disabled:opacity-40';
const iconAction = 'h-6 w-6 items-center justify-center rounded-lg active:bg-accent disabled:opacity-50';
const REVERT_UNDO_MS = 10_000;

export type NativeRevertedItem = { id: string; message: Message; text: string };

/** Liquid Glass revert undo bar with a finite countdown ring; server revert remains restorable after the countdown ends. */
export function NativeRevertIndicator(props: {
  revert: () => NativeRevert | null;
  items: () => readonly NativeRevertedItem[];
  fileSummary: () => string;
  busy: () => boolean;
  collapsed: () => boolean;
  onToggleCollapsed: () => void;
  onRedo: () => void;
  onFork: (item: NativeRevertedItem) => void;
  onRestore: (messageID: string) => void;
}) {
  const undoDeadline = signal<number | null>(null);
  let lastMarker: string | null = null;
  effect(() => {
    const marker = props.revert()?.messageID ?? null;
    if (!marker) {
      lastMarker = null;
      undoDeadline.set(null);
      return;
    }
    if (marker !== lastMarker) {
      lastMarker = marker;
      undoDeadline.set(Date.now() + REVERT_UNDO_MS);
    }
  });
  effect(() => {
    const deadline = undoDeadline();
    if (!deadline) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      undoDeadline.set(null);
      return;
    }
    const timer = setTimeout(() => {
      if (undoDeadline() === deadline) undoDeadline.set(null);
    }, remaining);
    return () => clearTimeout(timer);
  });
  const expanded = () => props.items().length > 0 && !props.collapsed();
  const title = () => props.items().length > 0
    ? `${t('chat.revertPopover.title')} · ${props.items().length}`
    : t('chat.revertPopover.title');
  const headerContent = () => <>
    <NoticeBadge kind="warning" icon="arrow-go-back" compact />
    <View class="flex-1 min-w-0">
      <Text class="text-sm font-semibold text-foreground" style={{ numberOfLines: 1 }}>{title()}</Text>
      <If when={!!props.fileSummary()}>
        <Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>{`${t('chat.revertPopover.files')}: ${props.fileSummary()}`}</Text>
      </If>
    </View>
    <If when={props.items().length > 0}>
      <Icon name={props.collapsed() ? 'arrow-down-s' : 'arrow-up-s'} size={15} color={token('muted-foreground')} />
    </If>
  </>;
  return <View class="px-3 pb-1.5">
    <View testID="history-revert-indicator" style={noticeSurfaceStyle(expanded() ? 22 : 999)}>
      <View class="flex-row items-center" style={{ paddingLeft: 10, paddingRight: 8, paddingVertical: 7, gap: 8, minHeight: 46 }}>
        <If when={props.items().length > 0} else={<View class="flex-1 min-w-0 flex-row items-center gap-2">{headerContent()}</View>}>
          <Button testID="history-revert-toggle" class="flex-1 min-w-0 flex-row items-center gap-2 active:opacity-80" onPress={props.onToggleCollapsed}>
            {headerContent()}
          </Button>
        </If>
        <Button testID="history-redo" class={revertPrimaryPill} accessibilityLabel={t('chat.revertIndicator.redoAria')} disabled={props.busy()} onPress={props.onRedo}>
          <Text class="text-xs font-semibold text-primary-foreground">{t('chat.revertIndicator.redo')}</Text>
          <If when={!!undoDeadline() && !props.busy() ? undoDeadline() : null} else={<Icon name="arrow-go-forward" size={13} color={token('primary-foreground')} />}>
            {deadline => <UndoCountdown deadline={deadline()} duration={REVERT_UNDO_MS} />}
          </If>
        </Button>
      </View>
      <If when={expanded()}>
        <View style={{ height: 0.5, backgroundColor: token('border'), marginHorizontal: 12, opacity: 0.6 }} />
        <View class="px-3 pt-2 pb-2.5 gap-2">
          <Each of={props.items()}>{item => (
            <View class="flex-row items-center gap-2">
              <Text class="flex-1 min-w-0 text-xs text-foreground" style={{ numberOfLines: 1 }}>{item().text}</Text>
              <Button testID={`history-revert-fork-${item().id}`} class={revertSecondaryPill} disabled={props.busy()} onPress={() => props.onFork(item())}>
                <Icon name="git-branch" size={12} color={token('foreground')} />
                <Text class="text-xs font-medium text-foreground">{t('chat.revertPopover.fork')}</Text>
              </Button>
              <Button testID={`history-revert-restore-${item().id}`} class={revertSecondaryPill} disabled={props.busy()} onPress={() => props.onRestore(item().id)}>
                <Icon name="arrow-go-forward" size={12} color={token('foreground')} />
                <Text class="text-xs font-medium text-foreground">{t('chat.revertPopover.restore')}</Text>
              </Button>
            </View>
          )}</Each>
        </View>
      </If>
    </View>
  </View>;
}

export type HistoryNoticeAction = 'edit' | 'revert' | 'fork' | 'redo' | 'copy' | 'history';

function historyActionNotice(failure: unknown, kind: HistoryNoticeAction = 'history'): ToastMessage {
  const message = failure instanceof Error ? failure.message : '';
  if (message === 'Session is running') return { kind: 'warning', title: t('chat.revert.toast.busy') };
  if (kind === 'fork') return { kind: 'error', title: t('chat.fork.toast.failed') };
  if (kind === 'revert' || kind === 'redo') return { kind: 'error', title: t('chat.revert.toast.failed') };
  return { kind: 'error', title: t(feedbackErrorKey(failure)) };
}

/** Inert copy of a session user footer for a message whose session does not exist yet; same geometry as `NativeMessageActions`. */
export function NativeProvisionalUserActions(props: { message: () => Message; concealed?: boolean }) {
  const iconSize = platform.os === 'android' ? 14 : 16;
  const icon = (name: 'arrow-go-back' | 'edit' | 'git-branch' | 'file-copy') => <View class={iconAction}><Icon name={name} size={iconSize} color={token('muted-foreground')} /></View>;
  return <View class="gap-2" accessibilityElementsHidden style={{ pointerEvents: 'none', ...(props.concealed ? { opacity: 0 } : undefined) }}>
    <View testID={`history-actions-${props.message().id}-provisional`} class="flex-row items-center justify-end gap-2">
      <If when={!!props.message().time?.created}><NativeUserTimestamp created={props.message().time!.created!} /></If>
      {icon('arrow-go-back')}{icon('edit')}{icon('git-branch')}
      <If when={!!(props.message().text || props.message().error)}>{icon('file-copy')}</If>
    </View>
  </View>;
}

/** Footer of a prompt that never reached the Host: only local actions apply, with the same geometry as `NativeMessageActions`. */
export function NativeFailedUserActions(props: { message: () => Message; editDisabled?: boolean; onEdit: () => void }) {
  const iconSize = platform.os === 'android' ? 14 : 16;
  const copied = signal(false);
  effect(() => { props.message().id; copied.set(false); });
  return <View class="gap-2">
    <View testID={`history-actions-${props.message().id}-failed`} class="flex-row items-center justify-end gap-2">
      <If when={!!props.message().time?.created}><NativeUserTimestamp created={props.message().time!.created!} /></If>
      <Button testID={`history-edit-${props.message().id}`} class={iconAction} hitSlop={10} accessibilityLabel={t('chat.messageBody.actions.edit')} disabled={props.editDisabled} onPress={props.onEdit}><Icon name="edit" size={iconSize} color={token('muted-foreground')} /></Button>
      <If when={!!props.message().text}>
        <Button testID={`history-copy-${props.message().id}`} class={iconAction} hitSlop={10} accessibilityLabel={copied() ? t('chat.messageBody.shellCommand.copied') : t('chat.messageBody.actions.copyMessage')} onPress={() => { void Clipboard.writeText(props.message().text).then(() => copied.set(true), () => {}); }}><Icon name={copied() ? 'check' : 'file-copy'} size={iconSize} color={token('muted-foreground')} /></Button>
      </If>
    </View>
  </View>;
}

/** Keep mounted with the chat (not inside the hidden reverted tail) to retain redo. */
export function NativeMessageActions(props: { history: ReturnType<typeof createNativeTranscriptHistory>; message: () => Message; tps?: string; duration?: string; startedAt?: number; speech?: NativeSpeech; provisional?: boolean; concealed?: boolean; class?: string; style?: ViewStyle }) {
  const binding = computed(() => {
    const options = props.history.props(props.message);
    return { options, scope: options.scope, actions: createTranscriptActions(options) };
  });
  const options = () => binding().options;
  const message = () => props.message();
  const canCopyReply = () => hasVisibleText(message().text);
  const pending = signal(false), copied = signal(false);
  const footerColor = () => token('muted-foreground');
  const iconSize = platform.os === 'android' ? 14 : 16;
  let alive = true;
  cleanup(() => { alive = false; });
  // Virtualization/revert may remove this row while the page-owned operation settles.
  const disabled = () => pending() || !binding().actions.current() || binding().actions.pending();
  effect(() => { binding(); pending.set(false); });
  effect(() => { message().id; copied.set(false); });
  async function perform(kind: HistoryNoticeAction, work: (captured: ReturnType<typeof binding>) => Promise<void>, captured = binding()) {
    if (disabled()) return;
    if (!captured.scope.current()) return;
    pending.set(true);
    try { await work(captured); }
    catch (failure) { if (captured.scope.current()) captured.options.onError(failure, kind); }
    finally { if (alive && captured === binding()) pending.set(false); }
  }
  const isEditCommitting = () => options().target.kind === 'session' && message().role === 'user' && props.history.committingEdit?.() === message().id;
  const isEditStaged = () => options().target.kind === 'session' && message().role === 'user' && !isEditCommitting() && props.history.stagedEdit?.() === message().id;
  return <View class={props.class ? `gap-2 ${props.class}` : 'gap-2'}
    accessibilityElementsHidden={props.provisional}
    style={props.provisional || props.concealed || props.style ? { ...props.style, ...(props.provisional ? { pointerEvents: 'none' as const } : undefined), ...(props.concealed ? { opacity: 0 } : undefined) } : undefined}>
    <View testID={`history-actions-${message().id}-${message().role}`} class={message().role === 'user' ? 'flex-row items-center justify-end gap-2' : 'flex-row items-center gap-2'}>
      <If when={isEditCommitting()}>
        <Text testID={`history-editing-${message().id}`} class="text-xs text-primary">{t('chat.messageBody.actions.editing')}</Text>
      </If>
      <If when={isEditStaged()}>
        <View testID={`history-edit-staged-${message().id}`} class="flex-row items-center gap-1.5">
          <Icon name="edit" size={iconSize} color={token('primary')} />
          <Text class="text-xs text-primary">{t('chat.messageBody.actions.editStaged')}</Text>
          <Button testID={`history-edit-cancel-${message().id}`} class={iconAction} hitSlop={10} accessibilityLabel={t('chat.messageBody.actions.cancelEdit')} onPress={() => { props.history.cancelEdit?.(); }}><Icon name="close" size={iconSize} color={footerColor()} /></Button>
        </View>
      </If>
      <If when={!isEditCommitting() && !isEditStaged()}>
        <If when={options().target.kind === 'session' && message().role === 'user' && !!message().time?.created}><NativeUserTimestamp created={message().time!.created!} /></If>
        <If when={message().role !== 'user' && !!(message().text || message().error)}>
           <Button testID={`history-copy-${message().id}`} class={iconAction} hitSlop={10} accessibilityLabel={copied() ? t('chat.messageBody.shellCommand.copied') : t('chat.messageBody.actions.copyMessage')} disabled={disabled() || !canCopyReply()} onPress={() => {
             const reply = message().text;
             if (!hasVisibleText(reply)) return;
             void perform('copy', async captured => { await Clipboard.writeText(reply); if (captured.scope.current()) copied.set(true); });
           }}><Icon name={copied() ? 'check' : 'file-copy'} size={iconSize} color={footerColor()} /></Button>
        </If>
        <If when={message().role !== 'user' && !!props.speech}><NativeSpeechAction speech={props.speech!} messageID={message().id} text={message().text} color={footerColor()} /></If>
        <If when={options().target.kind === 'session'}>
          <If when={message().role === 'user'}>
            <Button testID={`history-revert-${message().id}`} class={iconAction} hitSlop={10} accessibilityLabel={t('chat.messageBody.actions.revert')} disabled={disabled() || options().scope.busy()} onPress={() => { void perform('revert', captured => captured.actions.revert(true)); }}><Icon name="arrow-go-back" size={iconSize} color={footerColor()} /></Button>
          </If>
          <If when={message().role === 'user' && !!options().onEditDraft}>
            <Button testID={`history-edit-${message().id}`} class={iconAction} hitSlop={10} accessibilityLabel={t('chat.messageBody.actions.edit')} disabled={disabled() || options().canEditDraft?.() === false} onPress={() => { void perform('edit', captured => captured.actions.edit()); }}><Icon name="edit" size={iconSize} color={footerColor()} /></Button>
          </If>
          <If when={!!options().onOpenChat}>
            <Button testID={`history-fork-${message().id}`} class={iconAction} hitSlop={10} accessibilityLabel={t('chat.messageBody.actions.fork')} disabled={disabled()} onPress={() => { void perform('fork', captured => captured.actions.fork()); }}><Icon name="git-branch" size={iconSize} color={footerColor()} /></Button>
          </If>
        </If>
        <If when={message().role === 'user' && !!(message().text || message().error)}>
          <Button testID={`history-copy-${message().id}`} class={iconAction} hitSlop={10} accessibilityLabel={copied() ? t('chat.messageBody.shellCommand.copied') : t('chat.messageBody.actions.copyMessage')} disabled={disabled()} onPress={() => { void perform('copy', async captured => { await Clipboard.writeText(message().text || message().error); if (captured.scope.current()) copied.set(true); }); }}><Icon name={copied() ? 'check' : 'file-copy'} size={iconSize} color={footerColor()} /></Button>
        </If>
        <If when={message().role !== 'user'}><NativeTurnMetrics messageID={message().id} tps={nativeAssistantTps(props.tps, nativeAppearance.current()?.showAssistantTps)} duration={props.duration} startedAt={props.startedAt} /></If>
      </If>
    </View>
  </View>;
}

type HistoryChat = {
  draft: Signal<string>; attachments: Signal<Attachment[]>;
  messages: () => Message[]; active: () => boolean; busy: () => boolean; sending: () => boolean;
  pendingSend: () => unknown; queueEdit: () => unknown; draftStatus: () => string;
  load: () => Promise<void>;
  /** Owned/synchronized by createChat when available. */
  revert?: Signal<NativeRevert | null>;
  stagedEdit?: Signal<string | null>;
  committingEdit?: () => string | null;
  clearStagedEdit?: () => void;
  historyBusy?: Signal<boolean>;
  referenceDocument: () => ScopedReferenceDocument;
  referenceScope: ReferenceScope;
  setReferenceDocument: (next: ScopedReferenceDocument, expected?: ScopedReferenceDocument) => boolean;
  flushDraft: () => Promise<void>;
  refreshHistory?: (valid?: () => boolean) => Promise<NativeRevert | null>;
  readonly messageScope?: { generation: number };
  prepareHistoryAction?: (valid: () => boolean) => Promise<void>;
  historyActionSnapshot?: () => NativeSessionHistorySnapshot;
  loadOlder?: () => Promise<void>;
  /** createChat captures the complete durable Host/authorization/target tuple. */
  readonly historyActionStorageKey?: string | null;
};

/** Page-owned recovery survives row removal/virtualization, never owns server history. */
export function createNativeTranscriptHistory(input: { chat: HistoryChat; target: ChatTarget; current: () => boolean; key: string; storageKey: string; onOpenChat: (target: ChatTarget) => void; onForkStage?: (stage: 'preparing' | 'copying' | 'opening' | null) => void; onFocusComposer?: () => void; onNotify?: (message: ToastMessage) => void; operation?: () => PageOperation | null }) {
  const initialRequest = captureHostRequest();
  const { chat, target } = input;
  const revert = chat.revert ?? signal<NativeRevert | null>(null);
  const stagedEdit = chat.stagedEdit ?? signal<string | null>(null);
  const committingEdit = chat.committingEdit ?? (() => null);
  const cancelEdit = () => { if (chat.clearStagedEdit) chat.clearStagedEdit(); else stagedEdit.set(null); };
  const notice = signal<ToastMessage | null>(null), pending = signal(false);
  const dockCollapsed = signal(true);
  const reportFailure = (failure: unknown, kind: HistoryNoticeAction = 'history') => {
    const message = historyActionNotice(failure, kind);
    if (input.onNotify) input.onNotify(message);
    else notice.set(message);
  };
  const uncertain = signal(false);
  const sessionReceipt = signal<NativeSessionHistoryReceipt | null>(null);
  let alive = true;
  const current = () => alive && input.current() && chat.active() && lifecycle() === 'active';
  const initial = { current, request: initialRequest, generation: 0 };
  const operation = () => input.operation ? input.operation() : initial;
  const capture = () => {
    const assigned = operation();
    return { request: assigned?.request ?? initialRequest, generation: assigned?.generation ?? -1,
      current: () => current() && !!assigned && assigned === operation() && assigned.current() };
  };
  let releaseHistory: (() => void) | undefined;
  let revision = 0;
  effect(() => {
    operation();
    releaseHistory?.(); releaseHistory = undefined;
    pending.set(false); revision++;
  });
  effect(() => {
    revert()?.messageID;
    dockCollapsed.set(true);
  });
  cleanup(() => { alive = false; releaseHistory?.(); releaseHistory = undefined; });
  const receiptKey = `nsh:history-action:v1:${chat.historyActionStorageKey ?? input.storageKey}`;
  const receiptReady = inNativeSessionActionStorageLane(receiptKey, () => Storage.getItem(receiptKey)).then(raw => {
    if (!raw || raw === 'null') return;
    const value = record(JSON.parse(raw));
    if (!['undo', 'redo', 'fork'].includes(String(value.action)) || value.status !== 'unknown') throw new Error('Invalid session history receipt');
    sessionReceipt.set({ action: value.action as NativeSessionHistoryReceipt['action'], status: 'unknown' });
  });
  // Keep a failed receipt read observable without creating an unhandled rejection.
  void receiptReady.catch(failure => { if (input.current()) reportFailure(failure); });
  let receiptWrite = 0;
  async function saveSessionReceipt(value: NativeSessionHistoryReceipt | null) {
    const write = ++receiptWrite, previous = sessionReceipt();
    if (value) sessionReceipt.set(value);
    const work = inNativeSessionActionStorageLane(receiptKey, () => Storage.setItem(receiptKey, JSON.stringify(value ? { ...value, status: 'unknown' } : null)));
    try {
      // Persist unknown before issuing a non-idempotent write. A crash never grants replay.
      await work;
      if (write === receiptWrite) sessionReceipt.set(value);
    } catch (failure) {
      const retained = value ?? previous;
      if (write === receiptWrite && retained) sessionReceipt.set({ ...retained, status: 'unknown' });
      throw failure;
    }
  }
  async function refresh(lane = capture()) {
    const { current, request } = lane;
    if (!current()) return;
    if (chat.refreshHistory) { await chat.refreshHistory(current); if (current()) uncertain.set(false); return; }
    const started = ++revision;
    const value = record(await request(`/api/session/${encodeURIComponent(target.id)}?${query(target.directory)}`));
    if (!current() || started !== revision) return;
    const session = record(value.data ?? value);
    if (session.id !== target.id) throw new Error('Invalid session history authority');
    revert.set(session.revert ? nativeRevertFrom(session.revert) : null);
    uncertain.set(false);
  }
  effect(() => {
    if (!current() || target.kind !== 'session' || chat.revert) return;
    void refresh().catch(failure => { if (current()) reportFailure(failure); });
  });
  function props(message: () => Message | undefined) {
    const lane = capture(), { current, request } = lane;
    const scope = { key: `${input.key}:${lane.generation}`, current, busy: () => chat.busy() || chat.sending(), message };
    let acquired = false;
    const release = () => { if (!acquired) return; acquired = false; if (!chat.messageScope || chat.messageScope.generation === lane.generation) chat.historyBusy?.set(false); if (releaseHistory === release) releaseHistory = undefined; };
    const onPending = (value: boolean) => {
      if (!value) { if (current()) release(); return; }
      if (!current()) throw new Error('history_operation_stale');
      chat.historyBusy?.set(true); acquired = true; releaseHistory = release;
    };
    const onChanged = async () => { if (!current()) return; await refresh(lane); if (current()) await chat.load(); };
    const onUncertain = () => { if (current()) uncertain.set(true); };
    return {
      target, message, scope: { ...scope, message }, send: request,
      sessionHistory: chat.prepareHistoryAction && chat.historyActionSnapshot && chat.loadOlder ? {
        refresh: async () => { await receiptReady; if (!current()) throw new Error('history_operation_stale'); await chat.prepareHistoryAction!(current); }, snapshot: chat.historyActionSnapshot,
        loadOlder: chat.loadOlder, receipt: sessionReceipt, setReceipt: saveSessionReceipt,
      } : undefined,
      canEditDraft: () => chat.draftStatus() === 'ready' && !chat.pendingSend() && !chat.queueEdit(),
      onEditDraft: async (draft: NativeEditDraft) => {
        if (chat.sending() || chat.pendingSend() || chat.queueEdit()) throw new Error('消息正在发送或有待恢复操作，未覆盖草稿');
        const previous = historyDraftSnapshot(chat);
        const next = { text: draft.text, files: draft.files, references: { text: draft.text, references: [], scope: { ...chat.referenceScope } } };
        if (!replaceHistoryDraft(chat, next, previous)) throw new Error('草稿已变化，已保留当前输入');
        await chat.flushDraft();
        if (!current()) return;
        stagedEdit.set(draft.messageID);
        input.onFocusComposer?.();
      },
      onRevertDraft: async (draft: NativeEditDraft) => {
        if (chat.draftStatus() !== 'ready' || chat.sending() || chat.pendingSend() || chat.queueEdit()) return;
        const previous = historyDraftSnapshot(chat);
        const next = { text: draft.text, files: draft.files, references: { text: draft.text, references: [], scope: { ...chat.referenceScope } } };
        if (!replaceHistoryDraft(chat, next, previous)) return;
        await chat.flushDraft();
        if (current()) stagedEdit.set(null);
      },
      onOpenChat: (target: ChatTarget) => { if (current()) input.onOpenChat(target); },
      onForkStage: (stage: 'preparing' | 'copying' | 'opening' | null) => { if (stage === null || current()) input.onForkStage?.(stage); },
      onRevert: (value: NativeRevert | null) => { if (current()) { if (value) stagedEdit.set(null); revert.set(value); } }, onChanged, onPending, onUncertain,
      onError: (failure: unknown, kind: HistoryNoticeAction = 'history') => { if (current()) reportFailure(failure, kind); },
    };
  }
  const revertedItems = () => {
    const marker = revert()?.messageID;
    if (!marker) return [];
    const rows = chat.messages();
    const start = rows.findIndex(message => message.id === marker);
    if (start < 0) return [];
    return rows.slice(start)
      .filter(message => message.role === 'user' && (!message.projectionInfo?.nativeType || message.projectionInfo.nativeType === 'user'))
      .map(message => ({ id: message.id, message, text: message.text.trim() || t('chat.revertPopover.noTextContent') }));
  };
  const revertFileSummary = () => (revert()?.files ?? []).map(file => String(file.file || file.path || '')).filter(Boolean).join(', ');
  async function redo() {
    const lane = capture(), { current } = lane;
    if (!current() || pending()) return;
    pending.set(true);
    try { await createTranscriptActions(props(() => undefined as unknown as Message)).redo(); }
    catch (failure) { if (current()) reportFailure(failure, 'redo'); }
    finally { if (current()) pending.set(false); }
  }
  async function restoreReverted(messageID: string) {
    const lane = capture(), { current } = lane;
    if (!current() || pending()) return;
    const items = revertedItems();
    const index = items.findIndex(item => item.id === messageID);
    const next = index >= 0 ? items[index + 1] : undefined;
    pending.set(true);
    try {
      const actions = createTranscriptActions(props(() => undefined as unknown as Message));
      if (next) await actions.revertTo(next.id, true);
      else await actions.redo();
    } catch (failure) { if (current()) reportFailure(failure, 'redo'); }
    finally { if (current()) pending.set(false); }
  }
  async function forkReverted(item: { id: string; message: Message }) {
    const lane = capture(), { current } = lane;
    if (!current() || pending()) return;
    pending.set(true);
    try { await createTranscriptActions(props(() => item.message)).fork(); }
    catch (failure) { if (current()) reportFailure(failure, 'fork'); }
    finally { if (current()) pending.set(false); }
  }
  function Indicator() {
    const busyOrSending = () => pending() || chat.busy() || chat.sending();
    return <>
      <If when={!committingEdit() && (!!revert() || uncertain())}>
        <NativeRevertIndicator
          revert={revert}
          items={revertedItems}
          fileSummary={revertFileSummary}
          busy={busyOrSending}
          collapsed={dockCollapsed}
          onToggleCollapsed={() => dockCollapsed.set(!dockCollapsed())}
          onRedo={() => { void redo(); }}
          onFork={item => { void forkReverted(item); }}
          onRestore={messageID => { void restoreReverted(messageID); }}
        />
      </If>
      <If when={!input.onNotify}><NativeToast testID="history-action-toast" active={current()} message={notice()} /></If>
    </>;
  }
  // Capture the page-operation at invocation, never manufacture a selected tail row.
  const sessionActions = {
    undo: () => createTranscriptActions(props(() => undefined as unknown as Message)).undoTurn(),
    redo: () => createTranscriptActions(props(() => undefined as unknown as Message)).redoTurn(),
    fork: () => createTranscriptActions(props(() => undefined as unknown as Message)).forkSession(),
  };
  return { props, Indicator, sessionActions, sessionReceipt, stagedEdit, committingEdit, cancelEdit };
}
