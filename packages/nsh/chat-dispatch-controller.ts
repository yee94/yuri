import { batch, cleanup, computed, effect, keyboardFrame, lifecycle, reduceMotion, signal, untracked, windowSize, type Accessor, type InputRef, type ViewRef } from 'nsh';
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
import { list, messageFrom, record, text, type Attachment, type ChatTarget, type ContactAttachmentDescriptor, type Message, type Row } from './model';
import type { NativeNewSessionPageHandoff, NativeNewSessionSelection } from './new-session';
import { createNewSessionAdmission, type NewSessionAdmissionState } from './new-session-admission';
import type { NativeFirstSendPresentation } from './new-session-page';
import type { createPageOperations } from './page-operations';
import type { TranscriptViewport } from './send-flight-plan';
import type { createChat, SendOptions } from './state';

type ChatErrorKey = Parameters<typeof t>[0];
export type ChatDispatchDeps = {
  target: ChatTarget; handoff?: NativeNewSessionPageHandoff; firstSend?: NativeFirstSendPresentation; chat: ReturnType<typeof createChat>; operations: ReturnType<typeof createPageOperations>;
  conversationQuotes: Accessor<readonly string[]>; readOnlyPrompt: Accessor<boolean>; composerHeight: Accessor<number>; headerBottom: () => number; readTranscriptMetrics: () => TranscriptViewport | null;
  observeReplyMotion: NativeSendFlightFollow['observe']; isRouteOnTop: () => boolean; chromeState: Accessor<ChatChromeState>; atLatest: () => boolean; editorExpanded: () => boolean;
  following: () => boolean; setFollowing: (value: boolean) => void; resumeLatest: () => void; scrollTranscriptToEnd: (animated: boolean) => void;
  searchOpen: Accessor<boolean>; recording: Accessor<boolean>; attaching: Accessor<boolean>; selectionBar: Accessor<boolean>; contactComposing: Accessor<boolean>; uncertainGoal: () => boolean;
  editor: () => InputRef | null | undefined; compactEditor: () => ViewRef | null | undefined; btwOwner: () => BtwOwner | null;
  openNewSessionDraft: () => void; openSelection: () => void; openTimeline: () => void;
  historyActions: () => { undo: () => Promise<boolean | void>; redo: () => Promise<boolean | void>; fork: () => Promise<boolean | void> };
  showChatError: (key: ChatErrorKey) => void;
  /** Optional session reply-status label getter for clearing dispatch once Host echo settles. */
  replyStatusLabel?: () => string | undefined;
};

/**
 * Facade controller for Chat send dispatch, optimistic flight, new-session handoff
 * admission, slash commands, and inline reference keyboard orchestration.
 */
