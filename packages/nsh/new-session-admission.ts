import { sendNewSessionHandoff, type NativeNewSessionPageHandoff } from './new-session';
import type { PageOperation } from './page-operations';
import { effect, untracked } from 'nsh';
import { captureHostOperation, createChat } from './state';

type Chat = Parameters<typeof sendNewSessionHandoff>[0];
export type NewSessionAdmissionState = 'idle' | 'sending' | 'unconfirmed' | 'error' | 'complete';

/** A navigation owner admits once; source cleanup can be retried without replaying admission. */
export function createNewSessionAdmission(input: {
  chat: Chat;
  handoff: NativeNewSessionPageHandoff;
  current: () => boolean;
  changed: (state: NewSessionAdmissionState) => void;
  send?: typeof sendNewSessionHandoff;
  onPromptPreview?: NonNullable<Parameters<typeof sendNewSessionHandoff>[2]>['onPromptPreview'];
  onPromptDispatch?: NonNullable<Parameters<typeof sendNewSessionHandoff>[2]>['onPromptDispatch'];
  operation?: () => PageOperation | null;
  continueAfterNavigation?: boolean;
}) {
  const source = input.handoff.owner;
  let assigned = input.operation ? input.operation() : source.operation();
  let flight: { operation: PageOperation; promise: Promise<void> } | undefined, closeFlight: Promise<void> | undefined;
  let admitted = false, sourceCleared = false, completed = false, disposed = false, replaced = false;
  let hasAssigned = !!assigned;
  function replaceOperation(next: PageOperation | null) {
    if (disposed || completed) return false;
    if (input.continueAfterNavigation && flight) return false;
    if (next === assigned) return next?.current() === true;
    assigned = null;
    source.replaceOperation(null);
    replaced ||= hasAssigned;
    if (!next || !source.replaceOperation(next)) { input.changed('unconfirmed'); return false; }
    assigned = next;
    if (hasAssigned) input.changed('unconfirmed');
    hasAssigned = true;
    return true;
  }
  source.replaceOperation(assigned);
  if (input.operation) effect(() => { const next = input.operation!(); untracked(() => replaceOperation(next)); });
  function run(reconcileOnly = false, captured = assigned): Promise<void> {
    if (flight) return flight.promise;
    if (disposed || completed || !input.current() || !captured?.current() || captured !== assigned) return Promise.resolve();
    const retain = input.continueAfterNavigation && !reconcileOnly;
    const authority = retain ? captureHostOperation(source.remoteProject?.remote) : captured;
    if (retain && (!authority.current() || !source.replaceOperation(authority))) return Promise.resolve();
    const operation = source.captureOperation(false);
    const current = () => !completed && operation.current() && (retain || input.current() && captured === assigned
      && (!input.operation || input.operation() === captured));
    const releaseDestination = retain ? input.chat.retainFirstSend(input.handoff.receipt.inputID, current) : undefined;
    input.changed('sending');
    const work = (async () => {
      try {
        await source.ready;
        await input.chat.draftReady;
        if (!current()) return;
        admitted ||= source.admission() === 'acknowledged';
        if (!admitted) {
          const pending = input.chat.pendingSend(), phase = source.admission();
          // Only the exact destination's durable not-dispatched journal can
          // resume preparation. A source receipt alone never proves no dispatch.
          const preparation = phase === 'preparing' && pending?.id === input.handoff.receipt.inputID
            && pending.uncertain === false && input.chat.draftStatus() === 'ready';
          const readOnly = reconcileOnly || pending?.uncertain === true || input.chat.draftStatus() !== 'ready'
            || (replaced || phase !== undefined) && !preparation;
          if (!readOnly) await source.noteAdmission(input.handoff.receipt, 'preparing', operation);
          if (!current()) { if (!disposed && captured === assigned && source.ownedScope()) input.changed('unconfirmed'); return; }
          const result = await (input.send ?? sendNewSessionHandoff)(input.chat, input.handoff.receipt, {
            ...(input.onPromptPreview ? { onPromptPreview: value => { if (!disposed && input.current()) input.onPromptPreview!(value); } } : {}),
            ...(input.onPromptDispatch ? { onPromptDispatch: value => { if (!disposed && input.current()) input.onPromptDispatch!(value); } } : {}),
          }, operation.request,
            { operation, source, reconcileOnly: readOnly, continueAfterNavigation: retain });
          if (!current()) { if (!disposed && captured === assigned && source.ownedScope()) input.changed('unconfirmed'); return; }
          if (!result) {
            const pending = input.chat.pendingSend();
            if (pending?.uncertain && source.admission() === 'preparing') await source.noteAdmission(input.handoff.receipt, 'unknown', operation);
            if (!disposed) input.changed(!readOnly && pending?.uncertain === false ? 'error' : 'unconfirmed');
            return;
          }
          await source.noteAdmission(input.handoff.receipt, 'acknowledged', operation);
          if (!current()) return;
          admitted = true;
        }
        if (!sourceCleared) {
          await source.complete(input.handoff.receipt);
          sourceCleared = true;
          if (!current()) return;
        }
        await input.handoff.release();
        completed = true;
        if (!disposed && captured === assigned) input.changed('complete');
      } catch {
        if (!disposed && current()) input.changed('error');
      }
    })();
    const token = { operation: captured, promise: work };
    flight = token;
    void work.finally(() => {
      releaseDestination?.();
      if (flight === token) flight = undefined;
      if (retain && !disposed && !completed && input.operation) {
        const next = input.operation();
        if (next === assigned && next?.current()) source.replaceOperation(next);
        else replaceOperation(next);
      }
    });
    return work;
  }
  async function reconcile() {
    const captured = input.operation ? input.operation() : assigned, pending = flight;
    if (pending) await pending.promise;
    if (!captured?.current() || (input.operation ? input.operation() : assigned) !== captured || !replaceOperation(captured)) return;
    await run(true, captured);
  }
  function close() {
    disposed = true;
    closeFlight ??= (flight?.promise ?? Promise.resolve()).then(() => input.handoff.release());
    return closeFlight;
  }
  return { run: () => run(), reconcile, replaceOperation, close };
}

/** A popped draft may finish staging before a Chat view ever opens. */
export async function deliverDetachedNewSession(handoff: NativeNewSessionPageHandoff, operation: PageOperation, deviceChatPreferences?: () => { persistChatDraft: boolean; allowPromptingSubagentSessions?: boolean } | null) {
  let chat: Chat | undefined;
  try {
    if (!operation.current() || !handoff.owner.replaceOperation(operation)) return;
    const preferences = deviceChatPreferences?.() ?? null;
    chat = createChat(handoff.receipt.target, { detachedFirstSend: true, deviceChatPreferences: deviceChatPreferences ? () => preferences && {
      persistChatDraft: preferences.persistChatDraft,
      allowPromptingSubagentSessions: preferences.allowPromptingSubagentSessions === true,
    } : undefined });
    const admission = createNewSessionAdmission({ chat, handoff, current: operation.current, changed: () => {}, continueAfterNavigation: true });
    await admission.run();
    await admission.close();
  } finally {
    chat?.dispose();
    await handoff.release();
  }
}
