import { expect, open, test } from 'nsh/test';

test('switching back to light restores the selected button fill', async () => {
  const app = await open('./App.tsx', { platform: 'android', storage: {} });
  try {
    const fill = () => app.viewStyle('id:tabs-0').backgroundColor;
    const light = fill();
    const isLight = (fill: unknown) => [1, 3, 5].every(i => parseInt(String(fill).slice(i, i + 2), 16) > 140);
    const checkSurfaces = (light: boolean) => {
      for (const id of ['category', 'segment']) {
        const color = String(app.viewStyle(`id:${id}`).backgroundColor);
        expect(isLight(color)).toBe(light);
        expect(color.length === 7 || color.slice(7).toLowerCase() === 'ff').toBe(true);
      }
    };
    checkSurfaces(true);
    expect(isLight(light)).toBe(true);
    await app.dragAndHold('id:tabs-0', { x: 16, y: 0 });
    expect(isLight(fill())).toBe(true);
    await app.drop();
    await app.press('id:theme');
    expect(fill() !== light).toBe(true);
    checkSurfaces(false);
    await app.press('id:theme');
    expect(fill()).toBe(light);
    checkSurfaces(true);
  } finally { app.dispose(); }
});

test('drag keeps selection steady, commits once on release and preserves the next tap', async () => {
  const app = await open('./App.tsx', { platform: 'android', storage: {} });
  try {
    const distance = app.layout('id:tabs-2').x - app.layout('id:tabs-0').x;
    const resting = app.viewStyle('id:tabs-0').backgroundColor;
    await app.dragAndHold('id:tabs-0', { x: distance, y: 0 });
    expect(app.viewStyle('id:tabs-0').backgroundColor).toBe(resting);
    expect(app.shows('text:0/0')).toBe(true);
    await app.drop();
    expect(app.texts()).toContain('2/1');
    await app.press('id:tabs-1');
    expect(app.texts()).toContain('1/2');
  } finally { app.dispose(); }
});
