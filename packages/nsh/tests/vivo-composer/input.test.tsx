import { expect, open, test } from 'nsh/test';

test('fusion follows contact and releases even while the panel stays expanded', async () => {
  const app = await open('./App.tsx', { platform: 'android', storage: {} });
  try {
    await app.dragAndHold('id:toggle', { x: 1, y: 0 });
    expect(app.shows('text:joined')).toBe(true);
    await app.drop();
    expect(app.shows('text:apart')).toBe(true);
  } finally { app.dispose(); }
});

test('attachment menu reopens above the trigger without replacing the draft', async () => {
  const app = await open('./App.tsx', { platform: 'android', storage: {} });
  try {
    await app.type('id:draft', 'Keep this');
    for (const choice of ['files', 'photos']) {
      await app.press('id:attach');
      await app.waitFor('id:attach-options');
      expect(app.layout('id:attach-options').y < app.layout('id:attach').y).toBe(true);
      await app.press(`id:attach-${choice}`);
      await app.waitFor('id:attach-options', { state: 'gone' });
      expect(app.shows(choice === 'files' ? 'text:files' : 'text:images')).toBe(true);
      expect(app.shows('text:Keep this')).toBe(true);
    }
  } finally { app.dispose(); }
});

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
