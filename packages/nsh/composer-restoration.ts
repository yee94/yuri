import { filePathFromUri } from './attachments';
import { attachmentCitationRanges, restoreAttachmentCitations } from './composer-attachments';
import type { NativeReference, ReferenceCandidate } from './composer-references';
import { list, record, text, type Attachment, type Message, type Row } from './model';
import { nativeMessageEntry } from './transcript-body-model';
import { filterVisibleParts } from '../ui/src/components/chat/message/partUtils';
import { normalizeUserDisplayParts } from '../ui/src/components/chat/message/normalizeUserDisplayParts';
import { COMPOSER_TRIGGER_ICON_SLOT } from '../ui/src/composer/inline-visual';
import { parseSessionMentionInstruction, stripSessionMentionInstruction } from '../ui/src/composer/session-mention-display';
import { stripSystemReminders } from '../ui/src/lib/systemReminder';
import { draftComposerSkillIdTokenPattern } from '../ui/src/sync/input-draft-types';

export type RestoredComposer = { text: string; files: Attachment[]; references: NativeReference[] };
export type ComposerRestorationSource = {
  /** Authored text; may still carry the model-only session card and attachment reminders. */
  text: string;
  /** Extra non-authored text (OpenCode 1 synthetic parts) that only contributes session cards. */
  cardText?: string;
  files: Attachment[];
  agents?: readonly Row[];
  directory: string;
  sessions?: readonly { id: string; title?: string }[];
};

type Mention = { token: string; reference: ReferenceCandidate; file?: Attachment };
type Span = Mention & { start: number; end: number };

