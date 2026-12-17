import type { ViewRef } from 'nsh';
import type { TextViewDocument } from 'nsh/base';
import { filterVisibleParts } from '../ui/src/components/chat/message/partUtils';
import { normalizeUserDisplayParts } from '../ui/src/components/chat/message/normalizeUserDisplayParts';
import { splitQuotedConversationMessage } from '../ui/src/stores/composerQuotes';
import { text as readText } from './model';
import { contactParts, nativeMessageEntry, type NativeBodyRow } from './transcript-body-model';
import {
  countLiteralMatches,
  createLiteralSearchPattern,
  extractTextViewDocumentSearchSegments,
} from './transcript-search-document';

export interface TranscriptSearchHit { rowKey: string; rowIndex: number; messageID: string; occurrence: number; }

export interface TranscriptSearchDetailedHit extends TranscriptSearchHit {
  /** Authoritative `NativeBodyPart.key` matching `transcript-body.tsx`. */
  partKey: string;
  /** 0-based occurrence index inside `partKey` for exact active highlight & anchor placement. */
  partOccurrence: number;
}

export interface TranscriptPartSearchHighlight {
  query: string;
  /** 0-based occurrence within this part that is currently active, or `null` for ordinary highlights only. */
  activeOccurrence: number | null;
  anchorKey?: string;
  onAnchor?: (view: ViewRef | null, key: string) => void;
}

export interface TranscriptRowSearchHighlight {
  query: string;
  isActiveRow: boolean;
  activePartKey?: string;
  activeMessageID?: string;
  activePartOccurrence?: number;
  anchorKey?: string;
  onAnchor?: (view: ViewRef | null, key: string) => void;
}

export function makeTranscriptFindAnchorKey(
  rowKey: string,
  partKey: string,
  partOccurrence: number,
  navigationRevision: number,
): string {
  return `${rowKey}\0${partKey}\0${partOccurrence}\0${navigationRevision}`;
}

function searchableMessageText(message: NativeBodyRow['messages'][number]): string {
  if (message.role === 'compaction') return '';
  const entry = nativeMessageEntry(message), parts = filterVisibleParts(entry.info.role === 'user' ? normalizeUserDisplayParts(entry.parts) : entry.parts);
  return parts.flatMap(p => {
    if (p.type !== 'text' || p.ignored) return [];
    const shell = (p as { shellAction?: { command?: string; output?: string } }).shellAction;
    return [typeof p.text === 'string' && p.text, shell?.command && shell.command !== p.text && shell.command, shell?.output].filter(Boolean) as string[];
  }).join('\n');
}

/** Visible searchable text of a rendered transcript row. */
export const searchableRowText = (row: NativeBodyRow): string => row.messages.map(searchableMessageText).filter(Boolean).join('\n');

/**
 * Scan forward List rows in reading order, using their native indices for `scrollToIndex`.
 */
export function searchTranscriptRows(rows: readonly NativeBodyRow[], query: string): TranscriptSearchHit[] {
  const pattern = createLiteralSearchPattern(query);
  if (!pattern) return [];
  const hits: TranscriptSearchHit[] = [];
  rows.forEach((row, rowIndex) => {
    for (const message of row.messages) {
      const text = searchableMessageText(message);
      if (!text) continue;
      pattern.lastIndex = 0;
      for (let occurrence = 0; pattern.exec(text) !== null; occurrence++) hits.push({ rowKey: row.key, rowIndex, messageID: message.id, occurrence });
    }
  });
  return hits;
}

const PARSED_SEGMENTS_CACHE_MAX = 512;
const parsedSegmentsByParser = new WeakMap<(markdown: string) => TextViewDocument | null, Map<string, string[]>>();

