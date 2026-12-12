import { expect, open, test } from 'nsh/test';
test('Windows preview dismisses without closing its window', async () => {
  const app = await open('./native-image-preview.fixture.tsx', { platform: 'windows', width: 900, height: 800 });
  await app.waitFor('id:fixture-thumb');
  await app.press('id:fixture-thumb');
  await app.waitFor('id:image-preview-close');
  expect(app.layout('id:image-preview-close').y).toBeGreaterThanOrEqual(56);
  await app.press('id:image-preview-close');
  await app.waitFor('id:image-preview-close', { state: 'gone' });
  expect(app.shows('id:fixture-thumb')).toBe(true);
});
