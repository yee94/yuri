import {
  batch,
  cleanup,
  effect,
  host,
  keyboardFrame,
  lifecycle,
  platform,
  signal,
  untracked,
  type Accessor,
  type ListRef,
  type Signal,
} from 'nsh';
import { Haptics } from 'nsh/mobile';
import type { SpeechSettings } from '../ui/src/lib/voice/speechSettings';
import { displayedRoute, nav, retainedChatRoute, voiceSettingsBridge, type Route } from './app-navigation';
import { createAttachmentPick } from './attachment-pick';
import { createChatHoldToTalk } from './chat-hold-to-talk';
import { t } from './i18n';
import { record, type ChatTarget } from './model';
import { createNativeAutoRead } from './native-auto-read';
import type { NewSessionAdmissionState } from './new-session-admission';
import type { createPageOperations, PageOperation } from './page-operations';
import { native } from './runtime';
import { sameRuntimeScope } from './runtime-scope';
import { createSettingsVoiceRecognitionAdapter } from './settings-voice-recognition';
import { createNativeSpeech, createNativeSpeechFollow } from './speech';
import { retrySpeechSettingsRead } from './speech-core';
import { app, captureHostOperation, epoch, reportOwnedError, run, type createChat } from './state';
import type { NativeBodyRow } from './transcript-body-model';

type ChatSession = ReturnType<typeof createChat>;
type ChatOperations = ReturnType<typeof createPageOperations>;
type ChatErrorKey = Parameters<typeof t>[0];

export type ChatVoiceDeps = {
  route: Extract<Route, { kind: 'chat' }>;
  target: ChatTarget;
  chat: ChatSession;
  operations: ChatOperations;
  statusCurrent: () => boolean;
  readOnlyPrompt: Accessor<boolean>;
  recording: Signal<boolean>;
  tapRecording: Signal<boolean>;
  attaching: Signal<boolean>;
  inputMode: Accessor<'normal' | 'shell'>;
  admissionState: Accessor<NewSessionAdmissionState>;
  displayingSubmittedDraft: () => boolean;
  displayedDraft: () => string;
  composerComposing: () => boolean;
  sendDisabled: () => boolean;
  sendDraft: () => void;
  cancelSendDispatch: () => void;
  editCompactDraft: () => void;
  canEditDraft: () => boolean;
  expandChrome: () => void;
  focusEditor: () => void;
  referenceSelection: () => { start: number; end: number } | undefined;
  restoreReferenceSelection: (position: number, focus: boolean) => void;
  composerHeight: Accessor<number>;
  transcriptRef: Accessor<ListRef | null>;
  coldOpeningRows: Accessor<readonly NativeBodyRow[]>;
  indexOfRow: (key: string) => number | undefined;
  setFollowing: (value: boolean) => void;
  hasSessionResource: () => boolean;
  showChatError: (key: ChatErrorKey) => void;
  /** Called inside the read-only transition effect so Chat can close sibling overlays/chrome. */
  onReadOnlyPrompt?: () => void;
};

/**
 * Facade controller for Chat message speech playback, auto-read, voice dictation
 * (hold-to-talk + tap dictation), attachment picking, and route sync/active binding.
 */
