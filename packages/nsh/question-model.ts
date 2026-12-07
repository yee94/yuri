import type { QuestionInfo, QuestionRequest } from '../ui/src/types/question';
import { isQuestionFormMetadata, mapV2QuestionRequest } from '../ui/src/sync/question-form';
import { list, record, text, type Row } from './model';

export const SUMMARY_TAB = 'summary';
export type QuestionDraft = { activeTab: string; selectedOptions: Record<number, string[]>; customMode: Record<number, boolean>; customText: Record<number, string> };
export const EMPTY_QUESTION_DRAFT: QuestionDraft = { activeTab: '0', selectedOptions: {}, customMode: {}, customText: {} };
export const isQuestionForm = (form: Row) => isQuestionFormMetadata(form.metadata);
export const questionScope = (request: Pick<QuestionRequest, 'sessionID' | 'id'>) => `${request.sessionID}:${request.id}`;

const pickStrings = <K extends string>(row: Row, keys: readonly K[]) =>
  Object.fromEntries(keys.flatMap(k => typeof row[k] === 'string' ? [[k, row[k] as string]] : [])) as Partial<Record<K, string>>;

/** Mirrors Web `questionRequestFromFormProperties`: only official question-tool forms become question cards. */
export function questionFromForm(form: Row): QuestionRequest | null {
  if (!isQuestionForm(form)) return null;
  const id = text(form.id), sessionID = text(form.sessionID) || text(form.sessionId);
  if (!id || !sessionID) return null;
  const fields = list(form.fields).flatMap(field => {
    const key = text(field.key);
    if (!key) return [];
    const options = list(field.options).map(o => pickStrings(o, ['label', 'value', 'description']));
    return [{ key, ...pickStrings(field, ['type', 'title', 'description']), ...(options.length ? { options } : {}) }];
  });
  return mapV2QuestionRequest({ id, sessionID, title: typeof form.title === 'string' ? form.title : undefined, ...(fields.length ? { fields } : {}), metadata: record(form.metadata) });
}

export const activeQuestionIndex = (draft: QuestionDraft, count: number) =>
  draft.activeTab === SUMMARY_TAB ? -1 : Math.max(0, Math.min(count - 1, Number(draft.activeTab) || 0));

export function questionTabs(questions: readonly QuestionInfo[], summaryLabel: string) {
  const tabs = questions.map((q, i) => ({ value: String(i), label: q.header?.trim() || `Q${i + 1}` }));
  return questions.length > 1 ? [...tabs, { value: SUMMARY_TAB, label: summaryLabel }] : tabs;
}

export const customAnswer = (draft: QuestionDraft, index: number) => (draft.customText[index] ?? '').trim();
export const unansweredIndexes = (questions: readonly QuestionInfo[], draft: QuestionDraft) =>
  questions.flatMap((_, i) => (draft.customMode[i] ? !customAnswer(draft, i) : (draft.selectedOptions[i] ?? []).length === 0) ? [i] : []);
export const buildAnswers = (questions: readonly QuestionInfo[], draft: QuestionDraft): string[][] =>
  questions.map((_, i) => draft.customMode[i] ? (customAnswer(draft, i) ? [customAnswer(draft, i)] : []) : (draft.selectedOptions[i] ?? []));

/** Next unanswered question after the active one, wrapping; the Summary tab starts from the first. */
export function nextUnansweredIndex(count: number, unanswered: readonly number[], draft: QuestionDraft): number | null {
  if (!count || !unanswered.length) return null;
  const start = draft.activeTab === SUMMARY_TAB ? -1 : activeQuestionIndex(draft, count);
  for (let offset = 1; offset <= count; offset++) {
    const candidate = (start + offset + count) % count;
    if (unanswered.includes(candidate)) return candidate;
  }
  return unanswered[0];
}

/** What the main button does: send the answers, open another unanswered question, or wait for this one. */
export function questionAction(count: number, unanswered: readonly number[], draft: QuestionDraft): 'submit' | 'next' | 'blocked' {
  if (count > 0 && !unanswered.length) return 'submit';
  const target = nextUnansweredIndex(count, unanswered, draft);
  return target !== null && target !== activeQuestionIndex(draft, count) ? 'next' : 'blocked';
}

export function toggleOption(draft: QuestionDraft, index: number, label: string, multiple: boolean): QuestionDraft {
  const cur = draft.selectedOptions[index] ?? [];
  const next = multiple ? (cur.includes(label) ? cur.filter(v => v !== label) : [...cur, label]) : [label];
  return { ...draft, selectedOptions: { ...draft.selectedOptions, [index]: next }, customMode: { ...draft.customMode, [index]: false } };
}

export const selectCustom = (draft: QuestionDraft, index: number): QuestionDraft =>
  ({ ...draft, customMode: { ...draft.customMode, [index]: true }, selectedOptions: { ...draft.selectedOptions, [index]: [] } });
export const setCustomText = (draft: QuestionDraft, index: number, value: string): QuestionDraft =>
  ({ ...draft, customText: { ...draft.customText, [index]: value } });
export const answerDisplay = (draft: QuestionDraft, index: number): string =>
  draft.customMode[index] ? customAnswer(draft, index) : (draft.selectedOptions[index] ?? []).map(optionTitle).join(', ');
export const isRecommended = (label: string) => /\(recommended\)/i.test(label);
/** The card shows a localized badge for the marker; the submitted answer keeps the original label. */
export const optionTitle = (label: string) => label.replace(/\s*\(recommended\)/i, '').trim() || label;
/** Matches Web `isQuestionSubmissionClaimedError`: the Host's automatic answer already owns this submission. */
export const isQuestionSubmissionClaimed = (error: unknown): boolean => { const f = record(error); return f.status === 409 && f.code === 'question_submission_claimed'; };
/** Matches Web `isQuestionRequestNotFoundError`. */
export const isQuestionRequestNotFound = (error: unknown): boolean =>
  record(error).status === 404 || /Question(?:\.)?NotFoundError|Question request not found/i.test(error instanceof Error ? error.message : typeof error === 'string' ? error : '');
