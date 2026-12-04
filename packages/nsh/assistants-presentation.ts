import { record, text, type Message, type Row } from './model';

export type AssistantQueue = Readonly<{ head: string; waiting: ReadonlyMap<string, string> }>;

/** Only the complete, ordered Host lane can distinguish queued waiters from its head. */
export function assistantQueueFrom(bot: Row): AssistantQueue | null {
  if (!Array.isArray(bot.activeContactTurns) || bot.activeContactTurns.length < 2) return null;
  const turns = new Set<string>(), messages = new Set<string>();
  const waiting = new Map<string, string>();
  let head = '';
  for (const value of bot.activeContactTurns) {
    const turn = record(value);
    const turnID = text(turn.turnID), messageID = text(turn.messageID);
    if (!turnID.trim() || !messageID.trim() || turns.has(turnID) || messages.has(messageID)
      || (turn.status !== 'queued' && turn.status !== 'running') || !Number.isFinite(turn.admittedAt)) return null;
    turns.add(turnID); messages.add(messageID);
    if (!head) {
      if (bot.activeContactTurn != null && text(record(bot.activeContactTurn).turnID) !== turnID) return null;
      head = turnID;
    } else if (turn.status === 'queued') waiting.set(messageID, turnID);
  }
  return waiting.size ? { head, waiting } : null;
}

export function queuedAssistantMessage(queue: AssistantQueue | null, message: Message, assistantID: string): boolean {
  const raw = message.contextRaw;
  return message.role === 'user' && raw?.role === 'user' && raw.assistantID === assistantID
    && typeof raw.turnID === 'string' && queue?.waiting.get(message.id) === raw.turnID;
}

/** Web contact provenance, indexed once in chronological order for the native List. */
export function assistantReplyExcerpts(messages: readonly Message[], assistantID: string): ReadonlyMap<string, string> {
  const replies = new Map<string, string>();
  const userByTurn = new Map<string, Message>();
  let nearestUserTurn: string | undefined;
  let previous: Message | undefined;
  for (const message of messages) {
    const raw = message.contextRaw;
    const turn = text(raw?.turnID);
    if (raw?.assistantID === assistantID) {
      if (raw.role === 'user') {
        nearestUserTurn = turn;
        if (turn) userByTurn.set(turn, message);
      } else if (raw.role === 'assistant' && raw.status !== 'error' && !message.error
        && turn && nearestUserTurn !== undefined && nearestUserTurn !== turn
        && !turn.startsWith(`scheduled_${assistantID}_`) && !turn.startsWith(`resume_${assistantID}_`)) {
        const origin = userByTurn.get(turn);
        const prior = previous?.contextRaw;
        const continues = prior?.assistantID === assistantID && prior.role === 'assistant' && prior.turnID === turn;
        const dayChanged = continues && typeof prior.createdAt === 'number' && Number.isFinite(prior.createdAt)
          && typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt)
          && new Date(prior.createdAt).toDateString() !== new Date(raw.createdAt).toDateString();
        if (origin && (!continues || dayChanged)) {
          const excerpt = origin.text.replace(/\s+/g, ' ').trim();
          replies.set(message.id, excerpt.length > 48 ? `${excerpt.slice(0, 47)}…` : excerpt);
        }
      }
    }
    previous = message;
  }
  return replies;
}

/** Web assistant-workspace.css uses sRGB mixing, independent of the theme accent. */
export function assistantPanelColor(background: string, dark: boolean): string {
  const short = /^#[\da-f]{3}$/i.test(background);
  const value = short ? '#' + [...background.slice(1)].map(char => char + char).join('') : background;
  if (!/^#[\da-f]{6}(?:[\da-f]{2})?$/i.test(value)) return background;
  const amount = dark ? .06 : .03, target = dark ? 255 : 0;
  return '#' + [1, 3, 5].map(offset => Math.round(parseInt(value.slice(offset, offset + 2), 16) * (1 - amount) + target * amount).toString(16).padStart(2, '0')).join('');
}

export const assistantBubbleRadius = 18;

/** Same single closed body/tail silhouette as Web ContactMessageBubble. */
export function assistantBubblePath(width: number, height: number, outgoing: boolean, joinedBefore = false, joinedAfter = false): string {
  const radius = Math.min(assistantBubbleRadius, width / 2, height / 2), join = Math.min(6, radius);
  const tl = !outgoing && joinedBefore ? join : radius;
  const tr = outgoing && joinedBefore ? join : radius;
  const bl = outgoing ? radius : join, br = outgoing ? join : radius;
  const x = 8, right = x + width;
  const bottomRight = outgoing && !joinedAfter
    ? `V ${height - 10} C ${right} ${height - 5} ${right + 3} ${height - 1} ${right + 8} ${height}`
    : `V ${height - br} A ${br} ${br} 0 0 1 ${right - br} ${height}`;
  const bottomLeft = !outgoing && !joinedAfter
    ? `H 0 C 5 ${height - 1} ${x} ${height - 5} ${x} ${height - 10}`
    : `H ${x + bl} A ${bl} ${bl} 0 0 1 ${x} ${height - bl}`;
  return `M ${x + tl} 0 H ${right - tr} A ${tr} ${tr} 0 0 1 ${right} ${tr} ${bottomRight} ${bottomLeft} V ${tl} A ${tl} ${tl} 0 0 1 ${x + tl} 0 Z`;
}
