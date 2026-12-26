import { batch, cleanup, effect, host, keyboardFrame, keymap, lifecycle, platform, signal, untracked, type Accessor, type ListRef, type Signal } from 'nsh';
import { Haptics } from 'nsh/mobile';
import type { SpeechSettings } from '../ui/src/lib/voice/speechSettings';
import { isDisplayedRouteOnTop, retainedChatRoute, revealChatRoute, topDisplayedRoute, wideNavigation, type Route } from './app-navigation';
import { inSidePane, wideLayout } from './wide-layout';
import { prewarmDirectAsr } from './asr-direct-runner';
import { createAttachmentPick } from './attachment-pick';
import { MAX_DRAFT_ATTACHMENTS, remainingAttachmentSlots } from './attachments';
import { createChatHoldToTalk } from './chat-hold-to-talk';
import { createLiveDraftDictation, draftWithTranscript } from './live-draft-dictation';
import { t } from './i18n';
import type { ChatTarget } from './model';
import { createNativeAutoRead } from './native-auto-read';
import type { NewSessionAdmissionState } from './new-session-admission';
import type { createPageOperations, PageOperation } from './page-operations';
import { native } from './runtime';
import { sameRuntimeScope } from './runtime-scope';
import { createSettingsVoiceRecognitionAdapter } from './settings-voice-recognition';
import { bindGlobalSpeechSurface, getGlobalSpeech } from './global-speech';
import { createNativeSpeechFollow } from './speech';
import { app, epoch, reportOwnedError, run, type createChat } from './state';
import type { NativeBodyRow } from './transcript-body-model';
import {
  isVoiceSettingsChangedError,
  nextVoiceRecognitionOwner,
  observeNativeVoiceSettings,
  refreshNativeVoiceSettings,
} from './voice-settings';

type ChatErrorKey = Parameters<typeof t>[0];
export type ChatVoiceDeps = {
  route: Extract<Route, { kind: 'chat' }>; target: ChatTarget; chat: ReturnType<typeof createChat>; operations: ReturnType<typeof createPageOperations>;
  statusCurrent: () => boolean; readOnlyPrompt: Accessor<boolean>; recording: Signal<boolean>; tapRecording: Signal<boolean>; liveDictating?: Signal<boolean>; attaching: Signal<boolean>;
  inputMode: Accessor<'normal' | 'shell'>; admissionState: Accessor<NewSessionAdmissionState>;
  displayingSubmittedDraft: () => boolean; displayedDraft: () => string; composerComposing: () => boolean; sendDisabled: () => boolean;
  sendDraft: () => void; cancelSendDispatch: () => void; editCompactDraft: () => void; canEditDraft: () => boolean;
  blurComposer: () => void;
  focusEditor: (caret?: number) => void; referenceSelection: () => { start: number; end: number } | undefined;
  composerHeight: Accessor<number>; transcriptRef: Accessor<ListRef | null>; coldOpeningRows: Accessor<readonly NativeBodyRow[]>;
  indexOfRow: (key: string) => number | undefined; setFollowing: (value: boolean) => void; hasSessionResource: () => boolean;
  showChatError: (key: ChatErrorKey, params?: Parameters<typeof t>[1]) => void;
  showChatInfo?: (key: ChatErrorKey, params?: Parameters<typeof t>[1]) => void;
  /** Called inside the read-only transition effect so Chat can close sibling overlays/chrome. */
  onReadOnlyPrompt?: () => void;
};

const attachmentErrors: ReadonlyArray<[RegExp, ChatErrorKey]> = [
  [/attachment_(file|photo)_limit/, 'chat.chatInput.toast.attachmentLimitReached'],
  [/attachment_original_authorization_unavailable/, 'chat.attachments.originalAuthorizationUnavailable'],
  [/attachment_upload_pending_capacity/, 'chat.attachments.pendingCapacity'],
  [/attachment_receipt_storage_failed/, 'chat.attachments.receiptStorageFailed'],
  [/attachment_(capture|upload)_not_dispatched/, 'chat.attachments.notDispatched'],
];
const attachmentFailureKey = (phase: string, code: string): ChatErrorKey =>
  attachmentErrors.find(([pattern]) => pattern.test(code))?.[1] ?? (phase === 'cancel' ? 'chat.attachments.retirementPending' : /attachment_upload_unknown|networkConnectionLost|lost ACK/.test(code) ? 'chat.attachments.receiptPending' : 'common.unavailable');

