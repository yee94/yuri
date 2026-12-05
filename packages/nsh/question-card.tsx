import { Clipboard, cleanup, computed, effect, platform, signal, Text, token, untracked, View } from 'nsh';
import { Button, Input, MenuButton } from 'nsh/base';
import { chatPressFeedback } from './chat-haptics';
import { Icon } from './Icon';
import { t } from './i18n';
import type { Row } from './model';
import { GlassButton, GlassSteps } from './native-glass-controls';
import { androidFlatSurface } from './glass-surface';
import { createQuestionDelegation, QuestionDelegateStatus } from './question-delegate';
import {
  EMPTY_QUESTION_DRAFT, SUMMARY_TAB, activeQuestionIndex, answerDisplay, buildAnswers, isQuestionRequestNotFound, isQuestionSubmissionClaimed,
  isRecommended, nextUnansweredIndex, optionTitle, questionAction, questionFromForm, questionScope, questionTabs, selectCustom, setCustomText,
  toggleOption, unansweredIndexes, type QuestionDraft,
} from './question-model';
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
function discardDraft(scope: string) {
  if (!(scope in drafts())) return;
  const next = { ...drafts() };
  delete next[scope];
  drafts.set(next);
}

const row = 'w-full min-h-11 px-3 py-2 flex-row items-center gap-2.5';
// The same two layers as the turn changes card: a quiet tray and a lighter list inside it.
const layer = (percent: number) => `color-mix(in srgb, ${token('foreground')} ${percent}%, ${token('background')})`;

function Separator(props: { inset: number }) {
  return <View class="absolute right-0 top-0 bg-border/60" style={{ left: props.inset, height: 0.5, pointerEvents: 'none' }} />;
}

function Mark(props: { selected: boolean; multiple: boolean }) {
  return (
    <View class={props.selected ? 'shrink-0 items-center justify-center bg-primary' : 'shrink-0 items-center justify-center border border-muted-foreground/40'} style={{ width: 20, height: 20, borderRadius: props.multiple ? 6 : 10 }}>
      <If when={props.selected}><Icon name="check" size={12} strokeWidth={3} color={String(token('primary-foreground'))} /></If>
    </View>
  );
}