function getMarkdownSearchSegments(
  markdown: string,
  parseMarkdown?: (markdown: string) => TextViewDocument | null,
): string[] {
  if (!markdown) return [];
  if (!parseMarkdown) return [markdown];
  let cache = parsedSegmentsByParser.get(parseMarkdown);
  if (!cache) {
    cache = new Map();
    parsedSegmentsByParser.set(parseMarkdown, cache);
  }
  const hit = cache.get(markdown);
  if (hit) {
    cache.delete(markdown);
    cache.set(markdown, hit);
    return hit;
  }
  let segments: string[];
  try {
    const doc = parseMarkdown(markdown);
    segments = doc ? extractTextViewDocumentSearchSegments(doc) : [markdown];
  } catch {
    segments = [markdown];
  }
  cache.set(markdown, segments);
  if (cache.size > PARSED_SEGMENTS_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return segments;
}

function countPartMatches(
  rawText: string,
  query: string,
  isUserConversationText: boolean,
  parseMarkdown?: (markdown: string) => TextViewDocument | null,
  shell?: { command?: string; output?: string },
): number {
  let count = 0;
  if (shell) {
    if (rawText) count += countLiteralMatches(rawText, query);
    if (shell.command && shell.command !== rawText) count += countLiteralMatches(shell.command, query);
    if (shell.output) count += countLiteralMatches(shell.output, query);
    return count;
  }
  if (!rawText) return 0;
  if (isUserConversationText) {
    const quoted = splitQuotedConversationMessage(rawText);
    if (quoted) {
      for (let i = 0; i < quoted.quotes.length; i++) {
        count += countLiteralMatches(quoted.quotes[i]!, query);
      }
      if (quoted.body.trim()) {
        const bodySegments = getMarkdownSearchSegments(quoted.body, parseMarkdown);
        for (let i = 0; i < bodySegments.length; i++) {
          count += countLiteralMatches(bodySegments[i]!, query);
        }
      }
      return count;
    }
  }
  const segments = getMarkdownSearchSegments(rawText, parseMarkdown);
  for (let i = 0; i < segments.length; i++) {
    count += countLiteralMatches(segments[i]!, query);
  }
  return count;
}

/**
 * Scan loaded transcript rows in chronological reading order, yielding per-part occurrences
 * aligned with `NativeTranscriptBody` & `highlightTextViewDocument`.
 */
export function searchTranscriptDetailed(
  rows: readonly NativeBodyRow[],
  query: string,
  options?: {
    contact?: boolean;
    parseMarkdown?: (markdown: string) => TextViewDocument | null;
  },
): TranscriptSearchDetailedHit[] {
  if (!query.trim()) return [];
  const hits: TranscriptSearchDetailedHit[] = [];
  const isContact = options?.contact === true;
  const parseMarkdown = options?.parseMarkdown;

  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    const row = rows[rowIndex]!;
    if (isContact) {
      const message = row.head;
      if (message.error) continue;
      let messageOccurrence = 0;
      const parts = contactParts(message);
      for (let pIdx = 0; pIdx < parts.length; pIdx++) {
        const part = parts[pIdx]!;
        if (part.source.type !== 'text') continue;
        const raw = readText(part.source.text);
        const isOutgoingPlain = message.role === 'user' && message.contextRaw?.role !== 'peer';
        const partHits = isOutgoingPlain
          ? countLiteralMatches(raw, query)
          : countPartMatches(raw, query, false, parseMarkdown);
        for (let partOccurrence = 0; partOccurrence < partHits; partOccurrence++) {
          hits.push({
            rowKey: row.key,
            rowIndex,
            messageID: message.id,
            partKey: part.key,
            occurrence: messageOccurrence++,
            partOccurrence,
          });
        }
      }
      continue;
    }

    for (let mIdx = 0; mIdx < row.messages.length; mIdx++) {
      const message = row.messages[mIdx]!;
      if (message.role === 'compaction') continue;
      const entry = nativeMessageEntry(message);
      const isUser = entry.info.role === 'user';
      const parts = filterVisibleParts(isUser ? normalizeUserDisplayParts(entry.parts) : entry.parts);
      let messageOccurrence = 0;
      for (let pIdx = 0; pIdx < parts.length; pIdx++) {
        const p = parts[pIdx]!;
        if (p.type !== 'text' || p.ignored) continue;
        const raw = typeof p.text === 'string' ? p.text : '';
        const shell = (p as { shellAction?: { command?: string; output?: string } }).shellAction;
        const partHits = countPartMatches(raw, query, isUser && !shell, parseMarkdown, shell);
        for (let partOccurrence = 0; partOccurrence < partHits; partOccurrence++) {
          hits.push({
            rowKey: row.key,
            rowIndex,
            messageID: message.id,
            partKey: p.id,
            occurrence: messageOccurrence++,
            partOccurrence,
          });
        }
      }
    }
  }
  return hits;
}

/**
 * Projects detailed hits into a sparse `rowKey -> TranscriptRowSearchHighlight` map so
 * non-matching rows receive `undefined` and skip re-parsing/re-rendering entirely.
 */
export function buildRowSearchHighlightMap(
  hits: readonly TranscriptSearchDetailedHit[],
  query: string,
  activeIndex: number,
  navigationRevision: number,
  onAnchor?: (view: ViewRef | null, key: string) => void,
): ReadonlyMap<string, TranscriptRowSearchHighlight> {
  const map = new Map<string, TranscriptRowSearchHighlight>();
  if (!query.trim() || hits.length === 0) return map;
  const clampedActive = Math.min(Math.max(0, activeIndex), hits.length - 1);
  const activeHit = hits[clampedActive] ?? null;

  for (let i = 0; i < hits.length; i++) {
    const hit = hits[i]!;
    if (map.has(hit.rowKey)) continue;
    if (activeHit && hit.rowKey === activeHit.rowKey) {
      map.set(hit.rowKey, {
        query,
        isActiveRow: true,
        activePartKey: activeHit.partKey,
        activeMessageID: activeHit.messageID,
        activePartOccurrence: activeHit.partOccurrence,
        anchorKey: makeTranscriptFindAnchorKey(
          activeHit.rowKey,
          activeHit.partKey,
          activeHit.partOccurrence,
          navigationRevision,
        ),
        onAnchor,
      });
    } else {
      map.set(hit.rowKey, {
        query,
        isActiveRow: false,
      });
    }
  }
  return map;
}

export const stepTranscriptSearchIndex = (current: number, total: number, delta: -1 | 1): number =>
  total <= 0 ? 0 : (Math.min(Math.max(0, current), total - 1) + delta + total) % total;
