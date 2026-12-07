import { expect, test } from 'vitest';
import { Schema } from 'effect';
import { SessionMessage } from '@opencode/schema/session-message';
import { SessionTransfer } from '@opencode/schema/session-transfer';
import { cleanTitleText, deriveFallbackTitle, toNativeTransfer } from './events.js';

test('native transfer round-trips the installed official schemas, with no permissions or native replay data', () => {
  const session = { title: 'hello', events: [
    { kind: 'user', text: 'hello', time: Date.parse('2026-01-01T00:00:00Z'), files: [{ data: 'aGVsbG8=', mime: 'image/png', source: { type: 'inline' } }] },
    { kind: 'thinking', text: 'historical reasoning', time: Date.parse('2026-01-01T00:00:01Z') },
    { kind: 'assistant-text', text: 'answer', time: Date.parse('2026-01-01T00:00:01Z') },
  ] };
  const transfer = toNativeTransfer(session, '/project', 'ses_import', { version: 1 });
  const decoded = Schema.decodeUnknownSync(SessionTransfer.Data)({ info: transfer.info, messages: transfer.messages });
  expect(decoded.messages).toHaveLength(3);
  for (const message of transfer.messages) expect(() => Schema.decodeUnknownSync(SessionMessage.Info)(message)).not.toThrow();
  expect(transfer.info.permissions).toBeUndefined();
  expect(transfer.info.model).toBeUndefined();
  expect(transfer.messages[0].files[0].source).toEqual({ type: 'inline' });
  expect(transfer.info.time.updated).toBe(Date.parse('2026-01-01T00:00:01Z'));
});

test('titles skip injected XML tags and unwrap the Cursor user query', () => {
  expect(cleanTitleText('<attached_files>a.ts</attached_files>\n<user_query>Refactor sidebar grouping</user_query>')).toBe('Refactor sidebar grouping');
  expect(deriveFallbackTitle([{ kind: 'user', text: '<command-name>/clear</command-name>' }, { kind: 'user', text: '<system-reminder>internal</system-reminder>\nActual user question' }], 'fallback')).toBe('Actual user question');
});
