import { cleanup, effect, openUrl, platform, signal, Text, untracked, View, type JSX } from 'nsh';
import { Button, Input } from 'nsh/base';
import type { ToastMessage } from './error-notice';
import { t } from './i18n';
import { createActive, createStore } from './kit';
import { list, record, text, type FormAnswer, type Row } from './model';
import { QuestionCard } from './question-card';
import { observeQuestionAutoReplies } from './question-delegate';
import { isQuestionForm } from './question-model';
import { epoch, type createChat } from './state';

type Value = FormAnswer[string];
type Draft = Record<string, Value>;
type RequestRow = () => Row;
type Scope = { chat: ReturnType<typeof createChat>; disabled: () => boolean; perform: (work: () => Promise<void>, failure: (message: string) => void) => Promise<void>; delegation: boolean; onAnswerFocusChange?: (focused: boolean) => void };

const isDesktop = () => platform?.desktop === true;
const actionClass = (selected = false, option = false) => isDesktop()
  ? `${option ? 'min-h-8 px-3 py-1.5 items-start' : 'h-8 px-3 items-center'} rounded-md ${selected ? 'bg-accent' : 'bg-secondary'} hover:bg-accent disabled:opacity-40 justify-center`
  : `min-h-11 px-4 py-3 rounded-xl ${selected ? 'bg-accent' : 'bg-secondary'} active:bg-accent disabled:opacity-40 items-center justify-center`;
const inputClass = () => isDesktop()
  ? 'min-h-8 px-2.5 py-1.5 rounded-md bg-secondary text-xs text-foreground disabled:opacity-40'
  : 'min-h-12 px-3 py-3 rounded-xl bg-secondary text-foreground android:placeholder:text-foreground/70 disabled:opacity-40';
const buttonTextClass = () => isDesktop() ? 'text-xs text-foreground' : 'text-foreground';
const fieldTypes = new Set(['string', 'number', 'integer', 'boolean', 'multiselect', 'external']);
const strings = (v: unknown): string[] => Array.isArray(v) ? v.filter((i): i is string => typeof i === 'string') : [];
const scalar = (v: unknown): v is string | number | boolean => typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));
const optionsOf = (f: Row) => list(f.options).filter(o => typeof o.value === 'string' && typeof o.label === 'string');
const isNumeric = (f: Row) => f.type === 'number' || f.type === 'integer';
const draftValue = (f: Row, draft: Draft): Value | undefined => Object.hasOwn(draft, text(f.key)) ? draft[text(f.key)] : initialValue(f);

function initialValue(f: Row): Value | undefined {
  if (f.type === 'external') return undefined;
  if (f.type === 'boolean') return typeof f.default === 'boolean' ? f.default : false;
  if (f.type === 'multiselect') return strings(f.default).filter(v => optionsOf(f).some(o => o.value === v));
  if (isNumeric(f)) return typeof f.default === 'number' && Number.isFinite(f.default) ? String(f.default) : '';
  return typeof f.default === 'string' ? f.default : text(optionsOf(f)[0]?.value);
}

// Numeric text stays in the draft (including incomplete input); wire values are typed.
function wireValue(f: Row, draft: Draft): Value | undefined {
  const value = draftValue(f, draft);
  if (!isNumeric(f)) return value;
  if (typeof value !== 'string' || !value.trim() || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) return undefined;
  const num = Number(value);
  return Number.isFinite(num) && (f.type !== 'integer' || Number.isInteger(num)) ? num : undefined;
}

