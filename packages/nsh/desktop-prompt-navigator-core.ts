import { shake } from 'radashi';
import type { Part } from '../ui/src/lib/opencode/v2-types';
import { getFullText } from '../ui/src/components/chat/lib/messagePreview';
import { findShellCommandForMessage, isUserShellMarkerMessage } from '../ui/src/components/chat/lib/shellBridge';
import { normalizeUserDisplayParts } from '../ui/src/components/chat/message/normalizeUserDisplayParts';
import { detectMessageReferences } from '../ui/src/lib/messages/references/detect';
import { isFullySyntheticMessage } from '../ui/src/lib/messages/synthetic';
import { resolveDesktopChatColumnLeft } from './desktop-chat-layout';
import { nativeMessageReferenceContext, type NativeMessageReferenceSession } from './message-references';
import type { Message } from './model';
import { nativeMessageEntry, type NativeBodyRow } from './transcript-body-model';

export const PROMPT_NAV_PREVIEW_MAX_CHARS = 160;
export const PROMPT_NAV_REPLY_MAX_CHARS = 600;
export const PROMPT_NAV_GUTTER_WIDTH_PX = 28;
export const PROMPT_NAV_GUTTER_NARROW_WIDTH_PX = 12;
export const PROMPT_NAV_GUTTER_LEFT_OFFSET_PX = 6;
export const PROMPT_NAV_MAX_VISIBLE_TICKS = 30;
export const PROMPT_NAV_TICK_PITCH_PX = 12;
const PROMPT_NAV_EDGE_ZONE_PX = 18;
export const PROMPT_NAV_CAROUSEL_INTERVAL_MS = 80;
export const PROMPT_NAV_TICK_OVERSCAN = 4;
export const PROMPT_NAV_TICK_BASE_WIDTH_PX = 10;
export const PROMPT_NAV_TICK_ACTIVE_WIDTH_PX = 14;
export const PROMPT_NAV_TICK_FOCUS_WIDTH_PX = 20;
const PROMPT_NAV_PANEL_WHEEL_STEP_PX = 48;
export const PROMPT_NAV_PANEL_HIDE_DELAY_MS = 160;

// Codex-style proximity wave: the highlighted tick stretches, neighbours taper off.
const PROXIMITY_FALLOFF = [1, 0.6, 0.35, 0.15] as const;

export type DesktopPromptEntry = Readonly<{
  turnId: string;
  rowKey: string;
  parts: Part[];
  sourceParts: Part[];
  rawText: string;
  plainPreview: string;
  replyPreview?: string;
}>;

export type DesktopPromptNavigatorModel = Readonly<{
  entries: readonly DesktopPromptEntry[];
  rowKeyToTurnId: ReadonlyMap<string, string>;
  entryByTurnId: ReadonlyMap<string, DesktopPromptEntry>;
}>;

export const EMPTY_PROMPT_NAVIGATOR_MODEL: DesktopPromptNavigatorModel = Object.freeze({
  entries: [],
  rowKeyToTurnId: new Map<string, string>(),
  entryByTurnId: new Map<string, DesktopPromptEntry>(),
});

function buildPlainPreview(sourceParts: Part[], rawText: string, sessions?: readonly NativeMessageReferenceSession[]): string {
  const context = nativeMessageReferenceContext(sourceParts, rawText, sessions ? { sessions } : undefined);
  const references = detectMessageReferences(rawText, {
    citationIcons: context.citationIcons,
    sessionMentions: context.sessionMentions,
    sessionTitles: context.sessionTitles,
    agentNames: context.agentNames,
  });
  const segments: string[] = [];
  let cursor = 0;
  for (const reference of references) {
    segments.push(rawText.slice(cursor, reference.start));
    cursor = reference.end;
  }
  segments.push(rawText.slice(cursor));
  const preview = segments.join(' ').replace(/\s+/g, ' ').trim();
  return preview.length > PROMPT_NAV_PREVIEW_MAX_CHARS
    ? `${preview.slice(0, PROMPT_NAV_PREVIEW_MAX_CHARS)}…`
    : preview;
}

/**
 * Projects rendered desktop transcript messages + rows into prompt navigator entries,
 * matching Web/Electron `ChatViewport` + `PromptNavigatorRail` semantics:
 * - Excludes fully synthetic user injections (loop continuations, plan-mode prompts).
 * - Preserves shell-mode markers as `$ <command>` / `/shell`.
 * - Strips inline chip/file references from plain-text labels while keeping rich `parts` for preview.
 * - Maps every `<List>` row key (both user rows and grouped assistant rows) to its owning prompt turn.
 */
