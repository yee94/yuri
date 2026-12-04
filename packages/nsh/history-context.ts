import type { Message } from './model';

export function isAuthoredUser(row: Message) {
  return row.role === 'user' && row.projectionInfo?.nativeType === 'user'
    && !row.content?.some(part => part.type === 'subtask' || part.type === 'compaction')
    && (!row.content?.length || !row.content.every(part => part.synthetic === true));
}

function textHeight(text: string, remainingHeight: number) {
  const columnsPerLine = 40;
  const lineHeight = 22;
  const requiredLines = Math.max(1, Math.ceil(remainingHeight / lineHeight));
  let lines = 0, columns = 0;
  // Only inspect enough text to answer the threshold question, even with large whitespace runs.
  const end = Math.min(text.length, requiredLines * columnsPerLine * 4);
  for (let index = 0; index < end && lines < requiredLines; index++) {
    const code = text.codePointAt(index)!;
    if (code === 10) {
      if (columns) lines++;
      columns = 0;
      continue;
    }
    if (code <= 32 && !columns) continue;
    const wide = (code >= 0x2e80 && code <= 0x9fff) || (code >= 0xac00 && code <= 0xd7af)
      || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xff01 && code <= 0xff60) || code >= 0x1f000;
    const width = wide ? 2 : 1;
    if (columns + width > columnsPerLine) {
      lines++;
      columns = 0;
    }
    columns += width;
    if (code > 0xffff) index++;
  }
  return Math.min(requiredLines, lines + Number(columns > 0)) * lineHeight;
}

function bodyHeight(message: Message, remainingHeight: number, assistantTail: boolean) {
  if (!message.content?.length) return textHeight(message.text, remainingHeight);
  if (assistantTail) {
    // Activity keeps earlier text folded. Only the last visible text part can appear below it.
    for (let index = message.content.length - 1; index >= 0; index--) {
      const part = message.content[index]!;
      if (part.type === 'text' && part.synthetic !== true && typeof part.text === 'string') {
        const height = textHeight(part.text, remainingHeight);
        if (height) return height;
      }
      if (part.type === 'tool' || part.type === 'reasoning' || part.type === 'file' || part.type === 'agent' || part.type === 'subtask') break;
    }
    return 0;
  }
  let height = 0;
  for (const part of message.content) {
    if (part.type !== 'text' || part.synthetic === true || typeof part.text !== 'string') continue;
    height += textHeight(part.text, remainingHeight - height);
    if (height >= remainingHeight) break;
  }
  return height;
}

export function hasEnoughInitialContext(presented: readonly Message[], { minHeight }: { minHeight: number }) {
  let height = 0, authoredUsers = 0;
  let assistantGroup = false, toolRun = false, toolHeight = 0, fileCount = 0, hasCard = false, hasCompaction = false;
  // Start at the visible tail so a full retained window can reach the threshold early.
  for (let index = presented.length - 1; index >= 0; index--) {
    const row = presented[index]!;
    const authored = isAuthoredUser(row);
    if (authored && ++authoredUsers >= 3) return true;
    if (height < minHeight) {
      const assistantTail = row.role === 'assistant' && !assistantGroup;
      if (row.role !== 'assistant' || !assistantGroup) {
        assistantGroup = row.role === 'assistant';
        toolRun = false; toolHeight = 0; fileCount = 0; hasCard = false; hasCompaction = false;
        if (assistantGroup || authored) height += 60;
      }
      if (authored || assistantGroup) {
        if ((authored || assistantTail) && height < minHeight) height += bodyHeight(row, minHeight - height, assistantTail);
        if (assistantGroup) {
          const hasTools = row.tools.length > 0;
          // Consecutive tool steps can collapse into one row, with a shared cap for separated groups.
          if (hasTools && !toolRun && toolHeight < 128) {
            toolHeight += 32;
            height += 32;
          }
          toolRun = hasTools && !row.text;
        }
        const files = Math.min(2 - fileCount, row.files.length);
        fileCount += files;
        height += files * 56;
        if (!hasCard && row.cards.some(part => part.type === 'card')) { hasCard = true; height += 148; }
        if (!hasCompaction && row.cards.some(part => part.type === 'compaction')) { hasCompaction = true; height += 44; }
      } else if (row.role === 'compaction') height += 44;
    }
    if (authoredUsers > 0 && height >= minHeight) return true;
  }
  return false;
}