function visibleFields(fields: Row[], draft: Draft): Row[] {
  const byKey = new Map(fields.map(f => [text(f.key), f])), memo = new Map<string, boolean>();
  const visible = (f: Row, visiting: Set<string>): boolean => {
    const key = text(f.key);
    if (memo.has(key)) return memo.get(key) === true;
    if (visiting.has(key)) return false;
    const next = new Set(visiting).add(key);
    // A when array is a conjunction of exact, typed eq/neq comparisons.
    // Hidden dependencies cannot keep descendants visible using retained drafts.
    const ok = f.when === undefined || (Array.isArray(f.when) && list(f.when).every(cond => {
      const dep = byKey.get(text(cond.key));
      if (!dep || !visible(dep, next) || !scalar(cond.value)) return false;
      const val = wireValue(dep, draft);
      return cond.op === 'eq' ? val === cond.value : cond.op === 'neq' && val !== cond.value;
    }));
    memo.set(key, ok);
    return ok;
  };
  return fields.filter(f => visible(f, new Set()));
}

function schemaValid(fields: Row[]): boolean {
  const byKey = new Map(fields.map(f => [text(f.key), f]));
  if (!fields.length || byKey.size !== fields.length) return false;
  if (!fields.every(f => text(f.key) && fieldTypes.has(text(f.type)) && (f.type !== 'external' || text(f.url)) && (f.type !== 'multiselect' || optionsOf(f).length > 0) && (f.when === undefined || (Array.isArray(f.when) && f.when.every(v => {
    const rule = record(v), target = byKey.get(text(rule.key));
    return !!target && target.type !== 'external' && (rule.op === 'eq' || rule.op === 'neq') && scalar(rule.value);
  }))))) return false;
  const checked = new Set<string>();
  const acyclic = (key: string, visiting: Set<string>): boolean => {
    if (checked.has(key)) return true;
    if (visiting.has(key)) return false;
    const next = new Set(visiting).add(key);
    if (!list(byKey.get(key)?.when).every(r => acyclic(text(r.key), next))) return false;
    checked.add(key); return true;
  };
  return fields.every(f => acyclic(text(f.key), new Set()));
}

function validate(f: Row, draft: Draft): string {
  if (f.type === 'external') return '';
  const value = wireValue(f, draft), required = f.required === true, invalid = () => t('chat.questionCard.inputNeeded');
  if (isNumeric(f)) { const raw = draftValue(f, draft); return (typeof raw === 'string' && !raw.trim() && !required) || typeof value === 'number' ? '' : invalid(); }
  if (f.type === 'boolean') return typeof value === 'boolean' ? '' : invalid();
  if (f.type === 'multiselect') return Array.isArray(value) && (!required || value.length > 0) && value.every(v => optionsOf(f).some(o => o.value === v)) ? '' : invalid();
  if (typeof value !== 'string' || (required && !value.trim())) return invalid();
  const choices = optionsOf(f);
  return value && choices.length && f.custom !== true && !choices.some(o => o.value === value) ? invalid() : '';
}

function RequestShell(props: { title: string; gap?: string; failure: () => string; actions: { label: string; disabled?: () => boolean; onPress: () => void }[]; children?: JSX.Element }) {
  const desktop = isDesktop();
  return <View class={desktop ? 'bg-card rounded-xl p-3 gap-2.5 border border-border/50' : `bg-card rounded-2xl p-4 ${props.gap ?? 'gap-3'}`}>
    <Text class={desktop ? 'text-sm font-semibold text-foreground' : 'text-base font-semibold text-foreground'}>{props.title}</Text>
    {props.children}
    <If when={!!props.failure()}><Text class={desktop ? 'text-xs text-destructive' : 'text-sm text-destructive'}>{props.failure()}</Text></If>
    <View class="flex-row flex-wrap gap-2">
      {props.actions.map(e => <Button class={actionClass()} disabled={e.disabled?.() ?? false} onPress={e.onPress}><Text class={buttonTextClass()}>{e.label}</Text></Button>)}
    </View>
  </View>;
}

