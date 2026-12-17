import { cleanup, computed, effect, keymap, untracked, type InputRef } from 'nsh';
import { createStore } from './kit';
import { attachmentCitationRanges } from './composer-attachments';
import type { Attachment } from './model';
import { normalizeNativeReferenceDeletion, sameReferenceScope, snapSelectionToChips, type NativeReference, type ReferenceCandidate, type ReferenceScope } from './composer-references';
import { createAutocompleteKeyboard, createReferenceKeyboard, type ReferenceKeyboardContext, type ReferenceKeyboardState } from './composer-reference-keyboard';
import { resolveComposerAutocompleteTrigger } from '../ui/src/lib/composer-autocomplete/trigger';
import { shouldSubmitCommandOnSelection, type NativeCommandRow, type NativeSlashCommand, type NativeComposerAction } from './composer-commands-model';

/** Native Input + keymap adapter shared by production Chat and the isolated headless fixture. */
export function createNativeReferenceKeyboard(options: {
  active: () => boolean; scope: () => ReferenceScope; text: () => string; references?: () => readonly NativeReference[]; attachments?: () => readonly Attachment[];
  editAttachmentCitations?: (text: string, options?: { expandDeletion?: boolean }) => { text: string; caret: number } | null; insert: (candidate: ReferenceCandidate, start: number, end: number) => boolean;
  chooseCommand?: (command: NativeSlashCommand, submit: boolean, context: ReferenceKeyboardContext) => boolean | void;
  commandActions?: () => readonly NativeComposerAction[]; commandOwner?: () => object | null;
  /** A draft that Return sends instead of breaking the line; a highlighted candidate still wins. */
  returnSubmits?: { active: () => boolean; submit: () => void };
  /** Whether scope.directory must be non-empty (false for assistant session-only mentions). */
  requireDirectory?: boolean;
}) {
  const requireDirectory = options.requireDirectory !== false;
  const [ui, setUi] = createStore({ caret: null as { start: number; end: number } | null, composing: false, focused: false, dismissed: null as string | null, selectedRange: undefined as { start: number } | undefined, state: { rows: [], index: 0 } as ReferenceKeyboardState, commandState: { rows: [], index: 0 } as { rows: readonly NativeCommandRow[]; index: number; id?: string } });
  let input: InputRef | undefined, unbind: (() => void) | undefined, previousScope: ReferenceScope | undefined, previousCommandOwner: object | null | undefined;
  const clearKeys = () => { unbind?.(); unbind = undefined; };
  effect(() => { const active = options.active(), scope = options.scope(), owner = options.commandOwner?.(); if (!active || owner !== previousCommandOwner || (previousScope && !sameReferenceScope(previousScope, scope))) untracked(() => { setUi({ caret: null, selectedRange: undefined, composing: false, focused: false, dismissed: null }); clearKeys(); }); previousScope = { ...scope }; previousCommandOwner = owner; });
  const autocomplete = computed(() => { const scope = options.scope(), range = ui.caret(); return !options.active() || !ui.focused() || !scope.host || !scope.draft || (requireDirectory && !scope.directory) || ui.composing() || ui.dismissed() === options.text() || range && (range.start !== range.end || range.start < 0 || range.start > options.text().length) ? null : resolveComposerAutocompleteTrigger({ text: options.text(), cursor: range?.start ?? options.text().length }); });
  const triggerOf = (kind: 'mention' | 'slash-command') => { const v = autocomplete(); return v?.kind === kind ? { start: v.tokenStart, end: v.tokenEnd, query: v.query } : null; };
  const trigger = computed(() => triggerOf('mention')), commandTrigger = computed(() => options.chooseCommand ? triggerOf('slash-command') : null);
  const editing = computed(() => { const s = options.scope(); return (!!trigger() || !!commandTrigger()) && ui.focused() && !!s.host && !!s.draft && (!requireDirectory || !!s.directory); }), dismiss = () => { setUi('dismissed', options.text()); refresh(); };
  function restoreSelection(position: number, focus: boolean) {
    setUi({ caret: { start: position, end: position }, selectedRange: { start: position }, ...(focus ? { focused: true } : {}) });
    // Native ref commands are ordered with the controlled value; no unfenced delayed focus timer.
    if (focus) input?.focus(); input?.setSelection(position);
  }
  const advanceAfterInsert = (ctx: ReferenceKeyboardContext) => restoreSelection(ctx.end + options.text().length - ctx.text.length, true);
  const core = createReferenceKeyboard({ requireDirectory, read: () => { const v = trigger(); return v ? { ...v, scope: options.scope(), text: options.text(), editing: ui.focused() } : null; }, publish: v => setUi('state', v), dismiss, choose: (candidate, ctx) => { if (!options.insert(candidate, ctx.start, ctx.end)) return false; setUi('dismissed', options.text()); advanceAfterInsert(ctx); } });
  const commandCore = createAutocompleteKeyboard<NativeCommandRow>({
    read: () => { const v = commandTrigger(); return v ? { ...v, scope: options.scope(), text: options.text(), editing: ui.focused(), owner: options.commandOwner?.() ?? undefined } : null; },
    publish: v => setUi('commandState', v), dismiss, id: row => row.presentation.id, scope: row => row.scope,
    validate: ctx => { const v = resolveComposerAutocompleteTrigger({ text: ctx.text, cursor: ctx.end }); return v?.kind === 'slash-command' && v.tokenStart === ctx.start && v.query === ctx.query; },
    choose: (row, ctx, submit) => { if (options.chooseCommand?.(row.command, submit, ctx) === false) return false; setUi('dismissed', options.text()); if (!shouldSubmitCommandOnSelection(row.command, submit, options.commandActions?.())) advanceAfterInsert(ctx); },
  });
  const currentCore = () => commandTrigger() ? commandCore : core;
  function refresh() {
    core.sync(); commandCore.sync(); const enabled = !!currentCore().sync()?.editing;
    if (enabled && !unbind) { const bindKey = (k: string) => () => { currentCore().key(k); refresh(); }; unbind = keymap.bind({ up: bindKey('up'), down: bindKey('down'), enter: bindKey('enter'), tab: bindKey('tab'), escape: bindKey('escape') }, { when: 'always', repeat: true }); }
    if (!enabled) clearKeys();
  }
  effect(() => { trigger(); commandTrigger(); options.scope(); untracked(() => { core.sync(); commandCore.sync(); }); });
  // keymap bindings created under an effect are also owned by that effect's lifetime.
  effect(() => { editing(); untracked(refresh); cleanup(clearKeys); }); cleanup(() => { clearKeys(); core.clear(); commandCore.clear(); });
  function beforeChange(): void; function beforeChange(value: string): string;
  function beforeChange(value?: string): string | void {
    const composing = ui.composing();
    const deletion = value !== undefined && !composing ? normalizeNativeReferenceDeletion({ text: options.text(), references: options.references?.() ?? [] }, value) : null;
    const next = deletion?.text ?? value, attachmentEdit = next !== undefined ? options.editAttachmentCitations?.(next, composing ? { expandDeletion: false } : undefined) : null;
    const pos = !composing && attachmentEdit && attachmentEdit.text !== next ? attachmentEdit.caret : deletion?.caret;
    setUi({ selectedRange: pos === undefined ? undefined : { start: pos }, caret: pos === undefined ? null : { start: pos, end: pos }, dismissed: null });
    return attachmentEdit?.text ?? next;
  }
  return {
    trigger, state: ui.state, commandTrigger, commandState: ui.commandState, commandCore, selectedRange: ui.selectedRange, core, refresh, dismiss, composing: ui.composing,
    selection: () => ui.caret() ?? undefined, restoreSelection, focus: () => input?.focus(), ref: (node: InputRef) => { input = node; }, beforeChange,
    onFocus: () => { setUi('focused', true); refresh(); }, onBlur: () => { setUi({ focused: false, composing: false }); refresh(); },
    onCompositionChange: (e: { composing: boolean }) => { setUi('composing', e.composing); refresh(); }, onSelectionChange: (range: { start: number; end: number }) => {
      const chips = ui.composing() ? [] : [...options.references?.() ?? [], ...attachmentCitationRanges(options.text(), options.attachments?.() ?? [])];
      const snapped = chips.length ? snapSelectionToChips(chips, range, untracked(ui.caret)) : null;
      if (snapped) input?.setSelection(snapped.start, snapped.end);
      setUi({ selectedRange: undefined, caret: snapped ?? range }); refresh();
    },
    onSubmit: () => { if (!currentCore().state().id && options.returnSubmits?.active()) options.returnSubmits.submit(); else currentCore().key('enter'); refresh(); }, submitBehavior: () => editing() || options.returnSubmits?.active() ? 'submit' as const : 'newline' as const,
    choose: (id: string) => { const ok = core.choose(id); refresh(); return ok; }, chooseCommand: (id: string, submit = true) => { const ok = commandCore.choose(id, submit); refresh(); return ok; },
  };
}
export type NativeReferenceKeyboard = ReturnType<typeof createNativeReferenceKeyboard>;
