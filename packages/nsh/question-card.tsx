import { Clipboard, cleanup, computed, effect, platform, signal, Text, untracked, View } from 'nsh';
import { token } from './appearance-colors';
import { Button, MenuButton } from 'nsh/base';
import {
  BlockingCardFailure,
  BlockingCardFooter,
  BlockingCardFrame,
  BlockingCardHeader,
  BlockingCardInlineInputRow,
  BlockingCardPrompt,
  BlockingCardSeparator,
  BlockingCardSurface,
  blockingCardRowClass,
  blockingCardRowHighlight,
} from './blocking-card';
import { chatPressFeedback } from './chat-haptics';
import { Icon } from './Icon';
import { t } from './i18n';
import { createActive, createStore, createTimeout } from './kit';
import type { Row } from './model';
import { GlassButton, GlassSteps } from './native-glass-controls';
import { createQuestionDelegation, QuestionDelegateStatus } from './question-delegate';
import { EMPTY_QUESTION_DRAFT, SUMMARY_TAB, activeQuestionIndex, answerDisplay, buildAnswers, isQuestionRequestNotFound, isQuestionSubmissionClaimed, isRecommended, nextUnansweredIndex, optionTitle, questionAction, questionFromForm, questionScope, questionTabs, selectCustom, setCustomText, toggleOption, unansweredIndexes, type QuestionDraft } from './question-model';
import type { createChat } from './state';
import type { QuestionRequest } from '../ui/src/types/question';
import { serializeQuestionAsJson, serializeQuestionAsMarkdown } from '../ui/src/components/chat/questionSerializers';

export type QuestionScope = {
  chat: Pick<ReturnType<typeof createChat>, 'replyQuestion' | 'dismissQuestion'>;
  disabled: () => boolean;
  perform: (work: () => Promise<void>, failure: (message: string) => void) => Promise<void>;
  /** Host automatic answering; Web enables it for local chats only. */
  delegation?: boolean;
  /** The custom answer owns the keyboard; the page composer must stay unfocused and docked. */
  onAnswerFocusChange?: (focused: boolean) => void;
};

// Drafts outlive the card, like Web's questionDraftStore: remounting the transcript must not lose answers.
const drafts = signal<Record<string, QuestionDraft>>({});
const draftOf = (scope: string) => drafts()[scope] ?? EMPTY_QUESTION_DRAFT;
const patchDraft = (scope: string, update: (draft: QuestionDraft) => QuestionDraft) => drafts.set({ ...drafts(), [scope]: update(draftOf(scope)) });
const discardDraft = (scope: string) => { if (scope in drafts()) { const next = { ...drafts() }; delete next[scope]; drafts.set(next); } };

const Mark = (p: { selected: boolean; multiple: boolean }) => (
  <View class="shrink-0 items-center justify-center" style={{ width: 20, height: 20, borderRadius: p.multiple ? 6 : 10,
    backgroundColor: p.selected ? token('primary') : 'transparent', borderWidth: p.selected ? 0 : 1,
    borderColor: `color-mix(in srgb, ${token('muted-foreground')} 40%, transparent)` }}>
    <If when={p.selected}><Icon name="check" size={12} strokeWidth={3} color={String(token('primary-foreground'))} /></If>
  </View>
);