export function createChatDispatchController(deps: ChatDispatchDeps) {
  const { target, chat, operations } = deps, remote = target.remote, isAssistant = target.kind === 'assistant', current = operations.displayCurrent;
  const admissionState = signal<NewSessionAdmissionState>(deps.handoff ? 'idle' : 'complete');
  // The first send replaces the draft page in place: UIKit takes the entering page's animation for a replace, so it must not slide in.
  const enteringFromDraft = signal(!!deps.handoff);
  effect(() => { if (enteringFromDraft() && operations.current()) requestAnimationFrame(() => enteringFromDraft.set(false)); });
  let firstSend = deps.firstSend, dispatchTimeout: ReturnType<typeof setTimeout> | undefined, composerAttachmentStrip: ViewRef | null = null, composerQuoteStrip: ViewRef | null = null;

  // Session rows hand later layout changes to the reply motion created with the history list below.
  const sendFlight = createNativeSendFlight(isAssistant, deps.composerHeight, isAssistant ? undefined : { observe: (id, listener) => deps.observeReplyMotion(id, listener) }, deps.readTranscriptMetrics, () => deps.headerBottom());
  const contactFlight = isAssistant ? sendFlight : undefined;
  const submittedComposer = signal<{ id?: string; revision: number; text: string } | null>(null);
  const sendDispatch = signal<{ message: Message; draftRevision?: number; attachments: readonly Attachment[]; quotes?: readonly string[] } | null>(null);
  const queueFlightSources = new Map<string, { view: ViewRef; list: () => ViewRef | null }>(), heldQueueSource = signal<{ item: Row; index: number } | null>(null);

  const clearDispatch = () => { clearTimeout(dispatchTimeout); batch(() => { submittedComposer.set(null); sendDispatch.set(null); }); };
  const keepDispatchUntilEcho = () => { clearTimeout(dispatchTimeout); dispatchTimeout = setTimeout(clearDispatch, 3500); };
  const bindQueueFlightSource = (id: string, view: ViewRef | null, listView: () => ViewRef | null) => { if (view) queueFlightSources.set(id, { view, list: listView }); else queueFlightSources.delete(id); };
  const bindComposerAttachmentStrip = (view: ViewRef | null) => { composerAttachmentStrip = view; };
  const bindComposerQuoteStrip = (view: ViewRef | null) => { composerQuoteStrip = view; };
  const clearAdmittedQuotes = (admitted: readonly string[]) => {
    const active = untracked(sendDispatch);
    if (!active?.quotes?.length || admitted.length === 0) return;
    const admittedSet = new Set(admitted), remaining = active.quotes.filter(q => !admittedSet.has(q));
    if (remaining.length !== active.quotes.length) sendDispatch.set({ ...active, quotes: remaining.length ? remaining : undefined });
  };

  function animateInboxDelivery(item: Row) {
    const id = text(item.id), source = queueFlightSources.get(id), listView = source?.list();
    if (!source || !listView || reduceMotion() || !current() || !deps.following() || deps.searchOpen() || !deps.atLatest() || deps.chromeState().dock >= 1 || sendFlight.pending() || sendDispatch()?.message.id === id) return;
    const hold = { item, index: chat.inbox().indexOf(item) };
    heldQueueSource.set(hold);
    // UIKit may replace the queue subtree when the inbox and its held row update together.
    const measurement = new Promise<void>(r => { requestAnimationFrame(() => r()); }).then(async () => {
      if (heldQueueSource() !== hold) return null;
      const visible = queueFlightSources.get(id), [row, viewport] = await Promise.all([visible?.view.measure(), visible?.list()?.measure()]);
      if (!row || !viewport) return null;
      const top = row.pagePosition.y, clipTop = viewport.pagePosition.y;
      return top >= clipTop - .5 && top + row.bounds.size.height <= clipTop + viewport.bounds.size.height + .5 ? row : null;
    }).catch(() => null).finally(() => { if (heldQueueSource() === hold) heldQueueSource.set(null); });
    sendFlight.begin(id, measurement, { reserveRow: true, media: list(record(item.payload).files).length > 0, requireUpward: true });
  }

  function outgoingMessage(messageID: string, body: string, files: Array<{ uri: string; name?: string } | ContactAttachmentDescriptor>, sourceAttachments: readonly Attachment[], selection?: NativeNewSessionSelection) {
    const createdAt = Date.now();
    return messageFrom({ messageID, role: 'user', createdAt, time: { created: createdAt }, model: selection?.model, agent: selection?.agent, parts: [...(contactFlight || body.trim() ? [{ type: 'text', text: body }] : []), ...files.map(f => 'attachmentID' in f ? f : { ...f, type: 'file', filename: f.name, mime: sourceAttachments.find(i => i.kind !== 'contact' && (i.uri === f.uri || i.name === f.name))?.mime })] });
  }

  function presentFirstSend(input: Parameters<NonNullable<SendOptions['onPromptDispatch']>>[0]) {
    const presentation = firstSend, handoff = deps.handoff;
    if (!presentation || !handoff || input.id !== handoff.receipt.inputID || !operations.current() || input.delivery !== 'steer') return;
    firstSend = undefined;
    if (presentation.preview?.id === input.id) return;
    const original = handoff.owner.durable.pendingSend(), attachments = chat.attachments().filter(f => original?.files.some(s => sameAttachment(s, f)));
    const { width, height } = windowSize(), source = width === presentation.viewport.width && height === presentation.viewport.height ? presentation.source : undefined;
    const message = outgoingMessage(input.id, input.text, input.files, attachments, handoff.owner.selection());
    if (!message) return;
    const media = input.files.length > 0, sameText = original?.text === chat.draft();
    batch(() => {
      if (source) sendFlight.begin(input.id, source, { sourceInset: media ? 0 : presentation.sourceInset, reserveRow: true, media });
      if (source && sameText) submittedComposer.set({ id: input.id, revision: input.draftRevision, text: original!.text });
      sendDispatch.set({ message, draftRevision: sameText ? input.draftRevision : undefined, attachments });
    });
  }

  const firstPreview = firstSend?.preview;
  if (firstPreview && firstPreview.id === deps.handoff?.receipt.inputID && current()) sendDispatch.set({ message: firstPreview, draftRevision: chat.draftRevision(), attachments: deps.handoff.owner.durable.pendingSend()?.files ?? [] });

  const admission = deps.handoff ? createNewSessionAdmission({
    chat, handoff: deps.handoff, operation: operations.operation, continueAfterNavigation: true,
    current: () => current() && chat.active() && lifecycle() === 'active',
    onPromptPreview: firstPreview ? undefined : presentFirstSend, onPromptDispatch: presentFirstSend,
    changed: value => {
      admissionState.set(value);
      if (sendDispatch()?.message.id !== deps.handoff?.receipt.inputID) return;
      if (value === 'error') { sendFlight.cancel(); clearDispatch(); } else if (value === 'complete' && !firstPreview) keepDispatchUntilEcho();
    },
  }) : undefined;

  let admissionAttempted = false;
  let admissionOperation: ReturnType<typeof operations.operation> = null;
  effect(() => {
    const operation = operations.operation(), active = chat.active() && lifecycle() === 'active';
    untracked(() => {
      if (!admission || !active || !operation?.current() || admissionOperation === operation) return;
      admissionOperation = operation; admission.replaceOperation(operation);
      if (!admissionAttempted) { admissionAttempted = true; void admission.run(); } else void admission.reconcile();
    });
  });
  cleanup(() => { void admission?.close().catch(() => {}); });
  operations.onRetire(() => { if (admissionAttempted && admissionState() === 'sending') admissionState.set('unconfirmed'); });

  const visibleMessages = computed(chat.presentedMessages);
  // A retryable prompt that never reached the Host stays in the transcript as a failed message.
  const failedSend = computed(() => {
    if (isAssistant || chat.sending() || admissionState() === 'sending') return null;
    const p = chat.pendingSend();
    return !p || p.command || p.inputMode === 'shell' || p.delivery !== 'steer' || visibleMessages().some(r => r.id === p.id) ? null : p;
  });
  const failedMessageID = () => { const id = failedSend()?.id; return id && sendDispatch()?.message.id === id ? id : undefined; };
  const optimisticMessage = computed(() => { const m = sendDispatch()?.message; return m && !visibleMessages().some(r => r.id === m.id) ? m : undefined; });
  const displayedMessages = computed(() => {
    const rows = visibleMessages(), pending = optimisticMessage();
    if (!pending) return rows;
    const reply = rows.findIndex(r => r.projectionInfo?.parentID === pending.id);
    return reply < 0 ? [...rows, pending] : [...rows.slice(0, reply), pending, ...rows.slice(reply)];
  });
  const displayingSubmittedDraft = () => (submittedComposer()?.revision ?? sendDispatch()?.draftRevision) === chat.draftRevision();
  const displayedDraft = () => displayingSubmittedDraft() ? '' : chat.draft();
  const submittedText = () => sendFlight.composerSnapshot(chat.draft(), displayingSubmittedDraft(), submittedComposer());
  const setComposerText = (value: string) => {
    const replaces = displayingSubmittedDraft();
    // Advance the revision even if the first paste repeats the submitted text verbatim.
    batch(() => { submittedComposer.set(null); if (replaces) chat.setDraftText(''); chat.setDraftText(value); });
  };
  const displayedAttachments = computed(() => {
    const attachments = chat.attachments(), submitted = chat.pendingInboxAdmission()?.payload.files ?? sendDispatch()?.attachments;
    return submitted?.length ? attachments.filter(f => !submitted.some(s => sameAttachment(s, f))) : attachments;
  });
  // NSH evaluates computed values on creation, so the signal must come first.
  const inputMode = signal<'normal' | 'shell'>('normal');
  const displayedQuotes = computed(() => {
    if (inputMode() !== 'normal') return EMPTY_COMPOSER_QUOTES;
    const quotes = deps.conversationQuotes(), submitted = chat.pendingInboxAdmission()?.quotes ?? sendDispatch()?.quotes;
    if (!submitted?.length || quotes.length === 0) return quotes;
    if (quotes.length === submitted.length && quotes.every((q, i) => q === submitted[i])) return EMPTY_COMPOSER_QUOTES;
    const submittedSet = new Set(submitted), remaining = quotes.filter(q => !submittedSet.has(q));
    return remaining.length === quotes.length ? quotes : remaining;
  });

  operations.onRetire(() => { firstSend = undefined; heldQueueSource.set(null); sendFlight.cancel(); if (!firstPreview || sendDispatch()?.message.id !== firstPreview.id) clearDispatch(); });
  cleanup(clearDispatch);
  if (contactFlight || deps.replyStatusLabel) effect(() => {
    const d = sendDispatch();
    if (d && !sendFlight.awaitsReveal(d.message.id) && !chat.sending() && !optimisticMessage() && (contactFlight || !deps.replyStatusLabel?.())) clearDispatch();
  });
  // A failed prompt restored from the durable draft (relaunch, page reopen) shows as the same failed message.
  effect(() => {
    const pending = failedSend();
    if (!pending || sendDispatch()) return;
    untracked(() => {
      const preview = current() ? chat.pendingPreview?.() : undefined;
      if (!preview || preview.id !== pending.id) return;
      const message = outgoingMessage(preview.id, preview.text, preview.files, pending.files);
      if (!message) return;
      const draftShown = pending.text === chat.draft() && pending.files.length === chat.attachments().length && pending.files.every(f => chat.attachments().some(v => sameAttachment(v, f)));
      sendDispatch.set({ message, draftRevision: draftShown ? chat.draftRevision() : undefined, attachments: pending.files, quotes: pending.quotes });
    });
  });

  const commandContext = () => ({ hasSession: target.kind === 'session', hasMessages: chat.messages().length > 0, hasNewDraft: false });
  const localCommandErrorKey = (action: 'undo' | 'redo' | 'fork' | 'compact', failure?: unknown): ChatErrorKey => {
    if (action === 'compact') return 'chat.chatInput.toast.compactFailed';
    if (action === 'fork') return 'chat.fork.toast.failed';
    const message = failure && typeof failure === 'object' && 'message' in failure ? (failure as { message?: unknown }).message : undefined;
    if (message === 'Session is running') return 'chat.revert.toast.busy';
    return 'chat.revert.toast.failed';
  };
  const runLocalCommand = (intent: NativeCommandIntent, action: 'undo' | 'redo' | 'fork' | 'compact', work: () => Promise<boolean | void>) => {
    if (!intent.current()) return;
    const failed = (failure?: unknown) => { if (intent.current()) deps.showChatError(localCommandErrorKey(action, failure)); };
    try { void work().then(ok => { if (ok === false) failed(); }).catch(failed); } catch (failure) { failed(failure); }
  };
  const commandRouter = createChatComposerCommands({
    read: () => { const op = operations.operation(); return target.kind !== 'session' || !op?.current() || !chat.canSend() || !deps.isRouteOnTop() || chat.draftStatus() !== 'ready' || admissionState() !== 'complete' ? null : { owner: op, revision: chat.draftRevision(), document: chat.referenceDocument(), inputMode: inputMode(), context: commandContext() }; },
    write: (doc, expected) => !deps.readOnlyPrompt() && operations.operation() === expected.owner && chat.draftRevision() === expected.revision && chat.setReferenceDocument(doc, expected.document),
    btw: deps.btwOwner, openNewDraft: deps.openNewSessionDraft, openModel: deps.openSelection, openTimeline: deps.openTimeline,
    actions: { undo: i => runLocalCommand(i, 'undo', deps.historyActions().undo), redo: i => runLocalCommand(i, 'redo', deps.historyActions().redo), fork: i => runLocalCommand(i, 'fork', deps.historyActions().fork), compact: i => runLocalCommand(i, 'compact', chat.compact) },
    notify: deps.showChatError,
  });

  const referenceKeyboard = createNativeReferenceKeyboard({
    active: () => !deps.readOnlyPrompt() && current() && chat.active() && lifecycle() === 'active' && inputMode() === 'normal' && !deps.recording(),
    requireDirectory: !isAssistant,
    scope: () => chat.referenceScope, text: displayedDraft, references: () => displayingSubmittedDraft() ? [] : chat.references(), attachments: () => isAssistant || displayingSubmittedDraft() ? [] : displayedAttachments(),
    editAttachmentCitations: isAssistant ? undefined : (v, opts) => displayingSubmittedDraft() ? null : chat.editAttachmentCitations(v, opts), insert: (c, s, e) => chat.insertReference(c, s, e),
    chooseCommand: isAssistant ? undefined : (...args) => batch(() => commandRouter.choose(...args)), commandOwner: isAssistant ? undefined : operations.operation,
    commandActions: () => remote ? ['new', 'undo', 'redo', 'fork', 'compact', 'model'] : ['new', 'undo', 'redo', 'fork', 'compact', 'model', 'btw'],
    returnSubmits: { active: () => btwDraft(true), submit: () => sendDraft() },
  });
  const hasComposerContent = () => !!chat.draft().trim() || !!chat.attachments().length || (inputMode() === 'normal' && deps.conversationQuotes().length > 0);
  const btwDraft = (bareOnly = false) => !remote && target.kind === 'session' && isNativeBtwCommand(chat.draft(), inputMode(), bareOnly), composerComposing = () => isAssistant ? deps.contactComposing() : referenceKeyboard.composing();
  const sendDisabled = () => composerComposing() || !chat.canSend() || admissionState() !== 'complete' || chat.draftStatus() !== 'ready' || deps.recording() || deps.attaching() || (btwDraft() ? !operations.current() : chat.sending() || chat.historyBusy() || chat.historyRepairPending() || !!chat.queueEdit() || !hasComposerContent());

  const retryFailedSend = () => {
    const pending = failedSend();
    if (!pending || deps.readOnlyPrompt() || chat.sending()) return;
    if (admission && admissionState() !== 'complete') { void admission.run(); return; }
    const lane = operations.operation(); if (!lane?.current()) return;
    clearTimeout(dispatchTimeout);
    void chat.retrySend().then(ok => {
      if (!lane.current() || sendDispatch()?.message.id !== pending.id) return;
      if (ok) { keepDispatchUntilEcho(); return; }
      if (failedSend()?.id === pending.id) return;
      // The Host rejected the prompt for good: its draft returns to the composer.
      clearDispatch();
      if (chat.active() && chat.error() && chat.draftStatus() !== 'error') deps.showChatError('chat.chatInput.toast.messageSendFailed');
    });
  };
  // The new-session first prompt belongs to its admission receipt until it completes; it can only be resent.
  const canEditFailedSend = () => !!failedSend() && !failedSend()!.uncertain && !deps.readOnlyPrompt() && admissionState() === 'complete';
  const editFailedSend = () => {
    const pending = failedSend(), lane = operations.operation();
    if (!pending || !canEditFailedSend() || !lane?.current()) return;
    void chat.editPendingSend().then(restored => {
      if (!restored || !lane.current()) return;
      if (sendDispatch()?.message.id === pending.id) clearDispatch();
      deps.editor()?.focus();
    }, () => { if (lane.current()) deps.showChatError('miniChat.actions.failed'); });
  };

  function sendDraft() {
    const lane = operations.operation();
    if (deps.readOnlyPrompt() || deps.selectionBar() || composerComposing() || !lane?.current()) return;
    if (failedSend()) {
      // Return resends the failed message; new input waits until it is resent or edited.
      if (!displayedDraft().trim() && !displayedAttachments().length && !displayedQuotes().length) retryFailedSend(); else deps.showChatError('chat.chatInput.toast.resendFailedFirst');
      return;
    }
    // Clear the captured BTW draft before the side chat takes over the top route.
    if (target.kind === 'session' && batch(commandRouter.submit) !== 'pass') return;
    const isShell = inputMode() === 'shell';
    const sourceRevision = chat.draftRevision(), sourceAttachments = chat.attachments();
    if (isShell && (sourceAttachments.length > 0 || chat.references().length > 0)) {
      deps.showChatError('chat.btw.plainTextRequired');
      return;
    }
    const sourceDraft = chat.draft(), sourceQuotes = !isShell && !sourceDraft.trimStart().startsWith('/') ? [...untracked(displayedQuotes)] : EMPTY_COMPOSER_QUOTES;
    const pressedKb = keyboardFrame().height, pressedPreview = !isAssistant && !deps.editorExpanded();
    const attachmentSource = !isShell && sourceAttachments.length && !pressedPreview ? composerAttachmentStrip?.measure().catch(() => null) : undefined;
    const quoteSource = !isShell && sourceQuotes.length > 0 && !sourceDraft.trim() && !sourceAttachments.length && !pressedPreview ? composerQuoteStrip?.measure().catch(() => null) : undefined;
    // Measured while the draft still shows: once it is hidden the editor shrinks to one line.
    const editorSource = !isShell ? (pressedPreview ? deps.compactEditor() : deps.editor())?.measure().catch(() => null) : undefined;
    let capturedRevision: number | undefined, presentedID: string | undefined;
    const stage = (messageID: string, body: string, draftRevision: number, files: Array<{ uri: string; name?: string } | ContactAttachmentDescriptor>) => {
      if (!lane?.current() || presentedID === messageID) return;
      const message = outgoingMessage(messageID, body, files, sourceAttachments);
      if (!message) return;
      presentedID = messageID; clearTimeout(dispatchTimeout);
      const media = files.length > 0, isCurrentDraft = draftRevision === chat.draftRevision(), sameKb = keyboardFrame().height === pressedKb;
      const sourceView = !isAssistant && !deps.editorExpanded() ? deps.compactEditor() : deps.editor();
      const fallbackSource = (sameKb ? editorSource : undefined) ?? (isCurrentDraft ? sourceView?.measure().catch(() => null) : undefined);
      const primarySource = sameKb ? (files.length > 0 ? attachmentSource : quoteSource) : undefined;
      const source = draftRevision === sourceRevision
        ? primarySource && fallbackSource
          ? primarySource.then(rect => (rect && rect.bounds.size.height > 0 ? rect : fallbackSource))
          : (primarySource ?? fallbackSource)
        : undefined;
      const atBottom = isAssistant ? deps.following() : deps.atLatest() && deps.following();
      batch(() => {
        // Send request fires immediately; when detached in older history, snap straight to the
        // bottom (animated: false) instead of a slow animated crawl so takeoff happens immediately.
        if (source) sendFlight.begin(messageID, source, { sourceInset: !isAssistant && !media && !pressedPreview ? 10 : 0, reserveRow: true, media, followToEnd: true, fromDetached: !atBottom });
        submittedComposer.set(source && isCurrentDraft ? { id: messageID, revision: draftRevision, text: submittedComposer()?.text ?? chat.draft() } : null);
        deps.setFollowing(true);
        sendDispatch.set({ message, draftRevision, attachments: files.length ? sourceAttachments : [], quotes: sourceQuotes });
      });
      if (!atBottom) deps.scrollTranscriptToEnd(false);
    };
    if (isShell && (!deps.atLatest() || !deps.following())) deps.resumeLatest();
    void chat.send({
      inputMode: isShell ? 'shell' : 'normal', quotes: sourceQuotes,
      onDraftCaptured: (revision, value, queuing) => { capturedRevision = revision; if (!isShell) submittedComposer.set({ revision, text: queuing ? '' : value }); },
      ...(isAssistant ? { onContactDispatch: stage } : isShell ? {} : { onPromptPreview: i => stage(i.id, i.text, i.draftRevision, i.files), onPromptDispatch: i => { if (i.delivery === 'steer') stage(i.id, i.text, i.draftRevision, i.files); } }),
      ...(target.kind === 'session' && !isShell && (magicCommand(chat.draft()) || chat.references().length) ? { prepare: i => compileNativePrompt(i, lane.request) } : {}),
    }).then(ok => {
      const held = submittedComposer();
      if (held && !held.id && held.revision === capturedRevision) submittedComposer.set(null);
      if (ok && isShell && lane.current()) inputMode.set('normal');
      if (!ok && lane.current() && chat.active() && chat.error() && chat.draftStatus() !== 'error') {
        if (deps.uncertainGoal()) deps.showChatError('chat.goal.toast.actionFailed');
        else if (!chat.pendingSend()) deps.showChatError(target.kind === 'session' ? 'chat.chatInput.toast.messageSendFailed' : 'assistants.contact.sendFailed');
      }
      if (!lane.current() || !presentedID || sendDispatch()?.message.id !== presentedID) return;
      if (ok) { if (!isAssistant) keepDispatchUntilEcho(); }
      // A retryable failure keeps the landed message and marks it failed; the flight finishes on its own.
      else if (failedSend()?.id !== presentedID) { sendFlight.cancel(); clearDispatch(); }
    });
  }

  return {
    enteringFromDraft, admissionState, admission, sendFlight, contactFlight, submittedComposer, sendDispatch, heldQueueSource,
    clearDispatch, keepDispatchUntilEcho, bindQueueFlightSource, animateInboxDelivery, presentFirstSend,
    visibleMessages, failedSend, failedMessageID, retryFailedSend, canEditFailedSend, editFailedSend, optimisticMessage, displayedMessages,
    displayingSubmittedDraft, displayedDraft, submittedText, setComposerText, displayedAttachments, inputMode, displayedQuotes,
    commandContext, commandRouter, runLocalCommand, referenceKeyboard, referenceTrigger: referenceKeyboard.trigger, dismissReferences: referenceKeyboard.dismiss,
    hasComposerContent, btwDraft, composerComposing, sendDisabled, bindComposerAttachmentStrip, bindComposerQuoteStrip, clearAdmittedQuotes, outgoingMessage, sendDraft,
  };
}
export type ChatDispatchController = ReturnType<typeof createChatDispatchController>;
