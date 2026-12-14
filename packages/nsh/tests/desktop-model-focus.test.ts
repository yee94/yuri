// Run from packages/nsh with `nsh test tests/desktop-model-focus.test.ts --target macos`.
import { expect, open, test } from 'nsh/test';

test('the model panel receives keyboard input on first open and after remount', async () => {
  const app = await open('./desktop-model-focus.tsx', { platform: 'macos', width: 1200, height: 850 });
  await app.waitFor('id:composer');
  for (let i = 0; i < 4; i++) {
    await app.keyboard.press('ctrl+x');
    await app.keyboard.press('m');
    await app.waitFor('id:model-search');
    // A click or app.type would focus the editor and hide a broken keyboard handoff.
    await app.keyboard.press('g');
    await app.waitUntil(() => app.value('id:model-search') === 'g');
    expect(app.value('id:composer')).toBe('');
    await app.keyboard.press('escape');
    await app.waitFor('id:model-search', { state: 'gone' });
  }
});