const REFERENCE_LIMIT = 64;
const BEFORE = /[\s([{"'`,.;:!?（【「『《，。；：！？、]/, AFTER = /[\s)\]}"'`,.;:!?）】」』》，。；：！？、]/;
const DIRECTORY_MIME = /^(?:application\/x-directory|inode\/directory)$/i;
const slashes = (value: string) => value.replace(/\\/g, '/');

/** Oversized images travel as path reminders instead of file parts; bring them back as attachments. */
function reminderAttachments(value: string): Attachment[] {
  return [...value.matchAll(/<system-reminder>\s*Attachment ("(?:[^"\\\r\n]|\\.)*"): ("(?:[^"\\\r\n]|\\.)*")/g)].flatMap(match => {
    try {
      const name = String(JSON.parse(match[1]!)), path = slashes(String(JSON.parse(match[2]!)));
      const uri = `file://${/^[A-Za-z]:/.test(path) ? '/' : ''}${path.split('/').map(p => /^[A-Za-z]:$/.test(p) ? p : encodeURIComponent(p)).join('/')}`;
      const extension = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? 'png';
      return [{ uri, name, mime: `image/${extension === 'jpg' ? 'jpeg' : extension === 'svg' ? 'svg+xml' : extension}` }];
    } catch { return []; }
  });
}

function pathTokens(file: Attachment, directory: string): string[] {
  if (file.kind === 'contact' || !/^file:/i.test(file.uri)) return [];
  const path = slashes(filePathFromUri(file.uri)).replace(/\/+$/, ''), root = slashes(directory).replace(/\/+$/, '');
  const paths = root && path.startsWith(`${root}/`) ? [path, path.slice(root.length + 1)] : [path];
  return paths.filter(Boolean).flatMap(p => [`${p}/`, p, `./${p}`]);
}

function occurrences(value: string, token: string, taken: readonly { start: number; end: number }[]): number[] {
  const found: number[] = [];
  for (let start = value.indexOf(token); start >= 0; start = value.indexOf(token, start + 1)) {
    const end = start + token.length;
    if (start && !BEFORE.test(value[start - 1]!) || end < value.length && !AFTER.test(value[end]!)) continue;
    if (!taken.some(s => s.start < end && s.end > start)) found.push(start);
  }
  return found;
}

/**
 * Rebuilds the composer draft of a sent or queued prompt. Semantics come only from durable
 * evidence (session card, `[skill:]` tag, agent and file parts); plain `@` text stays plain.
 */
export function restoreNativeComposer(source: ComposerRestorationSource): RestoredComposer {
  const reminded = reminderAttachments(source.text).filter(r => !source.files.some(f => f.name === r.name));
  const files = [...source.files, ...reminded];
  const cards = parseSessionMentionInstruction(`${source.text}\n${source.cardText ?? ''}`);
  let body = stripSystemReminders(stripSessionMentionInstruction(source.text))
    .replaceAll(`@${COMPOSER_TRIGGER_ICON_SLOT}`, '@');
  body = restoreAttachmentCitations(body, files);

  const titleOf = (id: string) => source.sessions?.find(s => s.id === id)?.title?.trim();
  body = body.replace(/(^|[\s([{])@session:([A-Za-z0-9_-]+)(?=$|[\s)\]},.!?;:])/g, (_m, lead: string, id: string) => {
    if (!cards.some(c => c.id === id)) cards.push({ id, title: titleOf(id) || id, messages: [] });
    return `${lead}@${cards.find(c => c.id === id)!.title || id}`;
  });

  const mentions: Mention[] = [], required: Mention[] = [], seenSessions = new Set<string>();
  for (const card of cards) {
    if (seenSessions.has(card.id)) continue;
    seenSessions.add(card.id);
    const label = [card.title, titleOf(card.id)].find(title => title && body.includes(`@${title}`)) || card.title || card.id;
    const mention: Mention = { token: `@${label}`, reference: { kind: 'session', value: card.id, label, directory: card.directory || source.directory } };
    mentions.push(mention); required.push(mention);
  }
  for (const agent of source.agents ?? []) {
    const name = (text(record(agent.source).value) || text(agent.name)).trim().replace(/^@/, '');
    if (!name || mentions.some(m => m.reference.kind === 'agent' && m.reference.value === name)) continue;
    const mention: Mention = { token: `@${name}`, reference: { kind: 'agent', value: name, label: name } };
    mentions.push(mention); required.push(mention);
  }
  for (const file of files) for (const path of pathTokens(file, source.directory)) {
    const directory = DIRECTORY_MIME.test(file.mime) || path.endsWith('/');
    mentions.push({ token: `@${path}`, file, reference: { kind: directory ? 'directory' : 'file', value: path, label: path } });
  }
  // As on Web, a structured mention that the authored body no longer spells stays in front of it.
  for (const { token } of [...required].reverse()) {
    if (!occurrences(body, token, []).length) body = body ? `${token} ${body}` : token;
  }

  const spans: Span[] = [], cited = attachmentCitationRanges(body, files);
  for (const match of body.matchAll(draftComposerSkillIdTokenPattern())) {
    spans.push({ start: match.index, end: match.index + match[0].length, token: match[0], reference: { kind: 'skill', value: match[1]!, label: match[1]! } });
  }
  // Longest first so `@Plan B` wins over `@Plan`; equal titles are assigned in card order.
  const byToken = new Map<string, Mention[]>();
  for (const mention of mentions) byToken.set(mention.token, [...byToken.get(mention.token) ?? [], mention]);
  for (const [token, group] of [...byToken].sort((a, b) => b[0].length - a[0].length)) {
    occurrences(body, token, [...spans, ...cited]).forEach((start, index) => {
      spans.push({ ...group[Math.min(index, group.length - 1)]!, start, end: start + token.length });
    });
  }

  const references: NativeReference[] = [], mentioned = new Set<Attachment>();
  let result = '', cursor = 0;
  for (const span of spans.sort((a, b) => a.start - b.start).filter(s => !/[\u0000-\u001f]/.test(s.reference.value)).slice(0, REFERENCE_LIMIT)) {
    const display = `@${span.reference.label}`;
    result += body.slice(cursor, span.start);
    references.push({ ...span.reference, start: result.length, end: result.length + display.length, display });
    result += display; cursor = span.end;
    if (span.file) mentioned.add(span.file);
  }
  result += body.slice(cursor);
  const citedNames = new Set(cited.map(r => body.slice(r.start + 1, r.end - 1).replace(COMPOSER_TRIGGER_ICON_SLOT, '').toLowerCase()));
  return { text: result, references, files: files.filter(f => !mentioned.has(f) || citedNames.has(f.name.toLowerCase())) };
}

/** Splits a stored message (OpenCode 2 fields or projected parts) into restoration inputs. */
export function composerSourceFromMessage(raw: Row, message: Message): Pick<ComposerRestorationSource, 'text' | 'cardText' | 'agents'> {
  const parts = message.content ?? [], texts = parts.filter(p => p.type === 'text');
  const join = (rows: Row[]) => rows.map(p => text(p.text)).filter(value => value.trim()).join('\n');
  return {
    text: texts.length ? join(texts.filter(p => p.synthetic !== true)) : message.text,
    cardText: join(texts.filter(p => p.synthetic === true)),
    agents: [...list(raw.agents), ...parts.filter(p => p.type === 'agent' && p.synthetic !== true)],
  };
}

/** Same user clipboard text as Web: visible parts only; durable `[skill:]` and `@` text stay literal. */
export function nativeUserCopyText(message: Message): string {
  const parts = filterVisibleParts(normalizeUserDisplayParts(nativeMessageEntry(message).parts))
    .flatMap(p => p.type === 'text' ? [p as typeof p & { shellAction?: { command?: string; output?: string } }] : []);
  const shell = (key: 'command' | 'output') => parts.map(p => p.shellAction?.[key]?.trim() ?? '').filter(Boolean);
  const outputs = shell('output');
  if (outputs.length) return outputs.join('\n\n');
  const commands = shell('command');
  return commands.length ? commands.join('\n') : parts.map(p => p.text.trim()).filter(Boolean).join('\n').replace(/\n\s*\n+/g, '\n');
}
