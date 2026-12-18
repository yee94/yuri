import type { TextViewDocument } from 'nsh/base';
import { filePathFromUri } from './attachments';
import { COMPOSER_TRIGGER_ICON_SLOT, stripComposerTriggerIconSlot } from '../ui/src/composer/inline-visual';
import { parseSessionMentionInstruction, stripSessionMentionInstruction } from '../ui/src/composer/session-mention-display';
import { buildMessageReferenceParts } from '../ui/src/lib/messages/references/detect';
import { buildCitationHintsFromParts } from '../ui/src/lib/messages/references/citations';
import type { MessageReferenceDecoration, MessageReferenceDetectContext } from '../ui/src/lib/messages/references/types';
import type { Part } from '../ui/src/lib/opencode/v2-types';

export const nativeReferenceNode = 'yuri-reference';

export type NativeMessageReferenceSession = {
  readonly id: string;
  readonly title?: string;
  readonly directory?: string;
};

export type NativeMessageReferenceOptions = {
  /** Local session catalog fallback when a message has no embedded session-mention card (matching Web UserTextPart). */
  sessions?: readonly NativeMessageReferenceSession[];
  /** OpenCode 2 keeps agent attachments beside the text instead of as parts. */
  agents?: unknown;
  /** The message's own skill attachments confirm bare `@name` / `/name` tokens. */
  skills?: unknown;
};

/** Path spellings of sent file parts that the text actually mentions, so spaced and extensionless paths highlight. */
function confirmedFilePaths(parts: readonly Part[], text: string): Set<string> | undefined {
  if (!text.includes('@')) return undefined;
  let paths: Set<string> | undefined;
  for (const part of parts) {
    if (part.type !== 'file') continue;
    const file = part as { url?: unknown; uri?: unknown; source?: { uri?: unknown } };
    const url = [file.url, file.uri, file.source?.uri].find((value): value is string => typeof value === 'string' && value.startsWith('file:'));
    if (!url) continue;
    const segments = filePathFromUri(url).replace(/\/+$/, '').split('/');
    for (let index = 0; index < segments.length; index++) {
      const suffix = segments.slice(index).join('/');
      if (!suffix) continue;
      for (const path of [`${suffix}/`, suffix]) if (text.includes(`@${path}`)) (paths ??= new Set()).add(path);
    }
  }
  return paths;
}

function mergeSessionFallback(
  byId: Map<string, { sessionId: string; sessionLabel: string; directory?: string }>,
  visibleText: string,
  sessions: readonly NativeMessageReferenceSession[] | undefined,
): Map<string, string> | undefined {
  if (!sessions || !visibleText.includes('@')) return undefined;
  let sessionTitles: Map<string, string> | undefined;
  const wantsCanonicalTitles = visibleText.includes('@session:');
  for (const session of sessions) {
    const title = typeof session.title === 'string' ? session.title.trim() : '';
    if (!title) continue;
    if (wantsCanonicalTitles) {
      sessionTitles ??= new Map();
      sessionTitles.set(session.id, title);
    }
    const existing = byId.get(session.id);
    if (existing) {
      if (!existing.directory && session.directory) {
        byId.set(session.id, { ...existing, directory: session.directory });
      }
      continue;
    }
    if (visibleText.includes(`@${title}`) || visibleText.includes(`@${COMPOSER_TRIGGER_ICON_SLOT}${title}`)) {
      byId.set(session.id, {
        sessionId: session.id,
        sessionLabel: title,
        ...(session.directory ? { directory: session.directory } : {}),
      });
    }
  }
  return sessionTitles;
}

export function stripNativeSessionMentionInstruction(text: string): string {
  return stripSessionMentionInstruction(text);
}

export function nativeSessionMentionsFromText(
  rawText: string,
  visibleText: string,
  sessions?: readonly NativeMessageReferenceSession[],
): Pick<MessageReferenceDetectContext, 'sessionMentions' | 'sessionTitles'> {
  const byId = new Map<string, { sessionId: string; sessionLabel: string; directory?: string }>();
  for (const context of parseSessionMentionInstruction(rawText)) {
    byId.set(context.id, {
      sessionId: context.id,
      sessionLabel: context.title || context.id,
      ...(context.directory ? { directory: context.directory } : {}),
    });
  }
  const sessionTitles = mergeSessionFallback(byId, visibleText, sessions);
  return {
    ...(byId.size > 0 ? { sessionMentions: Array.from(byId.values()) } : {}),
    ...(sessionTitles && sessionTitles.size > 0 ? { sessionTitles } : {}),
  };
}

/** Session-only reference context for Assistant contact bubbles (never highlights arbitrary file/agent tokens). */
export function nativeAssistantSessionReferenceContext(
  visibleText: string,
  sessions?: readonly NativeMessageReferenceSession[],
): MessageReferenceDetectContext | undefined {
  if (!visibleText.includes('@session:')) return undefined;
  const sessionTitles = new Map<string, string>();
  for (const session of sessions ?? []) {
    const title = typeof session.title === 'string' ? session.title.trim() : '';
    if (title) sessionTitles.set(session.id, title);
  }
  return {
    ...(sessionTitles.size > 0 ? { sessionTitles } : {}),
    allowPathHeuristics: false,
  };
}