function Field(props: { field: RequestRow; draft: () => Draft; set: (key: string, value: Value) => void; disabled: () => boolean; error: () => string; open: (url: string) => void }) {
  const desktop = isDesktop();
  const f = props.field, key = () => text(f().key), title = () => text(f().title) || key(), value = () => draftValue(f(), props.draft());
  const selected = (o: Row) => Array.isArray(value()) ? strings(value()).includes(text(o.value)) : value() === o.value;
  const choose = (o: Row) => {
    const chosen = text(o.value);
    if (f().type !== 'multiselect') { props.set(key(), chosen); return; }
    const prev = strings(value());
    props.set(key(), prev.includes(chosen) ? prev.filter(v => v !== chosen) : [...prev, chosen]);
  };
  const showTextInput = () => isNumeric(f()) || (f().type === 'string' && (optionsOf(f()).length === 0 || f().custom === true));
  return <View class={desktop ? 'gap-1.5' : 'gap-2'}>
    <Text class={desktop ? 'text-xs font-semibold text-foreground' : 'text-sm font-semibold text-foreground'}>{title()}{f().required === true ? ' *' : ''}</Text>
    <If when={!!text(f().description)}><Text class="text-xs text-muted-foreground">{text(f().description)}</Text></If>
    <If when={f().type === 'external'}>
      <Text class="text-xs text-muted-foreground">{text(f().url)}</Text>
      <Button class={actionClass()} disabled={props.disabled()} onPress={() => props.open(text(f().url))}><Text class={buttonTextClass()}>{t('contextPanel.preview.actions.openExternal')}</Text></Button>
    </If>
    <If when={f().type === 'boolean'}>
      <View class="flex-row gap-2">{([true, false] as const).map(flag => <Button class={actionClass(value() === flag)} selected={value() === flag} disabled={props.disabled()} onPress={() => props.set(key(), flag)}><Text class={buttonTextClass()}>{t(flag ? 'settings.switch.on' : 'settings.switch.off')}</Text></Button>)}</View>
    </If>
    <If when={f().type === 'multiselect' || (f().type === 'string' && optionsOf(f()).length > 0)}>
      <If when={f().type === 'multiselect'}><Text class="text-xs text-muted-foreground">{t('chat.questionCard.selectMultiple')}</Text></If>
      <View class={desktop ? 'gap-1.5' : 'gap-2'}><Each of={optionsOf(f())} key={o => text(o.value)}>{o => <Button class={actionClass(selected(o()), true)} selected={selected(o())} disabled={props.disabled()} onPress={() => choose(o())}><Text class={buttonTextClass()}>{selected(o()) ? '✓ ' : ''}{text(o().label)}</Text><If when={!!text(o().description)}><Text class="text-xs text-muted-foreground">{text(o().description)}</Text></If></Button>}</Each></View>
    </If>
    <If when={showTextInput()}>
      <Input class={inputClass()} value={text(value())} disabled={props.disabled()} onChange={e => props.set(key(), e.value)} accessibilityLabel={title()} placeholder={isNumeric(f()) ? (f().type === 'integer' ? '1' : '0.5') : (text(f().placeholder) || t('chat.questionCard.yourAnswer'))} autoCapitalize={isNumeric(f()) ? 'none' : undefined} autoCorrect={isNumeric(f()) ? false : undefined} />
    </If>
    <If when={!!props.error()}><Text class="text-xs text-destructive">{props.error()}</Text></If>
  </View>;
}

