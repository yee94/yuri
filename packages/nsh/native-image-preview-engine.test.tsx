import { expect, open, test } from 'nsh/test';

async function checkPortraitMask(platform: 'macos' | 'windows') {
  const app = await open('./native-image-preview.fixture.tsx', { platform, width: 1200, height: 800 });
  await app.press('id:fixture-open-sheet');
  await app.waitFor('id:image-preview-image');
  await app.wait(400);
  await app.press('id:image-preview-pager', { position: { x: 600, y: 400 } });
  await app.wait(400);
  expect(app.shows('id:image-preview-close')).toBe(true);
  await app.press('id:image-preview-pager', { position: { x: 480, y: 400 } });
  await app.waitFor('id:image-preview-close', { state: 'gone' });
  await app.press('id:fixture-open-sheet');
  await app.waitFor('id:image-preview-zoom-in');
  await app.wait(400);
  await app.press('id:image-preview-zoom-in');
  await app.waitFor('text:140%');
  await app.wait(250);
  await app.press('id:image-preview-pager', { position: { x: 480, y: 400 } });
  await app.wait(400);
  expect(app.shows('id:image-preview-close')).toBe(true);
  await app.press('id:image-preview-pager', { position: { x: 760, y: 400 } });
  await app.waitFor('id:image-preview-close', { state: 'gone' });
}

for (const platform of ['macos', 'windows'] as const) {
  test(`${platform} closes on either side of a lazy portrait and respects zoom`, () => checkPortraitMask(platform));
}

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
