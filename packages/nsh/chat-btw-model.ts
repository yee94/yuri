import type { RuntimeScope } from './runtime-scope';
import { appendComposerQuote, EMPTY_COMPOSER_QUOTES, messageWithComposerQuotes } from '../ui/src/stores/composerQuotes';

export type BtwScope = Readonly<{ runtime: RuntimeScope; sessionID: string; directory: string }>;
export type BtwTurn = Readonly<{ id: number; question: string; quotes: readonly string[]; answer: string; status: 'pending' | 'complete' | 'failed' | 'cancelled'; error: string | null; durationMs?: number; completedAt?: number }>;
export type BtwState = Readonly<{ open: boolean; draft: string; quotes: readonly string[]; turns: readonly BtwTurn[]; revision: number; presentationGeneration: number }>;
export type BtwAction = Readonly<{ owner: object; revision: number }>;
export type BtwCloseTicket = Readonly<{ owner: object; generation: number }>;
export type BtwRequest = (path: string, method: string, body: unknown) => Promise<unknown>;
export type BtwGenerate = (prompt: string) => Promise<string>;
let diagnosticSequence = 0;

/** Installed @opencode/protocol session.generate: session-owned, no location query. */
export function createBtwGenerate(scope: BtwScope, request: BtwRequest): BtwGenerate {
  const sessionID = scope.sessionID.trim();
  return async prompt => {
    if (!sessionID) throw new Error('session_required');
    const res = await request(`/api/session/${encodeURIComponent(sessionID)}/generate`, 'POST', { prompt });
    const data = res && typeof res === 'object' && 'data' in res ? res.data : undefined;
    if (!data || typeof data !== 'object' || !('text' in data) || typeof data.text !== 'string') throw new Error('invalid_generate_response');
    const out = data.text.trim();
    if (!out) throw new Error('empty_generate_response');
    return out;
  };
}

const instructions = 'The user is asking a quick side question about the conversation so far. Answer directly and concisely in markdown from what you already know. Do not call any tools and do not take any actions.';
export const nativeBtwQuestion = (turn: Pick<BtwTurn, 'quotes' | 'question'>) => { const p = messageWithComposerQuotes(turn.quotes, ''); return p ? `${p}\n\n${turn.question}` : turn.question; };
const promptFor = (turns: readonly BtwTurn[], turn: BtwTurn) => {
  const earlier = turns.filter(t => t.status === 'complete' && t.answer).slice(-12), q = nativeBtwQuestion(turn);
  return earlier.length ? [instructions, 'Earlier in this side conversation:', earlier.map(t => `User: ${nativeBtwQuestion(t)}\n\nAssistant: ${t.answer}`).join('\n\n'), 'Follow-up question:', q].join('\n\n') : [instructions, q].join('\n\n');
};