function QuestionBody(props: { request: () => QuestionRequest; scope: QuestionScope }) {
  const request = props.request;
  const scope = () => questionScope(request());
  const draft = () => draftOf(scope());
  const questions = () => request().questions ?? [];
  const summary = () => draft().activeTab === SUMMARY_TAB;
  const index = () => activeQuestionIndex(draft(), questions().length);
  const active = () => summary() ? null : questions()[index()];
  const unanswered = () => unansweredIndexes(questions(), draft());
  const action = () => questionAction(questions().length, unanswered(), draft());
  const multiple = () => !!active()?.multiple;
  const custom = () => !!draft().customMode[index()];
  const caption = () => summary() ? t('chat.questionCard.summaryTab')
    : [active()?.header?.trim() || t('chat.questionCard.inputNeeded'), multiple() ? t('chat.questionCard.selectMultiple') : ''].filter(Boolean).join(' · ');
  const steps = () => questionTabs(questions(), t('chat.questionCard.summaryTab')).map(tab => tab.value === SUMMARY_TAB
    ? { id: tab.value, label: tab.label, text: '', icon: 'list-check-3' as const, symbol: 'list.bullet' }
    : { id: tab.value, label: tab.label, text: String(Number(tab.value) + 1), done: !unanswered().includes(Number(tab.value)) });
  const options = () => (active()?.options ?? []).map((option, position) => ({ ...option, id: `${position}:${option.label}` }));
  const summaryRows = () => questions().map((question, position) => ({ position, title: question.header || t('chat.questionCard.questionFallback', { index: position + 1 }), answer: answerDisplay(draft(), position) }));
  const failure = signal(''), notice = signal(''), submitting = signal(false);
  let alive = true, noticeTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => { alive = false; if (noticeTimer) clearTimeout(noticeTimer); });
  const delegation = props.scope.delegation ? createQuestionDelegation(request) : null;
  effect(() => { if (delegation?.request()?.state === 'settled') untracked(() => discardDraft(scope())); });
  const interact = () => delegation?.interaction();
  const disabled = () => props.scope.disabled() || !!delegation?.locked();
  const setTab = (tab: string) => { interact(); patchDraft(scope(), current => ({ ...current, activeTab: tab })); };
  let answerFocused = false;
  const reportAnswerFocus = (focused: boolean) => {
    if (answerFocused === focused) return;
    answerFocused = focused;
    props.scope.onAnswerFocusChange?.(focused);
  };
  cleanup(() => reportAnswerFocus(false));
  effect(() => { if (!custom() || summary()) untracked(() => reportAnswerFocus(false)); });

  function next() {
    const target = nextUnansweredIndex(questions().length, unanswered(), draft());
    if (target !== null) setTab(String(target));
  }
  async function copy(serialize: typeof serializeQuestionAsMarkdown, done: 'copiedMarkdown' | 'copiedJson') {
    failure.set('');
    try {
      await Clipboard.writeText(serialize(request()));
      if (!alive) return;
      notice.set(t(`chat.questionCard.${done}`));
      if (noticeTimer) clearTimeout(noticeTimer);
      noticeTimer = setTimeout(() => { if (alive) notice.set(''); }, 2000);
    } catch {
      if (alive) { notice.set(''); failure.set(t('chat.questionCard.copyFailed')); }
    }
  }
  async function submit() {
    if (action() !== 'submit' || disabled()) return;
    const submitted = scope(), id = request().id, answers = buildAnswers(questions(), draft());
    failure.set(''); notice.set(''); submitting.set(true);
    await props.scope.perform(async () => {
      try {
        await props.scope.chat.replyQuestion(id, answers);
        discardDraft(submitted); delegation?.settled();
      } catch (error) {
        // The request is already gone (answered elsewhere or cancelled): state dropped it, so just release the draft.
        if (isQuestionRequestNotFound(error)) { discardDraft(submitted); return; }
        if (isQuestionSubmissionClaimed(error)) { delegation?.submissionClaimed(); return; }
        throw new Error(t('chat.questionCard.submitFailed'));
      }
    }, message => failure.set(message));
    if (alive) submitting.set(false);
  }
  async function dismiss() {
    if (disabled()) return;
    const submitted = scope(), id = request().id;
    failure.set(''); notice.set('');
    await props.scope.perform(async () => {
      try {
        await props.scope.chat.dismissQuestion(id);
        discardDraft(submitted); delegation?.settled();
      } catch (error) {
        if (isQuestionRequestNotFound(error)) { discardDraft(submitted); return; }
        if (isQuestionSubmissionClaimed(error)) { delegation?.submissionClaimed(); return; }
        throw new Error(t('chat.questionCard.dismissFailed'));
      }
    }, message => failure.set(message));
  }

  return (
    <View testID={`question-card-${request().id}`} class="w-full pb-2">
      <View class="p-1.5" style={{ borderRadius: 22, ...(platform.os === 'android' ? androidFlatSurface(token('card')) : { backgroundColor: layer(5.5) }) }}>
        <View class="min-h-9 pl-2.5 flex-row items-center gap-2">
          <Icon name="question" size={14} color={String(token('muted-foreground'))} />
          <Text testID="question-caption" class="flex-1 min-w-0 text-xs font-semibold text-muted-foreground" style={{ numberOfLines: 1 }}>{caption()}</Text>
          <If when={steps().length > 1}>
            <GlassSteps testID="question-tab" label={t('chat.questionCard.inputNeeded')} steps={steps()} selected={summary() ? SUMMARY_TAB : String(index())} onChange={setTab} />
          </If>
          <MenuButton testID="question-copy" class="size-9 items-center justify-center rounded-full" accessibilityLabel={t('chat.generatedResult.actions.copy')}
            items={[{ id: 'markdown', label: t('chat.questionCard.copyMarkdown'), icon: 'doc.text' }, { id: 'json', label: t('chat.questionCard.copyJson'), icon: 'curlybraces' }]}
            onSelect={({ id }) => { interact(); void (id === 'json' ? copy(serializeQuestionAsJson, 'copiedJson') : copy(serializeQuestionAsMarkdown, 'copiedMarkdown')); }}>
            <Icon name="file-copy" size={14} color={String(token('muted-foreground'))} />
          </MenuButton>
        </View>
        <If when={!!active()}><Text class="px-2.5 pt-0.5 pb-2 text-sm font-semibold text-foreground">{active()!.question}</Text></If>
        <View class="overflow-hidden rounded-2xl" style={{ backgroundColor: platform.os === 'android' ? token('background') : layer(1) }}>
          <If when={summary()}>
            <Each of={summaryRows()} key={entry => String(entry.position)}>
              {(entry, position) => (
                <Button testID={`question-summary-${entry().position}`} class="w-full min-h-11 px-3 py-2 gap-0.5 items-start justify-center active:bg-accent" onPress={() => setTab(String(entry().position))}>
                  <If when={position() > 0}><Separator inset={12} /></If>
                  <Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>{entry().title}</Text>
                  <Text class={entry().answer ? 'text-sm font-medium text-foreground' : 'text-sm text-muted-foreground/60'}>{entry().answer || t('chat.questionCard.noAnswer')}</Text>
                </Button>
              )}
            </Each>
          </If>
          <If when={!!active()}>
            <Each of={options()} key={option => option.id}>
              {(option, position) => {
                const selected = () => (draft().selectedOptions[index()] ?? []).includes(option().label);
                return (
                  <Button testID={`question-option-${option().id}`} role={multiple() ? 'checkbox' : 'radio'} class={`${row} active:bg-accent disabled:opacity-60`} selected={selected()} disabled={disabled()}
                    onPress={() => { chatPressFeedback(); interact(); patchDraft(scope(), current => toggleOption(current, index(), option().label, multiple())); }}>
                    <If when={position() > 0}><Separator inset={42} /></If>
                    <Mark selected={selected()} multiple={multiple()} />
                    <View class="flex-1 min-w-0 gap-0.5">
                      <View class="flex-row items-center gap-1.5">
                        <Text class="shrink text-sm font-medium text-foreground">{optionTitle(option().label)}</Text>
                        <If when={isRecommended(option().label)}><Text class="shrink-0 px-1.5 rounded-full bg-secondary text-xs text-muted-foreground">{t('chat.questionCard.recommended')}</Text></If>
                      </View>
                      <If when={!!option().description}><Text class="text-xs text-muted-foreground">{option().description}</Text></If>
                    </View>
                  </Button>
                );
              }}
            </Each>
            <If when={custom()} else={
              <Button testID="question-option-other" class={`${row} active:bg-accent disabled:opacity-60`} disabled={disabled()} onPress={() => { chatPressFeedback(); interact(); patchDraft(scope(), current => selectCustom(current, index())); }}>
                <If when={options().length > 0}><Separator inset={42} /></If>
                <View class="w-5 items-center"><Icon name="edit" size={14} color={String(token('muted-foreground'))} /></View>
                <Text class="text-sm text-muted-foreground">{t('chat.questionCard.other')}</Text>
              </Button>
            }>
              <View class={row}>
                <If when={options().length > 0}><Separator inset={42} /></If>
                <View class="w-5 items-center"><Icon name="edit" size={14} color={String(token('foreground'))} /></View>
                <Input
                  testID="question-custom-input"
                  class="flex-1 min-w-0 text-sm text-foreground android:placeholder:text-foreground/70"
                  multiline
                  autoFocus
                  value={draft().customText[index()] ?? ''}
                  disabled={disabled()}
                  onFocus={() => { reportAnswerFocus(true); interact(); }}
                  onBlur={() => reportAnswerFocus(false)}
                  onCompositionChange={event => { if (event.composing) interact(); }}
                  onChange={event => { interact(); patchDraft(scope(), current => setCustomText(current, index(), event.value)); }}
                  placeholder={t('chat.questionCard.yourAnswer')}
                  accessibilityLabel={t('chat.questionCard.yourAnswer')}
                />
              </View>
            </If>
          </If>
        </View>
        <If when={!!failure()}>
          <Text testID="question-failure" class="px-2.5 pt-2 text-xs text-muted-foreground">{`${failure()} · ${t('chat.questionCard.tryAgain')}`}</Text>
        </If>
        <View class="flex-row items-center gap-2 pl-2.5 pr-0.5 pt-1">
          <If when={!!delegation && !notice()} else={<Text testID="question-notice" class="flex-1 min-w-0 text-xs text-muted-foreground" style={{ numberOfLines: 2 }}>{notice()}</Text>}>
            <View testID="question-delegate" class="flex-1 min-w-0"><QuestionDelegateStatus delegation={delegation!} /></View>
          </If>
          <GlassButton testID="question-dismiss" label={t('chat.questionCard.dismiss')} disabled={disabled()} onPress={() => { interact(); void dismiss(); }} />
          <GlassButton testID="question-submit" prominent={action() !== 'next'} busy={submitting()} disabled={disabled() || action() === 'blocked'}
            label={t(action() === 'next' ? 'chat.questionCard.next' : 'chat.questionCard.submit')} icon={action() === 'next' ? 'arrow-right-s' : 'check'} symbol={action() === 'next' ? 'chevron.forward' : 'checkmark'}
            onPress={() => { chatPressFeedback(); interact(); if (action() === 'next') next(); else void submit(); }} />
        </View>
      </View>
    </View>
  );
}

export function QuestionCard(props: { item: () => Row; scope: QuestionScope }) {
  const request = computed(() => questionFromForm(props.item()));
  let last: QuestionRequest | null = null;
  return <If when={!!request()}><QuestionBody request={() => { last = request() ?? last; return last!; }} scope={props.scope} /></If>;
}