function QuestionBody(props: { request: () => QuestionRequest; scope: QuestionScope }) {
  const desktop = platform?.desktop === true;
  const row = blockingCardRowClass(desktop);
  const req = props.request, scope = () => questionScope(req()), draft = () => draftOf(scope());
  const questions = () => req().questions ?? [], summary = () => draft().activeTab === SUMMARY_TAB;
  const index = () => activeQuestionIndex(draft(), questions().length), active = () => summary() ? null : questions()[index()];
  const unanswered = () => unansweredIndexes(questions(), draft()), action = () => questionAction(questions().length, unanswered(), draft());
  const multiple = () => !!active()?.multiple, custom = () => !!draft().customMode[index()];
  const caption = () => summary() ? t('chat.questionCard.summaryTab') : [active()?.header?.trim() || t('chat.questionCard.inputNeeded'), multiple() ? t('chat.questionCard.selectMultiple') : ''].filter(Boolean).join(' · ');
  const steps = () => questionTabs(questions(), t('chat.questionCard.summaryTab')).map(tab => tab.value === SUMMARY_TAB ? { id: tab.value, label: tab.label, text: '', icon: 'list-check-3' as const, symbol: 'list.bullet' } : { id: tab.value, label: tab.label, text: String(Number(tab.value) + 1), done: !unanswered().includes(Number(tab.value)) });
  const options = () => (active()?.options ?? []).map((o, i) => ({ ...o, id: `${i}:${o.label}` }));
  const summaryRows = () => questions().map((q, i) => ({ position: i, title: q.header || t('chat.questionCard.questionFallback', { index: i + 1 }), answer: answerDisplay(draft(), i) }));
  const [ui, setUi] = createStore({ failure: '', notice: '', submitting: false });
  const alive = createActive(undefined, false), noticeTimer = createTimeout(), delegation = props.scope.delegation ? createQuestionDelegation(req) : null;
  effect(() => { if (delegation?.request()?.state === 'settled') untracked(() => discardDraft(scope())); });
  const interact = () => delegation?.interaction(), disabled = () => props.scope.disabled() || !!delegation?.locked();
  const setTab = (tab: string) => { interact(); patchDraft(scope(), cur => ({ ...cur, activeTab: tab })); };
  let answerFocused = false;
  const reportAnswerFocus = (focused: boolean) => { if (answerFocused !== focused) { answerFocused = focused; props.scope.onAnswerFocusChange?.(focused); } };
  cleanup(() => reportAnswerFocus(false));
  effect(() => { if (!custom() || summary()) untracked(() => reportAnswerFocus(false)); });

  async function copy(serialize: typeof serializeQuestionAsMarkdown, done: 'copiedMarkdown' | 'copiedJson') {
    setUi('failure', '');
    try {
      await Clipboard.writeText(serialize(req()));
      if (!alive()) return;
      setUi('notice', t(`chat.questionCard.${done}`));
      noticeTimer.schedule(() => { if (alive()) setUi('notice', ''); }, 2000);
    } catch { if (alive()) setUi({ notice: '', failure: t('chat.questionCard.copyFailed') }); }
  }
  async function runQuestion(work: () => Promise<void>, failKey: 'submitFailed' | 'dismissFailed', trackSubmitting = false) {
    const submitted = scope();
    setUi({ failure: '', notice: '', ...(trackSubmitting ? { submitting: true } : {}) });
    await props.scope.perform(async () => {
      try { await work(); discardDraft(submitted); delegation?.settled(); } catch (error) {
        // The request is already gone (answered elsewhere or cancelled): state dropped it, so just release the draft.
        if (isQuestionRequestNotFound(error)) { discardDraft(submitted); return; }
        if (isQuestionSubmissionClaimed(error)) { delegation?.submissionClaimed(); return; }
        throw new Error(t(`chat.questionCard.${failKey}`));
      }
    }, message => setUi('failure', message));
    if (trackSubmitting && alive()) setUi('submitting', false);
  }
  const onPrimary = () => {
    chatPressFeedback(); interact();
    if (action() === 'next') { const target = nextUnansweredIndex(questions().length, unanswered(), draft()); if (target !== null) setTab(String(target)); return; }
    if (action() === 'submit' && !disabled()) void runQuestion(() => props.scope.chat.replyQuestion(req().id, buildAnswers(questions(), draft())), 'submitFailed', true);
  };
  const copyButtonClass = 'h-7 w-7 items-center justify-center rounded-md';

  return <BlockingCardFrame testID={`question-card-${req().id}`}>
      <BlockingCardHeader
        icon="question"
        caption={caption()}
        captionTestID="question-caption"
        trailing={<>
          <If when={steps().length > 1}><GlassSteps testID="question-tab" label={t('chat.questionCard.inputNeeded')} steps={steps()} selected={summary() ? SUMMARY_TAB : String(index())} onChange={setTab} /></If>
          <If when={desktop} else={
            <MenuButton testID="question-copy" class="size-9 items-center justify-center rounded-full" accessibilityLabel={t('chat.generatedResult.actions.copy')} items={[{ id: 'markdown', label: t('chat.questionCard.copyMarkdown'), icon: 'doc.text' }, { id: 'json', label: t('chat.questionCard.copyJson'), icon: 'curlybraces' }]} onSelect={({ id }) => { interact(); void (id === 'json' ? copy(serializeQuestionAsJson, 'copiedJson') : copy(serializeQuestionAsMarkdown, 'copiedMarkdown')); }}><Icon name="file-copy" size={14} color={String(token('muted-foreground'))} /></MenuButton>
          }>
            <Button testID="question-copy-markdown" class={copyButtonClass} hoverStyle={blockingCardRowHighlight()} activeStyle={blockingCardRowHighlight()} hitSlop={2} accessibilityLabel={t('chat.questionCard.copyMarkdown')} onPress={() => { interact(); void copy(serializeQuestionAsMarkdown, 'copiedMarkdown'); }}><Icon name="file-text" size={14} color={String(token('muted-foreground'))} /></Button>
            <Button testID="question-copy-json" class={copyButtonClass} hoverStyle={blockingCardRowHighlight()} activeStyle={blockingCardRowHighlight()} hitSlop={2} accessibilityLabel={t('chat.questionCard.copyJson')} onPress={() => { interact(); void copy(serializeQuestionAsJson, 'copiedJson'); }}><Icon name="code-box" size={14} color={String(token('muted-foreground'))} /></Button>
          </If>
        </>}
      />
      <If when={!!active()}><BlockingCardPrompt text={active()!.question} /></If>
      <BlockingCardSurface>
        <If when={summary()}>
          <Each of={summaryRows()} key={e => String(e.position)}>{(e, pos) => <Button testID={`question-summary-${e().position}`} hoverStyle={{ backgroundColor: token('accent') }} class={desktop ? 'w-full min-h-8 px-2.5 py-1.5 gap-0.5 items-start justify-center' : 'w-full min-h-11 px-3 py-2 gap-0.5 items-start justify-center'} activeStyle={{ backgroundColor: token('accent') }} onPress={() => setTab(String(e().position))}><If when={pos() > 0}><BlockingCardSeparator inset={12} /></If><Text class="text-xs" style={{ color: token('muted-foreground'), numberOfLines: 1 }}>{e().title}</Text><Text class={desktop ? 'text-xs' : 'text-sm'} style={e().answer ? { fontWeight: '500', color: token('foreground') } : { color: `color-mix(in srgb, ${token('muted-foreground')} 60%, transparent)` }}>{e().answer || t('chat.questionCard.noAnswer')}</Text></Button>}</Each>
        </If>
        <If when={!!active()}>
          <Each of={options()} key={o => o.id}>{(o, pos) => {
            const selected = () => (draft().selectedOptions[index()] ?? []).includes(o().label);
            return <Button testID={`question-option-${o().id}`} role={multiple() ? 'checkbox' : 'radio'} class={`${row} disabled:opacity-60`} hoverStyle={desktop ? blockingCardRowHighlight() : undefined} activeStyle={blockingCardRowHighlight()} selected={selected()} disabled={disabled()} onPress={() => { chatPressFeedback(); interact(); patchDraft(scope(), cur => toggleOption(cur, index(), o().label, multiple())); }}>
              <If when={pos() > 0}><BlockingCardSeparator inset={42} /></If>
              <Mark selected={selected()} multiple={multiple()} />
              <View class="flex-1 min-w-0 gap-0.5">
                <View class="flex-row items-center gap-1.5"><Text class={desktop ? 'shrink text-xs font-medium' : 'shrink text-sm font-medium'} style={{ color: token('foreground') }}>{optionTitle(o().label)}</Text><If when={isRecommended(o().label)}><Text class="shrink-0 px-1.5 rounded-full text-xs" style={{ color: token('muted-foreground'), backgroundColor: token('secondary') }}>{t('chat.questionCard.recommended')}</Text></If></View>
                <If when={!!o().description}><Text class="text-xs" style={{ color: token('muted-foreground') }}>{o().description}</Text></If>
              </View>
            </Button>;
          }}</Each>
          <BlockingCardInlineInputRow
            expanded={custom()}
            separated={options().length > 0}
            separatorInset={42}
            toggleTestID="question-option-other"
            inputTestID="question-custom-input"
            toggleLabel={t('chat.questionCard.other')}
            placeholder={t('chat.questionCard.yourAnswer')}
            value={draft().customText[index()] ?? ''}
            disabled={disabled()}
            onOpen={() => { chatPressFeedback(); interact(); patchDraft(scope(), cur => selectCustom(cur, index())); }}
            onFocus={() => { reportAnswerFocus(true); interact(); }}
            onBlur={() => reportAnswerFocus(false)}
            onCompositionChange={composing => { if (composing) interact(); }}
            onChange={value => { interact(); patchDraft(scope(), cur => setCustomText(cur, index(), value)); }}
          />
        </If>
      </BlockingCardSurface>
      <BlockingCardFailure testID="question-failure" message={ui.failure() ? `${ui.failure()} · ${t('chat.questionCard.tryAgain')}` : ''} />
      <BlockingCardFooter
        leading={<If when={!!delegation && !ui.notice()} else={<Text testID="question-notice" class="flex-1 min-w-0 text-xs" style={{ color: token('muted-foreground'), numberOfLines: 2 }}>{ui.notice()}</Text>}><View testID="question-delegate" class="flex-1 min-w-0"><QuestionDelegateStatus delegation={delegation!} /></View></If>}
      >
        <GlassButton testID="question-dismiss" label={t('chat.questionCard.dismiss')} disabled={disabled()} onPress={() => { interact(); if (!disabled()) void runQuestion(() => props.scope.chat.dismissQuestion(req().id), 'dismissFailed'); }} />
        <GlassButton testID="question-submit" prominent={action() !== 'next'} busy={ui.submitting()} disabled={disabled() || action() === 'blocked'} label={t(action() === 'next' ? 'chat.questionCard.next' : 'chat.questionCard.submit')} icon={action() === 'next' ? 'arrow-right-s' : 'check'} symbol={action() === 'next' ? 'chevron.forward' : 'checkmark'} onPress={onPrimary} />
      </BlockingCardFooter>
  </BlockingCardFrame>;
}

export function QuestionCard(props: { item: () => Row; scope: QuestionScope }) {
  const request = computed(() => questionFromForm(props.item()));
  let last: QuestionRequest | null = null;
  return <If when={!!request()}><QuestionBody request={() => { last = request() ?? last; return last!; }} scope={props.scope} /></If>;
}
