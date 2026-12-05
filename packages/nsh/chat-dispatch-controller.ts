import {
  batch,
  cleanup,
  computed,
  effect,
  keyboardFrame,
  lifecycle,
  reduceMotion,
  signal,
  untracked,
  windowSize,
  type Accessor,
  type InputRef,
  type ViewRef,
} from 'nsh';
import { EMPTY_COMPOSER_QUOTES } from '../ui/src/stores/composerQuotes';
import { createNativeSendFlight, type NativeSendFlightFollow } from './assistants-send-flight';
import type { BtwOwner } from './chat-btw-model';
import type { ChatChromeState } from './chat-chrome';
import { createChatComposerCommands } from './chat-composer-commands';
import { compileNativePrompt, magicCommand } from './composer';
import { isNativeBtwCommand, type NativeCommandIntent } from './composer-command-router';
import { createNativeReferenceKeyboard } from './composer-reference-keyboard-native';
import { sameAttachment } from './drafts';
import type { t } from './i18n';
import {
  list,
  messageFrom,
  record,
  text,
  type Attachment,
  type ChatTarget,
  type ContactAttachmentDescriptor,
  type Message,
  type Row,
} from './model';
import type { NativeNewSessionPageHandoff, NativeNewSessionSelection } from './new-session';
import { createNewSessionAdmission, type NewSessionAdmissionState } from './new-session-admission';
import type { NativeFirstSendPresentation } from './new-session-page';
import type { createPageOperations } from './page-operations';
import type { TranscriptViewport } from './send-flight-plan';
import type { createChat, SendOptions } from './state';

type ChatSession = ReturnType<typeof createChat>;
type ChatOperations = ReturnType<typeof createPageOperations>;
type ChatErrorKey = Parameters<typeof t>[0];

export type ChatDispatchDeps = {
  target: ChatTarget;
  handoff?: NativeNewSessionPageHandoff;
  firstSend?: NativeFirstSendPresentation;
  chat: ChatSession;
  operations: ChatOperations;
  conversationQuotes: Accessor<readonly string[]>;
  readOnlyPrompt: Accessor<boolean>;
  composerHeight: Accessor<number>;
  headerBottom: () => number;
  readTranscriptMetrics: () => TranscriptViewport | null;
  observeReplyMotion: NativeSendFlightFollow['observe'];
  isRouteOnTop: () => boolean;
  chromeState: Accessor<ChatChromeState>;
  atLatest: () => boolean;
  editorExpanded: () => boolean;
  following: () => boolean;
  setFollowing: (value: boolean) => void;
  resumeLatest: () => void;
  scrollTranscriptToEnd: (animated: boolean) => void;
  searchOpen: Accessor<boolean>;
  recording: Accessor<boolean>;
  attaching: Accessor<boolean>;
  selectionBar: Accessor<boolean>;
  contactComposing: Accessor<boolean>;
  uncertainGoal: () => boolean;
  editor: () => InputRef | null | undefined;
  compactEditor: () => ViewRef | null | undefined;
  btwOwner: () => BtwOwner | null;
  openNewSessionDraft: () => void;
  openSelection: () => void;
  openTimeline: () => void;
  historyActions: () => {
    undo: () => Promise<boolean | void>;
    redo: () => Promise<boolean | void>;
    fork: () => Promise<boolean | void>;
  };
  showChatError: (key: ChatErrorKey) => void;
  /** Optional session reply-status label getter for clearing dispatch once Host echo settles. */
  replyStatusLabel?: () => string | undefined;
};

/**
 * Facade controller for Chat send dispatch, optimistic flight, new-session handoff
 * admission, slash commands, and inline reference keyboard orchestration.
 */