function FormRequest(props: { item: RequestRow; scope: Scope }) {
  const desktop = isDesktop();
  const [state, setState] = createStore({ draft: {} as Draft, errors: {} as Record<string, string>, failure: '' });
  const fields = () => list(props.item().fields), visible = () => visibleFields(fields(), state.draft()), valid = () => schemaValid(fields());
  const set = (key: string, value: Value) => setState({ draft: { ...state.draft(), [key]: value }, errors: { ...state.errors(), [key]: '' } });
  const runAction = (work: () => Promise<void>) => { setState('failure', ''); return props.scope.perform(work, msg => setState('failure', msg)); };
  const reply = async () => {
    if (props.scope.disabled()) return;
    const formID = text(props.item().id);
    if (!valid() || !formID) { setState('failure', t('chat.questionCard.submitFailed')); return; }
    const shown = visible(), snapshot = state.draft(), issues = Object.fromEntries(shown.map(f => [text(f.key), validate(f, snapshot)]));
    setState('errors', issues);
    if (Object.values(issues).some(Boolean)) return;
    // Defaults and only visible fields are materialized into this click's answer.
    const answer: FormAnswer = Object.fromEntries(shown.flatMap(f => { if (f.type === 'external') return []; const val = wireValue(f, snapshot); return val === undefined ? [] : [[text(f.key), val]]; }));
    await runAction(() => props.scope.chat.replyForm(formID, answer));
  };
  const open = (url: string) => void runAction(async () => { if (!/^https?:\/\//i.test(url)) throw new Error(t('contextPanel.preview.invalidUrl')); if (!(await openUrl(url)).opened) throw new Error(t('miniChat.actions.failed')); });
  return <RequestShell title={text(props.item().title) || t('chat.form.title')} gap="gap-4" failure={state.failure} actions={[
    { label: t('chat.form.reply'), disabled: () => props.scope.disabled() || !valid(), onPress: () => { void reply(); } },
    { label: t('chat.form.cancel'), disabled: props.scope.disabled, onPress: () => { void runAction(() => props.scope.chat.cancelForm(text(props.item().id))); } },
  ]}>
    <If when={!valid()}><Text class={desktop ? 'text-xs text-destructive' : 'text-sm text-destructive'}>{t('chat.questionCard.submitFailed')}</Text></If>
    <Each of={visible()} key={f => text(f.key)}>{f => <Field field={f} draft={state.draft} set={set} disabled={props.scope.disabled} error={() => text(state.errors()[text(f().key)])} open={open} />}</Each>
  </RequestShell>;
}

// Show each metadata leaf by its path, rather than dumping a JSON envelope.
function details(value: unknown, path = ''): { key: string; value: string }[] {
  if (value === null || scalar(value)) return [{ key: path, value: String(value) }];
  if (Array.isArray(value)) return value.flatMap((item, i) => details(item, `${path}[${i}]`));
  return Object.entries(record(value)).flatMap(([k, item]) => details(item, path ? `${path}.${k}` : k));
}

function PermissionSection(props: { label: string; lines?: string[]; items?: { key: string; value: string }[]; compact?: boolean }) {
  const desktop = isDesktop();
  const valueClass = props.compact || desktop ? 'text-xs text-foreground' : 'text-sm text-foreground';
  return <If when={(props.lines?.length ?? 0) > 0 || (props.items?.length ?? 0) > 0}>
    <Text class="text-xs text-muted-foreground">{props.label}</Text>
    <If when={!!props.lines}><Each of={props.lines!}>{line => <Text class={valueClass}>{line()}</Text>}</Each></If>
    <If when={!!props.items}><Each of={props.items!} key={i => i.key}>{i => <View class="gap-1"><Text class="text-xs text-muted-foreground">{i().key}</Text><Text class={valueClass}>{i().value}</Text></View>}</Each></If>
  </If>;
}

const permissionDecisions = [{ decision: 'once', label: 'chat.permissionRequest.actions.once' }, { decision: 'always', label: 'chat.permissionRequest.actions.always' }, { decision: 'reject', label: 'chat.permissionRequest.actions.reject' }] as const;

function PermissionRequest(props: { item: RequestRow; scope: Scope }) {
  const desktop = isDesktop();
  const [state, setState] = createStore({ message: '', failure: '' });
  const reply = (decision: 'once' | 'always' | 'reject') => {
    const requestID = text(props.item().id), note = state.message();
    setState('failure', '');
    void props.scope.perform(() => props.scope.chat.replyPermission(requestID, decision, note || undefined), v => setState('failure', v));
  };
  return <RequestShell title={t('chat.permissionRequest.required')} failure={state.failure} actions={permissionDecisions.map(e => ({ label: t(e.label), disabled: props.scope.disabled, onPress: () => reply(e.decision) }))}>
    <Text class={desktop ? 'text-xs text-foreground' : 'text-sm text-foreground'}>{t('chat.permissionCard.action')} {text(props.item().action) || text(props.item().permission) || t('chat.permissionToast.permissionFallback')}</Text>
    <PermissionSection label={t('chat.permissionCard.patterns')} lines={strings(props.item().resources ?? props.item().patterns)} />
    <PermissionSection label={t('chat.permissionCard.alwaysAgree')} lines={strings(props.item().save ?? props.item().always)} />
    <PermissionSection label={t('chat.permissionCard.details')} items={details(props.item().metadata)} />
    <PermissionSection label={t('chat.permissionCard.request')} items={details(props.item().source ?? props.item().tool)} compact />
    <Input class={inputClass()} multiline value={state.message()} disabled={props.scope.disabled()} onChange={e => setState('message', e.value)} placeholder={t('chat.questionCard.yourAnswer')} accessibilityLabel={t('chat.questionCard.yourAnswer')} />
  </RequestShell>;
}

export function BlockingRequests(props: {
  chat: ReturnType<typeof createChat>;
  /** Host automatic answering applies to local chats; remote chats keep manual answers only, as on Web. */
  delegation?: boolean; onNotice?: (message: ToastMessage) => void; onAnswerFocusChange?: (focused: boolean) => void;
}) {
  const chat = props.chat, captured = epoch(), pending = signal(false), alive = createActive(undefined, false);
  const current = () => alive() && epoch() === captured && props.chat === chat;
  // Agent busy is expected while waiting for approval. It must not lock approval.
  const disabled = () => pending() || chat.sending() || !chat.active() || !current();
  async function perform(work: () => Promise<void>, failure: (message: string) => void) {
    if (disabled()) return;
    pending.set(true);
    try { await work(); } catch (error) { if (current()) failure(error instanceof Error ? error.message : t('chat.questionCard.submitFailed')); }
    finally { if (current()) pending.set(false); }
  }
  const delegation = props.delegation === true, scope: Scope = { chat, disabled, perform, delegation, onAnswerFocusChange: props.onAnswerFocusChange };
  // Web ChatContainer order: question cards, permissions, then generic forms. Question-tool forms never fall back to FormRequest.
  const questions = () => chat.forms().filter(isQuestionForm), generic = () => chat.forms().filter(item => !isQuestionForm(item));
  // Like Web QuestionAutoDelegateNotifications: confirm an automatic answer even after its card has left.
  const shown = new Set<string>(); let stopAutoReplies: (() => void) | undefined;
  effect(() => {
    const items = questions();
    if (!delegation) return;
    untracked(() => {
      for (const item of items) shown.add(text(item.id));
      if (!shown.size || stopAutoReplies) return;
      stopAutoReplies = observeQuestionAutoReplies(req => { if (shown.has(req.requestID) && current() && chat.active()) props.onNotice?.({ kind: 'success', title: t('chat.questionDelegate.success') }); });
    });
  });
  cleanup(() => stopAutoReplies?.());
  const itemKey = (item: Row) => `${text(item.sessionID)}:${text(item.id)}`;
  return <If when={chat.permissions().length > 0 || questions().length > 0 || generic().length > 0}>
    <View testID="blocking-requests" class={isDesktop() ? 'pb-1 gap-2' : 'px-3 pb-1 gap-3'}>
      <Each of={questions()} key={itemKey}>{item => <QuestionCard item={item} scope={scope} />}</Each>
      <Each of={chat.permissions()} key={itemKey}>{item => <PermissionRequest item={item} scope={scope} />}</Each>
      <Each of={generic()} key={itemKey}>{item => <FormRequest item={item} scope={scope} />}</Each>
    </View>
  </If>;
}