export function buildDesktopPromptNavigatorModel(
  messages: readonly Message[],
  rows: readonly NativeBodyRow[],
  sessions?: readonly NativeMessageReferenceSession[],
): DesktopPromptNavigatorModel {
  if (messages.length === 0 || rows.length === 0) {
    return EMPTY_PROMPT_NAVIGATOR_MODEL;
  }

  const adapted = messages.map(nativeMessageEntry);
  const partsByTurnId = new Map<string, Part[]>();
  const sourcePartsByTurnId = new Map<string, Part[]>();
  const orderedTurnIds: string[] = [];

  for (let index = 0; index < adapted.length; index += 1) {
    const entry = adapted[index]!;
    if (entry.info.role !== 'user') continue;
    const turnId = entry.info.id;
    if (!turnId) continue;

    if (isUserShellMarkerMessage(entry)) {
      const command = findShellCommandForMessage(adapted, index) ?? '';
      const parts = [{ type: 'text', text: command ? `$ ${command}` : '/shell' } as Part];
      partsByTurnId.set(turnId, parts);
      sourcePartsByTurnId.set(turnId, parts);
      orderedTurnIds.push(turnId);
      continue;
    }

    if (isFullySyntheticMessage(entry.parts)) {
      continue;
    }

    const displayParts = normalizeUserDisplayParts(entry.parts);
    if (displayParts.length === 0) {
      continue;
    }

    partsByTurnId.set(turnId, displayParts);
    sourcePartsByTurnId.set(turnId, entry.sourceParts ?? entry.parts);
    orderedTurnIds.push(turnId);
  }

  if (orderedTurnIds.length === 0) {
    return EMPTY_PROMPT_NAVIGATOR_MODEL;
  }

  // Map every message (user & assistant) to its owning real prompt, and collect the latest reply excerpt.
  const owners = new Map<string, string>();
  const replies = new Map<string, string>();
  let currentPrompt: string | undefined;

  for (const entry of adapted) {
    const id = entry.info.id;
    if (!id) continue;
    if (entry.info.role === 'user') {
      if (partsByTurnId.has(id)) currentPrompt = id;
      if (currentPrompt) owners.set(id, currentPrompt);
      continue;
    }
    const parentId = typeof (entry.info as { parentID?: unknown }).parentID === 'string'
      ? (entry.info as { parentID: string }).parentID
      : undefined;
    const owner = (parentId ? owners.get(parentId) : undefined) ?? currentPrompt;
    if (!owner) continue;
    owners.set(id, owner);
    const replyText = getFullText(entry.parts).trim();
    if (replyText) {
      replies.set(owner, replyText.slice(0, PROMPT_NAV_REPLY_MAX_CHARS));
    }
  }

  // Bind `<List>` row keys to owning prompt turnIds, and find the first rowKey for each prompt.
  const rowKeyToTurnId = new Map<string, string>();
  const firstRowKeyByTurnId = new Map<string, string>();

  for (const row of rows) {
    let owner: string | undefined;
    if (row.turn?.turnId && partsByTurnId.has(row.turn.turnId)) {
      owner = row.turn.turnId;
    }
    if (!owner) {
      owner = owners.get(row.head.id);
    }
    if (!owner) {
      for (const msg of row.messages) {
        const candidate = owners.get(msg.id);
        if (candidate) {
          owner = candidate;
          break;
        }
      }
    }
    if (!owner) continue;
    rowKeyToTurnId.set(row.key, owner);

    if (!firstRowKeyByTurnId.has(owner)) {
      firstRowKeyByTurnId.set(owner, row.key);
    } else if (row.head.id === owner || row.messages.some(m => m.id === owner)) {
      // Prefer the exact row that contains the user prompt message itself.
      firstRowKeyByTurnId.set(owner, row.key);
    }
  }

  const entries: DesktopPromptEntry[] = [];
  const entryByTurnId = new Map<string, DesktopPromptEntry>();

  for (const turnId of orderedTurnIds) {
    const rowKey = firstRowKeyByTurnId.get(turnId);
    const parts = partsByTurnId.get(turnId);
    if (!rowKey || !parts) continue;
    const sourceParts = sourcePartsByTurnId.get(turnId) ?? parts;
    const rawText = getFullText(parts);
    const replyPreview = replies.get(turnId);
    const promptEntry: DesktopPromptEntry = shake({
      turnId,
      rowKey,
      parts,
      sourceParts,
      rawText,
      plainPreview: buildPlainPreview(sourceParts, rawText, sessions),
      replyPreview: replyPreview || undefined,
    });
    entries.push(promptEntry);
    entryByTurnId.set(turnId, promptEntry);
  }

  if (entries.length === 0) {
    return EMPTY_PROMPT_NAVIGATOR_MODEL;
  }

  return { entries, rowKeyToTurnId, entryByTurnId };
}

export function resolvePromptTickWidth(
  index: number,
  highlightedIndex: number | null,
  isActive: boolean,
): number {
  const base = isActive ? PROMPT_NAV_TICK_ACTIVE_WIDTH_PX : PROMPT_NAV_TICK_BASE_WIDTH_PX;
  if (highlightedIndex === null) {
    return base;
  }
  const distance = Math.abs(index - highlightedIndex);
  const factor = PROXIMITY_FALLOFF[distance] ?? 0;
  return Math.round(base + (PROMPT_NAV_TICK_FOCUS_WIDTH_PX - base) * factor);
}

