import { expect, it } from 'vitest';
import { memoryPath, reportText, sourceLinks, updateEntry, period } from './usage-memory-core';

it('keeps session and project filters scoped, drops invalid evidence and uses catalog identity', () => {
  expect(memoryPath('matter', { sid: 'a&b', projectId: 'p', status: 'done' })).toContain('sid=a%26b');
  expect(sourceLinks({ links: [{ sid: 's', catalogSid: 'remote' }, { sid: 's', catalogSid: 'remote' }, { sid: 'old', invalidated: true }] })).toEqual([{ sid: 's', catalogSid: 'remote' }]);
});

it('builds a weekly digest from all pages, never publishes a partial result', async () => {
  const { start, end } = period('week', new Date(2026, 11, 31));
  expect(new Date(start).getDate()).toBe(28);
  expect(new Date(end).getDate()).toBe(4);
  const page = { items: [{ id: 'a', preview: 'Shipped', remaining: ['Test'] }], total: 2, partial: false };
  const text = await reportText(async () => ({ ...page, items: [{ id: 'b', preview: 'Fixed' }] }), {}, page, 'Weekly', 'Next');
  expect(text).toBe('Weekly\n\n- Shipped\n- Fixed\n\nNext\n- Test');
  await expect(reportText(async () => ({ ...page, partial: true }), {}, page, '', '')).rejects.toThrow();
});

it('does not treat a conflict returned over HTTP 200 as a successful edit', async () => {
  await expect(updateEntry(async () => ({ applied: true, conflicted: true }), { entityType: 'memory', id: 'm', revision: 3 }, { body: 'new' })).rejects.toThrow();
});