export function createChatDispatchController(deps: ChatDispatchDeps) {
  const { target, chat, operations } = deps;
  const remote = target.remote;
  const isAssistant = target.kind === 'assistant';
  const current = operations.displayCurrent;

  const admissionState = signal<NewSessionAdmissionState>(deps.handoff ? 'idle' : 'complete');
  // The first send replaces the draft page in place: UIKit takes the entering page's animation for a replace, so it must not slide in.
  const enteringFromDraft = signal(!!deps.handoff);
  effect(() => {
    if (!enteringFromDraft() || !operations.current()) return;
    requestAnimationFrame(() => enteringFromDraft.set(false));
  });
  let firstSend = deps.firstSend;

  // Session rows hand later layout changes to the reply motion created with the history list below.
  const sendFlight = createNativeSendFlight(
    isAssistant,
    deps.composerHeight,
    isAssistant ? undefined : { observe: (id, listener) => deps.observeReplyMotion(id, listener) },
    deps.readTranscriptMetrics,
    () => deps.headerBottom(),
  );
  const contactFlight = isAssistant ? sendFlight : undefined;
  const submittedComposer = signal<{ id?: string; revision: number; text: string } | null>(null);
  const sendDispatch = signal<{ message: Message; draftRevision?: number; attachments: readonly Attachment[]; quotes?: readonly string[] } | null>(null);
  const queueFlightSources = new Map<string, { view: ViewRef; list: () => ViewRef | null }>();
  const heldQueueSource = signal<{ item: Row; index: number } | null>(null);
  let dispatchTimeout: ReturnType<typeof setTimeout> | undefined;

  function clearDispatch() {
    clearTimeout(dispatchTimeout);
    batch(() => {
      submittedComposer.set(null);
      sendDispatch.set(null);
    });
  }

  function keepDispatchUntilEcho() {
    clearTimeout(dispatchTimeout);
    dispatchTimeout = setTimeout(clearDispatch, 3500);
  }

  function bindQueueFlightSource(id: string, view: ViewRef | null, listView: () => ViewRef | null) {
    if (view) queueFlightSources.set(id, { view, list: listView });
    else queueFlightSources.delete(id);
  }

  function animateInboxDelivery(item: Row) {
    const id = text(item.id), source = queueFlightSources.get(id), listView = source?.list();
    if (!source || !listView || reduceMotion() || !current() || !deps.following() || deps.searchOpen() || !deps.atLatest() || deps.chromeState().dock >= 1 || sendFlight.pending() || sendDispatch()?.message.id === id) return;
    const payload = record(item.payload);
    const hold = { item, index: chat.inbox().indexOf(item) };
    heldQueueSource.set(hold);
    // UIKit may replace the queue subtree when the inbox and its held row update together.
    const measurement = new Promise<void>(resolve => { requestAnimationFrame(() => resolve()); }).then(async () => {
      if (heldQueueSource() !== hold) return null;
      const visibleSource = queueFlightSources.get(id);
      const [row, viewport] = await Promise.all([visibleSource?.view.measure(), visibleSource?.list()?.measure()]);
      if (!row || !viewport) return null;
      const top = row.pagePosition.y, clipTop = viewport.pagePosition.y;
      return top >= clipTop - .5 && top + row.bounds.size.height <= clipTop + viewport.bounds.size.height + .5 ? row : null;
    }).catch(() => null).finally(() => {
      if (heldQueueSource() === hold) heldQueueSource.set(null);
    });
    sendFlight.begin(id, measurement, { reserveRow: true, media: list(payload.files).length > 0, requireUpward: true });
  }

  function outgoingMessage(
    messageID: string,
    body: string,
    files: Array<{ uri: string; name?: string } | ContactAttachmentDescriptor>,
    sourceAttachments: readonly Attachment[],
    selection?: NativeNewSessionSelection,
  ) {
    const createdAt = Date.now();
    return messageFrom({
      messageID,
      role: 'user',
      createdAt,
      time: { created: createdAt },
      model: selection?.model,
      agent: selection?.agent,
      parts: [
        ...(contactFlight || body.trim() ? [{ type: 'text', text: body }] : []),
        ...files.map(file => {
          if ('attachmentID' in file) return file;
          const attachment = sourceAttachments.find(item => item.kind !== 'contact' && (item.uri === file.uri || item.name === file.name));
          return { ...file, type: 'file', filename: file.name, mime: attachment?.mime };
        }),
      ],
    });
  }

  function presentFirstSend(input: Parameters<NonNullable<SendOptions['onPromptDispatch']>>[0]) {
    const presentation = firstSend;
    const handoff = deps.handoff;
    if (!presentation || !handoff || input.id !== handoff.receipt.inputID || !operations.current() || input.delivery !== 'steer') return;
    firstSend = undefined;
    if (presentation.preview?.id === input.id) return;
    const original = handoff.owner.durable.pendingSend();
    const attachments = chat.attachments().filter(file => original?.files.some(sent => sameAttachment(sent, file)));
    const { width, height } = windowSize();
    const source = width === presentation.viewport.width && height === presentation.viewport.height ? presentation.source : undefined;
    const selection = handoff.owner.selection();
    const message = outgoingMessage(input.id, input.text, input.files, attachments, selection);
    if (!message) return;
    const media = input.files.length > 0;
    batch(() => {
      if (source) sendFlight.begin(input.id, source, { sourceInset: media ? 0 : presentation.sourceInset, reserveRow: true, media });
      if (source && original?.text === chat.draft()) submittedComposer.set({ id: input.id, revision: input.draftRevision, text: original.text });
      sendDispatch.set({ message, draftRevision: original?.text === chat.draft() ? input.draftRevision : undefined, attachments });
    });
  }

  const firstPreview = firstSend?.preview;
  if (firstPreview && firstPreview.id === deps.handoff?.receipt.inputID && current()) {
    const attachments = deps.handoff.owner.durable.pendingSend()?.files ?? [];
    sendDispatch.set({ message: firstPreview, draftRevision: chat.draftRevision(), attachments });
  }

  const admission = deps.handoff ? createNewSessionAdmission({
    chat,
    handoff: deps.handoff,
    operation: operations.operation,
    continueAfterNavigation: true,
    current: () => current() && chat.active() && lifecycle() === 'active',
    onPromptPreview: firstPreview ? undefined : presentFirstSend,
    onPromptDispatch: presentFirstSend,
    changed: value => {
      admissionState.set(value);
      if (sendDispatch()?.message.id !== deps.handoff?.receipt.inputID) return;
      if (value === 'error') { sendFlight.cancel(); clearDispatch(); }
      else if (value === 'complete' && !firstPreview) keepDispatchUntilEcho();
    },
  }) : undefined;

  let admissionAttempted = false;
  let admissionOperation: ReturnType<typeof operations.operation> = null;
  effect(() => {
    const operation = operations.operation(), active = chat.active() && lifecycle() === 'active';
    untracked(() => {
      if (!admission || !active || !operation?.current() || admissionOperation === operation) return;
      admissionOperation = operation;
      admission.replaceOperation(operation);
      if (!admissionAttempted) {
        admissionAttempted = true;
        void admission.run();
      } else {
        void admission.reconcile();
      }
    });
  });
  cleanup(() => { void admission?.close().catch(() => {}); });
  operations.onRetire(() => { if (admissionAttempted && admissionState() === 'sending') admissionState.set('unconfirmed'); });

  const visibleMessages = computed(chat.presentedMessages);
  // A retryable prompt that never reached the Host stays in the transcript as a failed message.
  const failedSend = computed(() => {
    if (isAssistant || chat.sending() || admissionState() === 'sending') return null;
    const pending = chat.pendingSend();
    if (!pending || pending.command || pending.inputMode === 'shell' || pending.delivery !== 'steer') return null;
    return visibleMessages().some(row => row.id === pending.id) ? null : pending;
  });
  const failedMessageID = () => {
    const id = failedSend()?.id;
    return id && sendDispatch()?.message.id === id ? id : undefined;
  };
  const optimisticMessage = computed(() => {
    const message = sendDispatch()?.message;
    return message && !visibleMessages().some(row => row.id === message.id) ? message : undefined;
  });
  const displayedMessages = computed(() => {
    const rows = visibleMessages(), pending = optimisticMessage();
    if (!pending) return rows;
    const reply = rows.findIndex(row => row.projectionInfo?.parentID === pending.id);
    return reply < 0 ? [...rows, pending] : [...rows.slice(0, reply), pending, ...rows.slice(reply)];
  });
  const displayingSubmittedDraft = () => (submittedComposer()?.revision ?? sendDispatch()?.draftRevision) === chat.draftRevision();
  const displayedDraft = () => displayingSubmittedDraft() ? '' : chat.draft();
  const submittedText = () => sendFlight.composerSnapshot(chat.draft(), displayingSubmittedDraft(), submittedComposer());
  const setComposerText = (value: string) => {
    const replacesSubmittedDraft = displayingSubmittedDraft();
    batch(() => {
      submittedComposer.set(null);
      // Advance the revision even if the first paste repeats the submitted text verbatim.
      if (replacesSubmittedDraft) chat.setDraftText('');
      chat.setDraftText(value);
    });
  };
  const displayedAttachments = computed(() => {
    const attachments = chat.attachments(), submitted = chat.pendingInboxAdmission()?.payload.files ?? sendDispatch()?.attachments;
    return submitted?.length ? attachments.filter(file => !submitted.some(sent => sameAttachment(sent, file))) : attachments;
  });
  // NSH evaluates computed values on creation, so the signal must come first.
  const inputMode = signal<'normal' | 'shell'>('normal');
  const displayedQuotes = computed(() => {
    if (inputMode() !== 'normal') return EMPTY_COMPOSER_QUOTES;
    const quotes = deps.conversationQuotes(), submitted = chat.pendingInboxAdmission()?.quotes ?? sendDispatch()?.quotes;
    return submitted?.length && quotes.length === submitted.length && quotes.every((quote, index) => quote === submitted[index]) ? EMPTY_COMPOSER_QUOTES : quotes;
  });

  operations.onRetire(() => {
    firstSend = undefined;
    heldQueueSource.set(null);
    sendFlight.cancel();
    if (!firstPreview || sendDispatch()?.message.id !== firstPreview.id) clearDispatch();
  });
  cleanup(clearDispatch);
  if (contactFlight) effect(() => {
    const dispatch = sendDispatch();
    if (dispatch && !sendFlight.awaitsReveal(dispatch.message.id) && !chat.sending() && !optimisticMessage()) clearDispatch();
  });
  if (!contactFlight && deps.replyStatusLabel) effect(() => {
    const dispatch = sendDispatch();
    if (dispatch && !sendFlight.awaitsReveal(dispatch.message.id) && !chat.sending() && !optimisticMessage() && !deps.replyStatusLabel?.()) clearDispatch();
  });
  // A failed prompt restored from the durable draft (relaunch, page reopen) shows as the same failed message.
  effect(() => {
    const pending = failedSend();
    if (!pending || sendDispatch()) return;
    untracked(() => {
      if (!current()) return;
      const preview = chat.pendingPreview?.();
      if (!preview || preview.id !== pending.id) return;
      const message = outgoingMessage(preview.id, preview.text, preview.files, pending.files);
      if (!message) return;
      const draftShown = pending.text === chat.draft() && pending.files.length === chat.attachments().length && pending.files.every(file => chat.attachments().some(value => sameAttachment(value, file)));
      sendDispatch.set({ message, draftRevision: draftShown ? chat.draftRevision() : undefined, attachments: pending.files, quotes: pending.quotes });
    });
  });

  const commandContext = () => ({ hasSession: target.kind === 'session', hasMessages: chat.messages().length > 0, hasNewDraft: false });
  function runLocalCommand(intent: NativeCommandIntent, work: () => Promise<boolean | void>, compact = false) {
    if (!intent.current()) return;
    const failed = () => {
      if (!intent.current()) return;
      deps.showChatError(compact ? 'chat.chatInput.toast.compactFailed' : 'miniChat.actions.failed');
    };
    try { void work().then(accepted => { if (accepted === false) failed(); }).catch(failed); }
    catch { failed(); }
  }
  const commandRouter = createChatComposerCommands({
    read: () => {
      const operation = operations.operation();
      if (target.kind !== 'session' || !operation?.current() || !chat.canSend() || !deps.isRouteOnTop() || chat.draftStatus() !== 'ready' || admissionState() !== 'complete') return null;
      return { owner: operation, revision: chat.draftRevision(), document: chat.referenceDocument(), inputMode: inputMode(), context: commandContext() };
    },
    write: (document, expected) => !deps.readOnlyPrompt() && operations.operation() === expected.owner && chat.draftRevision() === expected.revision && chat.setReferenceDocument(document, expected.document),
    btw: deps.btwOwner,
    openNewDraft: deps.openNewSessionDraft,
    openModel: deps.openSelection,
    openTimeline: deps.openTimeline,
    actions: {
      undo: intent => runLocalCommand(intent, deps.historyActions().undo),
      redo: intent => runLocalCommand(intent, deps.historyActions().redo),
      fork: intent => runLocalCommand(intent, deps.historyActions().fork),
      compact: intent => runLocalCommand(intent, chat.compact, true),
    },
    notify: deps.showChatError,
  });

  const referenceKeyboard = createNativeReferenceKeyboard({
    active: () => !deps.readOnlyPrompt() && target.kind === 'session' && current() && chat.active() && lifecycle() === 'active' && inputMode() === 'normal' && !deps.recording(),
    scope: () => chat.referenceScope,
    text: displayedDraft,
    references: () => displayingSubmittedDraft() ? [] : chat.references(),
    editAttachmentCitations: value => displayingSubmittedDraft() ? null : chat.editAttachmentCitations(value),
    insert: (candidate, start, end) => chat.insertReference(candidate, start, end),
    chooseCommand: commandRouter.choose,
    commandOwner: operations.operation,
    commandActions: () => remote ? ['new', 'undo', 'redo', 'fork', 'compact', 'model'] : ['new', 'undo', 'redo', 'fork', 'compact', 'model', 'btw'],
  });
  const referenceTrigger = referenceKeyboard.trigger;
  const dismissReferences = referenceKeyboard.dismiss;

  const hasComposerContent = () => !!chat.draft().trim() || !!chat.attachments().length || inputMode() === 'normal' && deps.conversationQuotes().length > 0;
  const btwDraft = () => !remote && target.kind === 'session' && isNativeBtwCommand(chat.draft(), inputMode());
  const composerComposing = () => isAssistant ? deps.contactComposing() : referenceKeyboard.composing();
  function sendDisabled() {
    if (composerComposing()) return true;
    if (btwDraft()) return !operations.current() || !chat.canSend() || admissionState() !== 'complete' || chat.draftStatus() !== 'ready' || deps.recording() || deps.attaching();
    return !chat.canSend() || chat.sending() || admissionState() !== 'complete' || chat.historyBusy() || chat.historyRepairPending() || chat.draftStatus() !== 'ready' || !!chat.queueEdit() || deps.recording() || deps.attaching() || !hasComposerContent();
  }

  let composerAttachmentStrip: ViewRef | null = null;
  const bindComposerAttachmentStrip = (view: ViewRef | null) => { composerAttachmentStrip = view; };

  function retryFailedSend() {
    const pending = failedSend();
    if (!pending || deps.readOnlyPrompt() || chat.sending()) return;
    if (admission && admissionState() !== 'complete') { void admission.run(); return; }
    const lane = operations.operation(); if (!lane?.current()) return;
    clearTimeout(dispatchTimeout);
    void chat.retrySend().then(success => {
      if (!lane.current() || sendDispatch()?.message.id !== pending.id) return;
      if (success) { keepDispatchUntilEcho(); return; }
      if (failedSend()?.id === pending.id) return;
      // The Host rejected the prompt for good: its draft returns to the composer.
      clearDispatch();
      if (chat.active() && chat.error() && chat.draftStatus() !== 'error') deps.showChatError('chat.chatInput.toast.messageSendFailed');
    });
  }

  // The new-session first prompt belongs to its admission receipt until it completes; it can only be resent.
  const canEditFailedSend = () => !!failedSend() && !failedSend()!.uncertain && !deps.readOnlyPrompt() && admissionState() === 'complete';
  function editFailedSend() {
    const pending = failedSend();
    if (!pending || !canEditFailedSend()) return;
    const lane = operations.operation(); if (!lane?.current()) return;
    void chat.editPendingSend().then(restored => {
      if (!restored || !lane.current()) return;
      if (sendDispatch()?.message.id === pending.id) clearDispatch();
      deps.editor()?.focus();
    }, () => { if (lane.current()) deps.showChatError('miniChat.actions.failed'); });
  }

  function sendDraft() {
    if (deps.readOnlyPrompt() || deps.selectionBar() || composerComposing()) return;
    const lane = operations.operation(); if (!lane?.current()) return;
    if (failedSend()) {
      // Return resends the failed message; new input waits until it is resent or edited.
      if (!displayedDraft().trim() && !displayedAttachments().length) retryFailedSend();
      else deps.showChatError('chat.chatInput.toast.resendFailedFirst');
      return;
    }
    if (target.kind === 'session' && commandRouter.submit() !== 'pass') return;
    const sourceRevision = chat.draftRevision();
    const sourceAttachments = chat.attachments();
    const sourceQuotes = inputMode() === 'normal' && !chat.draft().trimStart().startsWith('/') ? deps.conversationQuotes() : EMPTY_COMPOSER_QUOTES;
    const pressedKeyboardHeight = keyboardFrame().height;
    const pressedPreview = !isAssistant && !deps.editorExpanded();
    const attachmentSource = sourceAttachments.length && !pressedPreview ? composerAttachmentStrip?.measure().catch(() => null) : undefined;
    // Measured while the draft still shows: once it is hidden the editor shrinks to one line.
    const pressedEditor = pressedPreview ? deps.compactEditor() : deps.editor();
    const editorSource = pressedEditor?.measure().catch(() => null);
    let capturedRevision: number | undefined;
    let presentedID: string | undefined;

    function stage(messageID: string, body: string, draftRevision: number, files: Array<{ uri: string; name?: string } | ContactAttachmentDescriptor>) {
      if (!lane?.current() || presentedID === messageID) return;
      const message = outgoingMessage(messageID, body, files, sourceAttachments);
      if (!message) return;
      presentedID = messageID;
      clearTimeout(dispatchTimeout);
      const media = files.length > 0 || sourceQuotes.length > 0;
      const sourceView = !isAssistant && !deps.editorExpanded() ? deps.compactEditor() : deps.editor();
      const stripSource = files.length > 0 && keyboardFrame().height === pressedKeyboardHeight ? attachmentSource : undefined;
      const pressedSource = keyboardFrame().height === pressedKeyboardHeight ? editorSource : undefined;
      const isCurrentDraft = draftRevision === chat.draftRevision();
      const source = draftRevision === sourceRevision ? stripSource ?? pressedSource ?? (isCurrentDraft ? sourceView?.measure().catch(() => null) : undefined) : undefined;
      const reserveRow = deps.atLatest() && (!isAssistant || deps.following());
      if (isAssistant && !deps.following()) deps.scrollTranscriptToEnd(true);
      if (!isAssistant && (!deps.atLatest() || !deps.following())) deps.resumeLatest();
      batch(() => {
        if (source) sendFlight.begin(messageID, source, { sourceInset: !isAssistant && !media && !pressedPreview ? 10 : 0, reserveRow, media, followToEnd: true });
        const held = submittedComposer();
        submittedComposer.set(source && isCurrentDraft ? { id: messageID, revision: draftRevision, text: held?.text ?? chat.draft() } : null);
        if (isAssistant) deps.setFollowing(true);
        sendDispatch.set({ message, draftRevision, attachments: files.length ? sourceAttachments : [], quotes: sourceQuotes });
      });
    }

    void chat.send({
      inputMode: inputMode(),
      quotes: sourceQuotes,
      onDraftCaptured: (revision, text, queuing) => {
        capturedRevision = revision;
        submittedComposer.set({ revision, text: queuing ? '' : text });
      },
      ...(isAssistant ? { onContactDispatch: stage } : {
        onPromptPreview: input => stage(input.id, input.text, input.draftRevision, input.files),
        onPromptDispatch: input => {
          if (input.delivery === 'steer') stage(input.id, input.text, input.draftRevision, input.files);
        },
      }),
      ...(target.kind === 'session' && inputMode() === 'normal' && (magicCommand(chat.draft()) || chat.references().length) ? { prepare: input => compileNativePrompt(input, lane.request) } : {}),
    }).then(success => {
      const held = submittedComposer();
      if (held && !held.id && held.revision === capturedRevision) submittedComposer.set(null);
      if (!success && lane.current() && chat.active() && chat.error() && chat.draftStatus() !== 'error') {
        if (deps.uncertainGoal()) deps.showChatError('chat.goal.toast.actionFailed');
        else if (!chat.pendingSend()) deps.showChatError(target.kind === 'session' ? 'chat.chatInput.toast.messageSendFailed' : 'assistants.contact.sendFailed');
      }
      if (!lane.current() || !presentedID || sendDispatch()?.message.id !== presentedID) return;
      if (success) { if (!isAssistant) keepDispatchUntilEcho(); }
      // A retryable failure keeps the landed message and marks it failed; the flight finishes on its own.
      else if (failedSend()?.id !== presentedID) { sendFlight.cancel(); clearDispatch(); }
    });
  }

  return {
    enteringFromDraft,
    admissionState,
    admission,
    sendFlight,
    contactFlight,
    submittedComposer,
    sendDispatch,
    heldQueueSource,
    clearDispatch,
    keepDispatchUntilEcho,
    bindQueueFlightSource,
    animateInboxDelivery,
    presentFirstSend,
    visibleMessages,
    failedSend,
    failedMessageID,
    retryFailedSend,
    canEditFailedSend,
    editFailedSend,
    optimisticMessage,
    displayedMessages,
    displayingSubmittedDraft,
    displayedDraft,
    submittedText,
    setComposerText,
    displayedAttachments,
    inputMode,
    displayedQuotes,
    commandContext,
    commandRouter,
    runLocalCommand,
    referenceKeyboard,
    referenceTrigger,
    dismissReferences,
    hasComposerContent,
    btwDraft,
    composerComposing,
    sendDisabled,
    bindComposerAttachmentStrip,
    outgoingMessage,
    sendDraft,
  };
}

export type ChatDispatchController = ReturnType<typeof createChatDispatchController>;
