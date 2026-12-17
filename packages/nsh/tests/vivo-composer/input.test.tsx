import { expect, open, test } from 'nsh/test';

test('short settings menu opens at its trigger and commits a choice before reopening', async () => {
  const app = await open('./App.tsx', { platform: 'android', storage: {} });
  try {
    for (const name of ['First', 'Second']) {
      await app.press('id:setting');
      await app.waitFor('text:First');
      expect(Math.abs(app.layout('text:First').y - app.layout('id:setting').y) < 100).toBe(true);
      await app.press(`text:${name}`);
      await app.waitFor('text:First', { state: 'gone' });
      expect(app.shows(`text:${name.toLowerCase()}`)).toBe(true);
    }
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

test('the Android glass plate stays behind the editable field across expansion', async () => {
  const app = await open('./App.tsx', { platform: 'android', storage: {} });
  try {
    const lens = 'id:android-composer-lens';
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
