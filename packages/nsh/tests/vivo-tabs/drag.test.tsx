import { expect, open, test } from 'nsh/test';

test('switching back to light restores the original tab lens', async () => {
  const app = await open('./App.tsx', { platform: 'android', storage: {} });
  try {
    const fill = () => app.viewStyle('id:vivo-tab-lens').backgroundColor;
    const light = fill();
    const isLight = (fill: unknown) => [1, 3, 5].every(i => parseInt(String(fill).slice(i, i + 2), 16) > 140);
    expect(isLight(light)).toBe(true);
    await app.dragAndHold('text:One', { x: 16, y: 0 });
    expect(isLight(fill())).toBe(true);
    await app.drop();
    await app.press('id:theme');
    expect(fill() !== light).toBe(true);
    await app.press('id:theme');
    expect(fill()).toBe(light);
  } finally { app.dispose(); }
});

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
