import { expect, open, test } from 'nsh/test';

test('the vivo lens stays behind the editable field across expansion', async () => {
  const app = await open('./App.tsx', { platform: 'android', storage: {} });
  try {
    const lens = 'id:vivo-composer-lens';
    const height = app.layout(lens).height;
    await app.type('id:draft', 'Yuri');
    await app.press('id:toggle');
    expect(app.layout(lens).height > height).toBe(true);
    expect(app.shows('text:Yuri')).toBe(true);
    await app.press('id:toggle');
    expect(app.layout(lens).height).toBe(height);
    expect(app.shows('text:Yuri')).toBe(true);
  } finally { app.dispose(); }
});
