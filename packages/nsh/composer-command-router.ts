import { shouldSubmitCommandOnSelection, nativeCommandAvailable, nativeLocalAction, nativeComposerActions, type NativeCommandContext, type NativeComposerAction, type NativeSlashCommand } from './composer-commands-model';
import { magicCommands } from './composer';
import { editNativeReferences, sameReferenceScope, type ScopedReferenceDocument } from './composer-references';
import type { ReferenceKeyboardContext } from './composer-reference-keyboard';
import { promoteTypedSlashChipSlots } from '../ui/src/components/chat/typedSlashChipPromotion';

export type NativeCommandSnapshot = { /** Exact page-operation identity; equal Host/directory strings do not authorize an ABA owner. */ owner: object; revision: number; document: ScopedReferenceDocument; context: NativeCommandContext; inputMode: 'normal' | 'shell' };
export type NativeCommandNotice = 'unavailable' | 'session-required' | 'plain-text-required';
export type NativeCommandIntent = { action: NativeComposerAction; argument: string; source: 'submit' | 'selection'; snapshot: NativeCommandSnapshot; /** Authority only; owners that later edit a draft must also use their own revision CAS. */ current: () => boolean };
export type NativeCommandActions = Partial<Record<NativeComposerAction, (intent: NativeCommandIntent) => boolean | void>>;
type Plan = { kind: 'pass' } | { kind: 'blocked'; notice: NativeCommandNotice } | { kind: 'insert'; document: ScopedReferenceDocument; submit?: string } | { kind: 'action'; action: NativeComposerAction; argument: string; document: ScopedReferenceDocument };
type Selection = { command: NativeSlashCommand; submit: boolean; context: ReferenceKeyboardContext };

/** Literal leading token only, including Web's optional reserved icon slot. No catalog or network reads. */
const invocation = (text: string) => { const m = /^\s*\/\u2003?([^\s]+)/i.exec(text); return m ? { name: m[1].toLowerCase(), end: m[0].length, argument: text.slice(m[0].length).trim() } : undefined; };
export function isNativeBtwCommand(text: string, inputMode: 'normal' | 'shell', bareOnly = false): boolean {
  const command = inputMode === 'normal' ? invocation(text) : undefined;
  return command?.name === 'btw' && (!bareOnly || !command.argument);
}

export type NativeShellModeInputRef = {
  setSelection?: (start: number, end?: number) => void;
  insertText?: (text: string) => void;
};

/**
 * Enters Shell Mode when typing a leading `!` into an empty draft, stripping `!` from both
 * the controlled draft state and the native `<Input>` buffer so `!` never lingers or gets
 * executed as part of the shell command.
 */