/**
 * Facade controller for Chat message speech playback, auto-read, voice dictation
 * (hold-to-talk + tap dictation), attachment picking, and route sync/active binding.
 */
export function createChatVoiceController(deps: ChatVoiceDeps) {
  const { target, chat, operations } = deps, remote = target.remote, isSession = target.kind === 'session', current = operations.displayCurrent;
  const voiceSettings = observeNativeVoiceSettings(() => operations.operation()?.scope, () => remote);

  const speechScopeKey = () => JSON.stringify([app.connection()?.id, target.kind, target.directory, target.id, remote]);
  const revealPlayingMessage = (id: string) => {
    if (topDisplayedRoute() !== deps.route && !revealChatRoute(deps.route)) wideNavigation.pushDetail({ kind: 'chat', target: deps.target, messageID: id });
    const row = deps.coldOpeningRows().find(e => e.messages.some(m => m.id === id));
    const index = row ? deps.indexOfRow(row.key) : undefined;
    if (index !== undefined) {
      deps.setFollowing(false);
      deps.transcriptRef()?.scrollToIndex({ index, animated: true, viewPosition: 0.5 });
    }
  };
  const messageSpeech = bindGlobalSpeechSurface({
    current: () => current(),
    remote, scopeKey: speechScopeKey,
    operation: operations.operation,
    settings: () => voiceSettings()?.playback,
    title: () => (isSession ? chat.title?.() || 'Yuri' : target.id || 'Yuri'),
    subtitle: () => 'Yuri',
    onReveal: revealPlayingMessage,
    onError: deps.showChatError,
  });
  const autoReadScope = () => JSON.stringify([app.connection()?.id, epoch(), target.kind, target.directory, target.id, remote, chat.historyGeneration()]);
  const sidePane = inSidePane();
  const autoRead = createNativeAutoRead({ speech: messageSpeech, onError: deps.showChatError, snapshot: () => ({ scope: autoReadScope(), sessionID: target.id, active: isSession && !sidePane && current() && chat.active(), resolved: chat.messagesResolved() && !chat.historyRepairPending(), recognizing: deps.recording(), messages: chat.visibleMessages() }) });
  const autoReadHeader = () => isSession ? { preferred: autoRead.state().preferred, available: autoRead.state().available, onToggle: () => { void autoRead.toggle(); } } : undefined;

  const speechFollow = createNativeSpeechFollow({
    speech: messageSpeech, viewport: deps.transcriptRef, bottomInset: deps.composerHeight,
    current: () => deps.statusCurrent() && !deps.hasSessionResource(), owns: () => !deps.hasSessionResource(),
    reveal: id => { const row = deps.coldOpeningRows().find(e => e.messages.some(m => m.id === id)), index = row ? deps.indexOfRow(row.key) : undefined; if (index !== undefined) { deps.setFollowing(false); deps.transcriptRef()?.scrollToIndex({ index, animated: false, viewPosition: .5 }); } },
  });
  cleanup(getGlobalSpeech().registerFollowResume(speechScopeKey, speechFollow.resume, () => deps.statusCurrent() && !deps.hasSessionResource()));

  const stopReply = () => { if (isSession) deps.cancelSendDispatch(); void run(chat.stop); };
  const voiceProvider = signal<SpeechSettings['sttProvider'] | null>(null);
  const voiceEnabled = () => voiceProvider() !== null && deps.inputMode() === 'normal';
  const voiceCanStart = (hold: boolean) => voiceEnabled() && !deps.readOnlyPrompt() && deps.statusCurrent() && operations.current() && chat.canSend() && !chat.sending() && !deps.attaching() && !deps.displayingSubmittedDraft() && chat.draftStatus() === 'ready' && deps.admissionState() === 'complete' && !chat.historyBusy() && !chat.historyRepairPending() && !chat.queueEdit() && !chat.pendingSend() && !deps.composerComposing() && (!hold || (chat.draft() === '' && keyboardFrame().height === 0));

  let speechDraftRev = 0, speechAttachments: ReturnType<typeof chat.attachments>, recoveringProvider = false;
  const liveDictating = deps.liveDictating ?? signal(false), live = createLiveDraftDictation({ read: () => chat.draft(), write: text => chat.setDraftText(text) });
  const holdToTalk = createChatHoldToTalk({
    canStart: voiceCanStart, haptic: style => Haptics.impact(style), focus: deps.editCompactDraft,
    active: (active, held) => {
      const streaming = active && !held && wideLayout();
      if (streaming) live.begin(); else if (!active) live.end();
      if (active) { speechDraftRev = chat.draftRevision(); speechAttachments = chat.attachments(); }
      batch(() => { deps.recording.set(active); deps.tapRecording.set(active && !held && !streaming); liveDictating.set(streaming); });
      if (!active) autoRead.endRecognition();
    },
    async start(capture) {
      const lane = operations.capture();
      let provider = voiceProvider();
      const baseCurrent = () => capture.current() && lane.current() && deps.statusCurrent() && !deps.readOnlyPrompt();
      const currentCapture = () => baseCurrent() && voiceProvider() === provider;
      await autoRead.beginRecognition();
      if (!provider || !currentCapture()) throw new Error('voice_capture_stale');
      const adapter = await createSettingsVoiceRecognitionAdapter({ expectedHost: lane.scope, remoteTarget: remote, call: native, on: (n, cb) => host.on(n, cb), current: currentCapture, invalidated: capture.invalidated, level: capture.level, streaming: true });
      let disposal: Promise<void> | undefined;
      const dispose = () => disposal ??= adapter.dispose().catch(async () => adapter.dispose());
      if (!currentCapture()) { await dispose(); throw new Error('voice_capture_stale'); }
      capture.onCancel(dispose);
      try {
        return await adapter.start({ owner: `chat-voice:${nextVoiceRecognitionOwner()}`, revision: 1, provider, partial: capture.partial });
      } catch (error) {
        if (!isVoiceSettingsChangedError(error) || !baseCurrent()) throw error;
        let refreshed: Awaited<ReturnType<typeof refreshNativeVoiceSettings>>;
        recoveringProvider = true;
        try {
          refreshed = await refreshNativeVoiceSettings({ scope: remote && lane.scope ? { ...lane.scope, remoteTarget: remote } : lane.scope, current: baseCurrent, request: path => lane.request(path) });
        } finally {
          recoveringProvider = false;
        }
        const nextProvider = refreshed?.dictation ?? null;
        if (!nextProvider || nextProvider === provider || !baseCurrent()) {
          if (voiceProvider() !== nextProvider) voiceProvider.set(nextProvider);
          throw error;
        }
        provider = nextProvider;
        voiceProvider.set(nextProvider);
        if (!currentCapture() || !adapter.supports(nextProvider)) throw error;
        return adapter.start({ owner: `chat-voice:${nextVoiceRecognitionOwner()}`, revision: 1, provider: nextProvider, partial: capture.partial });
      }
    },
    complete: (intent, transcript) => {
      if (!deps.statusCurrent() || !operations.current() || deps.readOnlyPrompt() || !voiceEnabled() || chat.draftStatus() !== 'ready') return;
      const sameDraft = chat.draftRevision() === speechDraftRev && chat.attachments() === speechAttachments;
      if (isSession && intent === 'send' && !sameDraft) return;
      chat.setDraftText(draftWithTranscript(chat.draft(), transcript));
      if (intent === 'send' && sameDraft && !deps.sendDisabled()) deps.sendDraft(); else if (intent === 'edit' && !wideLayout()) deps.editCompactDraft();
    },
    failed: () => { if (deps.statusCurrent()) deps.showChatError('chat.dictation.failed'); },
    partial: text => { if (liveDictating()) live.partial(text); },
  });

  effect(() => {
    if (platform.os !== 'ios' && platform.os !== 'android') return;
    const settings = voiceSettings();
    const next = settings?.dictation ?? null;
    untracked(() => {
      if (voiceProvider() !== next) {
        if (!(recoveringProvider && next !== null)) holdToTalk.cancel();
        voiceProvider.set(next);
      }
      if (next && settings?.scope) void prewarmDirectAsr({ expectedHost: settings.scope, provider: next, call: native });
    });
  });
  effect(() => { const active = isDisplayedRouteOnTop(deps.route); batch(() => { chat.syncActive.set(!active && retainedChatRoute() === deps.route && current()); chat.active.set(active); }); });
  effect(() => { voiceProvider(); if (!deps.statusCurrent() || deps.readOnlyPrompt() || !voiceEnabled()) untracked(holdToTalk.cancel); });
  cleanup(holdToTalk.cancel);
  // Rotation or split view must not carry a capture into a different composer presentation.
  effect(() => { wideLayout(); untracked(holdToTalk.cancel); });
  effect(() => {
    if (!liveDictating() || typeof keymap?.bind !== 'function') return;
    cleanup(keymap.bind('escape', () => { untracked(holdToTalk.cancel); }, { when: 'always', overFocused: true }));
    cleanup(keymap.bind('enter', () => { untracked(() => holdToTalk.finishInline('edit')); }, { when: 'always', overFocused: true }));
  });

  const notifyAttachmentLimit = (key: 'chat.chatInput.toast.attachmentLimitReached' | 'chat.chatInput.toast.attachmentsTruncated') => {
    (deps.showChatInfo ?? deps.showChatError)(key, { max: MAX_DRAFT_ATTACHMENTS });
  };
  const attachmentPicker = createAttachmentPick({
    target, current: () => !deps.readOnlyPrompt() && current() && chat.active() && lifecycle() === 'active', call: native,
    // Keep the NSH signal receiver bound via closure; passing attaching.set directly fails in the native engine.
    busy: value => deps.attaching.set(value),
    truncated: () => { if (current() && chat.active()) notifyAttachmentLimit('chat.chatInput.toast.attachmentsTruncated'); },
    failed: (phase, failure, retirement) => {
      if (phase === 'cancel' && retirement) reportOwnedError(failure, retirement, 'chat.attachments.retirementPending');
      else if (current() && chat.active()) {
        const key = attachmentFailureKey(phase, String(failure ?? ''));
        if (key === 'chat.chatInput.toast.attachmentLimitReached') notifyAttachmentLimit(key);
        else deps.showChatError(key);
      }
    },
  });
  effect(() => { deps.readOnlyPrompt(); chat.active(); lifecycle(); operations.operation(); untracked(attachmentPicker.sync); });
  effect(() => { if (deps.readOnlyPrompt()) untracked(() => { holdToTalk.cancel(); deps.onReadOnlyPrompt?.(); }); });
  cleanup(attachmentPicker.dispose);
  operations.onRetire(() => { holdToTalk.cancel(); voiceProvider.set(null); void attachmentPicker.cancel(); });

  async function attach(kind: 'files' | 'images', lane: PageOperation = operations.capture()) {
    if (deps.readOnlyPrompt() || deps.attaching() || deps.inputMode() === 'shell' || !lane.current() || !chat.active()) return;
    const remaining = remainingAttachmentSlots(untracked(chat.attachments).length);
    if (remaining <= 0) {
      notifyAttachmentLimit('chat.chatInput.toast.attachmentLimitReached');
      return;
    }
    const selection = chat.captureAttachment(lane, deps.referenceSelection());
    if (!selection.expectedHost || !sameRuntimeScope(selection.expectedHost, lane.scope) || selection.target.kind !== target.kind || selection.target.id !== target.id) { selection.retire(); deps.showChatError('common.unavailable'); return; }
    const added = await attachmentPicker.pick(lane, kind, selection, { maxCount: remaining });
    if (added && !wideLayout() && lane.current() && deps.canEditDraft() && deps.inputMode() !== 'shell' && !deps.recording()) deps.focusEditor(selection.caret());
  }

  return {
    messageSpeech, speechFollow, autoReadScope, autoRead, autoReadHeader, voiceProvider, voiceEnabled, voiceCanStart, holdToTalk,
    // Keep hold-to-talk available on both phones and wide mobile layouts; tap dictation streams into the draft on wide layouts.
    voiceTouchVisible: () => holdToTalk.held() || (!deps.recording() && voiceCanStart(true)),
    voiceOverlayVisible: () => deps.recording() && !deps.tapRecording() && !liveDictating(),
    inlineVoice: { owner: holdToTalk, visible: deps.tapRecording },
    dictationRecording: () => deps.tapRecording() || liveDictating(),
    voiceReadonly: () => deps.tapRecording() || liveDictating() || (deps.recording() && holdToTalk.phase() !== 'processing'),
    composerPlaceholder: () => liveDictating() ? t('chat.dictation.listening') : t('chat.dictation.inputPlaceholder'),
    sessionComposerPlaceholder: () => deps.inputMode() === 'shell' ? t('chat.chatInput.placeholder.shell') : liveDictating() ? t('chat.dictation.listening') : t('chat.dictation.inputPlaceholder'),
    pressDictation: () => { if (liveDictating()) holdToTalk.finishInline('edit'); else if (holdToTalk.startInline()) deps.blurComposer(); },
    attachmentPicker, chooseAttachment: (kind: 'images' | 'files') => { void run(() => attach(kind)); }, attach, stopReply,
  };
}
export type ChatVoiceController = ReturnType<typeof createChatVoiceController>;