export function createChatVoiceController(deps: ChatVoiceDeps) {
  const { target, chat, operations } = deps;
  const remote = target.remote;
  const isSession = target.kind === 'session';
  const current = operations.displayCurrent;

  const messageSpeech = createNativeSpeech({
    current: () => !remote && current() && chat.active(),
    operation: operations.operation,
    onError: deps.showChatError,
  });

  const autoReadScope = () => JSON.stringify([app.connection()?.id, epoch(), target.kind, target.directory, target.id, chat.historyGeneration()]);
  const autoRead = createNativeAutoRead({
    speech: messageSpeech,
    snapshot: () => ({
      scope: autoReadScope(),
      sessionID: target.id,
      active: !remote && isSession && current() && chat.active(),
      resolved: chat.messagesResolved() && !chat.historyRepairPending(),
      recognizing: deps.recording(),
      messages: chat.visibleMessages(),
    }),
    onError: deps.showChatError,
    onWarning: deps.showChatError,
  });
  const autoReadHeader = () => !remote && isSession
    ? { preferred: autoRead.state().preferred, available: autoRead.state().available, onToggle: () => { void autoRead.toggle(); } }
    : undefined;

  const speechFollow = createNativeSpeechFollow({
    speech: messageSpeech,
    viewport: deps.transcriptRef,
    current: () => deps.statusCurrent() && !deps.hasSessionResource(),
    owns: () => !deps.hasSessionResource(),
    bottomInset: deps.composerHeight,
    reveal: id => {
      const row = deps.coldOpeningRows().find(entry => entry.messages.some(message => message.id === id));
      const index = row ? deps.indexOfRow(row.key) : undefined;
      if (index !== undefined) {
        deps.setFollowing(false);
        deps.transcriptRef()?.scrollToIndex({ index, animated: false, viewPosition: .5 });
      }
    },
  });

  const stopReply = () => {
    if (isSession) deps.cancelSendDispatch();
    void run(chat.stop);
  };

  const voiceProvider = signal<SpeechSettings['sttProvider'] | null>(null);
  const voiceEnabled = () => voiceProvider() !== null && deps.inputMode() === 'normal';
  const voiceCanStart = (hold: boolean) => voiceEnabled() && !deps.readOnlyPrompt() && deps.statusCurrent() && operations.current()
    && chat.canSend() && !chat.sending() && !deps.attaching() && !deps.displayingSubmittedDraft() && chat.draftStatus() === 'ready'
    && deps.admissionState() === 'complete' && !chat.historyBusy() && !chat.historyRepairPending() && !chat.queueEdit() && !chat.pendingSend()
    && (!hold || (chat.draft() === '' && !deps.composerComposing() && keyboardFrame().height === 0));

  let speechDraftRevision = 0;
  let speechAttachments: ReturnType<typeof chat.attachments>;
  const draftWithTranscript = (draft: string, transcript: string) =>
    transcript ? `${draft}${draft && !/\s$/.test(draft) ? ' ' : ''}${transcript}` : draft;

  const holdToTalk = createChatHoldToTalk({
    canStart: voiceCanStart,
    active: (active, held) => {
      if (active) { speechDraftRevision = chat.draftRevision(); speechAttachments = chat.attachments(); }
      batch(() => { deps.recording.set(active); deps.tapRecording.set(active && !held); });
      if (!active) autoRead.endRecognition();
    },
    async start(capture) {
      const lane = operations.capture(), provider = voiceProvider();
      const currentCapture = () => capture.current() && lane.current() && deps.statusCurrent() && !deps.readOnlyPrompt() && voiceProvider() === provider;
      await autoRead.beginRecognition();
      if (!provider || !currentCapture()) throw new Error('voice_capture_stale');
      const adapter = await createSettingsVoiceRecognitionAdapter({
        expectedHost: lane.scope,
        call: native,
        on: (name, callback) => host.on(name, callback),
        current: currentCapture,
        invalidated: capture.invalidated,
        level: capture.level,
      });
      let disposal: Promise<void> | undefined;
      const dispose = () => disposal ??= adapter.dispose().catch(async () => adapter.dispose());
      if (!currentCapture()) { await dispose(); throw new Error('voice_capture_stale'); }
      capture.onCancel(dispose);
      const voiceOwnerID = voiceSettingsBridge.nextOwnerID();
      const owner = `chat-voice:${voiceOwnerID}`;
      return adapter.start({ owner, revision: 1, provider, partial: capture.partial });
    },
    haptic: style => Haptics.impact(style),
    focus: () => deps.editCompactDraft(),
    complete: (intent, transcript) => {
      if (!deps.statusCurrent() || !operations.current() || deps.readOnlyPrompt() || !voiceEnabled() || chat.draftStatus() !== 'ready') return;
      const sameDraft = chat.draftRevision() === speechDraftRevision && chat.attachments() === speechAttachments;
      if (isSession && intent === 'send' && !sameDraft) return;
      chat.setDraftText(draftWithTranscript(chat.draft(), transcript));
      if (intent === 'send' && sameDraft && !deps.sendDisabled()) deps.sendDraft();
      else if (intent === 'edit') deps.editCompactDraft();
    },
    failed: () => { if (deps.statusCurrent()) deps.showChatError('chat.dictation.failed'); },
  });

  effect(() => {
    const lane = operations.operation(), revision = voiceSettingsBridge.revision();
    if (!lane?.scope || (platform.os !== 'ios' && platform.os !== 'android')) return;
    const scope = lane.scope;
    let currentRead = true;
    const publish = () => {
      const snapshot = voiceSettingsBridge.getDictationSnapshot();
      if (!currentRead || !lane.current() || !snapshot || !sameRuntimeScope(snapshot.scope, scope)) return;
      const next = snapshot.provider;
      if (voiceProvider() !== next) { holdToTalk.cancel(); voiceProvider.set(next); }
    };
    untracked(() => {
      publish();
      const operation = captureHostOperation();
      void voiceSettingsBridge.read.load(async isCurrent => {
        const valid = () => isCurrent() && operation.current() && sameRuntimeScope(operation.scope, scope) && voiceSettingsBridge.revision() === revision;
        if (!valid()) return false;
        const settings = record(await retrySpeechSettingsRead(() => operation.request('/api/voice/settings'), valid));
        if (!valid() || typeof settings.dictationEnabled !== 'boolean') return false;
        const provider = settings.sttProvider;
        if (provider !== 'local' && provider !== 'volcengine' && provider !== 'openai-compatible') return false;
        voiceSettingsBridge.setDictationSnapshot({ scope, provider: settings.dictationEnabled ? provider : null });
        return true;
      }, false).then(publish, () => {});
    });
    return () => { currentRead = false; };
  });

  const voiceTouchVisible = () => holdToTalk.held() || (!deps.recording() && voiceCanStart(true));
  const voiceOverlayVisible = () => deps.recording() && !deps.tapRecording();
  const composerText = () => deps.tapRecording() ? draftWithTranscript(deps.displayedDraft(), holdToTalk.caption().trim()) : deps.displayedDraft();
  const voiceReadonly = () => deps.tapRecording() || (deps.recording() && holdToTalk.phase() !== 'processing');
  const composerPlaceholder = () => t('chat.dictation.inputPlaceholder');
  const sessionComposerPlaceholder = () => deps.inputMode() === 'shell' ? t('chat.chatInput.placeholder.shell') : composerPlaceholder();
  function pressDictation() { holdToTalk.toggle(); }

  effect(() => {
    const top = displayedRoute(nav.routes().at(-1));
    batch(() => {
      const retained = retainedChatRoute();
      chat.syncActive.set(top !== deps.route && retained === deps.route && current());
      chat.active.set(top === deps.route);
    });
  });
  effect(() => {
    voiceProvider();
    if (!deps.statusCurrent() || deps.readOnlyPrompt() || !voiceEnabled()) untracked(holdToTalk.cancel);
  });
  cleanup(holdToTalk.cancel);

  const attachmentPicker = createAttachmentPick({
    target,
    current: () => !deps.readOnlyPrompt() && current() && chat.active() && lifecycle() === 'active',
    call: native,
    // Keep the NSH signal receiver bound via closure; passing attaching.set directly fails in the native engine.
    busy: value => deps.attaching.set(value),
    failed: (phase, failure, retirement) => {
      const code = String(failure ?? '');
      const message = t(code.includes('attachment_original_authorization_unavailable') ? 'chat.attachments.originalAuthorizationUnavailable'
        : code.includes('attachment_upload_pending_capacity') ? 'chat.attachments.pendingCapacity'
        : code.includes('attachment_receipt_storage_failed') ? 'chat.attachments.receiptStorageFailed'
        : /attachment_(capture|upload)_not_dispatched/.test(code) ? 'chat.attachments.notDispatched'
        : phase === 'cancel' ? 'chat.attachments.retirementPending'
        : /attachment_upload_unknown|networkConnectionLost|lost ACK/.test(code) ? 'chat.attachments.receiptPending' : 'common.unavailable');
      if (current() && chat.active()) chat.error.set(message);
      if (phase === 'cancel' && retirement) reportOwnedError(failure, retirement, 'chat.attachments.retirementPending');
    },
  });
  effect(() => { deps.readOnlyPrompt(); chat.active(); lifecycle(); operations.operation(); untracked(attachmentPicker.sync); });
  effect(() => {
    if (!deps.readOnlyPrompt()) return;
    untracked(() => {
      holdToTalk.cancel();
      deps.onReadOnlyPrompt?.();
    });
  });
  cleanup(attachmentPicker.dispose);
  operations.onRetire(() => { holdToTalk.cancel(); voiceProvider.set(null); void attachmentPicker.cancel(); });

  function chooseAttachment(kind: 'images' | 'files') {
    if (remote) return;
    void run(() => attach(kind));
  }

  async function attach(kind: 'files' | 'images', lane: PageOperation = operations.capture()) {
    if (deps.readOnlyPrompt() || deps.attaching() || deps.inputMode() === 'shell' || !lane.current() || !chat.active()) return;
    const selection = chat.captureAttachment(lane, deps.referenceSelection());
    if (!selection.expectedHost || !sameRuntimeScope(selection.expectedHost, lane.scope) || selection.target.kind !== target.kind || selection.target.id !== target.id) {
      selection.retire();
      chat.error.set(t('common.unavailable'));
      return;
    }
    const added = await attachmentPicker.pick(lane, kind, selection);
    if (!added || !lane.current() || !deps.canEditDraft() || deps.inputMode() === 'shell' || deps.recording()) return;
    deps.expandChrome();
    const caret = selection.caret();
    if (caret !== undefined) deps.restoreReferenceSelection(caret, true);
    else deps.focusEditor();
  }

  return {
    messageSpeech,
    speechFollow,
    autoReadScope,
    autoRead,
    autoReadHeader,
    voiceProvider,
    voiceEnabled,
    voiceCanStart,
    holdToTalk,
    voiceTouchVisible,
    voiceOverlayVisible,
    composerText,
    voiceReadonly,
    composerPlaceholder,
    sessionComposerPlaceholder,
    pressDictation,
    attachmentPicker,
    chooseAttachment,
    attach,
    stopReply,
  };
}

export type ChatVoiceController = ReturnType<typeof createChatVoiceController>;