/** Same durable tags, citations and confirmed mentions as the Web message renderer. */
export function nativeMessageReferenceContext(
  parts: readonly Part[],
  text: string,
  options?: NativeMessageReferenceOptions,
): MessageReferenceDetectContext {
  const hints = buildCitationHintsFromParts(parts, text);
  const sessionById = new Map<string, { sessionId: string; sessionLabel: string; directory?: string }>();
  let agentNames: Set<string> | undefined;
  const attached = Array.isArray(options?.agents) ? options.agents.map(agent => ({ ...(agent as object), type: 'agent' })) : [];
  for (const part of [...parts, ...attached as Part[]]) {
    if (part.type === 'text') {
      const partText = (part as { text?: unknown }).text;
      if (typeof partText !== 'string') continue;
      for (const context of parseSessionMentionInstruction(partText)) {
        sessionById.set(context.id, {
          sessionId: context.id,
          sessionLabel: context.title || context.id,
          ...(context.directory ? { directory: context.directory } : {}),
        });
      }
      continue;
    }
    if (part.type === 'agent') {
      const candidate = part as { name?: unknown; source?: { value?: unknown } };
      const name = typeof candidate.name === 'string' ? candidate.name.trim() : '';
      if (!name) continue;
      agentNames ??= new Set();
      agentNames.add(name.toLowerCase());
      const rawValue = typeof candidate.source?.value === 'string' ? candidate.source.value.trim().replace(/^@/, '') : '';
      if (rawValue) agentNames.add(rawValue.toLowerCase());
    }
  }
  const sessionTitles = mergeSessionFallback(sessionById, text, options?.sessions);
  const skillNames = Array.isArray(options?.skills) ? options.skills.flatMap(skill => { const name = (skill as { name?: unknown }).name; return typeof name === 'string' && name ? [name] : []; }) : [];
  const filePaths = confirmedFilePaths(parts, text);
  return {
    ...(filePaths ? { filePaths } : {}),
    ...(skillNames.length ? { skillNames: new Set(skillNames) } : {}),
    citationIcons: hints.icons,
    citationDisplayNames: hints.displayNames,
    ...(sessionById.size > 0 ? { sessionMentions: Array.from(sessionById.values()) } : {}),
    ...(sessionTitles && sessionTitles.size > 0 ? { sessionTitles } : {}),
    ...(agentNames && agentNames.size > 0 ? { agentNames } : {}),
    allowPathHeuristics: true,
  };
}

/** Decorate prose after Markdown parsing; code, URLs and image sources remain literal. */
export function decorateNativeMessageDocument(document: TextViewDocument, context: MessageReferenceDetectContext): TextViewDocument {
  const visit = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.flatMap(item => {
      if (item?.type === 'text' && typeof item.text === 'string') {
        const parts = buildMessageReferenceParts(item.text, context);
        if (parts) return parts.map(part => part.type === 'text' ? { type: 'text', text: part.text } : {
          type: 'custom', name: nativeReferenceNode, text: part.span.raw, data: part.decoration,
        });
      }
      return [visit(item)];
    });
    if (!value || typeof value !== 'object') return value;
    const node = value as Record<string, unknown>;
    if (['code', 'codeBlock', 'image', 'link', 'math', 'custom'].includes(String(node.type))) return value;
    return Object.fromEntries(Object.entries(node).map(([key, field]) => [key, Array.isArray(field) ? visit(field) : field]));
  };
  return visit(document) as TextViewDocument;
}

export function nativeReferencePath(decoration: MessageReferenceDecoration, rawText?: string): string | undefined {
  if (decoration.kind === 'file') return decoration.path;
  if (decoration.kind !== 'image' && decoration.kind !== 'attachment') return undefined;
  const value = rawText?.startsWith('[') && rawText.endsWith(']')
    ? stripComposerTriggerIconSlot(rawText.slice(1, -1)).trim() : decoration.label;
  return /[\\/]/.test(value) ? filePathFromUri(value) : undefined;
}

export function nativeReferenceLabel(decoration: MessageReferenceDecoration): string {
  const path = decoration.kind === 'file' ? decoration.path : undefined;
  const absoluteFile = path && /^(?:[\\/]|[A-Za-z]:[\\/])/.test(path) && !/[\\/]$/.test(path);
  if (decoration.kind === 'image' || decoration.kind === 'attachment' || absoluteFile) {
    const name = (path ?? decoration.label).split(/[\\/]/).pop() || decoration.label;
    const chars = Array.from(name);
    return chars.length > 30 ? `${chars.slice(0, 16).join('')}…${chars.slice(-10).join('')}` : name;
  }
  return decoration.kind === 'skill' || decoration.kind === 'command' || decoration.kind === 'agent' || decoration.kind === 'file'
    ? decoration.label.replace(/^[@/]/, '')
    : decoration.label;
}
