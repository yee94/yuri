import { expect, it } from 'vitest';
import { createLiveDraftDictation, draftWithTranscript } from './live-draft-dictation';

function setup(initial: string) {
  let draft = initial;
  const writes: string[] = [];
  const live = createLiveDraftDictation({ read: () => draft, write: text => { draft = text; writes.push(text); } });
  return { live, writes, draft: () => draft, edit: (text: string) => { draft = text; } };
}

it('streams partials onto the snapshot and restores it before the final transcript is applied', () => {
  const h = setup('请帮我');
  h.live.begin();
  h.live.partial('看');
  h.live.partial(' 看一下日志 ');
  expect(h.draft()).toBe('请帮我 看一下日志');
  h.live.end();
  expect(h.draft()).toBe('请帮我');
  expect(draftWithTranscript(h.draft(), '看一下日志')).toBe('请帮我 看一下日志');
});

it('stops streaming and keeps foreign edits intact', () => {
  const h = setup('');
  h.live.begin();
  h.live.partial('hello');
  h.edit('hello world');
  h.live.partial('hello there');
  h.live.end();
  expect(h.draft()).toBe('hello world');
  expect(h.writes).toEqual(['hello']);
});

it('ignores partials outside a capture and skips redundant writes', () => {
  const h = setup('a');
  h.live.partial('ignored');
  h.live.begin();
  h.live.partial('');
  h.live.end();
  expect(h.writes).toEqual([]);
});