export function resolvePromptWindowStart(
  currentStart: number,
  totalCount: number,
  targetIndex: number,
  mode: 'center' | 'contain',
): number {
  const visibleCount = Math.min(totalCount, PROMPT_NAV_MAX_VISIBLE_TICKS);
  const maxStart = Math.max(0, totalCount - visibleCount);
  const clampedStart = Math.max(0, Math.min(currentStart, maxStart));
  if (visibleCount <= 0 || targetIndex < 0) return clampedStart;
  const clampedTarget = Math.max(0, Math.min(totalCount - 1, targetIndex));
  if (mode === 'center') {
    return Math.max(0, Math.min(maxStart, clampedTarget - Math.floor(visibleCount / 2)));
  }
  if (clampedTarget < clampedStart) {
    return clampedTarget;
  }
  if (clampedTarget >= clampedStart + visibleCount) {
    return Math.min(maxStart, clampedTarget - visibleCount + 1);
  }
  return clampedStart;
}

export function resolvePromptPrependAdjustment(
  prevFirstTurnId: string | undefined,
  prevLength: number,
  entries: readonly DesktopPromptEntry[],
  windowStart: number,
  highlightedIndex: number | null,
): { shifted: boolean; windowStart: number; highlightedIndex: number | null } {
  const added = entries.length - prevLength;
  if (added > 0 && prevLength > 0 && prevFirstTurnId && entries[0]?.turnId !== prevFirstTurnId) {
    return {
      shifted: true,
      windowStart: windowStart + added,
      highlightedIndex: highlightedIndex === null ? null : highlightedIndex + added,
    };
  }
  return { shifted: false, windowStart, highlightedIndex };
}

export function resolvePromptRelativeIndex(localY: number, visibleCount: number): number | null {
  if (visibleCount <= 0 || !Number.isFinite(localY)) return null;
  const raw = Math.floor(localY / PROMPT_NAV_TICK_PITCH_PX);
  return Math.max(0, Math.min(visibleCount - 1, raw));
}

export function resolvePromptCarouselDirection(
  localY: number,
  gutterHeight: number,
  hasMoreAbove: boolean,
  hasMoreBelow: boolean,
): -1 | 0 | 1 {
  if (!Number.isFinite(localY) || !(gutterHeight > 0)) return 0;
  if (localY <= PROMPT_NAV_EDGE_ZONE_PX && hasMoreAbove) return -1;
  if (localY >= gutterHeight - PROMPT_NAV_EDGE_ZONE_PX && hasMoreBelow) return 1;
  return 0;
}

export function resolvePromptNarrowGutter(
  viewportWidth: number,
  maxColumnWidth: number,
  workStatusReserve = 0,
): boolean {
  if (!(viewportWidth > 0)) return false;
  const columnLeft = resolveDesktopChatColumnLeft(viewportWidth, {
    maxWidth: maxColumnWidth,
    rightReserve: workStatusReserve,
  });
  const fullGutterRight = PROMPT_NAV_GUTTER_LEFT_OFFSET_PX + PROMPT_NAV_GUTTER_WIDTH_PX;
  return columnLeft < fullGutterRight;
}

export function resolvePromptPreviewCardTop(
  tickCenterY: number,
  cardHeight: number,
  gutterTopInPane: number,
  paneHeight: number,
  edgeMargin = 8,
): number {
  const desired = tickCenterY - cardHeight / 2;
  if (!(paneHeight > 0) || !(cardHeight > 0)) return desired;
  const minTop = edgeMargin - gutterTopInPane;
  const maxTop = paneHeight - cardHeight - edgeMargin - gutterTopInPane;
  if (maxTop < minTop) return minTop;
  return Math.max(minTop, Math.min(maxTop, desired));
}

export function resolveActivePromptTurnId(
  entries: readonly DesktopPromptEntry[],
  visibleTurnIds: ReadonlySet<string>,
  followingBottom: boolean,
): string | null {
  if (entries.length === 0) return null;
  if (visibleTurnIds.size > 0) {
    if (followingBottom) {
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        if (visibleTurnIds.has(entries[i]!.turnId)) return entries[i]!.turnId;
      }
    }
    for (let i = 0; i < entries.length; i += 1) {
      if (visibleTurnIds.has(entries[i]!.turnId)) return entries[i]!.turnId;
    }
  }
  return entries[entries.length - 1]!.turnId;
}

export function computeWheelStepDelta(
  deltaY: number,
  deltaMode: 'points' | 'lines',
  remainder: number,
): { steps: number; nextRemainder: number } {
  const scaled = deltaMode === 'lines' ? deltaY * 24 : deltaY;
  const total = remainder + scaled;
  const steps = Math.trunc(total / PROMPT_NAV_PANEL_WHEEL_STEP_PX);
  if (steps === 0) {
    return { steps: 0, nextRemainder: total };
  }
  return { steps, nextRemainder: total - steps * PROMPT_NAV_PANEL_WHEEL_STEP_PX };
}