export function tryEnterNativeShellMode(options: {
  enabled: boolean;
  isShellMode: boolean;
  composing?: boolean;
  previousDraft: string;
  nextValue: string;
  setShellMode: () => void;
  setDraftText: (text: string) => void;
  input?: NativeShellModeInputRef | null;
  restoreSelection?: (position: number) => void;
}): boolean {
  if (
    !options.enabled ||
    options.isShellMode ||
    options.composing ||
    options.previousDraft.length > 0 ||
    !options.nextValue.startsWith('!')
  ) {
    return false;
  }
  const stripped = options.nextValue.slice(1);
  options.setShellMode();
  if (stripped === options.previousDraft) {
    // Controlled draft was already `''` while the native `<Input>` buffer now holds `'!'`.
    // Same-turn `'' -> '!' -> ''` signal writes are coalesced by the NSH bridge without emitting
    // `SetValue`, so clear the native selection directly via `InputRef` as well.
    options.setDraftText(options.nextValue);
    options.setDraftText(stripped);
    const input = options.input;
    if (input && typeof input.setSelection === 'function' && typeof input.insertText === 'function') {
      input.setSelection(0, options.nextValue.length);
      input.insertText(stripped);
    } else {
      options.restoreSelection?.(0);
    }
  } else {
    options.setDraftText(stripped);
    options.restoreSelection?.(stripped.length);
  }
  return true;
}
const replace = (doc: ScopedReferenceDocument, text: string): ScopedReferenceDocument | undefined => { const next = editNativeReferences(doc, text); return next.references.length === doc.references.length ? { ...next, scope: doc.scope } : undefined; };
const blocked = (notice: NativeCommandNotice = 'unavailable'): Plan => ({ kind: 'blocked', notice });
function actionPlan(snapshot: NativeCommandSnapshot, doc: ScopedReferenceDocument, presetText?: string): Plan {
  const command = invocation(presetText ?? doc.text); if (!command) return { kind: 'pass' };
  const action = nativeComposerActions.find(name => name === command.name);
  if (!action) return (magicCommands.some(m => m.name === command.name) || command.name === 'init') && !nativeCommandAvailable(command.name, snapshot.context) ? blocked() : { kind: 'pass' };
  if (action === 'compact' && !snapshot.context.hasSession && snapshot.context.hasNewDraft) return { kind: 'pass' };
  if (!snapshot.context.hasSession && action !== 'new' && action !== 'model') return blocked(action === 'btw' ? 'session-required' : 'unavailable');
  if (action === 'btw' && doc.references.length) return blocked('plain-text-required');
  // Web consumeImmediateCommandText replaces the complete body, not just its
  // leading token. Root attachments and inline-comment drafts are separate owners.
  return { kind: 'action', action, argument: command.argument, document: action === 'model' || action === 'timeline' ? doc : { text: '', references: [], scope: doc.scope } };
}
/** Shared by pointer/Enter/Tab and Send; Web body edits stay separate from external resource owners. */
export function planNativeComposerCommand(snapshot: NativeCommandSnapshot, selection?: Selection): Plan {
  if (snapshot.inputMode !== 'normal') return { kind: 'pass' };
  if (!selection) return actionPlan(snapshot, snapshot.document);
  const { command, context } = selection, doc = snapshot.document, local = command.source === 'yuri' && command.id === `yuri:${command.name}`;
  if (context.owner && context.owner !== snapshot.owner || !sameReferenceScope(context.scope, doc.scope) || context.text !== doc.text || !Number.isInteger(context.start) || !Number.isInteger(context.end) || context.start !== 0 || context.end <= 0 || context.end > doc.text.length || doc.text[0] !== '/' || /\s/.test(doc.text.slice(0, context.end)) || doc.text.slice(1, context.end) !== context.query || command.source === 'yuri' && !local) return blocked();
  if (local && !nativeCommandAvailable(command.name, snapshot.context)) return blocked(command.name === 'btw' && !snapshot.context.hasSession ? 'session-required' : 'unavailable');
  if (!local || command.name === 'delegate') { const next = replace(doc, `/${command.name} ${doc.text.slice(context.end)}`); return next ? { kind: 'insert', document: next } : blocked(); }
  const commandText = `/${command.name}`, plain = `${commandText} `, insert = promoteTypedSlashChipSlots(plain, new Set([command.name.toLowerCase()]), plain.length)?.text ?? plain;
  // ChatInput.handleCommandSelect: BTW edits only its token; every other local
  // candidate uses replacePlainDocument (whole body, empty inline references).
  const next = command.name === 'btw' ? replace(doc, `${insert}${doc.text.slice(context.end)}`) : { text: insert, references: [], scope: doc.scope };
  return !next ? blocked() : { kind: 'insert', document: next, ...(nativeLocalAction(command) && shouldSubmitCommandOnSelection(command, selection.submit, nativeComposerActions) ? { submit: commandText } : {}) };
}
/** No transport, persistence, queue or UI ownership; callbacks belong to the captured page operation. */
export function createNativeComposerCommandRouter(options: { read: () => NativeCommandSnapshot | null; write: (next: ScopedReferenceDocument, expected: NativeCommandSnapshot) => boolean; actions: NativeCommandActions; notify: (notice: NativeCommandNotice) => void; /** A new-draft compact falls through Web's regular first-send materialization. */ submitPass?: (presetText: string) => void }) {
  let selectedHost: { owner: object; revision: number; text: string } | undefined;
  function route(selection?: Selection, presetText?: string, origin: 'submit' | 'selection' = 'submit'): 'pass' | 'handled' | 'rejected' {
    const snapshot = options.read(); if (!snapshot) return 'rejected';
    if (!selection && selectedHost?.owner === snapshot.owner && selectedHost.revision === snapshot.revision && selectedHost.text === snapshot.document.text) return 'pass';
    selectedHost = undefined;
    const plan = presetText === undefined ? planNativeComposerCommand(snapshot, selection) : actionPlan(snapshot, snapshot.document, presetText);
    if (plan.kind === 'pass') return 'pass';
    if (plan.kind === 'blocked') { options.notify(plan.notice); return 'rejected'; }
    const action = plan.kind === 'action' ? options.actions[plan.action] : undefined;
    if (plan.kind === 'action' && !action) { options.notify('unavailable'); return 'rejected'; }
    if (plan.kind === 'insert' && plan.submit) { const name = invocation(plan.submit)?.name, forward = name === 'compact' && !snapshot.context.hasSession && snapshot.context.hasNewDraft; if (forward ? !options.submitPass : !nativeComposerActions.some(a => a === name && options.actions[a])) { options.notify('unavailable'); return 'rejected'; } }
    const current = () => { const latest = options.read(); return !!latest && latest.owner === snapshot.owner && sameReferenceScope(latest.document.scope, snapshot.document.scope); }, latest = options.read();
    if (!current() || latest?.revision !== snapshot.revision || latest.document.text !== snapshot.document.text) return 'rejected';
    // A busy BTW owner may reject the question. Only its synchronous acceptance
    // permits the captured revision CAS; a failed CAS preserves a newer main draft.
    if (plan.kind === 'action' && plan.action === 'btw') { if (action?.({ action: plan.action, argument: plan.argument, source: origin, snapshot, current }) === false) return 'rejected'; if (plan.document !== snapshot.document) options.write(plan.document, snapshot); return 'handled'; }
    if (plan.document !== snapshot.document && !options.write(plan.document, snapshot)) return 'rejected';
    if (selection?.command.source === 'opencode' && plan.kind === 'insert') { const ins = options.read(); if (ins?.owner === snapshot.owner) selectedHost = { owner: ins.owner, revision: ins.revision, text: ins.document.text }; }
    if (plan.kind === 'insert' && plan.submit && route(undefined, plan.submit, 'selection') === 'pass') options.submitPass?.(plan.submit);
    if (plan.kind === 'action') action?.({ action: plan.action, argument: plan.argument, source: origin, snapshot, current });
    return 'handled';
  }
  return { submit: () => route(), choose: (command: NativeSlashCommand, submit: boolean, context: ReferenceKeyboardContext) => route({ command, submit, context }) === 'handled' };
}
