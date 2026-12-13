import { expect, open, test } from 'nsh/test';

test('drag previews a tab, commits once on release and preserves the next tap', async () => {
  const app = await open('./App.tsx', { platform: 'android', storage: {} });
  try {
    const distance = app.layout('text:Three').x - app.layout('text:One').x;
    const resting = app.viewStyle('id:vivo-tab-lens').backgroundColor;
    await app.dragAndHold('text:One', { x: distance, y: 0 });
    expect(app.viewStyle('id:vivo-tab-lens').backgroundColor !== resting).toBe(true);
    expect(app.shows('text:0/0')).toBe(true);
    await app.drop();
    expect(app.texts()).toContain('2/1');
    await app.press('text:Two');
    expect(app.texts()).toContain('1/2');
  } finally { app.dispose(); }
});