/** One captured Chat/Host lease; no main transcript, draft, history or queue access. */
export function createBtwOwner(scope: BtwScope, generate: BtwGenerate, current: () => boolean, notify: () => void = () => {}) {
  const identity = Object.freeze({ ...scope, runtime: Object.freeze({ ...scope.runtime }) }), owner = {};
  let state: BtwState = { open: false, draft: '', quotes: EMPTY_COMPOSER_QUOTES, turns: [], revision: 0, presentationGeneration: 0 };
  let request: object | null = null, sequence = 0, disposed = false;
  const valid = () => !disposed && current();
  const publish = (patch: Partial<BtwState>) => { state = { ...state, ...patch, revision: state.revision + 1 }; notify(); };
  const accepts = (a?: BtwAction) => valid() && (!a || (a.owner === owner && a.revision === state.revision));
  const cancel = (action?: BtwAction) => { if (action && !accepts(action)) return false; request = null; publish({ turns: state.turns.map(t => t.status === 'pending' ? { ...t, status: 'cancelled' as const } : t) }); return true; };
  const close = (action?: BtwAction) => { if (action && !accepts(action)) return false; request = null; publish({ open: false, draft: '', quotes: EMPTY_COMPOSER_QUOTES, turns: [], presentationGeneration: state.presentationGeneration + 1 }); return true; };
  async function run(turn: BtwTurn, history: readonly BtwTurn[]) {
    const ticket = {}, startedAt = Date.now(), owns = () => valid() && request === ticket; request = ticket;
    try {
      const answer = await generate(promptFor(history, turn)); if (!owns()) return;
      if (typeof answer !== 'string' || !answer.trim()) throw new Error('empty_generate_response');
      const completedAt = Date.now();
      publish({ turns: state.turns.map(v => v.id === turn.id ? { ...v, answer: answer.trim(), status: 'complete', error: null, durationMs: completedAt - startedAt, completedAt } : v) });
    } catch (e) { if (owns()) publish({ turns: state.turns.map(v => v.id === turn.id ? { ...v, status: 'failed', error: e instanceof Error ? e.message : 'generate_failed' } : v) }); }
    finally { if (request === ticket) request = null; }
  }
  function ask(question: string, action?: BtwAction, newPresentation = false, fromComposer = false): boolean {
    if (!accepts(action) || request || !question.trim() || !identity.sessionID) return false;
    const history = state.turns, turn: BtwTurn = { id: ++sequence, question: question.trim(), quotes: fromComposer ? state.quotes : EMPTY_COMPOSER_QUOTES, answer: '', status: 'pending', error: null };
    publish({ open: true, turns: [...history, turn].slice(-50), presentationGeneration: state.presentationGeneration + (newPresentation || !state.open ? 1 : 0), ...(fromComposer ? { draft: '', quotes: EMPTY_COMPOSER_QUOTES } : {}) });
    void run(turn, history); return true;
  }
  return {
    diagnosticID: ++diagnosticSequence, isCurrent: valid, scope: identity, snapshot: () => state,
    capture: (): BtwAction => ({ owner, revision: state.revision }),
    capturePresentation: (): BtwCloseTicket => ({ owner, generation: state.presentationGeneration }),
    closePresentation: (t: BtwCloseTicket) => valid() && t.owner === owner && t.generation === state.presentationGeneration && close(),
    open: (a?: BtwAction) => { if (!accepts(a) || !identity.sessionID) return false; publish({ open: true, presentationGeneration: state.presentationGeneration + 1 }); return true; },
    edit: (text: string, a?: BtwAction) => { if (!accepts(a)) return false; publish({ draft: text }); return true; },
    ask: (q: string, a?: BtwAction) => ask(q, a),
    acceptIntent: (q: string) => q.trim() ? ask(q, undefined, true) : false,
    addQuote: (text: string) => { if (!valid() || !identity.sessionID || !text.trim()) return false; publish({ open: true, quotes: appendComposerQuote(state.quotes, text), presentationGeneration: state.presentationGeneration + (state.open ? 0 : 1) }); return true; },
    removeQuote: (i: number, a?: BtwAction) => { if (!accepts(a)) return false; publish({ quotes: state.quotes.filter((_, p) => p !== i) }); return true; },
    submit: (a?: BtwAction) => ask(state.draft, a, false, true),
    retry: (a?: BtwAction) => {
      const last = state.turns.at(-1); if (!accepts(a) || request || !last) return false;
      const turn: BtwTurn = { ...last, answer: '', error: null, status: 'pending', durationMs: undefined, completedAt: undefined };
      publish({ turns: [...state.turns.slice(0, -1), turn] }); void run(turn, state.turns.slice(0, -1)); return true;
    },
    cancel, close, retire: () => { close(); disposed = true; },
  };
}
export type BtwOwner = ReturnType<typeof createBtwOwner>;

/** Router calls before send-flight/selection/history/queue. Caller alone CAS-clears main text. */
export const acceptBtwIntent = (owner: BtwOwner, intent: { question: string }, hasReferences: boolean): 'accepted' | 'plainTextRequired' | 'blocked' =>
  hasReferences ? 'plainTextRequired' : (intent.question.trim() ? owner.acceptIntent(intent.question) : owner.open()) ? 'accepted' : 'blocked';
