import type { Message } from './model';

export const isAuthoredUser = (row: Message) => row.role === 'user' && row.projectionInfo?.nativeType === 'user' && !row.content?.some(p => p.type === 'subtask' || p.type === 'compaction') && (!row.content?.length || !row.content.every(p => p.synthetic === true));

/**
 * Align the desktop transcript's local tail window to an authored user boundary.
 * Never split the latest turn in half: if no authored user falls within the
 * bounded lookback or trailing slice, keep scanning backward so the latest turn
 * retains its opening user message (required for turn duration, TPS, and diffs).
 */
export function resolveDesktopWindowedStartIndex(all: readonly Message[], limit: number, session: boolean): number {
  if (all.length <= limit) return 0;
  let start = all.length - limit;
  if (session) {
    const earliestSearch = Math.max(0, start - 32);
    let aligned = -1;
    for (let i = start; i >= earliestSearch; i--) {
      if (isAuthoredUser(all[i]!)) { aligned = i; break; }
    }
    if (aligned < 0) {
      for (let i = start + 1; i < all.length; i++) {
        if (isAuthoredUser(all[i]!)) { aligned = i; break; }
      }
    }
    if (aligned < 0) {
      for (let i = earliestSearch - 1; i >= 0; i--) {
        if (isAuthoredUser(all[i]!)) { aligned = i; break; }
      }
    }
    if (aligned >= 0) start = aligned;
  }
  return start;
}

/** Cold opens may skip large turns. Live appends must not evict the last displayed turns. */
export function createDesktopHistoryWindow() {
  let start = 0, headID: string | undefined;
  let boundaryID: string | undefined, tailID: string | undefined;
  return (all: readonly Message[], limit: number, session: boolean) => {
    const candidate = resolveDesktopWindowedStartIndex(all, limit, session);
    const boundary = all[candidate]?.id;
    if (session && candidate > start && headID && all[start]?.id === headID) {
      // A streaming text delta cannot advance the window while both boundaries stay put.
      if (boundary && boundary === boundaryID && all.at(-1)?.id === tailID) return start;
      // Keep up to three authored turns already in the window, even when one has many tool steps.
      let turns = 0;
      for (let i = all.length - 1; i >= start; i--) {
        if (isAuthoredUser(all[i]!) && ++turns === 3) {
          start = Math.min(candidate, i);
          break;
        }
      }
    } else {
      start = candidate;
    }
    headID = all[start]?.id;
    boundaryID = boundary;
    tailID = all.at(-1)?.id;
    return start;
  };
}

/**
 * Expand the desktop transcript's local tail window when the user loads older history.
 * Guarantees forward progress across long tool-heavy turns: if a fixed step lands inside
 * a long turn and `resolveDesktopWindowedStartIndex` would snap back to the already
 * visible boundary, advance to the preceding authored-user turn boundary.
 */
export function expandDesktopWindowedTailCount(
  all: readonly Message[],
  currentStart: number,
  currentLimit: number,
  step: number,
  session: boolean,
): number {
  if (all.length === 0 || currentStart <= 0) return Math.max(currentLimit, all.length);
  const clampedStart = Math.min(currentStart, all.length);
  const shown = Math.max(currentLimit, all.length - clampedStart);
  const candidateLimit = Math.min(all.length, shown + Math.max(1, step));
  if (candidateLimit >= all.length) return all.length;

  const resolvedStart = resolveDesktopWindowedStartIndex(all, candidateLimit, session);
  if (resolvedStart < clampedStart) {
    return Math.max(candidateLimit, all.length - resolvedStart);
  }

  if (session) {
    for (let i = clampedStart - 1; i >= 0; i--) {
      if (isAuthoredUser(all[i]!)) {
        return all.length - i;
      }
    }
  }
  return all.length;
}
function textHeight(text: string, remainingHeight: number) {
  const columnsPerLine = 40, lineHeight = 22, requiredLines = Math.max(1, Math.ceil(remainingHeight / lineHeight));
  let lines = 0, columns = 0;
  // Only inspect enough text to answer the threshold question, even with large whitespace runs.
  for (let i = 0, end = Math.min(text.length, requiredLines * columnsPerLine * 4); i < end && lines < requiredLines; i++) {
    const code = text.codePointAt(i)!;
    if (code === 10) { if (columns) lines++; columns = 0; continue; }
    if (code <= 32 && !columns) continue;
    const width = (code >= 0x2e80 && code <= 0x9fff) || (code >= 0xac00 && code <= 0xd7af) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xff01 && code <= 0xff60) || code >= 0x1f000 ? 2 : 1;
    if (columns + width > columnsPerLine) { lines++; columns = 0; }
    columns += width; if (code > 0xffff) i++;
  }
  return Math.min(requiredLines, lines + Number(columns > 0)) * lineHeight;
}
const TAIL_BREAK_TYPES = new Set(['tool', 'reasoning', 'file', 'agent', 'subtask']);
function bodyHeight(message: Message, remainingHeight: number, assistantTail: boolean) {
  if (!message.content?.length) return textHeight(message.text, remainingHeight);
  if (assistantTail) {
    // Activity keeps earlier text folded. Only the last visible text part can appear below it.
    for (let i = message.content.length - 1; i >= 0; i--) {
      const p = message.content[i]!;
      if (p.type === 'text' && p.synthetic !== true && typeof p.text === 'string') { const h = textHeight(p.text, remainingHeight); if (h) return h; }
      if (TAIL_BREAK_TYPES.has(String(p.type))) break;
    }
    return 0;
  }
  let height = 0;
  for (const p of message.content) if (p.type === 'text' && p.synthetic !== true && typeof p.text === 'string') { height += textHeight(p.text, remainingHeight - height); if (height >= remainingHeight) break; }
  return height;
}
export function hasEnoughInitialContext(presented: readonly Message[], { minHeight }: { minHeight: number }) {
  let height = 0, authoredUsers = 0, assistantGroup = false, toolRun = false, toolHeight = 0, fileCount = 0, hasCard = false, hasCompaction = false;
  // Start at the visible tail so a full retained window can reach the threshold early.
  for (let i = presented.length - 1; i >= 0; i--) {
    const row = presented[i]!, authored = isAuthoredUser(row);
    if (authored && ++authoredUsers >= 3) return true;
    if (height < minHeight) {
      const assistantTail = row.role === 'assistant' && !assistantGroup;
      if (row.role !== 'assistant' || !assistantGroup) { assistantGroup = row.role === 'assistant'; toolRun = false; toolHeight = fileCount = 0; hasCard = hasCompaction = false; if (assistantGroup || authored) height += 60; }
      if (authored || assistantGroup) {
        if ((authored || assistantTail) && height < minHeight) height += bodyHeight(row, minHeight - height, assistantTail);
        if (assistantGroup) { const hasTools = row.tools.length > 0; /* Consecutive tool steps can collapse into one row, with a shared cap for separated groups. */ if (hasTools && !toolRun && toolHeight < 128) { toolHeight += 32; height += 32; } toolRun = hasTools && !row.text; }
        const files = Math.min(2 - fileCount, row.files.length); fileCount += files; height += files * 56;
        if (!hasCard && row.cards.some(p => p.type === 'card')) { hasCard = true; height += 148; }
        if (!hasCompaction && row.cards.some(p => p.type === 'compaction')) { hasCompaction = true; height += 44; }
      } else if (row.role === 'compaction') height += 44;
    }
    if (authoredUsers > 0 && height >= minHeight) return true;
  }
  return false;
}
